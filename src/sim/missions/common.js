/**
 * Shared pure helpers for specialised mission evaluators (PBI 330).
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness. Every helper is synchronous and
 * read-only: no profiles, jobs, versions or XP entries are created. Results
 * are deeply frozen. The observation-event vocabulary is the closed list from
 * Docs/MISSIONS.md §8.2 (`CHECKPOINT_REACHED`, `FULL_STOP`, `COMFORT_SAMPLE`,
 * ...); evaluators link results only to real validated facts of those shapes.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';

export const MISSION_EVALUATORS_VERSION = '330-mission-evaluators-v1';
export const MISSION_EVALUATORS_SCHEMA_VERSION = 1;
export const MISSION_EVALUATORS_TICK_HZ = TICK_HZ;
export const MISSION_EVALUATORS_FIXED_DT = FIXED_DT;

/** Structural read-only counters shared by every specialised evaluator. */
export const EVALUATOR_SIDE_EFFECTS = Object.freeze({
  profileWrites: 0,
  learningJobs: 0,
  xpWrites: 0,
});

/**
 * Closed mission observation-event vocabulary (Docs/MISSIONS.md §8.2).
 * Evaluators emit links only to facts they actually consumed; the list keeps
 * `CHECKPOINT_REACHED`, `FULL_STOP` and `COMFORT_SAMPLE` together with the
 * other observation events so later mission/challenge consumers share one
 * closed vocabulary instead of HUD text or caller scores.
 */
export const MISSION_OBSERVATION_EVENT_TYPES = Object.freeze({
  CHECKPOINT_REACHED: 'CHECKPOINT_REACHED',
  ZONE_ENTERED: 'ZONE_ENTERED',
  DROPOFF: 'DROPOFF',
  FULL_STOP: 'FULL_STOP',
  DRIFT_SAMPLE: 'DRIFT_SAMPLE',
  DESTRUCTIBLE_BROKEN: 'DESTRUCTIBLE_BROKEN',
  PROFILE_ACTIVATE: 'PROFILE_ACTIVATE',
  COMFORT_SAMPLE: 'COMFORT_SAMPLE',
  DEADLINE_EXPIRED: 'DEADLINE_EXPIRED',
  INCIDENT: 'INCIDENT',
});

const OBSERVATION_EVENT_VALUES = Object.freeze(Object.values(MISSION_OBSERVATION_EVENT_TYPES));
const OBSERVATION_EVENT_SET = new Set(OBSERVATION_EVENT_VALUES);

/** Input fields that would smuggle style/HUD/camera data into evaluators. */
export const EVALUATOR_FORBIDDEN_SCORE_FIELDS = Object.freeze([
  'styleScore',
  'styleScores',
  'styleFidelity',
  'hudScore',
  'hudScores',
  'hudText',
  'score',
  'scores',
  'driverScore',
  'overallScore',
  'compositeScore',
  'rating',
]);
const FORBIDDEN_SCORE_SET = new Set(EVALUATOR_FORBIDDEN_SCORE_FIELDS);

export const EVALUATOR_DISPLAY_FIELDS = Object.freeze([
  'camera',
  'cameraMode',
  'renderer',
  'hud',
  'frame',
  'frameCount',
  'fps',
]);
const DISPLAY_FIELD_SET = new Set(EVALUATOR_DISPLAY_FIELDS);

export const COMMON_EVALUATOR_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_NUMBER: 'INVALID_NUMBER',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Inspect a plain data record without triggering getters. Returns
 * `{ ok, fields, names }` or `{ ok: false, reason, field }`.
 */
export function inspectPlainRecord(value, reasons = COMMON_EVALUATOR_REASONS) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT, field: null };
  }
  let names;
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { ok: false, reason: reasons.SYMBOL_FIELD, field: null };
    }
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: reasons.NON_PLAIN_OBJECT, field: null };
  }
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: reasons.NON_PLAIN_OBJECT, field: name };
    }
    if (!descriptor) {
      return { ok: false, reason: reasons.NON_PLAIN_OBJECT, field: name };
    }
    if (!('value' in descriptor)) {
      return { ok: false, reason: reasons.ACCESSOR_FIELD, field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: reasons.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, fields, names };
}

/**
 * Validate an input object against allowed keys and forbidden score/display
 * fields. Returns `{ ok: true, fields }` or a closed refusal.
 */
export function validateInputRecord(value, allowedKeys, reasons = COMMON_EVALUATOR_REASONS) {
  const inspected = inspectPlainRecord(value, reasons);
  if (!inspected.ok) return inspected;
  const allowed = new Set(allowedKeys);
  for (const name of inspected.names) {
    if (!allowed.has(name)) {
      if (FORBIDDEN_SCORE_SET.has(name) && reasons.STYLE_SCORE_INPUT_REJECTED) {
        return { ok: false, reason: reasons.STYLE_SCORE_INPUT_REJECTED, field: name };
      }
      if (DISPLAY_FIELD_SET.has(name) && reasons.PRESENTATION_INPUT_REJECTED) {
        return { ok: false, reason: reasons.PRESENTATION_INPUT_REJECTED, field: name };
      }
      return { ok: false, reason: reasons.UNKNOWN_FIELD, field: name };
    }
  }
  return { ok: true, fields: inspected.fields, names: inspected.names };
}

export function validateSubRecord(value, allowedKeys, reasons = COMMON_EVALUATOR_REASONS, path = null) {
  const inspected = inspectPlainRecord(value, reasons);
  if (!inspected.ok) {
    return {
      ok: false,
      reason: inspected.reason,
      field: path ? `${path}.${inspected.field}` : inspected.field,
    };
  }
  const allowed = new Set(allowedKeys);
  for (const name of inspected.names) {
    if (!allowed.has(name)) {
      if (FORBIDDEN_SCORE_SET.has(name) && reasons.STYLE_SCORE_INPUT_REJECTED) {
        return {
          ok: false,
          reason: reasons.STYLE_SCORE_INPUT_REJECTED,
          field: path ? `${path}.${name}` : name,
        };
      }
      if (DISPLAY_FIELD_SET.has(name) && reasons.PRESENTATION_INPUT_REJECTED) {
        return {
          ok: false,
          reason: reasons.PRESENTATION_INPUT_REJECTED,
          field: path ? `${path}.${name}` : name,
        };
      }
      return {
        ok: false,
        reason: reasons.UNKNOWN_FIELD,
        field: path ? `${path}.${name}` : name,
      };
    }
  }
  return { ok: true, fields: inspected.fields, names: inspected.names };
}

/** Check for forbidden style/HUD fields anywhere at the top level first. */
export function rejectForbiddenScoreFields(inspected, reasons = COMMON_EVALUATOR_REASONS) {
  if (!inspected || inspected.ok !== true) return null;
  for (const name of inspected.names) {
    if (FORBIDDEN_SCORE_SET.has(name) && reasons.STYLE_SCORE_INPUT_REJECTED) {
      return { ok: false, reason: reasons.STYLE_SCORE_INPUT_REJECTED, field: name };
    }
    if (DISPLAY_FIELD_SET.has(name) && reasons.PRESENTATION_INPUT_REJECTED) {
      return { ok: false, reason: reasons.PRESENTATION_INPUT_REJECTED, field: name };
    }
  }
  return null;
}

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

export function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

export function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isIntegerWithin(value, min, max) {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= min
    && value <= max;
}

export function isBoundedId(value, maxLength = 256) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

export function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function readOnlyFields() {
  return {
    readOnly: true,
    profileWrites: 0,
    learningJobs: 0,
    xpWrites: 0,
    sideEffects: EVALUATOR_SIDE_EFFECTS,
  };
}

/**
 * Build a frozen observation link to a real consumed fact. Only the closed
 * observation-event vocabulary is accepted; environment fills the schema and
 * extra bounded facts.
 */
export function makeObservationLink(type, fields = {}) {
  if (typeof type !== 'string' || !OBSERVATION_EVENT_SET.has(type)) {
    throw new RangeError(`makeObservationLink: unknown observation event type "${String(type)}"`);
  }
  if (!isPlainObject(fields)) {
    throw new TypeError('makeObservationLink fields: expected a plain object');
  }
  const link = { type };
  for (const key of Object.keys(fields)) {
    if (key === 'type') continue;
    link[key] = fields[key];
  }
  return deepFreeze(link);
}

/**
 * Map a materialised refusal into the common frozen evaluator result shape.
 * `base` supplies schema-specific zero/empty fields; `extras` adds context.
 */
export function refusalResult(schema, base, reason, field, extras = {}) {
  return deepFreeze({
    schema,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    ...base,
    ...extras,
    ok: false,
    state: null,
    reason,
    field: field ?? null,
    gate: 'NO_PROGRESS',
    gateReason: reason,
    ...readOnlyFields(),
  });
}
