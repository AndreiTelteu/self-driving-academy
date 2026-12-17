/**
 * Immutable driving-profile domain (PBI 296): checksum-verified versions and
 * bounded history, blend and atomic delta validation, common-tick activation,
 * continuity guard/memo and learning-epoch barrier. Covers deterministic
 * FNV-1a 64-bit content checksums, chained immutable history, profile store,
 * bounded fleet activation at a common tick, activation continuity guard,
 * opportunity decision memo and restore/import/new-profile/style-reset paths.
 *
 * Invariants: pure deterministic ES module; no DOM, renderer, Three.js, wall
 * clock, timers, network or unseeded randomness. The store is an in-memory,
 * bounded owner of deeply frozen versions and interventions for a fixed
 * `engineVersion`; it never publishes, activates, marks values `LEARNED`,
 * computes estimates or mutates the parameter catalog. Reads return fresh
 * deeply frozen copies. A new version is created only from a validated delta
 * with a real value change; without evidence a learning composition creates no
 * version. Checksums are deterministic FNV-1a 64-bit over canonical JSON of the
 * version record without `checksum`. All values remain exact as submitted (the
 * blend is the only transformation and it rounds to four decimals and clamps
 * only to the inclusive catalog range). Activation is one planned write over
 * the fleet registry port at a single common tick (`activateAtTick` raised to
 * the greatest existing fleet tick when late), modifies only
 * `appliedProfileVersion` and `tick`, rolls back already-written vehicles on
 * failure and never touches control mode, positions, speeds, headings or
 * already-decided opportunities. The learning-epoch barrier resolves at a tick
 * boundary (`resolveAtTick = requestedAtTick + 1`), closes the current segment
 * with `PROFILE_CHANGE`, rotates the epoch by exactly one, opens the next
 * segment at the same tick and never calls any progression port.
 *
 * Exports: version/limits/vocabulary constants and closed reason codes;
 * checksum helpers (`computeProfileVersionChecksum`,
 * `verifyProfileVersionChecksum`, `sealProfileVersionRecord`); blend helpers
 * (`computeRecencyDecay`, `computeExposureRecency`, `computeLearningWeight`,
 * `blendProfileUpdate`, `composeLearningDelta`); atomic delta validation
 * (`validateProfileDelta`); profile store factory (`createProfileStore`);
 * activation factory (`createActivationController`); opportunity decision memo
 * (`createOpportunityDecisionMemo`); maneuver continuity helpers
 * (`createManeuverSnapshot`, `compareManeuverSnapshots`,
 * `applyActivationWithContinuity`); path helpers (`restoreProfileVersion`,
 * `resetStyleTarget`, `importValidatedProfile`, `createNewProfileBase`);
 * learning-epoch barrier factory (`createProfileBarrier`).
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import {
  PARAMETER_CATALOG_VERSION,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  V1_PARAMETER_KEYS,
  getParameter,
} from './parameters.js';

export const PROFILES_VERSION = '296-profiles-v1';
export const PROFILES_SCHEMA_VERSION = PARAMETER_SCHEMA_VERSION;
export const PROFILES_CATALOG_VERSION = PARAMETER_CATALOG_VERSION;
export const PROFILES_UNITS = PARAMETER_UNITS;
export const PROFILES_TICK_HZ = TICK_HZ;
export const PROFILES_FIXED_DT = FIXED_DT;
export const PROFILE_TICK_HZ = PROFILES_TICK_HZ;
export const PROFILE_FIXED_DT = PROFILES_FIXED_DT;
export const PROFILE_DELTA_VALIDATOR_DEFAULT = Object.freeze({
  contract: 'profile-delta-numeric-v1',
  version: 1,
});
export const PROFILE_IMPORT_VALIDATOR_DEFAULT = Object.freeze({
  contract: 'profile-import-v1',
  version: 1,
});
export const PROFILE_LEARNING_VALIDATOR_DEFAULT = Object.freeze({
  contract: 'learning-candidate-v1',
  version: 1,
});

export const PROFILE_LIMITS = Object.freeze({
  maxVersionsTotal: 256,
  maxVersionsPerProfile: 128,
  maxHistory: 128,
  maxInterventions: 512,
  maxSourceIds: 128,
  maxCommands: 16,
  maxBarrierHistory: 16,
  maxOpportunityMemoEntries: 256,
  maxOpportunityMemoEntriesMax: 4096,
  maxEvidenceDepth: 12,
  maxEvidenceEntries: 2048,
  maxEvidenceStringCodeUnits: 4096,
  idCodeUnits: 256,
  reasonCodeUnits: 512,
  maxHistoryEntries: 128,
});

export const PROFILE_VALUE_ORIGINS = Object.freeze({
  BASE: 'BASE',
  LEARNED: 'LEARNED',
  MANUAL_TUNING: 'MANUAL_TUNING',
  IMPORTED: 'IMPORTED',
});
export const PROFILE_DERIVED_ORIGINS = Object.freeze([
  PROFILE_VALUE_ORIGINS.LEARNED,
  PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
  PROFILE_VALUE_ORIGINS.IMPORTED,
]);
const DERIVED_ORIGIN_SET = new Set(PROFILE_DERIVED_ORIGINS);
export const PROFILE_IMPORT_PROVENANCE_ORIGINS = Object.freeze([
  PROFILE_VALUE_ORIGINS.IMPORTED,
  PROFILE_VALUE_ORIGINS.BASE,
]);
const IMPORT_PROVENANCE_ORIGIN_SET = new Set(PROFILE_IMPORT_PROVENANCE_ORIGINS);
export const PROFILE_BASE_PROVENANCE_ORIGINS = Object.freeze([
  PROFILE_VALUE_ORIGINS.BASE,
]);
const BASE_PROVENANCE_ORIGIN_SET = new Set(PROFILE_BASE_PROVENANCE_ORIGINS);

export const PROFILE_SOURCE_CATEGORIES = Object.freeze({
  BASE: 'BASE',
  LEARNING: 'LEARNING',
  MANUAL_TUNING: 'MANUAL_TUNING',
});
const SOURCE_CATEGORY_SET = new Set(Object.values(PROFILE_SOURCE_CATEGORIES));

export const PROFILE_ACTIVATION_ORIGINS = Object.freeze({
  LEARNING: 'LEARNING',
  MANUAL_TUNING: 'MANUAL_TUNING',
  RESTORE: 'RESTORE',
  IMPORT: 'IMPORT',
});
const ACTIVATION_ORIGIN_SET = new Set(Object.values(PROFILE_ACTIVATION_ORIGINS));

export const PROFILE_BARRIER_PATHS = Object.freeze({
  RESTORE: 'RESTORE',
  IMPORT: 'IMPORT',
  NEW_PROFILE: 'NEW_PROFILE',
  RESET_STYLE: 'RESET_STYLE',
});
const BARRIER_PATH_SET = new Set(Object.values(PROFILE_BARRIER_PATHS));

export const PROFILE_BARRIER_REASONS = Object.freeze({
  RESTORE: 'RESTORE',
  IMPORT: 'IMPORT',
  NEW_PROFILE: 'NEW_PROFILE',
});
export const PROFILE_BARRIER_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  COMMITTED: 'COMMITTED',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
});
export const PROFILE_GENERATION_STATUSES = Object.freeze({
  ACTIVE: 'ACTIVE',
  CANCELLED_BY_PROFILE_CHANGE: 'CANCELLED_BY_PROFILE_CHANGE',
});
export const PROFILE_COMMAND_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  APPLIED: 'APPLIED',
  REJECTED: 'REJECTED',
});
export const PROFILE_BLEND_STATES = Object.freeze({
  APPLIED: 'APPLIED',
  APPLIED_WITH_INTERVAL: 'APPLIED_WITH_INTERVAL',
  HELD_INTERVAL_ONLY: 'HELD_INTERVAL_ONLY',
  HELD_CONTRADICTION: 'HELD_CONTRADICTION',
  HELD_WEAK: 'HELD_WEAK',
  HELD_UNOBSERVED: 'HELD_UNOBSERVED',
});
const BLEND_STATE_SET = new Set(Object.values(PROFILE_BLEND_STATES));
export const PROFILE_BLEND_LIMITS = Object.freeze({
  maxUpdateWeight: 0.6,
  novelEvidenceWeightCap: 0.15,
  novelEvidenceEpisodesThreshold: 2,
  saturationEpisodes: 4,
  recencyHalfLifeSeconds: 86400,
  recencyFloor: 0.05,
  moderateContradictionFactor: 0.5,
  severeContradictionFactor: 0,
});
export const PROFILE_CONTINUITY_VIOLATIONS = Object.freeze({
  POSITION_CHANGED: 'POSITION_CHANGED',
  SPEED_CHANGED: 'SPEED_CHANGED',
  HEADING_CHANGED: 'HEADING_CHANGED',
  CONTROL_MODE_CHANGED: 'CONTROL_MODE_CHANGED',
  LANE_CHANGE_CANCELLED: 'LANE_CHANGE_CANCELLED',
  MANUAL_COMMAND_OVERRIDDEN: 'MANUAL_COMMAND_OVERRIDDEN',
  OPPORTUNITY_RESAMPLED: 'OPPORTUNITY_RESAMPLED',
  VERSION_NOT_APPLIED: 'VERSION_NOT_APPLIED',
});
export const PROFILE_CONFIDENCE_STATES = Object.freeze({
  UNOBSERVED: 'UNOBSERVED',
  WEAK: 'WEAK',
  ZERO: 'ZERO',
  OBSERVED: 'OBSERVED',
});
const CONFIDENCE_STATE_SET = new Set(Object.values(PROFILE_CONFIDENCE_STATES));
export const PROFILE_CONTRADICTION_SEVERITIES = Object.freeze({
  NONE: 'NONE',
  MODERATE: 'MODERATE',
  SEVERE: 'SEVERE',
});
const CONTRADICTION_SEVERITY_SET = new Set(Object.values(PROFILE_CONTRADICTION_SEVERITIES));

export const PROFILE_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  DISPOSED: 'DISPOSED',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_INPUT: 'INVALID_INPUT',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_PROFILE_ID: 'INVALID_PROFILE_ID',
  INVALID_VERSION_ID: 'INVALID_VERSION_ID',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_AUDIT_METADATA: 'INVALID_AUDIT_METADATA',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  CATALOG_VERSION_UNSUPPORTED: 'CATALOG_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
  ENGINE_MISMATCH: 'ENGINE_MISMATCH',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  FOREIGN_PROFILE_PARENT: 'FOREIGN_PROFILE_PARENT',
  SELF_PARENT: 'SELF_PARENT',
  PARENT_MISSING: 'PARENT_MISSING',
  BASE_VERSION_MISSING: 'BASE_VERSION_MISSING',
  BASE_VERSION_MISMATCH: 'BASE_VERSION_MISMATCH',
  BASE_NOT_FOUND: 'BASE_NOT_FOUND',
  VERSION_NOT_FOUND: 'VERSION_NOT_FOUND',
  PROFILE_EXISTS: 'PROFILE_EXISTS',
  PROFILE_ALREADY_EXISTS: 'PROFILE_ALREADY_EXISTS',
  DUPLICATE_VERSION_ID: 'DUPLICATE_VERSION_ID',
  DUPLICATE_VERSION: 'DUPLICATE_VERSION',
  INVALID_DELTA: 'INVALID_DELTA',
  DELTA_EMPTY: 'DELTA_EMPTY',
  DELTA_LIMIT: 'DELTA_LIMIT',
  DELTA_KEY_NOT_IN_BASE: 'DELTA_KEY_NOT_IN_BASE',
  CHANGE_UNCHANGED: 'CHANGE_UNCHANGED',
  OLD_VALUE_MISMATCH: 'OLD_VALUE_MISMATCH',
  OLD_VALUE_MISSING: 'OLD_VALUE_MISSING',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_EXTENSION_STAGE: 'KEY_EXTENSION_STAGE',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_NOT_FINITE: 'VALUE_NOT_FINITE',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  ENTRIES_EMPTY: 'ENTRIES_EMPTY',
  PARAMETERS_EMPTY: 'PARAMETERS_EMPTY',
  VALIDATOR_CONTRACT_MISSING: 'VALIDATOR_CONTRACT_MISSING',
  VALIDATOR_VERSION_MISSING: 'VALIDATOR_VERSION_MISSING',
  REASON_MISSING: 'REASON_MISSING',
  JUSTIFICATION_REQUIRED: 'JUSTIFICATION_REQUIRED',
  INTERVENTION_CONFLICT: 'INTERVENTION_CONFLICT',
  PROVENANCE_LIMIT: 'PROVENANCE_LIMIT',
  PROVENANCE_INVALID: 'PROVENANCE_INVALID',
  PROVENANCE_MISSING: 'PROVENANCE_MISSING',
  LEARNED_EVIDENCE_REQUIRED: 'LEARNED_EVIDENCE_REQUIRED',
  MANUAL_TUNING_EVIDENCE_FORBIDDEN: 'MANUAL_TUNING_EVIDENCE_FORBIDDEN',
  EVIDENCE_INVALID: 'EVIDENCE_INVALID',
  NO_CHANGE: 'NO_CHANGE',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  HISTORY_LIMIT: 'HISTORY_LIMIT',
  VERSION_LIMIT: 'VERSION_LIMIT',
  INTERVENTION_LIMIT: 'INTERVENTION_LIMIT',
  CHECKSUM_MISSING: 'CHECKSUM_MISSING',
  CHECKSUM_INVALID: 'CHECKSUM_INVALID',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  VERSION_MUTATED: 'VERSION_MUTATED',
  MIGRATION_UNAVAILABLE: 'MIGRATION_UNAVAILABLE',
  HISTORY_INCOMPLETE: 'HISTORY_INCOMPLETE',
  MISSING_PARENT_VERSION: 'MISSING_PARENT_VERSION',
  HISTORY_CYCLE: 'HISTORY_CYCLE',
  DELTA_VALIDATOR_ERROR: 'DELTA_VALIDATOR_ERROR',
  DELTA_VALIDATOR_REJECTED: 'DELTA_VALIDATOR_REJECTED',
  SOURCE_VERSION_INVALID: 'SOURCE_VERSION_INVALID',
  SOURCE_PROVENANCE_INVALID: 'SOURCE_PROVENANCE_INVALID',
  INVALID_IMPORT: 'INVALID_IMPORT',
  INVALID_KEY: 'INVALID_KEY',
  RECENCY_REQUIRED: 'RECENCY_REQUIRED',
  INVALID_RECENCY: 'INVALID_RECENCY',
  INVALID_EPISODE: 'INVALID_EPISODE',
  INVALID_AGE: 'INVALID_AGE',
  INVALID_QUALITY: 'INVALID_QUALITY',
  INVALID_WEIGHT: 'INVALID_WEIGHT',
  INVALID_OLD_VALUE: 'INVALID_OLD_VALUE',
  INVALID_CONTRADICTION: 'INVALID_CONTRADICTION',
  INVALID_INTERVAL: 'INVALID_INTERVAL',
  INVALID_SEQUENCE: 'INVALID_SEQUENCE',
  INVALID_HISTORY: 'INVALID_HISTORY',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  INVALID_SAMPLER: 'INVALID_SAMPLER',
  INVALID_VERSION_IDENTITY: 'INVALID_VERSION_IDENTITY',
  NON_ADVANCING_TICK: 'NON_ADVANCING_TICK',
  ACTIVATION_PENDING: 'ACTIVATION_PENDING',
  STALE_VERSION: 'STALE_VERSION',
  ACTIVATION_WRITE_FAILED: 'ACTIVATION_WRITE_FAILED',
  ACTIVATION_PLAN_INVALID: 'ACTIVATION_PLAN_INVALID',
  FLEET_PLAN_INVALID: 'FLEET_PLAN_INVALID',
  FLEET_STATE_UNREADABLE: 'FLEET_STATE_UNREADABLE',
  VEHICLE_MISSING: 'VEHICLE_MISSING',
  ROLLBACK_FAILED: 'ROLLBACK_FAILED',
  ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  CHANGE_PENDING: 'CHANGE_PENDING',
  SAME_TARGET: 'SAME_TARGET',
  PHYSICAL_STATE_CHANGED: 'PHYSICAL_STATE_CHANGED',
  SEGMENT_CLOSE_MISMATCH: 'SEGMENT_CLOSE_MISMATCH',
  SEGMENT_CLOSE_FAILED: 'SEGMENT_CLOSE_FAILED',
  OLD_ACTIVATION_PENDING: 'OLD_ACTIVATION_PENDING',
  ACTIVATION_REJECTED: 'ACTIVATION_REJECTED',
  CANCEL_JOBS_FAILED: 'CANCEL_JOBS_FAILED',
  SEGMENT_OPEN_FAILED: 'SEGMENT_OPEN_FAILED',
  HOST_PINNED_BARRIER_REQUIRED: 'HOST_PINNED_BARRIER_REQUIRED',
  INITIAL_ACTIVATION_FAILED: 'INITIAL_ACTIVATION_FAILED',
  STALE_GENERATION: 'STALE_GENERATION',
  LATE_RESULT: 'LATE_RESULT',
  POSITION_CHANGED: 'POSITION_CHANGED',
  SPEED_CHANGED: 'SPEED_CHANGED',
  HEADING_CHANGED: 'HEADING_CHANGED',
  CONTROL_MODE_CHANGED: 'CONTROL_MODE_CHANGED',
  LANE_CHANGE_CANCELLED: 'LANE_CHANGE_CANCELLED',
  MANUAL_COMMAND_OVERRIDDEN: 'MANUAL_COMMAND_OVERRIDDEN',
  OPPORTUNITY_RESAMPLED: 'OPPORTUNITY_RESAMPLED',
  VERSION_NOT_APPLIED: 'VERSION_NOT_APPLIED',
});
const REASON_VALUE_SET = new Set(Object.values(PROFILE_REASONS));

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX16 = /^[0-9a-f]{16}$/;
const V1_KEY_ORDER = new Map(V1_PARAMETER_KEYS.map((key, index) => [key, index]));
const CONTINUITY_VIOLATION_ORDER = Object.freeze([
  'POSITION_CHANGED',
  'SPEED_CHANGED',
  'HEADING_CHANGED',
  'CONTROL_MODE_CHANGED',
  'LANE_CHANGE_CANCELLED',
  'MANUAL_COMMAND_OVERRIDDEN',
  'OPPORTUNITY_RESAMPLED',
  'VERSION_NOT_APPLIED',
]);

/** Deterministic validation error with a closed reason code. */
export class ProfileValidationError extends Error {
  constructor(message, reason = PROFILE_REASONS.INVALID_INPUT, details) {
    super(`${message} (${reason})`);
    this.name = 'ProfileValidationError';
    this.reason = reason;
    if (details !== undefined) {
      if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
        try {
          this.details = Object.freeze({ ...details });
        } catch {
          this.details = details;
        }
      } else {
        this.details = details;
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Generic deterministic helpers                                              */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBoundedId(value, maxLength = PROFILE_LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: PROFILE_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: PROFILE_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      return { ok: false, reason: PROFILE_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: PROFILE_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, names, fields };
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cloneDeep(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) out[index] = cloneDeep(value[index]);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) out[key] = cloneDeep(value[key]);
  return out;
}

function copyFrozen(value) {
  return deepFreeze(cloneDeep(value));
}

function cloneFreezableValue(value, options = {}) {
  const maxDepth = options.maxDepth ?? 24;
  const maxEntries = options.maxEntries ?? 4096;
  const maxString = options.maxString ?? 65536;
  const reason = options.reason ?? PROFILE_REASONS.EVIDENCE_INVALID;
  const skipUndefinedProperties = options.skipUndefinedProperties === true;
  let entries = 0;
  const stack = new Set();

  function fail(field) {
    const out = { ok: false, reason };
    if (field !== undefined) out.field = field;
    return out;
  }

  function walk(current, depth, path) {
    entries += 1;
    if (depth > maxDepth || entries > maxEntries) return fail(path);
    if (current === null || typeof current === 'boolean') return { ok: true, value: current };
    if (typeof current === 'string') {
      if (current.length > maxString) return fail(path);
      return { ok: true, value: current };
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return fail(path);
      return { ok: true, value: current };
    }
    if (typeof current !== 'object') return fail(path);
    if (stack.has(current)) return fail(path);
    stack.add(current);
    try {
      if (Array.isArray(current)) {
        const out = new Array(current.length);
        for (let index = 0; index < current.length; index += 1) {
          if (!(index in current)) return fail(`${path}[${index}]`);
          const item = walk(current[index], depth + 1, `${path}[${index}]`);
          if (!item.ok) return item;
          out[index] = item.value;
        }
        return { ok: true, value: out };
      }
      const inspected = inspectPlainRecord(current);
      if (!inspected.ok) return fail(inspected.field ? `${path}.${inspected.field}` : path);
      const out = {};
      for (const name of inspected.names) {
        const propertyPath = `${path}.${name}`;
        const raw = inspected.fields.get(name);
        if (raw === undefined && skipUndefinedProperties) continue;
        const child = walk(raw, depth + 1, propertyPath);
        if (!child.ok) return child;
        out[name] = child.value;
      }
      return { ok: true, value: out };
    } finally {
      stack.delete(current);
    }
  }

  const result = walk(value, 0, 'value');
  if (!result.ok) return result;
  return { ok: true, value: deepFreeze(result.value) };
}

function canonicalJSON(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('Non-finite number in canonical JSON');
    return JSON.stringify(value);
  }
  if (type !== 'object') throw new RangeError('Unsupported value in canonical JSON');
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new RangeError('Sparse array in canonical JSON');
      parts.push(canonicalJSON(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  const keys = Object.keys(value).sort(compareCodeUnits);
  const parts = [];
  for (const key of keys) {
    const child = value[key];
    if (child === undefined) throw new RangeError('Undefined value in canonical JSON');
    parts.push(`${JSON.stringify(key)}:${canonicalJSON(child)}`);
  }
  return `{${parts.join(',')}}`;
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

function roundTo(value, digits = 4) {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function valuesExactlyEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftArray = Array.isArray(left);
  const rightArray = Array.isArray(right);
  if (leftArray !== rightArray) return false;
  if (leftArray) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!(index in left) || !(index in right)) return false;
      if (!valuesExactlyEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!valuesExactlyEqual(left[key], right[key])) return false;
  }
  return true;
}

function normalizeReasonList(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0) continue;
    if (!REASON_VALUE_SET.has(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function rejectedResult(code, extras = {}, reasons = null) {
  const nested = Array.isArray(reasons) ? reasons : [];
  const allReasons = normalizeReasonList([code, ...nested]);
  const out = {
    ok: false,
    status: PROFILE_REASONS.REJECTED,
    accepted: false,
    code,
    reason: code,
    reasons: allReasons.length > 0 ? allReasons : Object.freeze([PROFILE_REASONS.REJECTED]),
  };
  if (Array.isArray(reasons) && reasons.length > 0) {
    out.nestedReasons = Object.freeze([...new Set(reasons.filter((item) => typeof item === 'string' && item.length > 0))]);
  }
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function rejectedDelta(code, extras = {}, reasons = null) {
  const nested = Array.isArray(reasons) ? [...new Set(reasons.filter((item) => typeof item === 'string' && item.length > 0))] : [];
  const normalized = normalizeReasonList([code, ...nested]);
  const out = {
    ok: false,
    status: PROFILE_REASONS.REJECTED,
    accepted: false,
    acceptedDelta: null,
    delta: null,
    acceptedKeys: Object.freeze([]),
    code,
    reason: code,
    reasons: normalized.length > 0 ? normalized : Object.freeze([PROFILE_REASONS.REJECTED]),
    nestedReasons: Object.freeze(nested),
    errors: Object.freeze([]),
  };
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

/* -------------------------------------------------------------------------- */
/* Checksums and canonical profile records                                    */
/* -------------------------------------------------------------------------- */

/**
 * Deterministic FNV-1a 64-bit checksum over canonical JSON of the record with
 * the top-level `checksum` field omitted. Sorted keys make the value stable
 * across object construction order; the digest changes with any value, engine,
 * parent, schema, provenance, source list or audit metadata change.
 */
export function computeProfileVersionChecksum(version) {
  if (version === null || typeof version !== 'object' || Array.isArray(version)) {
    throw new ProfileValidationError('Profile version record must be an object', PROFILE_REASONS.NON_PLAIN_OBJECT);
  }
  const content = {};
  for (const key of Object.keys(version)) {
    if (key === 'checksum') continue;
    content[key] = version[key];
  }
  return fnv1a64Hex(canonicalJSON(content));
}

/** Recompute a fresh deeply frozen version record with its checksum attached. */
export function sealProfileVersionRecord(content) {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    throw new ProfileValidationError('Profile version content must be an object', PROFILE_REASONS.NON_PLAIN_OBJECT);
  }
  const frozenContent = copyFrozen(content);
  const withoutChecksum = {};
  for (const key of Object.keys(frozenContent)) {
    if (key === 'checksum') continue;
    withoutChecksum[key] = frozenContent[key];
  }
  const checksum = computeProfileVersionChecksum(withoutChecksum);
  return copyFrozen({ ...withoutChecksum, checksum });
}

/**
 * Recheck any record's checksum. Returns `{ ok, valid, expected, actual,
 * reason }`; `reason` is `CHECKSUM_MISSING`, `CHECKSUM_INVALID` or
 * `CHECKSUM_MISMATCH` on failure.
 */
export function verifyProfileVersionChecksum(version) {
  if (version === null || typeof version !== 'object' || Array.isArray(version)) {
    return deepFreeze({
      ok: false,
      valid: false,
      expected: null,
      actual: null,
      reason: PROFILE_REASONS.NON_PLAIN_OBJECT,
    });
  }
  const actual = Object.prototype.hasOwnProperty.call(version, 'checksum') ? version.checksum : undefined;
  if (actual === undefined || actual === null) {
    let expected = null;
    try {
      expected = computeProfileVersionChecksum(version);
    } catch {
      expected = null;
    }
    return deepFreeze({
      ok: false,
      valid: false,
      expected,
      actual: null,
      reason: PROFILE_REASONS.CHECKSUM_MISSING,
    });
  }
  if (typeof actual !== 'string' || !HEX16.test(actual)) {
    let expected = null;
    try {
      expected = computeProfileVersionChecksum(version);
    } catch {
      expected = null;
    }
    return deepFreeze({
      ok: false,
      valid: false,
      expected,
      actual: typeof actual === 'string' ? actual : null,
      reason: PROFILE_REASONS.CHECKSUM_INVALID,
    });
  }
  let expected;
  try {
    expected = computeProfileVersionChecksum(version);
  } catch {
    return deepFreeze({
      ok: false,
      valid: false,
      expected: null,
      actual,
      reason: PROFILE_REASONS.CHECKSUM_INVALID,
    });
  }
  if (expected !== actual) {
    return deepFreeze({
      ok: false,
      valid: false,
      expected,
      actual,
      reason: PROFILE_REASONS.CHECKSUM_MISMATCH,
    });
  }
  return deepFreeze({
    ok: true,
    valid: true,
    expected,
    actual,
    reason: null,
  });
}

/* -------------------------------------------------------------------------- */
/* Blend formula                                                              */
/* -------------------------------------------------------------------------- */

function resolveBlendContradictionSeverity(input, candidate) {
  const raw = input.contradictionSeverity
    ?? (typeof input.contradiction === 'string' ? input.contradiction : undefined)
    ?? input.contradiction?.severity
    ?? candidate?.contradiction?.severity
    ?? PROFILE_CONTRADICTION_SEVERITIES.NONE;
  if (typeof raw !== 'string' || !CONTRADICTION_SEVERITY_SET.has(raw)) {
    throw new ProfileValidationError('Unknown contradiction severity', PROFILE_REASONS.INVALID_CONTRADICTION);
  }
  return raw;
}

function resolveBlendInterval(input, candidate) {
  const raw = input.contradictionInterval
    ?? input.contradiction?.interval
    ?? candidate?.contradiction?.interval
    ?? input.interval
    ?? candidate?.interval
    ?? null;
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new ProfileValidationError('Interval must be [low, high]', PROFILE_REASONS.INVALID_INTERVAL);
  }
  const low = raw[0];
  const high = raw[1];
  if (typeof low !== 'number' || typeof high !== 'number' || !Number.isFinite(low) || !Number.isFinite(high)) {
    throw new ProfileValidationError('Interval endpoints must be finite numbers', PROFILE_REASONS.INVALID_INTERVAL);
  }
  return Object.freeze([low, high]);
}

/** Deterministic recency decay: max(0.05, 0.5 ** (ageSeconds / 86400)). */
export function computeRecencyDecay(ageSeconds) {
  if (typeof ageSeconds !== 'number' || !Number.isFinite(ageSeconds) || ageSeconds < 0) {
    throw new ProfileValidationError('Recency age must be a non-negative finite number', PROFILE_REASONS.INVALID_AGE);
  }
  const { recencyHalfLifeSeconds, recencyFloor } = PROFILE_BLEND_LIMITS;
  return Math.max(recencyFloor, 0.5 ** (ageSeconds / recencyHalfLifeSeconds));
}

function resolveEpisodeAgeSeconds(episode, options) {
  if (typeof episode.ageSeconds === 'number') {
    if (!Number.isFinite(episode.ageSeconds) || episode.ageSeconds < 0) {
      throw new ProfileValidationError('Episode ageSeconds must be non-negative', PROFILE_REASONS.INVALID_AGE);
    }
    return episode.ageSeconds;
  }
  if (typeof episode.ageTicks === 'number') {
    if (!Number.isFinite(episode.ageTicks) || episode.ageTicks < 0) {
      throw new ProfileValidationError('Episode ageTicks must be non-negative', PROFILE_REASONS.INVALID_AGE);
    }
    return episode.ageTicks / PROFILES_TICK_HZ;
  }
  const nowTick = options.nowTick ?? options.tick;
  if (nowTick !== undefined && nowTick !== null) {
    if (!isNonNegativeSafeInteger(nowTick)) {
      throw new ProfileValidationError('nowTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    const observedTick = episode.lastObservedTick ?? episode.tick ?? episode.observedAtTick;
    if (observedTick !== undefined && observedTick !== null) {
      if (!isNonNegativeSafeInteger(observedTick)) {
        throw new ProfileValidationError('Episode tick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
      }
      if (nowTick < observedTick) {
        throw new ProfileValidationError('Episode tick is after nowTick', PROFILE_REASONS.INVALID_AGE);
      }
      return (nowTick - observedTick) / PROFILES_TICK_HZ;
    }
  }
  throw new ProfileValidationError(
    'Episode requires ageSeconds, ageTicks or an observable tick with nowTick',
    PROFILE_REASONS.INVALID_AGE,
  );
}

function resolveEpisodeExposureTicks(episode) {
  const raw = episode.observedTicks ?? episode.exposureTicks;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ProfileValidationError('Episode exposure weight must be a positive finite number', PROFILE_REASONS.INVALID_EPISODE);
  }
  return raw;
}

function normalizeEpisodeList(episodes, options = {}) {
  if (!Array.isArray(episodes)) {
    throw new ProfileValidationError('episodes must be an array', PROFILE_REASONS.INVALID_EPISODE);
  }
  if (episodes.length > PROFILE_LIMITS.maxOpportunityMemoEntriesMax * 4) {
    throw new ProfileValidationError('Too many episode records', PROFILE_REASONS.INVALID_EPISODE);
  }
  const identities = new Set();
  const weights = [];
  const ages = [];
  let minAge = null;
  let maxAge = null;
  let totalWeight = 0;
  let anyAge = false;
  for (let index = 0; index < episodes.length; index += 1) {
    if (!(index in episodes)) {
      throw new ProfileValidationError('Sparse episodes list', PROFILE_REASONS.INVALID_EPISODE);
    }
    const episode = episodes[index];
    if (!isPlainObject(episode)) {
      throw new ProfileValidationError('Episode record must be a plain object', PROFILE_REASONS.INVALID_EPISODE);
    }
    const opportunityId = episode.opportunityId;
    if (!isBoundedId(opportunityId)) {
      throw new ProfileValidationError('Episode opportunityId must be a bounded non-empty string', PROFILE_REASONS.INVALID_EPISODE);
    }
    const occurrence = episode.occurrence ?? 0;
    if (!isNonNegativeSafeInteger(occurrence)) {
      throw new ProfileValidationError('Episode occurrence must be a non-negative safe integer', PROFILE_REASONS.INVALID_EPISODE);
    }
    identities.add(`${opportunityId}#${occurrence}`);
    if (options.requireExposure === true) weights.push(resolveEpisodeExposureTicks(episode));
    const hasAge = episode.ageSeconds !== undefined
      || episode.ageTicks !== undefined
      || episode.lastObservedTick !== undefined
      || episode.observedAtTick !== undefined;
    if (hasAge) {
      const age = resolveEpisodeAgeSeconds(episode, options);
      anyAge = true;
      ages.push(age);
      minAge = minAge === null ? age : Math.min(minAge, age);
      maxAge = maxAge === null ? age : Math.max(maxAge, age);
    } else if (options.requireAge === true) {
      throw new ProfileValidationError('Episode age is required', PROFILE_REASONS.INVALID_AGE);
    }
  }
  if (options.requireExposure === true) {
    for (const weight of weights) totalWeight += weight;
    if (!(totalWeight > 0)) {
      throw new ProfileValidationError('Total episode exposure must be positive', PROFILE_REASONS.INVALID_EPISODE);
    }
  }
  return {
    identities: Object.freeze([...identities].sort(compareCodeUnits)),
    weights: Object.freeze(weights),
    ages: Object.freeze(ages),
    totalWeight: roundTo(totalWeight, 6),
    anyAge,
    minAgeSeconds: anyAge ? minAge : null,
    maxAgeSeconds: anyAge ? maxAge : null,
  };
}

/**
 * Exposure-weighted mean recency over episode representatives. Ages come from
 * simulated `ageSeconds`, `ageTicks / 120`, or `nowTick - observedTick` (never
 * wall clock). Returns frozen details including `recency`, total exposure and
 * min/max ages.
 */
export function computeExposureRecency(episodes, options = {}) {
  if (!Array.isArray(episodes) || episodes.length === 0) {
    throw new ProfileValidationError('At least one episode is required for recency', PROFILE_REASONS.INVALID_EPISODE);
  }
  const normalized = normalizeEpisodeList(episodes, {
    ...options,
    requireExposure: true,
    requireAge: true,
  });
  let weighted = 0;
  for (let index = 0; index < normalized.weights.length; index += 1) {
    weighted += normalized.weights[index] * computeRecencyDecay(normalized.ages[index]);
  }
  return deepFreeze({
    recency: weighted / normalized.totalWeight,
    totalExposureTicks: normalized.totalWeight,
    episodeCount: episodes.length,
    distinctEpisodeCount: normalized.identities.length,
    minAgeSeconds: normalized.minAgeSeconds,
    maxAgeSeconds: normalized.maxAgeSeconds,
  });
}

/**
 * Compute the learning weight product: quality * E/(E+4) * recency *
 * contradictionFactor, capped at 0.6, and at 0.15 when fewer than two
 * effective episodes are available.
 */
export function computeLearningWeight(input = {}) {
  if (!isPlainObject(input)) {
    throw new ProfileValidationError('computeLearningWeight input must be a plain object', PROFILE_REASONS.INVALID_INPUT);
  }
  const qualityRaw = input.quality;
  if (typeof qualityRaw !== 'number' || !Number.isFinite(qualityRaw) || qualityRaw < 0 || qualityRaw > 1) {
    throw new ProfileValidationError('quality must be a finite number in [0, 1]', PROFILE_REASONS.INVALID_QUALITY);
  }
  const effective = input.effectiveEpisodeCount;
  if (typeof effective !== 'number' || !Number.isFinite(effective) || effective < 0) {
    throw new ProfileValidationError('effectiveEpisodeCount must be a finite number >= 0', PROFILE_REASONS.INVALID_EPISODE);
  }
  let recency;
  if (input.recency !== undefined && input.recency !== null) {
    if (typeof input.recency !== 'number' || !Number.isFinite(input.recency) || input.recency < 0 || input.recency > 1) {
      throw new ProfileValidationError('recency must be a finite number in [0, 1]', PROFILE_REASONS.INVALID_RECENCY);
    }
    recency = input.recency;
  } else if (Array.isArray(input.episodes)) {
    if (input.episodes.length === 0) {
      if (effective === 0) {
        recency = 0;
      } else {
        throw new ProfileValidationError('Recency episodes cannot be empty when evidence exists', PROFILE_REASONS.RECENCY_REQUIRED);
      }
    } else {
      recency = computeExposureRecency(input.episodes, input.options ?? input).recency;
    }
  } else if (effective === 0) {
    recency = 0;
  } else {
    throw new ProfileValidationError('recency or episodes are required', PROFILE_REASONS.RECENCY_REQUIRED);
  }
  const severity = input.contradictionSeverity
    ?? (typeof input.contradiction === 'string' ? input.contradiction : input.contradiction?.severity)
    ?? PROFILE_CONTRADICTION_SEVERITIES.NONE;
  if (typeof severity !== 'string' || !CONTRADICTION_SEVERITY_SET.has(severity)) {
    throw new ProfileValidationError('Unknown contradiction severity', PROFILE_REASONS.INVALID_CONTRADICTION);
  }
  const saturation = effective / (effective + PROFILE_BLEND_LIMITS.saturationEpisodes);
  const contradictionFactor = severity === PROFILE_CONTRADICTION_SEVERITIES.SEVERE
    ? PROFILE_BLEND_LIMITS.severeContradictionFactor
    : severity === PROFILE_CONTRADICTION_SEVERITIES.MODERATE
      ? PROFILE_BLEND_LIMITS.moderateContradictionFactor
      : 1;
  let learningWeight = qualityRaw * saturation * recency * contradictionFactor;
  let maxWeightApplied = false;
  let novelCapApplied = false;
  if (effective < PROFILE_BLEND_LIMITS.novelEvidenceEpisodesThreshold
    && learningWeight > PROFILE_BLEND_LIMITS.novelEvidenceWeightCap) {
    learningWeight = PROFILE_BLEND_LIMITS.novelEvidenceWeightCap;
    novelCapApplied = true;
  }
  if (learningWeight > PROFILE_BLEND_LIMITS.maxUpdateWeight) {
    learningWeight = PROFILE_BLEND_LIMITS.maxUpdateWeight;
    maxWeightApplied = true;
  }
  if (learningWeight < 0) learningWeight = 0;
  return deepFreeze({
    learningWeight,
    quality: qualityRaw,
    saturation,
    recency,
    contradictionFactor,
    contradictionSeverity: severity,
    effectiveEpisodeCount: effective,
    maxWeightApplied,
    novelCapApplied,
  });
}

function resolvePreviousUpdates(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ProfileValidationError('previousUpdates must be an array', PROFILE_REASONS.INVALID_HISTORY);
  }
  if (raw.length > PROFILE_LIMITS.maxHistoryEntries) {
    throw new ProfileValidationError('previousUpdates exceed the history limit', PROFILE_REASONS.HISTORY_LIMIT);
  }
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw) || !isPlainObject(raw[index])) {
      throw new ProfileValidationError('previousUpdates entries must be plain objects', PROFILE_REASONS.INVALID_HISTORY);
    }
    out.push(copyFrozen(raw[index]));
  }
  return out;
}

/**
 * Blend one per-key candidate onto the current value using the documented
 * bounded update formula and return frozen full provenance plus concatenated
 * caller-supplied update history. Evidence-insufficient, unobserved, interval-
 * only and severe-contradiction outcomes hold the old value and resolve to the
 * closed non-applied states without inventing a value.
 */
export function blendProfileUpdate(input) {
  if (!isPlainObject(input)) {
    throw new ProfileValidationError('blendProfileUpdate input must be a plain object', PROFILE_REASONS.INVALID_INPUT);
  }
  const key = input.key;
  if (typeof key !== 'string' || !getParameter(key)) {
    throw new ProfileValidationError('Unknown parameter key', PROFILE_REASONS.KEY_UNKNOWN);
  }
  const definition = getParameter(key);
  if (definition.stage !== 'M') {
    throw new ProfileValidationError('Parameter key is not an initial learning target', PROFILE_REASONS.KEY_EXTENSION_STAGE);
  }
  const claim = input.candidate && isPlainObject(input.candidate) ? input.candidate : null;
  const unit = input.unit ?? claim?.unit ?? definition.unit;
  if (unit !== definition.unit) {
    throw new ProfileValidationError('Candidate unit does not match the catalog unit', PROFILE_REASONS.UNIT_MISMATCH);
  }
  const oldValue = input.oldValue;
  if (typeof oldValue !== 'number' || !Number.isFinite(oldValue)) {
    throw new ProfileValidationError('oldValue must be a finite number', PROFILE_REASONS.INVALID_OLD_VALUE);
  }
  if (oldValue < definition.min || oldValue > definition.max) {
    throw new ProfileValidationError('oldValue is outside the catalog range', PROFILE_REASONS.VALUE_OUT_OF_RANGE);
  }
  const statusRaw = input.status ?? claim?.status ?? null;
  if (statusRaw !== null && typeof statusRaw !== 'string') {
    throw new ProfileValidationError('status must be a string or null', PROFILE_REASONS.INVALID_INPUT);
  }
  const confidenceRaw = input.confidenceState
    ?? input.confidence
    ?? claim?.confidenceState
    ?? claim?.confidence
    ?? null;
  if (confidenceRaw !== null && typeof confidenceRaw !== 'string') {
    throw new ProfileValidationError('confidence state must be a string or null', PROFILE_REASONS.INVALID_INPUT);
  }
  if (confidenceRaw !== null && !CONFIDENCE_STATE_SET.has(confidenceRaw)) {
    throw new ProfileValidationError('Unknown confidence state', PROFILE_REASONS.INVALID_INPUT);
  }
  const estimateRaw = input.estimate !== undefined
    ? input.estimate
    : input.value !== undefined
      ? input.value
      : claim?.value !== undefined
        ? claim.value
        : null;
  let estimate = null;
  if (estimateRaw !== null && estimateRaw !== undefined) {
    if (typeof estimateRaw !== 'number' || !Number.isFinite(estimateRaw)) {
      throw new ProfileValidationError('Candidate estimate must be a finite number or null', PROFILE_REASONS.VALUE_NOT_FINITE);
    }
    estimate = estimateRaw;
  }
  const interval = resolveBlendInterval(input, claim);
  const contradictionSeverity = resolveBlendContradictionSeverity(input, claim);
  const evidenceSource = input.evidence && isPlainObject(input.evidence) ? input.evidence : null;
  const candidateEvidence = claim?.evidence && isPlainObject(claim.evidence) ? claim.evidence : null;
  const rawEffective = input.effectiveEpisodeCount
    ?? evidenceSource?.effectiveEpisodeCount
    ?? candidateEvidence?.effectiveEpisodeCount;
  let effectiveEpisodeCount;
  if (rawEffective === undefined || rawEffective === null) {
    if (evidenceSource === null && claim === null && estimate === null && interval === null) {
      effectiveEpisodeCount = 0;
    } else {
      throw new ProfileValidationError('effectiveEpisodeCount is required for evidence-bearing updates', PROFILE_REASONS.INVALID_EPISODE);
    }
  } else {
    if (typeof rawEffective !== 'number' || !Number.isFinite(rawEffective) || rawEffective < 0) {
      throw new ProfileValidationError('effectiveEpisodeCount must be a finite number >= 0', PROFILE_REASONS.INVALID_EPISODE);
    }
    effectiveEpisodeCount = rawEffective;
  }
  const episodesRaw = input.episodes ?? evidenceSource?.episodes ?? null;
  let episodeInfo = null;
  if (episodesRaw !== null && episodesRaw !== undefined) {
    if (!Array.isArray(episodesRaw)) {
      throw new ProfileValidationError('episodes must be an array', PROFILE_REASONS.INVALID_EPISODE);
    }
    episodeInfo = normalizeEpisodeList(episodesRaw, {
      nowTick: input.nowTick ?? input.tick ?? evidenceSource?.nowTick,
      requireExposure: false,
      requireAge: false,
    });
  }
  const rawDistinct = input.distinctEpisodeCount
    ?? input.distinctEpisodes
    ?? evidenceSource?.distinctEpisodes
    ?? evidenceSource?.distinctEpisodeCount
    ?? candidateEvidence?.distinctEpisodes
    ?? candidateEvidence?.distinctEpisodeCount;
  let distinctEpisodeCount;
  if (rawDistinct === undefined || rawDistinct === null) {
    if (episodeInfo !== null) distinctEpisodeCount = episodeInfo.identities.length;
    else if (effectiveEpisodeCount === 0) distinctEpisodeCount = 0;
    else throw new ProfileValidationError('distinctEpisodeCount is required when evidence exists', PROFILE_REASONS.INVALID_EPISODE);
  } else {
    if (!isNonNegativeSafeInteger(rawDistinct)) {
      throw new ProfileValidationError('distinctEpisodeCount must be a non-negative integer', PROFILE_REASONS.INVALID_EPISODE);
    }
    distinctEpisodeCount = rawDistinct;
  }
  let recency;
  if (input.recency !== undefined && input.recency !== null) {
    if (typeof input.recency !== 'number' || !Number.isFinite(input.recency) || input.recency < 0 || input.recency > 1) {
      throw new ProfileValidationError('recency must be a finite number in [0, 1]', PROFILE_REASONS.INVALID_RECENCY);
    }
    recency = input.recency;
  } else if (Array.isArray(episodesRaw) && episodesRaw.length > 0) {
    recency = computeExposureRecency(episodesRaw, {
      nowTick: input.nowTick ?? input.tick ?? evidenceSource?.nowTick,
    }).recency;
  } else if (effectiveEpisodeCount === 0) {
    recency = 0;
  } else {
    throw new ProfileValidationError('recency or episodes are required when evidence exists', PROFILE_REASONS.RECENCY_REQUIRED);
  }
  let qualityRaw = input.quality ?? claim?.quality ?? 0;
  if (qualityRaw === null || qualityRaw === undefined) qualityRaw = 0;
  if (typeof qualityRaw !== 'number' || !Number.isFinite(qualityRaw) || qualityRaw < 0 || qualityRaw > 1) {
    throw new ProfileValidationError('quality must be a finite number in [0, 1]', PROFILE_REASONS.INVALID_QUALITY);
  }
  const evidenceStateRaw = input.evidenceState
    ?? evidenceSource?.state
    ?? evidenceSource?.ledgerState
    ?? candidateEvidence?.ledgerState
    ?? candidateEvidence?.state
    ?? confidenceRaw
    ?? 'UNOBSERVED';
  if (typeof evidenceStateRaw !== 'string' || evidenceStateRaw.length === 0 || evidenceStateRaw.length > 64) {
    throw new ProfileValidationError('evidenceState must be a bounded non-empty string', PROFILE_REASONS.INVALID_INPUT);
  }
  const unobserved = statusRaw === 'UNOBSERVED'
    || confidenceRaw === PROFILE_CONFIDENCE_STATES.UNOBSERVED
    || evidenceStateRaw === 'UNOBSERVED'
    || evidenceStateRaw === 'NO_EVIDENCE'
    || (effectiveEpisodeCount === 0 && estimate === null && interval === null);
  const severe = contradictionSeverity === PROFILE_CONTRADICTION_SEVERITIES.SEVERE;
  const weakState = statusRaw === 'UNIDENTIFIED'
    || statusRaw === 'INSUFFICIENT_EVIDENCE'
    || statusRaw === 'REFUSED'
    || confidenceRaw === PROFILE_CONFIDENCE_STATES.WEAK
    || evidenceStateRaw === 'INSUFFICIENT'
    || evidenceStateRaw === 'EXCLUDED'
    || qualityRaw === 0;
  let resolution;
  if (unobserved) resolution = PROFILE_BLEND_STATES.HELD_UNOBSERVED;
  else if (severe) resolution = PROFILE_BLEND_STATES.HELD_CONTRADICTION;
  else if (weakState) resolution = PROFILE_BLEND_STATES.HELD_WEAK;
  else if (estimate === null) {
    if (interval !== null && (confidenceRaw === PROFILE_CONFIDENCE_STATES.OBSERVED
      || confidenceRaw === PROFILE_CONFIDENCE_STATES.ZERO
      || qualityRaw > 0)) {
      resolution = PROFILE_BLEND_STATES.HELD_INTERVAL_ONLY;
    } else {
      resolution = PROFILE_BLEND_STATES.HELD_WEAK;
    }
  } else if (contradictionSeverity === PROFILE_CONTRADICTION_SEVERITIES.MODERATE) {
    resolution = PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL;
  } else {
    resolution = PROFILE_BLEND_STATES.APPLIED;
  }
  if (!BLEND_STATE_SET.has(resolution)) {
    throw new ProfileValidationError('Unknown blend resolution', PROFILE_REASONS.INVALID_INPUT);
  }
  const held = resolution === PROFILE_BLEND_STATES.HELD_UNOBSERVED
    || resolution === PROFILE_BLEND_STATES.HELD_WEAK
    || resolution === PROFILE_BLEND_STATES.HELD_CONTRADICTION
    || resolution === PROFILE_BLEND_STATES.HELD_INTERVAL_ONLY;
  const effectiveQuality = (resolution === PROFILE_BLEND_STATES.HELD_UNOBSERVED
    || resolution === PROFILE_BLEND_STATES.HELD_WEAK
    || resolution === PROFILE_BLEND_STATES.HELD_CONTRADICTION)
    ? 0
    : qualityRaw;
  const contradictionFactor = contradictionSeverity === PROFILE_CONTRADICTION_SEVERITIES.SEVERE
    ? PROFILE_BLEND_LIMITS.severeContradictionFactor
    : contradictionSeverity === PROFILE_CONTRADICTION_SEVERITIES.MODERATE
      ? PROFILE_BLEND_LIMITS.moderateContradictionFactor
      : 1;
  const saturation = effectiveEpisodeCount / (effectiveEpisodeCount + PROFILE_BLEND_LIMITS.saturationEpisodes);
  let weightInfo;
  if (held) {
    weightInfo = Object.freeze({
      learningWeight: 0,
      quality: effectiveQuality,
      saturation,
      recency,
      contradictionFactor,
      contradictionSeverity,
      effectiveEpisodeCount,
      maxWeightApplied: false,
      novelCapApplied: false,
    });
  } else {
    weightInfo = computeLearningWeight({
      quality: effectiveQuality,
      effectiveEpisodeCount,
      recency,
      contradictionSeverity,
    });
  }
  let newValue = oldValue;
  let clampedToBounds = false;
  if (!held && estimate !== null && resolution !== PROFILE_BLEND_STATES.HELD_INTERVAL_ONLY) {
    const rawNew = oldValue + weightInfo.learningWeight * (estimate - oldValue);
    const rounded = roundTo(rawNew, 4);
    const clamped = Math.min(definition.max, Math.max(definition.min, rounded));
    clampedToBounds = clamped !== rounded;
    newValue = Object.is(clamped, -0) ? 0 : clamped;
  }
  const changed = !Object.is(newValue, oldValue);
  const previousUpdates = resolvePreviousUpdates(input.previousUpdates);
  const sequence = input.sequence === undefined || input.sequence === null
    ? previousUpdates.length + 1
    : input.sequence;
  if (!isNonNegativeSafeInteger(sequence) || sequence < 1) {
    throw new ProfileValidationError('sequence must be a positive safe integer', PROFILE_REASONS.INVALID_SEQUENCE);
  }
  let episodeIds;
  if (episodeInfo !== null) {
    episodeIds = episodeInfo.identities;
  } else if (input.episodeIds !== undefined && input.episodeIds !== null) {
    if (!Array.isArray(input.episodeIds) || input.episodeIds.some((id) => typeof id !== 'string')) {
      throw new ProfileValidationError('episodeIds must be strings', PROFILE_REASONS.INVALID_EPISODE);
    }
    episodeIds = Object.freeze([...input.episodeIds]);
  } else {
    episodeIds = Object.freeze([]);
  }
  const minAgeSeconds = episodeInfo !== null ? episodeInfo.minAgeSeconds : input.minAgeSeconds ?? null;
  const maxAgeSeconds = episodeInfo !== null ? episodeInfo.maxAgeSeconds : input.maxAgeSeconds ?? null;
  const update = deepFreeze({
    key,
    unit: definition.unit,
    sequence,
    oldValue,
    estimate,
    newValue,
    learningWeight: weightInfo.learningWeight,
    quality: weightInfo.quality,
    saturation: weightInfo.saturation,
    recency: weightInfo.recency,
    contradictionFactor: weightInfo.contradictionFactor,
    effectiveEpisodeCount,
    distinctEpisodeCount,
    evidenceState: evidenceStateRaw,
    confidenceState: confidenceRaw,
    contradictionSeverity,
    contradictionInterval: interval,
    resolution,
    changed,
    clampedToBounds,
    episodeIds,
    minAgeSeconds,
    maxAgeSeconds,
    behaviour: 'NOT_EVALUATED',
  });
  const history = deepFreeze([...previousUpdates, update]);
  return deepFreeze({
    ...update,
    history,
  });
}

/* -------------------------------------------------------------------------- */
/* Atomic numeric and compatibility gate for profile deltas                   */
/* -------------------------------------------------------------------------- */

const DELTA_FIELDS = new Set([
  'baseVersionId',
  'parentVersionId',
  'profileId',
  'profileVersionId',
  'requestedVersionId',
  'versionId',
  'schemaVersion',
  'catalogVersion',
  'engineVersion',
  'units',
  'validator',
  'validatorContract',
  'validatorVersion',
  'segmentId',
  'interventionId',
  'reason',
  'origin',
  'provenance',
  'sourceCategory',
  'operation',
  'changes',
  'createdAt',
  'createdTick',
]);
const DELTA_PROVENANCE_FIELDS = new Set(['origin', 'reason', 'operation', 'sourceCategory']);
const CHANGE_FIELDS = new Set([
  'key',
  'unit',
  'oldValue',
  'previousValue',
  'fromValue',
  'newValue',
  'value',
  'origin',
  'provenance',
  'reason',
  'evidence',
  'segmentId',
  'interventionId',
]);
const CHANGE_PROVENANCE_FIELDS = new Set(['origin', 'reason', 'evidence', 'segmentId', 'interventionId']);

function resolveValidatorDescriptor(delta) {
  if (delta.validator !== undefined && delta.validator !== null) {
    if (!isPlainObject(delta.validator)) {
      return { ok: false, reason: PROFILE_REASONS.VALIDATOR_CONTRACT_MISSING };
    }
    const contract = delta.validator.contract ?? delta.validator.name ?? delta.validator.id;
    const version = delta.validator.version;
    if (!isBoundedId(contract, PROFILE_LIMITS.reasonCodeUnits)) {
      return { ok: false, reason: PROFILE_REASONS.VALIDATOR_CONTRACT_MISSING };
    }
    if (!((typeof version === 'string' && isBoundedId(version, PROFILE_LIMITS.reasonCodeUnits))
      || (typeof version === 'number' && Number.isFinite(version) && version >= 0))) {
      return { ok: false, reason: PROFILE_REASONS.VALIDATOR_VERSION_MISSING };
    }
    return { ok: true, validator: Object.freeze({ contract, version }) };
  }
  const contract = delta.validatorContract;
  const version = delta.validatorVersion;
  if (!isBoundedId(contract, PROFILE_LIMITS.reasonCodeUnits)) {
    return { ok: false, reason: PROFILE_REASONS.VALIDATOR_CONTRACT_MISSING };
  }
  if (!((typeof version === 'string' && isBoundedId(version, PROFILE_LIMITS.reasonCodeUnits))
    || (typeof version === 'number' && Number.isFinite(version) && version >= 0))) {
    return { ok: false, reason: PROFILE_REASONS.VALIDATOR_VERSION_MISSING };
  }
  return { ok: true, validator: Object.freeze({ contract, version }) };
}

function defaultOperationForOrigin(origin) {
  if (origin === PROFILE_VALUE_ORIGINS.MANUAL_TUNING) return 'MANUAL_TUNING';
  if (origin === PROFILE_VALUE_ORIGINS.IMPORTED) return 'IMPORT';
  if (origin === PROFILE_VALUE_ORIGINS.BASE) return 'BASE';
  return 'LEARNED';
}

/**
 * Atomically validate a profile delta against the 24-key V1 catalog and the
 * compatibility contract. Any value or compatibility failure rejects the whole
 * delta with `delta: null`, zero accepted keys and all closed reasons; there is
 * no partial delta and no hidden rounding, clamping or normalization of values.
 * Metadata (unit, stage, range) comes from the catalog. `behaviour` is always
 * `NOT_EVALUATED` (traffic/safety/economics are outside this numeric gate).
 */
export function validateProfileDelta(delta, context = {}) {
  const ctx = context === null || typeof context !== 'object' || Array.isArray(context) ? {} : context;
  const inspected = inspectPlainRecord(delta);
  if (!inspected.ok) {
    return rejectedDelta(PROFILE_REASONS.INVALID_DELTA, {
      errors: Object.freeze([Object.freeze({ index: -1, field: inspected.field ?? 'delta', reason: inspected.reason })]),
    }, Object.freeze([inspected.reason]));
  }
  const fields = inspected.fields;
  const compatibilityErrors = [];
  const compatibilityReasons = new Set();
  const addCompatibilityError = (reason, extras = {}) => {
    compatibilityErrors.push(Object.freeze({ reason, ...extras }));
    compatibilityReasons.add(reason);
  };
  for (const name of inspected.names) {
    if (!DELTA_FIELDS.has(name)) {
      addCompatibilityError(PROFILE_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }

  // Schema, catalog and units are validated before interpreting any value.
  const schemaVersion = fields.get('schemaVersion') ?? ctx.expectedSchemaVersion ?? ctx.parent?.schemaVersion ?? PROFILES_SCHEMA_VERSION;
  if (schemaVersion !== PROFILES_SCHEMA_VERSION) {
    addCompatibilityError(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED, { field: 'schemaVersion' });
  }
  const catalogVersion = fields.get('catalogVersion') ?? ctx.expectedCatalogVersion ?? ctx.parent?.catalogVersion ?? PROFILES_CATALOG_VERSION;
  if (catalogVersion !== PROFILES_CATALOG_VERSION) {
    addCompatibilityError(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED, { field: 'catalogVersion' });
  }
  const units = fields.get('units') ?? ctx.expectedUnits ?? ctx.parent?.units ?? PROFILES_UNITS;
  if (units !== PROFILES_UNITS) {
    addCompatibilityError(PROFILE_REASONS.UNITS_UNSUPPORTED, { field: 'units' });
  }
  if (compatibilityErrors.length > 0) {
    const nested = [...compatibilityReasons];
    return rejectedDelta(PROFILE_REASONS.INVALID_DELTA, {
      nestedReasons: Object.freeze(nested),
      errors: Object.freeze(compatibilityErrors),
    }, nested);
  }

  const parentFields = ctx.parent && isPlainObject(ctx.parent) ? ctx.parent : null;
  const baseVersionId = fields.get('baseVersionId');
  if (!isBoundedId(baseVersionId)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_VERSION_ID, { field: 'baseVersionId' });
  } else {
    const aliasParent = fields.get('parentVersionId');
    if (aliasParent !== undefined && aliasParent !== null) {
      if (!isBoundedId(aliasParent)) {
        addCompatibilityError(PROFILE_REASONS.INVALID_VERSION_ID, { field: 'parentVersionId' });
      } else if (aliasParent !== baseVersionId) {
        addCompatibilityError(PROFILE_REASONS.BASE_VERSION_MISMATCH, { field: 'parentVersionId' });
      }
    }
  }
  const expectedBase = ctx.expectedBaseVersionId ?? ctx.baseVersionId ?? parentFields?.versionId;
  if (expectedBase !== undefined && expectedBase !== null && baseVersionId !== expectedBase) {
    addCompatibilityError(PROFILE_REASONS.BASE_VERSION_MISMATCH, { field: 'baseVersionId' });
  }
  const rawProfileId = fields.get('profileId');
  if (rawProfileId !== undefined && rawProfileId !== null && !isBoundedId(rawProfileId)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_PROFILE_ID, { field: 'profileId' });
  }
  const profileId = rawProfileId ?? ctx.profileId ?? parentFields?.profileId;
  if (!isBoundedId(profileId)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_PROFILE_ID, { field: 'profileId' });
  }
  const expectedProfileId = ctx.expectedProfileId ?? ctx.profileId ?? parentFields?.profileId;
  if (expectedProfileId !== undefined && expectedProfileId !== null && profileId !== expectedProfileId) {
    addCompatibilityError(PROFILE_REASONS.PROFILE_MISMATCH, { field: 'profileId' });
  }
  const deltaEngine = fields.get('engineVersion');
  if (deltaEngine !== undefined && deltaEngine !== null && !isBoundedId(deltaEngine)) {
    addCompatibilityError(PROFILE_REASONS.ENGINE_MISMATCH, { field: 'engineVersion' });
  }
  const engineVersion = deltaEngine ?? ctx.expectedEngineVersion ?? ctx.engineVersion ?? parentFields?.engineVersion;
  if (!isBoundedId(engineVersion)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_FIELD, { field: 'engineVersion' });
  }
  const expectedEngine = ctx.expectedEngineVersion ?? ctx.engineVersion ?? parentFields?.engineVersion;
  if (expectedEngine !== undefined && expectedEngine !== null && engineVersion !== expectedEngine) {
    addCompatibilityError(PROFILE_REASONS.ENGINE_MISMATCH, { field: 'engineVersion' });
  }
  const resolvedVersionId = fields.get('profileVersionId')
    ?? fields.get('requestedVersionId')
    ?? fields.get('versionId')
    ?? ctx.profileVersionId
    ?? ctx.requestedVersionId
    ?? ctx.versionId;
  if (!isBoundedId(resolvedVersionId)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_VERSION_ID, { field: 'profileVersionId' });
  } else if (resolvedVersionId === baseVersionId) {
    addCompatibilityError(PROFILE_REASONS.SELF_PARENT, { field: 'profileVersionId' });
  }
  const validatorResult = resolveValidatorDescriptor(Object.fromEntries(inspected.fields));
  if (!validatorResult.ok) {
    addCompatibilityError(validatorResult.reason, { field: 'validator' });
  }
  const provenanceInspected = fields.has('provenance') && fields.get('provenance') !== undefined
    ? inspectPlainRecord(fields.get('provenance'))
    : { ok: true, names: [], fields: new Map() };
  if (!provenanceInspected.ok) {
    addCompatibilityError(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'provenance' });
  } else {
    for (const name of provenanceInspected.names) {
      if (!DELTA_PROVENANCE_FIELDS.has(name)) {
        addCompatibilityError(PROFILE_REASONS.UNKNOWN_FIELD, { field: `provenance.${name}` });
      }
    }
  }
  const provenanceFields = provenanceInspected.ok ? provenanceInspected.fields : new Map();
  const origin = fields.get('origin') ?? provenanceFields.get('origin');
  if (origin === undefined || origin === null) {
    addCompatibilityError(PROFILE_REASONS.PROVENANCE_MISSING, { field: 'origin' });
  } else if (typeof origin !== 'string' || !DERIVED_ORIGIN_SET.has(origin)) {
    addCompatibilityError(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'origin' });
  }
  const sourceCategoryRaw = fields.get('sourceCategory') ?? provenanceFields.get('sourceCategory');
  if (sourceCategoryRaw !== undefined && sourceCategoryRaw !== null
    && (typeof sourceCategoryRaw !== 'string' || !SOURCE_CATEGORY_SET.has(sourceCategoryRaw))) {
    addCompatibilityError(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'sourceCategory' });
  }
  const operationRaw = fields.get('operation') ?? provenanceFields.get('operation');
  if (operationRaw !== undefined && operationRaw !== null
    && !isBoundedId(operationRaw, PROFILE_LIMITS.reasonCodeUnits)) {
    addCompatibilityError(PROFILE_REASONS.INVALID_FIELD, { field: 'operation' });
  }
  if (compatibilityErrors.length > 0) {
    const nested = [...compatibilityReasons];
    return rejectedDelta(PROFILE_REASONS.INVALID_DELTA, {
      nestedReasons: Object.freeze(nested),
      errors: Object.freeze(compatibilityErrors),
    }, nested);
  }

  const errors = [];
  const reasonSet = new Set();
  const addError = (reason, extras = {}) => {
    errors.push(Object.freeze({ reason, ...extras }));
    reasonSet.add(reason);
  };
  const segmentIdRaw = fields.get('segmentId');
  let segmentId = null;
  if (segmentIdRaw !== undefined && segmentIdRaw !== null) {
    if (!isBoundedId(segmentIdRaw)) addError(PROFILE_REASONS.INVALID_IDENTITY, { field: 'segmentId' });
    else segmentId = segmentIdRaw;
  }
  const interventionIdRaw = fields.get('interventionId');
  let interventionId = null;
  if (interventionIdRaw !== undefined && interventionIdRaw !== null) {
    if (!isBoundedId(interventionIdRaw)) addError(PROFILE_REASONS.INVALID_IDENTITY, { field: 'interventionId' });
    else interventionId = interventionIdRaw;
  }
  if (segmentId === null && interventionId === null) {
    addError(PROFILE_REASONS.JUSTIFICATION_REQUIRED, { field: 'segmentId' });
  }
  const reasonRaw = fields.get('reason');
  if (!isBoundedId(reasonRaw, PROFILE_LIMITS.reasonCodeUnits)) {
    addError(PROFILE_REASONS.REASON_MISSING, { field: 'reason' });
  }
  const reason = isBoundedId(reasonRaw, PROFILE_LIMITS.reasonCodeUnits) ? reasonRaw : null;
  const changesRaw = fields.get('changes');
  if (!Array.isArray(changesRaw)) {
    addError(PROFILE_REASONS.DELTA_EMPTY, { field: 'changes' });
    const nested = [...reasonSet];
    return rejectedDelta(PROFILE_REASONS.INVALID_DELTA, {
      nestedReasons: Object.freeze(nested),
      errors: Object.freeze(errors),
    }, nested);
  }
  if (changesRaw.length === 0) addError(PROFILE_REASONS.DELTA_EMPTY, { field: 'changes' });
  if (changesRaw.length > V1_PARAMETER_KEYS.length) addError(PROFILE_REASONS.DELTA_LIMIT, { field: 'changes' });

  const parentHasKey = (key) => parentFields !== null
    && isPlainObject(parentFields.parameters)
    && Object.prototype.hasOwnProperty.call(parentFields.parameters, key);
  const parentValueFor = (key) => (parentHasKey(key) ? parentFields.parameters[key] : undefined);

  const seenKeys = new Set();
  const normalizedChanges = [];
  for (let index = 0; index < changesRaw.length; index += 1) {
    if (!(index in changesRaw)) {
      addError(PROFILE_REASONS.INVALID_DELTA, { index, field: 'changes' });
      continue;
    }
    const rawChange = changesRaw[index];
    const changeInspected = inspectPlainRecord(rawChange);
    if (!changeInspected.ok) {
      addError(changeInspected.reason, { index });
      continue;
    }
    const changeFields = changeInspected.fields;
    for (const name of changeInspected.names) {
      if (!CHANGE_FIELDS.has(name)) addError(PROFILE_REASONS.UNKNOWN_FIELD, { index, field: `changes.${name}` });
    }
    const errorsBefore = errors.length;
    const key = changeFields.get('key');
    let definition = null;
    if (typeof key !== 'string' || !getParameter(key)) {
      addError(PROFILE_REASONS.KEY_UNKNOWN, { index, key: typeof key === 'string' ? key : null });
    } else {
      definition = getParameter(key);
      if (definition.stage !== 'M') {
        addError(PROFILE_REASONS.KEY_EXTENSION_STAGE, { index, key });
        definition = null;
      } else if (seenKeys.has(key)) {
        addError(PROFILE_REASONS.DUPLICATE_KEY, { index, key });
      } else {
        seenKeys.add(key);
        if (parentFields !== null && isPlainObject(parentFields.parameters) && !parentHasKey(key)) {
          addError(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE, { index, key });
        }
      }
    }
    const unit = changeFields.get('unit');
    const oldRaw = changeFields.has('oldValue')
      ? changeFields.get('oldValue')
      : changeFields.has('previousValue')
        ? changeFields.get('previousValue')
        : changeFields.has('fromValue')
          ? changeFields.get('fromValue')
          : undefined;
    const hasOld = changeFields.has('oldValue')
      || changeFields.has('previousValue')
      || changeFields.has('fromValue');
    const newRaw = changeFields.has('newValue') ? changeFields.get('newValue') : changeFields.get('value');
    const hasNew = changeFields.has('newValue') || changeFields.has('value');
    const changeProvenance = changeFields.get('provenance');
    let changeProvenanceFields = new Map();
    if (changeProvenance !== undefined && changeProvenance !== null) {
      const cpInspected = inspectPlainRecord(changeProvenance);
      if (!cpInspected.ok) {
        addError(PROFILE_REASONS.PROVENANCE_INVALID, { index, key: typeof key === 'string' ? key : null, field: 'provenance' });
      } else {
        for (const name of cpInspected.names) {
          if (!CHANGE_PROVENANCE_FIELDS.has(name)) {
            addError(PROFILE_REASONS.UNKNOWN_FIELD, { index, key: typeof key === 'string' ? key : null, field: `provenance.${name}` });
          }
        }
        changeProvenanceFields = cpInspected.fields;
      }
    }
    if (definition === null) continue;
    if (unit !== definition.unit) addError(PROFILE_REASONS.UNIT_MISMATCH, { index, key });
    let oldValue;
    if (!hasOld) {
      if (parentFields !== null && parentHasKey(key)) oldValue = parentValueFor(key);
      else if (parentFields === null) addError(PROFILE_REASONS.OLD_VALUE_MISSING, { index, key });
    } else if (typeof oldRaw !== 'number' || !Number.isFinite(oldRaw)) {
      addError(PROFILE_REASONS.VALUE_NOT_FINITE, { index, key, field: 'oldValue' });
    } else {
      oldValue = oldRaw;
      if (parentFields !== null && parentHasKey(key) && !Object.is(oldRaw, parentValueFor(key))) {
        addError(PROFILE_REASONS.OLD_VALUE_MISMATCH, { index, key });
      }
    }
    let newValue;
    if (!hasNew || typeof newRaw !== 'number' || !Number.isFinite(newRaw)) {
      addError(PROFILE_REASONS.VALUE_NOT_FINITE, { index, key, field: 'newValue' });
    } else {
      newValue = newRaw;
      if (newValue < definition.min || newValue > definition.max) {
        addError(PROFILE_REASONS.VALUE_OUT_OF_RANGE, { index, key });
      }
    }
    const changeOrigin = changeFields.get('origin') ?? changeProvenanceFields.get('origin') ?? origin;
    if (typeof changeOrigin !== 'string' || !DERIVED_ORIGIN_SET.has(changeOrigin)) {
      addError(PROFILE_REASONS.PROVENANCE_INVALID, { index, key, field: 'origin' });
    }
    const changeReasonRaw = changeFields.get('reason') ?? changeProvenanceFields.get('reason') ?? reason;
    if (!isBoundedId(changeReasonRaw, PROFILE_LIMITS.reasonCodeUnits)) {
      addError(PROFILE_REASONS.REASON_MISSING, { index, key, field: 'reason' });
    }
    let changeSegmentId = segmentId;
    const changeSegmentRaw = changeFields.get('segmentId') ?? changeProvenanceFields.get('segmentId');
    if (changeSegmentRaw !== undefined && changeSegmentRaw !== null) {
      if (!isBoundedId(changeSegmentRaw)) addError(PROFILE_REASONS.INVALID_IDENTITY, { index, key, field: 'segmentId' });
      else changeSegmentId = changeSegmentRaw;
    }
    let changeInterventionId = interventionId;
    const changeInterventionRaw = changeFields.get('interventionId') ?? changeProvenanceFields.get('interventionId');
    if (changeInterventionRaw !== undefined && changeInterventionRaw !== null) {
      if (!isBoundedId(changeInterventionRaw)) addError(PROFILE_REASONS.INVALID_IDENTITY, { index, key, field: 'interventionId' });
      else changeInterventionId = changeInterventionRaw;
    }
    const evidenceRaw = changeFields.has('evidence') && changeFields.get('evidence') !== undefined
      ? changeFields.get('evidence')
      : changeProvenanceFields.get('evidence');
    const hasEvidence = evidenceRaw !== undefined && evidenceRaw !== null;
    let evidence = null;
    if (hasEvidence) {
      const evidenceClone = cloneFreezableValue(evidenceRaw, {
        maxDepth: PROFILE_LIMITS.maxEvidenceDepth,
        maxEntries: PROFILE_LIMITS.maxEvidenceEntries,
        maxString: PROFILE_LIMITS.maxEvidenceStringCodeUnits,
        reason: PROFILE_REASONS.EVIDENCE_INVALID,
      });
      if (!evidenceClone.ok) {
        addError(PROFILE_REASONS.EVIDENCE_INVALID, { index, key, field: evidenceClone.field ?? 'evidence' });
      } else if (!isPlainObject(evidenceClone.value)) {
        addError(PROFILE_REASONS.EVIDENCE_INVALID, { index, key, field: 'evidence' });
      } else {
        evidence = evidenceClone.value;
      }
    }
    if (changeOrigin === PROFILE_VALUE_ORIGINS.LEARNED && evidence === null) {
      addError(PROFILE_REASONS.LEARNED_EVIDENCE_REQUIRED, { index, key });
    }
    if (changeOrigin === PROFILE_VALUE_ORIGINS.MANUAL_TUNING && hasEvidence) {
      addError(PROFILE_REASONS.MANUAL_TUNING_EVIDENCE_FORBIDDEN, { index, key });
    }
    if (typeof oldValue === 'number' && typeof newValue === 'number' && Object.is(oldValue, newValue)) {
      addError(PROFILE_REASONS.CHANGE_UNCHANGED, { index, key });
    }
    if (errors.length === errorsBefore) {
      normalizedChanges.push({
        key,
        unit: definition.unit,
        oldValue,
        newValue,
        origin: changeOrigin,
        reason: changeReasonRaw,
        segmentId: changeSegmentId,
        interventionId: changeInterventionId,
        evidence,
      });
    }
  }
  if (errors.length > 0) {
    const nested = [...new Set(errors.map((entry) => entry.reason))];
    return rejectedDelta(PROFILE_REASONS.INVALID_DELTA, {
      nestedReasons: Object.freeze(nested),
      errors: Object.freeze(errors),
    }, nested);
  }
  normalizedChanges.sort((left, right) => {
    const leftIndex = V1_KEY_ORDER.get(left.key) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = V1_KEY_ORDER.get(right.key) ?? Number.MAX_SAFE_INTEGER;
    return leftIndex - rightIndex;
  });
  const validator = validatorResult.validator;
  const normalizedDelta = deepFreeze({
    baseVersionId,
    profileId,
    schemaVersion,
    catalogVersion,
    engineVersion,
    units,
    validator,
    segmentId,
    interventionId,
    reason,
    origin,
    operation: isBoundedId(operationRaw, PROFILE_LIMITS.reasonCodeUnits)
      ? operationRaw
      : defaultOperationForOrigin(origin),
    sourceCategory: sourceCategoryRaw ?? null,
    changes: normalizedChanges,
  });
  return deepFreeze({
    ok: true,
    status: PROFILE_REASONS.ACCEPTED,
    accepted: normalizedDelta,
    delta: normalizedDelta,
    acceptedKeys: Object.freeze(normalizedChanges.map((change) => change.key)),
    reasons: Object.freeze([]),
    errors: Object.freeze([]),
    behaviour: 'NOT_EVALUATED',
  });
}

/* -------------------------------------------------------------------------- */
/* Base/import parameter validation helpers                                   */
/* -------------------------------------------------------------------------- */

function validateBaseParameters(raw, options = {}) {
  const errors = [];
  const reasonSet = new Set();
  const add = (reason, extras = {}) => {
    errors.push(Object.freeze({ reason, ...extras }));
    reasonSet.add(reason);
  };
  if (raw === undefined || raw === null) {
    if (options.allowDefaults === true) {
      const parameters = {};
      for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
      return deepFreeze({
        ok: true,
        parameters: deepFreeze(parameters),
        keys: V1_PARAMETER_KEYS,
        usedDefaults: true,
        reasons: Object.freeze([]),
        errors: Object.freeze([]),
      });
    }
    add(PROFILE_REASONS.PARAMETERS_EMPTY, { field: 'parameters' });
  } else {
    let entries = null;
    if (Array.isArray(raw)) {
      entries = [];
      const seen = new Set();
      for (let index = 0; index < raw.length; index += 1) {
        if (!(index in raw)) {
          add(PROFILE_REASONS.INVALID_FIELD, { index });
          continue;
        }
        const item = raw[index];
        const inspected = inspectPlainRecord(item);
        if (!inspected.ok) {
          add(inspected.reason, { index });
          continue;
        }
        for (const name of inspected.names) {
          if (!['key', 'value', 'unit'].includes(name)) add(PROFILE_REASONS.UNKNOWN_FIELD, { index, field: name });
        }
        const key = inspected.fields.get('key');
        if (typeof key !== 'string') {
          add(PROFILE_REASONS.KEY_UNKNOWN, { index });
          continue;
        }
        if (seen.has(key)) {
          add(PROFILE_REASONS.DUPLICATE_KEY, { index, key });
          continue;
        }
        seen.add(key);
        entries.push({
          key,
          value: inspected.fields.get('value'),
          hasUnit: inspected.fields.has('unit'),
          unit: inspected.fields.get('unit'),
          index,
        });
      }
    } else {
      const inspected = inspectPlainRecord(raw);
      if (!inspected.ok) {
        add(inspected.reason, { field: 'parameters' });
      } else {
        entries = inspected.names.map((key) => ({
          key,
          value: inspected.fields.get(key),
          hasUnit: false,
          unit: undefined,
          index: -1,
        }));
      }
    }
    if (entries !== null) {
      if (entries.length === 0) add(PROFILE_REASONS.PARAMETERS_EMPTY, { field: 'parameters' });
      for (const entry of entries) {
        const definition = getParameter(entry.key);
        if (!definition) {
          add(PROFILE_REASONS.KEY_UNKNOWN, { key: entry.key, index: entry.index });
          continue;
        }
        if (definition.stage !== 'M') {
          add(PROFILE_REASONS.KEY_EXTENSION_STAGE, { key: entry.key, index: entry.index });
          continue;
        }
        if (entry.hasUnit && entry.unit !== definition.unit) {
          add(PROFILE_REASONS.UNIT_MISMATCH, { key: entry.key, index: entry.index });
        }
        if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
          add(PROFILE_REASONS.VALUE_NOT_FINITE, { key: entry.key, index: entry.index });
          continue;
        }
        if (entry.value < definition.min || entry.value > definition.max) {
          add(PROFILE_REASONS.VALUE_OUT_OF_RANGE, { key: entry.key, index: entry.index });
        }
      }
      if (errors.length === 0) {
        const valueByKey = new Map(entries.map((entry) => [entry.key, entry.value]));
        const parameters = {};
        const keys = [];
        for (const key of V1_PARAMETER_KEYS) {
          if (valueByKey.has(key)) {
            keys.push(key);
            parameters[key] = valueByKey.get(key);
          }
        }
        return deepFreeze({
          ok: true,
          parameters: deepFreeze(parameters),
          keys: Object.freeze(keys),
          usedDefaults: false,
          reasons: Object.freeze([]),
          errors: Object.freeze([]),
        });
      }
    }
  }
  return deepFreeze({
    ok: false,
    parameters: null,
    keys: null,
    usedDefaults: false,
    reasons: Object.freeze([...reasonSet]),
    errors: Object.freeze(errors),
  });
}

function validateIdArray(raw, field, maxItems) {
  if (raw === undefined || raw === null) return { ok: true, value: Object.freeze([]) };
  if (!Array.isArray(raw)) return { ok: false, reason: PROFILE_REASONS.INVALID_FIELD, field };
  if (raw.length > maxItems) return { ok: false, reason: PROFILE_REASONS.PROVENANCE_LIMIT, field };
  const seen = new Set();
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!(index in raw)) return { ok: false, reason: PROFILE_REASONS.INVALID_FIELD, field };
    const value = raw[index];
    if (!isBoundedId(value)) return { ok: false, reason: PROFILE_REASONS.INVALID_IDENTITY, field };
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return { ok: true, value: Object.freeze(out) };
}

function validateReasonField(raw, field = 'reason') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!isBoundedId(raw, PROFILE_LIMITS.reasonCodeUnits)) {
    return { ok: false, reason: PROFILE_REASONS.INVALID_FIELD, field };
  }
  return { ok: true, value: raw };
}

function validateCreatedAtField(raw, field = 'createdAt') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > PROFILE_LIMITS.reasonCodeUnits || CONTROL_CHARS.test(raw)) {
      return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA, field };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return { ok: true, value: raw };
  return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA, field };
}

function validateCreatedTickField(raw, field = 'createdTick') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!isNonNegativeSafeInteger(raw)) return { ok: false, reason: PROFILE_REASONS.INVALID_AUDIT_METADATA, field };
  return { ok: true, value: raw };
}

function defaultBaseEvidenceEntries(keys, origin, reason) {
  const evidenceByParameter = {};
  for (const key of keys) {
    const definition = getParameter(key);
    evidenceByParameter[key] = deepFreeze({
      key,
      unit: definition.unit,
      origin,
      reason: reason ?? null,
      segmentId: null,
      interventionId: null,
      evidence: null,
    });
  }
  return deepFreeze(evidenceByParameter);
}

function deriveSourceCategory(parent, origin, segmentId, interventionId, explicit) {
  if (explicit !== undefined && explicit !== null) return explicit;
  if (parent === null) return PROFILE_SOURCE_CATEGORIES.BASE;
  if (origin === PROFILE_VALUE_ORIGINS.MANUAL_TUNING) return PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING;
  if (origin === PROFILE_VALUE_ORIGINS.LEARNED) return PROFILE_SOURCE_CATEGORIES.LEARNING;
  if (origin === PROFILE_VALUE_ORIGINS.IMPORTED) {
    if (segmentId !== null && interventionId === null) return PROFILE_SOURCE_CATEGORIES.LEARNING;
    return PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING;
  }
  return PROFILE_SOURCE_CATEGORIES.LEARNING;
}

function makeUniqueVersionId(profileId, depth, requested, existingVersions) {
  if (isBoundedId(requested)) {
    if (existingVersions.has(requested)) return null;
    return requested;
  }
  const prefixRaw = `p296-${profileId}-d${depth}`;
  const prefix = prefixRaw.length <= 240 ? prefixRaw : `p296-${fnv1a64Hex(profileId)}-d${depth}`;
  let candidate = prefix;
  let counter = 1;
  while (existingVersions.has(candidate)) {
    const suffix = `-${counter}`;
    const base = prefix.length + suffix.length <= PROFILE_LIMITS.idCodeUnits
      ? prefix
      : prefix.slice(0, PROFILE_LIMITS.idCodeUnits - suffix.length);
    candidate = `${base}${suffix}`;
    counter += 1;
  }
  return candidate;
}

/* -------------------------------------------------------------------------- */
/* Profile store                                                              */
/* -------------------------------------------------------------------------- */

function validateStoreOptions(options) {
  if (!isPlainObject(options)) {
    throw new ProfileValidationError('createProfileStore options must be a plain object', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (!isBoundedId(options.engineVersion)) {
    throw new ProfileValidationError('engineVersion is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (typeof options.validateDelta !== 'function') {
    throw new ProfileValidationError('validateDelta port is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const rawLimits = options.limits === undefined ? {} : options.limits;
  if (!isPlainObject(rawLimits)) {
    throw new ProfileValidationError('limits must be a plain object', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const readLimit = (name, fallback) => {
    const value = rawLimits[name] === undefined ? fallback : rawLimits[name];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ProfileValidationError(`${name} must be a positive safe integer`, PROFILE_REASONS.INVALID_OPTIONS);
    }
    return value;
  };
  return Object.freeze({
    maxVersionsTotal: readLimit('maxVersionsTotal', PROFILE_LIMITS.maxVersionsTotal),
    maxVersionsPerProfile: readLimit('maxVersionsPerProfile', PROFILE_LIMITS.maxVersionsPerProfile),
    maxInterventions: readLimit('maxInterventions', PROFILE_LIMITS.maxInterventions),
    maxSourceIds: readLimit('maxSourceIds', PROFILE_LIMITS.maxSourceIds),
  });
}

function extractRawChangeSet(rawChanges) {
  if (!Array.isArray(rawChanges)) return null;
  const map = new Map();
  for (let index = 0; index < rawChanges.length; index += 1) {
    if (!(index in rawChanges)) return null;
    const change = rawChanges[index];
    if (!isPlainObject(change)) return null;
    const key = change.key;
    if (typeof key !== 'string' || map.has(key)) return null;
    const newValue = Object.prototype.hasOwnProperty.call(change, 'newValue')
      ? change.newValue
      : change.value;
    if (typeof newValue !== 'number' || !Number.isFinite(newValue)) return null;
    map.set(key, newValue);
  }
  return map;
}

function keyValueSetsMatch(existingVersion, rawDelta) {
  if (!existingVersion || !existingVersion.delta) return false;
  if (!isPlainObject(rawDelta)) return false;
  if (rawDelta.baseVersionId !== existingVersion.parentVersionId) return false;
  if (rawDelta.baseVersionId !== existingVersion.delta.baseVersionId) return false;
  const rawEngine = rawDelta.engineVersion ?? existingVersion.engineVersion;
  if (rawEngine !== existingVersion.engineVersion) return false;
  const rawSet = extractRawChangeSet(rawDelta.changes);
  if (rawSet === null) return false;
  const existingChanges = existingVersion.delta.changes;
  if (rawSet.size !== existingChanges.length) return false;
  for (const change of existingChanges) {
    if (!rawSet.has(change.key)) return false;
    if (!Object.is(rawSet.get(change.key), change.newValue)) return false;
  }
  return true;
}

function collectValidatorReasons(result) {
  const out = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && value !== PROFILE_REASONS.INVALID_DELTA) out.push(value);
  };
  if (result && typeof result === 'object') {
    if (Array.isArray(result.nestedReasons)) for (const item of result.nestedReasons) add(item);
    if (out.length === 0 && Array.isArray(result.errors)) {
      for (const error of result.errors) add(error?.reason);
    }
    if (out.length === 0 && Array.isArray(result.reasons)) {
      for (const item of result.reasons) add(item);
    }
    add(result.reason);
    add(result.code);
    if (Array.isArray(result.reasons)) {
      for (const item of result.reasons) add(item);
    }
  }
  if (out.length === 0) out.push(PROFILE_REASONS.DELTA_VALIDATOR_REJECTED);
  return Object.freeze([...new Set(out)]);
}

function parsePortAcceptance(result) {
  if (result === true) return { accepted: true, delta: null };
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { accepted: false, reasons: null };
  }
  const delta = result.delta && isPlainObject(result.delta)
    ? result.delta
    : result.acceptedDelta && isPlainObject(result.acceptedDelta)
      ? result.acceptedDelta
      : result.accepted && isPlainObject(result.accepted)
        ? result.accepted
        : null;
  const accepted = result.ok === true
    || result.accepted === true
    || (result.status === PROFILE_REASONS.ACCEPTED)
    || (result.accepted !== null && typeof result.accepted === 'object' && result.acceptedDelta !== null);
  if (accepted) return { accepted: true, delta };
  return { accepted: false, reasons: collectValidatorReasons(result) };
}

/**
 * Create the in-memory bounded profile store. Requires `engineVersion` and a
 * `validateDelta(delta, context)` port; the port is called for every derive and
 * a rejection atomically produces no version. Returns exactly ACCEPTED or
 * REJECTED branches (invariant: no partial version exists).
 */
export function createProfileStore(options) {
  const limits = validateStoreOptions(options);
  const engineVersion = options.engineVersion;
  const validateDeltaPort = options.validateDelta;

  const versions = new Map();
  const allVersionIds = [];
  const profileVersions = new Map();
  const latestByProfile = new Map();
  const segmentIndex = new Map();
  const interventionIndex = new Map();
  const interventionRecords = new Map();
  let disposed = false;
  let counters = {
    accepted: 0,
    rejected: 0,
    created: 0,
    deduplicated: 0,
    baseCreated: 0,
    derived: 0,
  };
  let clearedCount = 0;
  let rejectionsByCode = {};

  const indexKey = (kind, profileId, id) => `${profileId}\u0000${kind}\u0000${id}`;

  function recordRejection(code) {
    counters.rejected += 1;
    rejectionsByCode[code] = (rejectionsByCode[code] ?? 0) + 1;
  }

  function reject(code, extras = {}, reasons = null) {
    recordRejection(code);
    return rejectedResult(code, extras, reasons);
  }

  function acceptVersion(version, created, deduplicated) {
    counters.accepted += 1;
    if (created) counters.created += 1;
    if (deduplicated) counters.deduplicated += 1;
    return deepFreeze({
      status: PROFILE_REASONS.ACCEPTED,
      ok: true,
      accepted: true,
      versionId: version.versionId,
      version: copyFrozen(version),
      created,
      deduplicated,
      duplicate: deduplicated,
    });
  }

  function readUsableVersion(versionId) {
    if (!isBoundedId(versionId)) return null;
    const internal = versions.get(versionId);
    if (!internal) return null;
    const check = verifyProfileVersionChecksum(internal);
    return check.ok ? internal : null;
  }

  function insertVersion(version) {
    versions.set(version.versionId, version);
    allVersionIds.push(version.versionId);
    let list = profileVersions.get(version.profileId);
    if (!list) {
      list = [];
      profileVersions.set(version.profileId, list);
    }
    list.push(version.versionId);
    latestByProfile.set(version.profileId, version.versionId);
  }

  function createBase(input) {
    if (disposed) return reject(PROFILE_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) return reject(PROFILE_REASONS.INVALID_REQUEST, { field: inspected.field });
    const fields = inspected.fields;
    const allowed = new Set([
      'profileId', 'versionId', 'requestedVersionId', 'parameters',
      'schemaVersion', 'catalogVersion', 'engineVersion', 'units',
      'reason', 'provenance', 'createdAt', 'createdTick',
      'sourceSegmentIds', 'sourceInterventionIds', 'origin',
    ]);
    for (const name of inspected.names) {
      if (!allowed.has(name)) return reject(PROFILE_REASONS.UNKNOWN_FIELD, { field: name });
    }
    const schemaVersion = fields.get('schemaVersion') ?? PROFILES_SCHEMA_VERSION;
    if (schemaVersion !== PROFILES_SCHEMA_VERSION) return reject(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED);
    const catalogVersion = fields.get('catalogVersion') ?? PROFILES_CATALOG_VERSION;
    if (catalogVersion !== PROFILES_CATALOG_VERSION) return reject(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED);
    const units = fields.get('units') ?? PROFILES_UNITS;
    if (units !== PROFILES_UNITS) return reject(PROFILE_REASONS.UNITS_UNSUPPORTED);
    const rawEngine = fields.get('engineVersion');
    if (rawEngine !== undefined && rawEngine !== null && rawEngine !== engineVersion) {
      return reject(PROFILE_REASONS.ENGINE_MISMATCH);
    }
    const profileId = fields.get('profileId');
    if (!isBoundedId(profileId)) return reject(PROFILE_REASONS.INVALID_PROFILE_ID);
    if (profileVersions.has(profileId)) return reject(PROFILE_REASONS.PROFILE_EXISTS);

    const provenanceRaw = fields.get('provenance');
    let provenanceOrigin = fields.get('origin');
    let provenanceReason = fields.get('reason');
    if (provenanceRaw !== undefined && provenanceRaw !== null) {
      const pInspected = inspectPlainRecord(provenanceRaw);
      if (!pInspected.ok) return reject(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'provenance' });
      for (const name of pInspected.names) {
        if (!['origin', 'reason', 'operation'].includes(name)) {
          return reject(PROFILE_REASONS.UNKNOWN_FIELD, { field: `provenance.${name}` });
        }
      }
      if (provenanceOrigin === undefined) provenanceOrigin = pInspected.fields.get('origin');
      if (provenanceReason === undefined) provenanceReason = pInspected.fields.get('reason');
      const op = pInspected.fields.get('operation');
      if (op !== undefined && op !== null && op !== 'BASE') {
        return reject(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'provenance.operation' });
      }
    }
    if (provenanceOrigin !== undefined && provenanceOrigin !== null
      && (typeof provenanceOrigin !== 'string' || !BASE_PROVENANCE_ORIGIN_SET.has(provenanceOrigin))) {
      return reject(PROFILE_REASONS.PROVENANCE_INVALID, { field: 'origin' });
    }
    const reasonCheck = validateReasonField(provenanceReason);
    if (!reasonCheck.ok) return reject(reasonCheck.reason, { field: reasonCheck.field });
    const baseReason = reasonCheck.value;
    const createdAtCheck = validateCreatedAtField(fields.get('createdAt'));
    if (!createdAtCheck.ok) return reject(createdAtCheck.reason, { field: createdAtCheck.field });
    const createdTickCheck = validateCreatedTickField(fields.get('createdTick'));
    if (!createdTickCheck.ok) return reject(createdTickCheck.reason, { field: createdTickCheck.field });
    const sourceSegments = validateIdArray(fields.get('sourceSegmentIds'), 'sourceSegmentIds', limits.maxSourceIds);
    if (!sourceSegments.ok) return reject(sourceSegments.reason, { field: sourceSegments.field });
    const sourceInterventions = validateIdArray(fields.get('sourceInterventionIds'), 'sourceInterventionIds', limits.maxSourceIds);
    if (!sourceInterventions.ok) return reject(sourceInterventions.reason, { field: sourceInterventions.field });

    if (versions.size >= limits.maxVersionsTotal) return reject(PROFILE_REASONS.VERSION_LIMIT);
    const existingProfileVersions = profileVersions.get(profileId);
    if (existingProfileVersions && existingProfileVersions.length >= limits.maxVersionsPerProfile) {
      return reject(PROFILE_REASONS.HISTORY_LIMIT);
    }
    const requestedVersionRaw = fields.has('versionId') ? fields.get('versionId') : fields.get('requestedVersionId');
    const requestedVersion = requestedVersionRaw === undefined || requestedVersionRaw === null ? null : requestedVersionRaw;
    if (requestedVersion !== null && !isBoundedId(requestedVersion)) {
      return reject(PROFILE_REASONS.INVALID_VERSION_ID);
    }
    if (requestedVersion !== null && versions.has(requestedVersion)) {
      return reject(PROFILE_REASONS.DUPLICATE_VERSION_ID);
    }
    const versionId = makeUniqueVersionId(profileId, 0, requestedVersion, versions);
    if (versionId === null) return reject(PROFILE_REASONS.DUPLICATE_VERSION_ID);

    const parametersResult = validateBaseParameters(
      fields.has('parameters') ? fields.get('parameters') : undefined,
      { allowDefaults: true },
    );
    if (!parametersResult.ok) {
      const primary = parametersResult.reasons[0] ?? PROFILE_REASONS.INVALID_FIELD;
      return reject(primary, { reasons: parametersResult.reasons, errors: parametersResult.errors }, parametersResult.reasons);
    }
    const parameters = parametersResult.parameters;
    const evidenceByParameter = defaultBaseEvidenceEntries(
      parametersResult.keys,
      PROFILE_VALUE_ORIGINS.BASE,
      baseReason,
    );
    const provenance = deepFreeze({
      origin: PROFILE_VALUE_ORIGINS.BASE,
      reason: baseReason,
      operation: 'BASE',
      validatorContract: null,
      validatorVersion: null,
      segmentId: null,
      interventionId: null,
      parentVersionId: null,
    });
    const content = {
      profileId,
      versionId,
      parentVersionId: null,
      depth: 0,
      schemaVersion,
      catalogVersion,
      engineVersion,
      units,
      parameters,
      evidenceByParameter,
      sourceSegmentIds: sourceSegments.value,
      sourceInterventionIds: sourceInterventions.value,
      createdAt: createdAtCheck.value,
      createdTick: createdTickCheck.value,
      provenance,
      sourceCategory: PROFILE_SOURCE_CATEGORIES.BASE,
      delta: null,
    };
    const stored = sealProfileVersionRecord(content);
    insertVersion(stored);
    counters.baseCreated += 1;
    return acceptVersion(stored, true, false);
  }

  function derive(requestInput) {
    if (disposed) return reject(PROFILE_REASONS.DISPOSED);
    const requestInspected = inspectPlainRecord(requestInput);
    if (!requestInspected.ok) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: requestInspected.field }, [requestInspected.reason]);
    }
    const requestFields = requestInspected.fields;
    const isWrapper = requestFields.has('delta')
      && isPlainObject(requestFields.get('delta'))
      && !requestFields.has('changes');
    const deltaInput = isWrapper ? requestFields.get('delta') : requestInput;
    const deltaInspected = inspectPlainRecord(deltaInput);
    if (!deltaInspected.ok) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: deltaInspected.field }, [deltaInspected.reason]);
    }
    const deltaFields = deltaInspected.fields;
    const rawBaseVersionId = deltaFields.get('baseVersionId');
    if (!isBoundedId(rawBaseVersionId)) {
      return reject(PROFILE_REASONS.PARENT_MISSING, {
        baseVersionId: typeof rawBaseVersionId === 'string' ? rawBaseVersionId : null,
      });
    }
    const parentInternal = versions.get(rawBaseVersionId);
    if (!parentInternal) return reject(PROFILE_REASONS.PARENT_MISSING, { baseVersionId: rawBaseVersionId });

    const rawProfileId = deltaFields.get('profileId');
    if (rawProfileId !== undefined && rawProfileId !== null) {
      if (!isBoundedId(rawProfileId)) {
        return reject(PROFILE_REASONS.INVALID_DELTA, { field: 'profileId' }, [PROFILE_REASONS.INVALID_PROFILE_ID]);
      }
      if (rawProfileId !== parentInternal.profileId) {
        return reject(PROFILE_REASONS.FOREIGN_PROFILE_PARENT, {
          profileId: rawProfileId,
          parentProfileId: parentInternal.profileId,
        });
      }
    }
    const parentProfileId = parentInternal.profileId;
    const rawEngine = deltaFields.get('engineVersion');
    if (rawEngine !== undefined && rawEngine !== null && rawEngine !== engineVersion) {
      return reject(PROFILE_REASONS.ENGINE_MISMATCH);
    }
    const rawSegmentId = deltaFields.get('segmentId');
    const rawInterventionId = deltaFields.get('interventionId');
    const lookupSegment = isBoundedId(rawSegmentId) ? rawSegmentId : null;
    const lookupIntervention = isBoundedId(rawInterventionId) ? rawInterventionId : null;
    let idempotencyKind = null;
    let idempotencyKey = null;
    if (lookupSegment !== null) {
      idempotencyKind = 'segment';
      idempotencyKey = indexKey('segment', parentProfileId, lookupSegment);
    } else if (lookupIntervention !== null) {
      idempotencyKind = 'intervention';
      idempotencyKey = indexKey('intervention', parentProfileId, lookupIntervention);
    }
    let existingId = null;
    if (idempotencyKind === 'segment' && segmentIndex.has(idempotencyKey)) {
      existingId = segmentIndex.get(idempotencyKey);
    } else if (idempotencyKind === 'intervention' && interventionIndex.has(idempotencyKey)) {
      existingId = interventionIndex.get(idempotencyKey);
    }
    if (existingId !== null) {
      const existingVersion = versions.get(existingId);
      if (existingVersion && keyValueSetsMatch(existingVersion, deltaInput)) {
        return acceptVersion(existingVersion, false, true);
      }
      return reject(PROFILE_REASONS.INTERVENTION_CONFLICT, {
        existingVersionId: existingId,
        segmentId: lookupSegment,
        interventionId: lookupIntervention,
      });
    }

    const metaFields = requestFields;
    const requestedRaw = metaFields.get('requestedVersionId')
      ?? metaFields.get('profileVersionId')
      ?? (isWrapper ? metaFields.get('versionId') : undefined)
      ?? deltaFields.get('requestedVersionId')
      ?? deltaFields.get('profileVersionId')
      ?? deltaFields.get('versionId');
    const requestedVersion = requestedRaw === undefined || requestedRaw === null ? null : requestedRaw;
    if (requestedVersion !== null && !isBoundedId(requestedVersion)) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: 'requestedVersionId' }, [PROFILE_REASONS.INVALID_VERSION_ID]);
    }
    if (requestedVersion !== null && requestedVersion === parentInternal.versionId) {
      return reject(PROFILE_REASONS.SELF_PARENT);
    }
    if (requestedVersion !== null && versions.has(requestedVersion)) {
      return reject(PROFILE_REASONS.DUPLICATE_VERSION_ID);
    }
    const missingSegment = rawSegmentId === undefined || rawSegmentId === null;
    const missingIntervention = rawInterventionId === undefined || rawInterventionId === null;
    if (missingSegment && missingIntervention) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: 'segmentId' }, [PROFILE_REASONS.JUSTIFICATION_REQUIRED]);
    }
    if (versions.size >= limits.maxVersionsTotal) return reject(PROFILE_REASONS.VERSION_LIMIT);
    const profileList = profileVersions.get(parentProfileId) ?? [];
    if (profileList.length >= limits.maxVersionsPerProfile) return reject(PROFILE_REASONS.HISTORY_LIMIT);
    if (interventionRecords.size >= limits.maxInterventions) return reject(PROFILE_REASONS.INTERVENTION_LIMIT);
    if (lookupIntervention !== null) {
      const interventionKey = indexKey('intervention', parentProfileId, lookupIntervention);
      if (interventionIndex.has(interventionKey)) {
        return reject(PROFILE_REASONS.INTERVENTION_CONFLICT, { interventionId: lookupIntervention });
      }
    }

    // Known M keys absent from the parent are a distinct store-level refusal;
    // unknown and extension keys are reported atomically by the validator.
    const rawChanges = deltaFields.get('changes');
    if (Array.isArray(rawChanges)) {
      for (let index = 0; index < rawChanges.length; index += 1) {
        const change = rawChanges[index];
        if (!isPlainObject(change)) continue;
        const key = change.key;
        if (typeof key !== 'string') continue;
        const definition = getParameter(key);
        if (definition && definition.stage === 'M'
          && !Object.prototype.hasOwnProperty.call(parentInternal.parameters, key)) {
          return reject(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE, { key });
        }
      }
    }

    const resolvedChildId = makeUniqueVersionId(parentProfileId, parentInternal.depth + 1, requestedVersion, versions);
    if (resolvedChildId === null) return reject(PROFILE_REASONS.DUPLICATE_VERSION_ID);
    if (resolvedChildId === parentInternal.versionId) return reject(PROFILE_REASONS.SELF_PARENT);

    const parentContext = copyFrozen(parentInternal);
    const portContext = deepFreeze({
      engineVersion,
      expectedEngineVersion: engineVersion,
      schemaVersion: PROFILES_SCHEMA_VERSION,
      catalogVersion: PROFILES_CATALOG_VERSION,
      units: PROFILES_UNITS,
      parent: parentContext,
      expectedBaseVersionId: parentInternal.versionId,
      baseVersionId: parentInternal.versionId,
      profileId: parentProfileId,
      expectedProfileId: parentProfileId,
      profileVersionId: resolvedChildId,
      requestedVersionId: resolvedChildId,
    });
    const deltaClone = cloneFreezableValue(deltaInput, {
      maxDepth: 24,
      maxEntries: 8192,
      maxString: 65536,
      reason: PROFILE_REASONS.INVALID_DELTA,
      skipUndefinedProperties: true,
    });
    if (!deltaClone.ok) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: deltaClone.field }, [PROFILE_REASONS.INVALID_DELTA]);
    }
    let portResult;
    try {
      portResult = validateDeltaPort(deltaClone.value, portContext);
    } catch (error) {
      return reject(PROFILE_REASONS.INVALID_DELTA, {
        validatorReasons: Object.freeze([PROFILE_REASONS.DELTA_VALIDATOR_ERROR]),
        detail: typeof error?.message === 'string' ? error.message.slice(0, PROFILE_LIMITS.reasonCodeUnits) : null,
      }, [PROFILE_REASONS.DELTA_VALIDATOR_ERROR]);
    }
    const portOutcome = parsePortAcceptance(portResult);
    if (!portOutcome.accepted) {
      const nested = portOutcome.reasons ?? Object.freeze([PROFILE_REASONS.DELTA_VALIDATOR_REJECTED]);
      return reject(PROFILE_REASONS.INVALID_DELTA, {
        validatorReasons: nested,
        validatorErrors: portResult && Array.isArray(portResult.errors) ? portResult.errors : Object.freeze([]),
      }, nested);
    }
    const candidateForGate = portOutcome.delta ?? deltaClone.value;
    const gateResult = validateProfileDelta(candidateForGate, portContext);
    if (!gateResult.ok) {
      const nested = gateResult.nestedReasons && gateResult.nestedReasons.length > 0
        ? gateResult.nestedReasons
        : (gateResult.reasons ?? []).filter((reason) => reason !== PROFILE_REASONS.INVALID_DELTA);
      if (nested.length === 1 && nested[0] === PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE) {
        return reject(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE, { validatorReasons: nested }, nested);
      }
      return reject(PROFILE_REASONS.INVALID_DELTA, {
        validatorReasons: nested.length > 0 ? nested : Object.freeze([PROFILE_REASONS.INVALID_DELTA]),
        validatorErrors: gateResult.errors ?? Object.freeze([]),
      }, nested);
    }
    const normalizedDelta = gateResult.delta;
    if (normalizedDelta.baseVersionId !== parentInternal.versionId) {
      return reject(PROFILE_REASONS.BASE_VERSION_MISMATCH);
    }
    if (normalizedDelta.profileId !== parentProfileId) {
      return reject(PROFILE_REASONS.FOREIGN_PROFILE_PARENT);
    }
    if (normalizedDelta.engineVersion !== engineVersion) {
      return reject(PROFILE_REASONS.ENGINE_MISMATCH);
    }
    if (normalizedDelta.schemaVersion !== parentInternal.schemaVersion) {
      return reject(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED);
    }
    if (normalizedDelta.catalogVersion !== parentInternal.catalogVersion) {
      return reject(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED);
    }
    if (normalizedDelta.units !== parentInternal.units) {
      return reject(PROFILE_REASONS.UNITS_UNSUPPORTED);
    }
    const changedChanges = normalizedDelta.changes.filter((change) => !Object.is(change.oldValue, change.newValue));
    if (changedChanges.length === 0) {
      return reject(PROFILE_REASONS.NO_CHANGE);
    }
    if (changedChanges.length !== normalizedDelta.changes.length) {
      return reject(PROFILE_REASONS.INVALID_DELTA, {}, [PROFILE_REASONS.CHANGE_UNCHANGED]);
    }
    for (const change of changedChanges) {
      if (!Object.prototype.hasOwnProperty.call(parentInternal.parameters, change.key)) {
        return reject(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE, { key: change.key });
      }
    }

    const createdAtCheck = validateCreatedAtField(
      metaFields.has('createdAt') ? metaFields.get('createdAt') : deltaFields.get('createdAt'),
    );
    if (!createdAtCheck.ok) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: 'createdAt' }, [PROFILE_REASONS.INVALID_AUDIT_METADATA]);
    }
    const createdTickCheck = validateCreatedTickField(
      metaFields.has('createdTick') ? metaFields.get('createdTick') : deltaFields.get('createdTick'),
    );
    if (!createdTickCheck.ok) {
      return reject(PROFILE_REASONS.INVALID_DELTA, { field: 'createdTick' }, [PROFILE_REASONS.INVALID_AUDIT_METADATA]);
    }

    const sourceSegmentIds = [...parentInternal.sourceSegmentIds];
    if (normalizedDelta.segmentId !== null && normalizedDelta.segmentId !== undefined
      && !sourceSegmentIds.includes(normalizedDelta.segmentId)) {
      sourceSegmentIds.push(normalizedDelta.segmentId);
    }
    if (sourceSegmentIds.length > limits.maxSourceIds) return reject(PROFILE_REASONS.PROVENANCE_LIMIT);
    const sourceInterventionIds = [...parentInternal.sourceInterventionIds];
    if (normalizedDelta.interventionId !== null && normalizedDelta.interventionId !== undefined
      && !sourceInterventionIds.includes(normalizedDelta.interventionId)) {
      sourceInterventionIds.push(normalizedDelta.interventionId);
    }
    if (sourceInterventionIds.length > limits.maxSourceIds) return reject(PROFILE_REASONS.PROVENANCE_LIMIT);

    const parameters = {};
    for (const key of Object.keys(parentInternal.parameters)) parameters[key] = parentInternal.parameters[key];
    for (const change of changedChanges) parameters[change.key] = change.newValue;
    const evidenceByParameter = cloneDeep(parentInternal.evidenceByParameter);
    for (const change of changedChanges) {
      const definition = getParameter(change.key);
      evidenceByParameter[change.key] = {
        key: change.key,
        unit: definition.unit,
        origin: change.origin,
        reason: change.reason,
        segmentId: change.segmentId ?? null,
        interventionId: change.interventionId ?? null,
        evidence: change.evidence ?? null,
      };
    }
    const provenance = {
      origin: normalizedDelta.origin,
      reason: normalizedDelta.reason,
      operation: normalizedDelta.operation,
      validatorContract: normalizedDelta.validator.contract,
      validatorVersion: normalizedDelta.validator.version,
      segmentId: normalizedDelta.segmentId ?? null,
      interventionId: normalizedDelta.interventionId ?? null,
      parentVersionId: parentInternal.versionId,
    };
    const sourceCategory = deriveSourceCategory(
      parentInternal,
      normalizedDelta.origin,
      normalizedDelta.segmentId ?? null,
      normalizedDelta.interventionId ?? null,
      normalizedDelta.sourceCategory,
    );
    const storedDelta = deepFreeze({
      baseVersionId: normalizedDelta.baseVersionId,
      profileId: normalizedDelta.profileId,
      schemaVersion: normalizedDelta.schemaVersion,
      catalogVersion: normalizedDelta.catalogVersion,
      engineVersion: normalizedDelta.engineVersion,
      units: normalizedDelta.units,
      validator: normalizedDelta.validator,
      segmentId: normalizedDelta.segmentId ?? null,
      interventionId: normalizedDelta.interventionId ?? null,
      reason: normalizedDelta.reason,
      origin: normalizedDelta.origin,
      operation: normalizedDelta.operation,
      sourceCategory: normalizedDelta.sourceCategory,
      changes: normalizedDelta.changes,
    });
    const content = {
      profileId: parentProfileId,
      versionId: resolvedChildId,
      parentVersionId: parentInternal.versionId,
      depth: parentInternal.depth + 1,
      schemaVersion: normalizedDelta.schemaVersion,
      catalogVersion: normalizedDelta.catalogVersion,
      engineVersion: normalizedDelta.engineVersion,
      units: normalizedDelta.units,
      parameters,
      evidenceByParameter,
      sourceSegmentIds,
      sourceInterventionIds,
      createdAt: createdAtCheck.value,
      createdTick: createdTickCheck.value,
      provenance,
      sourceCategory,
      delta: storedDelta,
    };
    const stored = sealProfileVersionRecord(content);
    insertVersion(stored);
    if (storedDelta.segmentId !== null) {
      segmentIndex.set(indexKey('segment', parentProfileId, storedDelta.segmentId), stored.versionId);
    }
    if (storedDelta.interventionId !== null) {
      interventionIndex.set(indexKey('intervention', parentProfileId, storedDelta.interventionId), stored.versionId);
    }
    interventionRecords.set(stored.versionId, deepFreeze({
      profileId: parentProfileId,
      segmentId: storedDelta.segmentId,
      interventionId: storedDelta.interventionId,
    }));
    counters.derived += 1;
    return acceptVersion(stored, true, false);
  }

  function getVersion(versionId) {
    if (disposed) return null;
    const internal = readUsableVersion(versionId);
    return internal ? copyFrozen(internal) : null;
  }

  function verifyVersion(versionId) {
    if (disposed) {
      return deepFreeze({
        ok: false,
        valid: false,
        versionId: null,
        expected: null,
        actual: null,
        reason: PROFILE_REASONS.DISPOSED,
      });
    }
    if (!isBoundedId(versionId)) {
      return deepFreeze({
        ok: false,
        valid: false,
        versionId: null,
        expected: null,
        actual: null,
        reason: PROFILE_REASONS.INVALID_VERSION_ID,
      });
    }
    const internal = versions.get(versionId);
    if (!internal) {
      return deepFreeze({
        ok: false,
        valid: false,
        versionId,
        expected: null,
        actual: null,
        reason: PROFILE_REASONS.VERSION_NOT_FOUND,
      });
    }
    return deepFreeze({ ...verifyProfileVersionChecksum(internal), versionId });
  }

  function listVersions(profileId) {
    if (disposed) return Object.freeze([]);
    let ids;
    if (profileId === undefined || profileId === null) {
      ids = allVersionIds;
    } else if (!isBoundedId(profileId)) {
      return Object.freeze([]);
    } else {
      ids = profileVersions.get(profileId) ?? [];
    }
    const out = [];
    for (const id of ids) {
      const internal = readUsableVersion(id);
      if (internal) out.push(copyFrozen(internal));
    }
    return deepFreeze(out);
  }

  function getHistoryReport(profileId, versionId) {
    if (disposed) {
      return deepFreeze({
        ok: false,
        complete: false,
        code: PROFILE_REASONS.DISPOSED,
        reasons: Object.freeze([PROFILE_REASONS.DISPOSED]),
        profileId: typeof profileId === 'string' ? profileId : null,
        requestedVersionId: typeof versionId === 'string' ? versionId : null,
        chain: Object.freeze([]),
        gaps: Object.freeze([]),
        missingVersionIds: Object.freeze([]),
        headVersionId: null,
        baseVersionId: null,
      });
    }
    if (!isBoundedId(profileId)) {
      return deepFreeze({
        ok: false,
        complete: false,
        code: PROFILE_REASONS.INVALID_PROFILE_ID,
        reasons: Object.freeze([PROFILE_REASONS.INVALID_PROFILE_ID]),
        profileId: null,
        requestedVersionId: typeof versionId === 'string' ? versionId : null,
        chain: Object.freeze([]),
        gaps: Object.freeze([]),
        missingVersionIds: Object.freeze([]),
        headVersionId: null,
        baseVersionId: null,
      });
    }
    const profileList = profileVersions.get(profileId) ?? [];
    let startId;
    if (versionId !== undefined && versionId !== null) {
      if (!isBoundedId(versionId)) {
        return deepFreeze({
          ok: false,
          complete: false,
          code: PROFILE_REASONS.INVALID_VERSION_ID,
          reasons: Object.freeze([PROFILE_REASONS.INVALID_VERSION_ID]),
          profileId,
          requestedVersionId: null,
          chain: Object.freeze([]),
          gaps: Object.freeze([]),
          missingVersionIds: Object.freeze([]),
          headVersionId: null,
          baseVersionId: null,
        });
      }
      const startInternal = versions.get(versionId);
      if (!startInternal || startInternal.profileId !== profileId || !profileList.includes(versionId)) {
        return deepFreeze({
          ok: false,
          complete: false,
          code: PROFILE_REASONS.VERSION_NOT_FOUND,
          reasons: Object.freeze([PROFILE_REASONS.VERSION_NOT_FOUND]),
          profileId,
          requestedVersionId: versionId,
          chain: Object.freeze([]),
          gaps: Object.freeze([]),
          missingVersionIds: Object.freeze([]),
          headVersionId: null,
          baseVersionId: null,
        });
      }
      startId = versionId;
    } else {
      startId = latestByProfile.get(profileId) ?? null;
      if (startId === null) {
        return deepFreeze({
          ok: false,
          complete: false,
          code: PROFILE_REASONS.BASE_NOT_FOUND,
          reasons: Object.freeze([PROFILE_REASONS.BASE_NOT_FOUND]),
          profileId,
          requestedVersionId: null,
          chain: Object.freeze([]),
          gaps: Object.freeze([]),
          missingVersionIds: Object.freeze([]),
          headVersionId: null,
          baseVersionId: null,
        });
      }
    }
    const collected = [];
    const gaps = [];
    const seen = new Set();
    let currentId = startId;
    let missingCode = null;
    while (currentId !== null && currentId !== undefined) {
      if (seen.has(currentId)) {
        gaps.push(Object.freeze({
          fromVersionId: collected.length > 0 ? collected[collected.length - 1].versionId : null,
          missingVersionId: currentId,
          code: PROFILE_REASONS.HISTORY_CYCLE,
        }));
        missingCode = PROFILE_REASONS.HISTORY_CYCLE;
        break;
      }
      seen.add(currentId);
      const internal = versions.get(currentId);
      if (!internal) {
        const fromVersionId = collected.length > 0 ? collected[collected.length - 1].versionId : null;
        gaps.push(Object.freeze({
          fromVersionId,
          missingVersionId: currentId,
          code: PROFILE_REASONS.MISSING_PARENT_VERSION,
        }));
        missingCode = PROFILE_REASONS.MISSING_PARENT_VERSION;
        break;
      }
      const checksum = verifyProfileVersionChecksum(internal);
      if (!checksum.ok) {
        gaps.push(Object.freeze({
          fromVersionId: collected.length > 0 ? collected[collected.length - 1].versionId : null,
          missingVersionId: currentId,
          code: checksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH,
        }));
        missingCode = checksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
        break;
      }
      if (internal.profileId !== profileId) {
        gaps.push(Object.freeze({
          fromVersionId: collected.length > 0 ? collected[collected.length - 1].versionId : null,
          missingVersionId: currentId,
          code: PROFILE_REASONS.FOREIGN_PROFILE_PARENT,
        }));
        missingCode = PROFILE_REASONS.FOREIGN_PROFILE_PARENT;
        break;
      }
      collected.push(internal);
      currentId = internal.parentVersionId;
    }
    collected.reverse();
    const chain = deepFreeze(collected.map(copyFrozen));
    const complete = gaps.length === 0;
    return deepFreeze({
      ok: complete,
      complete,
      code: complete ? null : (missingCode ?? PROFILE_REASONS.HISTORY_INCOMPLETE),
      reasons: complete ? Object.freeze([]) : Object.freeze([missingCode ?? PROFILE_REASONS.HISTORY_INCOMPLETE]),
      profileId,
      requestedVersionId: startId,
      chain,
      gaps: deepFreeze(gaps),
      missingVersionIds: deepFreeze(gaps.map((gap) => gap.missingVersionId)),
      headVersionId: chain.length > 0 ? chain[chain.length - 1].versionId : null,
      baseVersionId: chain.length > 0 ? chain[0].versionId : null,
    });
  }

  function getHistory(profileId, versionId) {
    return getHistoryReport(profileId, versionId).chain;
  }

  function getInterventionVersion(profileId, segmentId) {
    if (disposed) return null;
    if (!isBoundedId(profileId) || !isBoundedId(segmentId)) return null;
    let versionId = segmentIndex.get(indexKey('segment', profileId, segmentId));
    if (versionId === undefined) {
      versionId = interventionIndex.get(indexKey('intervention', profileId, segmentId));
    }
    if (versionId === undefined) return null;
    const internal = readUsableVersion(versionId);
    return internal ? copyFrozen(internal) : null;
  }

  function stats() {
    const rejections = {};
    for (const code of Object.keys(rejectionsByCode).sort(compareCodeUnits)) {
      rejections[code] = rejectionsByCode[code];
    }
    return deepFreeze({
      version: PROFILES_VERSION,
      engineVersion,
      disposed,
      versions: versions.size,
      profiles: profileVersions.size,
      interventions: interventionRecords.size,
      accepted: counters.accepted,
      rejected: counters.rejected,
      created: counters.created,
      deduplicated: counters.deduplicated,
      baseCreated: counters.baseCreated,
      derived: counters.derived,
      cleared: clearedCount,
      rejections: deepFreeze(rejections),
      limits: { ...limits },
    });
  }

  function clear() {
    if (disposed) return rejectedResult(PROFILE_REASONS.DISPOSED);
    const removedVersions = versions.size;
    const removedInterventions = interventionRecords.size;
    versions.clear();
    allVersionIds.length = 0;
    profileVersions.clear();
    latestByProfile.clear();
    segmentIndex.clear();
    interventionIndex.clear();
    interventionRecords.clear();
    counters = {
      accepted: 0,
      rejected: 0,
      created: 0,
      deduplicated: 0,
      baseCreated: 0,
      derived: 0,
    };
    rejectionsByCode = {};
    clearedCount += 1;
    return deepFreeze({
      ok: true,
      status: 'CLEARED',
      cleared: true,
      removedVersions,
      removedInterventions,
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true,
        status: 'DISPOSED',
        disposed: true,
        removedVersions: 0,
        removedInterventions: 0,
      });
    }
    const removedVersions = versions.size;
    const removedInterventions = interventionRecords.size;
    versions.clear();
    allVersionIds.length = 0;
    profileVersions.clear();
    latestByProfile.clear();
    segmentIndex.clear();
    interventionIndex.clear();
    interventionRecords.clear();
    disposed = true;
    return deepFreeze({
      ok: true,
      status: 'DISPOSED',
      disposed: true,
      removedVersions,
      removedInterventions,
    });
  }

  return Object.freeze({
    version: PROFILES_VERSION,
    engineVersion,
    limits,
    isDisposed: () => disposed,
    createBase,
    derive,
    getVersion,
    verifyVersion,
    listVersions,
    getHistory,
    getHistoryReport,
    getInterventionVersion,
    stats,
    clear,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Learning composition helper: candidates -> validated delta                 */
/* -------------------------------------------------------------------------- */

/**
 * Pure learning composition: blend each per-key candidate onto the base
 * version, keep only changed applied updates, build a `LEARNED` delta carrying
 * full update provenance as evidence and run the atomic numeric gate. No
 * evidence/only-held outcomes yield `INSUFFICIENT_EVIDENCE` with no delta;
 * unchanged outcomes yield `NO_CHANGE`; both create no version. The returned
 * delta can be passed directly to `store.derive`.
 */
export function composeLearningDelta(input) {
  if (!isPlainObject(input)) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.INVALID_INPUT,
      reasons: Object.freeze([PROFILE_REASONS.INVALID_INPUT]),
      delta: null,
      updates: Object.freeze([]),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const base = input.baseVersion;
  if (!isPlainObject(base) || !isBoundedId(base.versionId) || !isPlainObject(base.parameters)) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.INVALID_INPUT,
      reasons: Object.freeze([PROFILE_REASONS.INVALID_INPUT]),
      delta: null,
      updates: Object.freeze([]),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const candidates = input.candidates;
  if (!Array.isArray(candidates)) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.INVALID_INPUT,
      reasons: Object.freeze([PROFILE_REASONS.INVALID_INPUT]),
      delta: null,
      updates: Object.freeze([]),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const seenKeys = new Set();
  const updates = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidateInput = candidates[index];
    if (!isPlainObject(candidateInput)) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.INVALID_INPUT,
        reasons: Object.freeze([PROFILE_REASONS.INVALID_INPUT]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    const key = candidateInput.key;
    if (typeof key !== 'string' || !getParameter(key)) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.KEY_UNKNOWN,
        reasons: Object.freeze([PROFILE_REASONS.KEY_UNKNOWN]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    if (getParameter(key).stage !== 'M') {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.KEY_EXTENSION_STAGE,
        reasons: Object.freeze([PROFILE_REASONS.KEY_EXTENSION_STAGE]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    if (seenKeys.has(key)) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.DUPLICATE_KEY,
        reasons: Object.freeze([PROFILE_REASONS.DUPLICATE_KEY]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    seenKeys.add(key);
    if (!Object.prototype.hasOwnProperty.call(base.parameters, key)) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE,
        reasons: Object.freeze([PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    let update;
    try {
      update = blendProfileUpdate({
        ...candidateInput,
        oldValue: candidateInput.oldValue !== undefined ? candidateInput.oldValue : base.parameters[key],
      });
    } catch (error) {
      const reason = error instanceof ProfileValidationError ? error.reason : PROFILE_REASONS.INVALID_INPUT;
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: reason,
        reasons: Object.freeze([reason]),
        delta: null,
        updates: Object.freeze([]),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    updates.push(update);
  }
  updates.sort((left, right) => {
    const leftIndex = V1_KEY_ORDER.get(left.key) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = V1_KEY_ORDER.get(right.key) ?? Number.MAX_SAFE_INTEGER;
    return leftIndex - rightIndex;
  });
  const appliedUpdates = updates.filter((update) => {
    if (update.resolution === PROFILE_BLEND_STATES.APPLIED) return true;
    if (update.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL) return true;
    return false;
  });
  const changedUpdates = appliedUpdates.filter((update) => update.changed === true);
  if (changedUpdates.length === 0) {
    const anyObserved = updates.some((update) => update.resolution === PROFILE_BLEND_STATES.APPLIED
      || update.resolution === PROFILE_BLEND_STATES.APPLIED_WITH_INTERVAL
      || update.resolution === PROFILE_BLEND_STATES.HELD_INTERVAL_ONLY
      || update.resolution === PROFILE_BLEND_STATES.HELD_CONTRADICTION);
    if (!anyObserved) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.INSUFFICIENT_EVIDENCE,
        code: PROFILE_REASONS.INSUFFICIENT_EVIDENCE,
        reasons: Object.freeze([PROFILE_REASONS.INSUFFICIENT_EVIDENCE]),
        delta: null,
        updates: deepFreeze(updates),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.NO_CHANGE,
      code: PROFILE_REASONS.NO_CHANGE,
      reasons: Object.freeze([PROFILE_REASONS.NO_CHANGE]),
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const reason = input.reason;
  if (!isBoundedId(reason, PROFILE_LIMITS.reasonCodeUnits)) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.REASON_MISSING,
      reasons: Object.freeze([PROFILE_REASONS.REASON_MISSING]),
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const segmentId = input.segmentId ?? null;
  const interventionId = input.interventionId ?? null;
  if ((segmentId === null && interventionId === null)
    || (segmentId !== null && !isBoundedId(segmentId))
    || (interventionId !== null && !isBoundedId(interventionId))) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.JUSTIFICATION_REQUIRED,
      reasons: Object.freeze([PROFILE_REASONS.JUSTIFICATION_REQUIRED]),
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const origin = input.origin ?? PROFILE_VALUE_ORIGINS.LEARNED;
  if (origin !== PROFILE_VALUE_ORIGINS.LEARNED) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.PROVENANCE_INVALID,
      reasons: Object.freeze([PROFILE_REASONS.PROVENANCE_INVALID]),
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const validator = input.validator ?? PROFILE_LEARNING_VALIDATOR_DEFAULT;
  const changes = changedUpdates.map((update) => ({
    key: update.key,
    unit: update.unit,
    oldValue: update.oldValue,
    newValue: update.newValue,
    origin: PROFILE_VALUE_ORIGINS.LEARNED,
    reason,
    segmentId,
    interventionId,
    evidence: update,
  }));
  const requestedVersionId = input.profileVersionId ?? input.requestedVersionId ?? input.versionId ?? null;
  const delta = {
    baseVersionId: base.versionId,
    profileId: base.profileId,
    schemaVersion: base.schemaVersion ?? PROFILES_SCHEMA_VERSION,
    catalogVersion: base.catalogVersion ?? PROFILES_CATALOG_VERSION,
    engineVersion: base.engineVersion,
    units: base.units ?? PROFILES_UNITS,
    validator,
    segmentId,
    interventionId,
    reason,
    origin,
    changes,
  };
  if (requestedVersionId !== null) {
    if (!isBoundedId(requestedVersionId)) {
      return deepFreeze({
        ok: false,
        status: PROFILE_REASONS.REJECTED,
        code: PROFILE_REASONS.INVALID_VERSION_ID,
        reasons: Object.freeze([PROFILE_REASONS.INVALID_VERSION_ID]),
        delta: null,
        updates: deepFreeze(updates),
        changes: Object.freeze([]),
        accepted: false,
      });
    }
    delta.profileVersionId = requestedVersionId;
  }
  let gate;
  try {
    gate = validateProfileDelta(delta, {
      engineVersion: base.engineVersion,
      expectedEngineVersion: base.engineVersion,
      schemaVersion: PROFILES_SCHEMA_VERSION,
      catalogVersion: PROFILES_CATALOG_VERSION,
      units: PROFILES_UNITS,
      parent: base,
      expectedBaseVersionId: base.versionId,
      profileId: base.profileId,
      expectedProfileId: base.profileId,
      profileVersionId: requestedVersionId ?? `${base.versionId}:compose-preview`,
    });
  } catch (error) {
    const code = error instanceof ProfileValidationError ? error.reason : PROFILE_REASONS.INVALID_INPUT;
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code,
      reasons: Object.freeze([code]),
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  if (!gate.ok) {
    const nested = gate.nestedReasons && gate.nestedReasons.length > 0
      ? gate.nestedReasons
      : (gate.reasons ?? []).filter((item) => item !== PROFILE_REASONS.INVALID_DELTA);
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.INVALID_DELTA,
      reasons: deepFreeze([PROFILE_REASONS.INVALID_DELTA, ...nested]),
      nestedReasons: nested,
      delta: null,
      updates: deepFreeze(updates),
      changes: Object.freeze([]),
      accepted: false,
    });
  }
  const resultDelta = requestedVersionId !== null
    ? deepFreeze({ ...gate.delta, profileVersionId: requestedVersionId })
    : gate.delta;
  return deepFreeze({
    ok: true,
    status: 'COMPOSED',
    code: null,
    reasons: Object.freeze([]),
    accepted: true,
    delta: resultDelta,
    updates: deepFreeze(updates),
    changes: resultDelta.changes,
    behaviour: 'NOT_EVALUATED',
  });
}

/* -------------------------------------------------------------------------- */
/* Activation controller: one pending command, common tick, atomic plan       */
/* -------------------------------------------------------------------------- */

function validateActivationOptions(options) {
  if (!isPlainObject(options)) {
    throw new ProfileValidationError('createActivationController options must be a plain object', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (!isBoundedId(options.engineVersion)) {
    throw new ProfileValidationError('engineVersion is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const registry = options.registry ?? options.fleet;
  if (!registry || typeof registry !== 'object') {
    throw new ProfileValidationError('registry port is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const listFn = typeof registry.listVehicles === 'function'
    ? registry.listVehicles
    : typeof registry.list === 'function'
      ? registry.list
      : null;
  const stateFn = typeof registry.getState === 'function'
    ? registry.getState
    : typeof registry.state === 'function'
      ? registry.state
      : null;
  const updateFn = typeof registry.updateState === 'function' ? registry.updateState : null;
  if (!listFn || !stateFn || !updateFn) {
    throw new ProfileValidationError(
      'registry port must expose list/listVehicles, state/getState and updateState',
      PROFILE_REASONS.INVALID_OPTIONS,
    );
  }
  let configuredProfileId = null;
  if (options.profileId !== undefined && options.profileId !== null) {
    if (!isBoundedId(options.profileId)) {
      throw new ProfileValidationError('profileId must be a bounded non-empty string', PROFILE_REASONS.INVALID_OPTIONS);
    }
    configuredProfileId = options.profileId;
  }
  let initialProfileId = null;
  let initialVersionId = null;
  if (options.initialTarget !== undefined && options.initialTarget !== null) {
    if (!isPlainObject(options.initialTarget)
      || !isBoundedId(options.initialTarget.profileId)
      || !isBoundedId(options.initialTarget.versionId)) {
      throw new ProfileValidationError('initialTarget must be { profileId, versionId }', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialProfileId = options.initialTarget.profileId;
    initialVersionId = options.initialTarget.versionId;
    if (configuredProfileId !== null && configuredProfileId !== initialProfileId) {
      throw new ProfileValidationError('initialTarget profileId does not match profileId', PROFILE_REASONS.INVALID_OPTIONS);
    }
    if (configuredProfileId === null) configuredProfileId = initialProfileId;
  }
  const rawInitialVersion = options.initialVersionId ?? options.activeVersionId ?? null;
  if (rawInitialVersion !== null && rawInitialVersion !== undefined) {
    if (!isBoundedId(rawInitialVersion)) {
      throw new ProfileValidationError('initialVersionId must be a bounded non-empty string', PROFILE_REASONS.INVALID_OPTIONS);
    }
    if (initialVersionId !== null && initialVersionId !== rawInitialVersion) {
      throw new ProfileValidationError('initialVersionId conflicts with initialTarget', PROFILE_REASONS.INVALID_OPTIONS);
    }
    if (configuredProfileId === null) {
      throw new ProfileValidationError('initialVersionId requires profileId', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialProfileId = configuredProfileId;
    initialVersionId = rawInitialVersion;
  }
  let maxHistory = PROFILE_LIMITS.maxCommands;
  if (options.maxHistory !== undefined) {
    if (!Number.isSafeInteger(options.maxHistory) || options.maxHistory < 1) {
      throw new ProfileValidationError('maxHistory must be a positive safe integer', PROFILE_REASONS.INVALID_OPTIONS);
    }
    maxHistory = options.maxHistory;
  }
  let initialTick = null;
  if (options.initialTick !== undefined && options.initialTick !== null) {
    if (!isNonNegativeSafeInteger(options.initialTick)) {
      throw new ProfileValidationError('initialTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialTick = options.initialTick;
  }
  return {
    engineVersion: options.engineVersion,
    registry,
    listFn,
    stateFn,
    updateFn,
    configuredProfileId,
    initialTarget: initialProfileId !== null && initialVersionId !== null
      ? deepFreeze({ profileId: initialProfileId, versionId: initialVersionId })
      : null,
    maxHistory,
    initialTick,
  };
}

/**
 * Create the activation controller over the injected fleet registry port
 * (`list`/`listVehicles`, `state`/`getState`, `updateState`). Publishing yields
 * exactly one PENDING command scheduled for a strictly future tick; `applyAt`
 * validates the whole fleet plan before the first write, writes only `tick` and
 * `appliedProfileVersion` at one common tick, rolls back already-written
 * vehicles on throw and exposes a `profileSource` whose `activeProfile()`
 * returns the pending version while PENDING and the applied version otherwise.
 */
export function createActivationController(options) {
  const config = validateActivationOptions(options);
  const {
    engineVersion,
    registry,
    listFn,
    stateFn,
    updateFn,
    configuredProfileId,
    initialTarget,
    maxHistory,
    initialTick,
  } = config;

  const commandsById = new Map();
  const history = [];
  const idempotencyIndex = new Map();
  let pendingCommandId = null;
  let lastCommandId = null;
  let lastAppliedTarget = initialTarget ? copyFrozen(initialTarget) : null;
  let lastAppliedTick = initialTick;
  let lastObservedTick = initialTick;
  let pinnedProfileId = configuredProfileId;
  let sequence = 0;
  let disposed = false;
  let clearedCount = 0;
  let counters = {
    published: 0,
    duplicates: 0,
    applied: 0,
    rejected: 0,
    idle: 0,
    dropped: 0,
    planInvalid: 0,
    writeFailed: 0,
  };

  function maxKnownTick(extra) {
    let value = null;
    for (const candidate of [lastObservedTick, lastAppliedTick, extra]) {
      if (isNonNegativeSafeInteger(candidate) && (value === null || candidate > value)) value = candidate;
    }
    return value;
  }

  function replaceCommand(command) {
    commandsById.set(command.commandId, command);
    if (history.length > 0 && history[history.length - 1] === command.commandId) {
      // History stores ids; the map entry is replaced in place.
    }
  }

  function trimHistory() {
    while (history.length > maxHistory) {
      let removeIndex = -1;
      for (let index = 0; index < history.length; index += 1) {
        const command = commandsById.get(history[index]);
        if (command && command.status !== PROFILE_COMMAND_STATUSES.PENDING) {
          removeIndex = index;
          break;
        }
      }
      if (removeIndex === -1) break;
      const [removedId] = history.splice(removeIndex, 1);
      const removed = commandsById.get(removedId);
      commandsById.delete(removedId);
      if (removed && removed.idempotencyKey !== null
        && idempotencyIndex.get(removed.idempotencyKey) === removedId) {
        idempotencyIndex.delete(removed.idempotencyKey);
      }
      counters.dropped += 1;
    }
  }

  function activeProfile() {
    if (disposed) return null;
    if (pendingCommandId !== null) {
      const pending = commandsById.get(pendingCommandId);
      if (pending && pending.status === PROFILE_COMMAND_STATUSES.PENDING) {
        return deepFreeze({ profileId: pending.profileId, versionId: pending.versionId });
      }
    }
    return lastAppliedTarget ? copyFrozen(lastAppliedTarget) : null;
  }

  function profileSourceActiveProfile() {
    return activeProfile();
  }

  const profileSource = Object.freeze({
    activeProfile: profileSourceActiveProfile,
  });

  function rejectActivation(code, extras = {}, reasons = null) {
    counters.rejected += 1;
    return rejectedResult(code, extras, reasons);
  }

  function finishRejectedCommand(pending, code, extras = {}, reasons = null) {
    const updated = deepFreeze({
      ...pending,
      status: PROFILE_COMMAND_STATUSES.REJECTED,
      rejectionCode: code,
      appliedAtTick: null,
    });
    replaceCommand(updated);
    pendingCommandId = null;
    lastCommandId = updated.commandId;
    counters.rejected += 1;
    const rollback = extras.rollback ?? null;
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      accepted: false,
      applied: false,
      code,
      reason: code,
      reasons: normalizeReasonList([code, ...(reasons ?? [])]),
      command: copyCommand(updated),
      rollback,
      writes: extras.writes ?? 0,
      written: extras.written ?? 0,
      appliedCount: 0,
      rolledBack: extras.rolledBack ?? false,
      restored: extras.restored ?? 0,
      restoredCount: extras.restoredCount ?? extras.restored ?? 0,
      rollbackExact: extras.rollbackExact ?? true,
      tickRestored: extras.tickRestored ?? true,
      ...extras,
    });
  }

  function copyCommand(command) {
    return command ? copyFrozen(command) : null;
  }

  function publish(request) {
    if (disposed) return rejectActivation(PROFILE_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(request);
    if (!inspected.ok) {
      throw new ProfileValidationError('publish request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
    }
    const fields = inspected.fields;
    const versionObj = fields.has('version') && fields.get('version') !== undefined && fields.get('version') !== null
      ? fields.get('version')
      : null;
    if (versionObj !== null && !isPlainObject(versionObj)) {
      throw new ProfileValidationError('version must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
    }
    const rawProfileId = fields.get('profileId') ?? versionObj?.profileId;
    const rawVersionId = fields.get('versionId') ?? versionObj?.versionId;
    const rawEngine = fields.get('engineVersion') ?? versionObj?.engineVersion ?? engineVersion;
    const publishedAtTick = fields.get('publishedAtTick');
    const activateAtTick = fields.get('activateAtTick');
    if (!isNonNegativeSafeInteger(publishedAtTick)) {
      throw new ProfileValidationError('publishedAtTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    if (!isNonNegativeSafeInteger(activateAtTick)) {
      throw new ProfileValidationError('activateAtTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    let currentTick = null;
    if (fields.has('currentTick') && fields.get('currentTick') !== undefined && fields.get('currentTick') !== null) {
      if (!isNonNegativeSafeInteger(fields.get('currentTick'))) {
        throw new ProfileValidationError('currentTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
      }
      currentTick = fields.get('currentTick');
    }
    if (!isBoundedId(rawProfileId) || !isBoundedId(rawVersionId)) {
      return rejectActivation(PROFILE_REASONS.INVALID_VERSION_IDENTITY);
    }
    if (typeof rawEngine !== 'string' || rawEngine !== engineVersion) {
      return rejectActivation(PROFILE_REASONS.ENGINE_MISMATCH);
    }
    if (versionObj !== null) {
      if (versionObj.schemaVersion !== undefined && versionObj.schemaVersion !== PROFILES_SCHEMA_VERSION) {
        return rejectActivation(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED);
      }
      if (versionObj.catalogVersion !== undefined && versionObj.catalogVersion !== PROFILES_CATALOG_VERSION) {
        return rejectActivation(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED);
      }
      if (versionObj.units !== undefined && versionObj.units !== PROFILES_UNITS) {
        return rejectActivation(PROFILE_REASONS.UNITS_UNSUPPORTED);
      }
      if (Object.prototype.hasOwnProperty.call(versionObj, 'checksum')) {
        const check = verifyProfileVersionChecksum(versionObj);
        if (!check.ok) {
          const code = check.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
          return rejectActivation(code, {}, [PROFILE_REASONS.CHECKSUM_MISMATCH]);
        }
      }
      if (versionObj.profileId !== undefined && versionObj.profileId !== rawProfileId) {
        return rejectActivation(PROFILE_REASONS.PROFILE_MISMATCH);
      }
      if (versionObj.versionId !== undefined && versionObj.versionId !== rawVersionId) {
        return rejectActivation(PROFILE_REASONS.INVALID_VERSION_IDENTITY);
      }
    }
    const profileId = rawProfileId;
    const versionId = rawVersionId;
    if (pinnedProfileId !== null && profileId !== pinnedProfileId) {
      return rejectActivation(PROFILE_REASONS.PROFILE_MISMATCH);
    }
    if (lastAppliedTarget !== null && lastAppliedTarget.profileId !== profileId) {
      return rejectActivation(PROFILE_REASONS.PROFILE_MISMATCH);
    }
    let idempotencyKey = null;
    if (fields.has('idempotencyKey') && fields.get('idempotencyKey') !== undefined && fields.get('idempotencyKey') !== null) {
      if (!isBoundedId(fields.get('idempotencyKey'))) {
        throw new ProfileValidationError('idempotencyKey must be a bounded non-empty string', PROFILE_REASONS.INVALID_REQUEST);
      }
      idempotencyKey = fields.get('idempotencyKey');
    }
    const origin = fields.get('origin') ?? PROFILE_ACTIVATION_ORIGINS.LEARNING;
    if (typeof origin !== 'string' || !ACTIVATION_ORIGIN_SET.has(origin)) {
      return rejectActivation(PROFILE_REASONS.PROVENANCE_INVALID);
    }
    if (idempotencyKey !== null && idempotencyIndex.has(idempotencyKey)) {
      const existingId = idempotencyIndex.get(idempotencyKey);
      const existing = commandsById.get(existingId);
      if (!existing) {
        idempotencyIndex.delete(idempotencyKey);
      } else {
        const sameTarget = existing.profileId === profileId
          && existing.versionId === versionId
          && existing.engineVersion === engineVersion;
        if (!sameTarget) {
          return rejectActivation(PROFILE_REASONS.STALE_VERSION, { idempotencyConflict: true });
        }
        counters.duplicates += 1;
        const rejected = existing.status === PROFILE_COMMAND_STATUSES.REJECTED;
        return deepFreeze({
          status: rejected ? PROFILE_REASONS.REJECTED : 'PUBLISHED',
          ok: !rejected,
          accepted: !rejected,
          duplicate: true,
          code: existing.rejectionCode ?? null,
          commandId: existing.commandId,
          idempotencyKey,
          command: copyCommand(existing),
        });
      }
    }
    if (pendingCommandId !== null) {
      const pending = commandsById.get(pendingCommandId);
      if (pending && pending.status === PROFILE_COMMAND_STATUSES.PENDING) {
        return rejectActivation(PROFILE_REASONS.ACTIVATION_PENDING, {
          pendingCommandId: pending.commandId,
          activateAtTick: pending.activateAtTick,
        });
      }
      pendingCommandId = null;
    }
    if (lastAppliedTarget !== null
      && lastAppliedTarget.profileId === profileId
      && lastAppliedTarget.versionId === versionId) {
      return rejectActivation(PROFILE_REASONS.STALE_VERSION);
    }
    const currentAccepted = maxKnownTick(currentTick);
    if (activateAtTick <= publishedAtTick || (currentAccepted !== null && activateAtTick <= currentAccepted)) {
      return rejectActivation(PROFILE_REASONS.NON_ADVANCING_TICK, {
        activateAtTick,
        publishedAtTick,
        currentAcceptedTick: currentAccepted,
      });
    }
    sequence += 1;
    const command = deepFreeze({
      commandId: `act:${sequence}`,
      sequence,
      idempotencyKey,
      profileId,
      versionId,
      engineVersion,
      origin,
      status: PROFILE_COMMAND_STATUSES.PENDING,
      publishedAtTick,
      activateAtTick,
      appliedAtTick: null,
      rejectionCode: null,
    });
    commandsById.set(command.commandId, command);
    history.push(command.commandId);
    if (idempotencyKey !== null) idempotencyIndex.set(idempotencyKey, command.commandId);
    pendingCommandId = command.commandId;
    lastCommandId = command.commandId;
    if (pinnedProfileId === null) pinnedProfileId = profileId;
    trimHistory();
    counters.published += 1;
    return deepFreeze({
      status: 'PUBLISHED',
      ok: true,
      accepted: true,
      duplicate: false,
      commandId: command.commandId,
      idempotencyKey,
      command: copyCommand(command),
    });
  }

  function applyAt(tick) {
    if (!isNonNegativeSafeInteger(tick)) {
      throw new ProfileValidationError('applyAt tick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    if (disposed) return rejectActivation(PROFILE_REASONS.DISPOSED);
    if (lastObservedTick === null || tick > lastObservedTick) lastObservedTick = tick;
    if (pendingCommandId === null) {
      counters.idle += 1;
      const last = lastCommandId !== null ? commandsById.get(lastCommandId) ?? null : null;
      return deepFreeze({
        status: 'IDLE',
        ok: true,
        applied: false,
        duplicate: false,
        tick: null,
        appliedAtTick: null,
        writes: 0,
        command: last ? copyCommand(last) : null,
        rollback: null,
      });
    }
    const pending = commandsById.get(pendingCommandId);
    if (!pending || pending.status !== PROFILE_COMMAND_STATUSES.PENDING) {
      pendingCommandId = null;
      counters.idle += 1;
      const last = lastCommandId !== null ? commandsById.get(lastCommandId) ?? null : null;
      return deepFreeze({
        status: 'IDLE',
        ok: true,
        applied: false,
        duplicate: false,
        tick: null,
        appliedAtTick: null,
        writes: 0,
        command: last ? copyCommand(last) : null,
        rollback: null,
      });
    }
    if (tick < pending.activateAtTick) {
      return deepFreeze({
        status: PROFILE_COMMAND_STATUSES.PENDING,
        ok: true,
        applied: false,
        duplicate: false,
        tick: null,
        activateAtTick: pending.activateAtTick,
        publishedAtTick: pending.publishedAtTick,
        appliedAtTick: null,
        writes: 0,
        command: copyCommand(pending),
        rollback: null,
      });
    }

    function rejectPlan(nestedReason, detail) {
      counters.planInvalid += 1;
      return finishRejectedCommand(
        pending,
        PROFILE_REASONS.ACTIVATION_PLAN_INVALID,
        {
          writes: 0,
          written: 0,
          rolledBack: false,
          restored: 0,
          restoredCount: 0,
          rollbackExact: true,
          tickRestored: true,
          planReason: nestedReason,
          detail: typeof detail === 'string' ? detail.slice(0, PROFILE_LIMITS.reasonCodeUnits) : null,
        },
        [nestedReason],
      );
    }

    let vehicleEntries;
    try {
      vehicleEntries = listFn.call(registry);
    } catch (error) {
      return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, error?.message);
    }
    if (!Array.isArray(vehicleEntries)) {
      return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, 'Fleet list is not an array');
    }
    const plan = [];
    const seenVehicleIds = new Set();
    const vehicleIds = [];
    let maxFleetTick = pending.activateAtTick;
    for (let index = 0; index < vehicleEntries.length; index += 1) {
      const entry = vehicleEntries[index];
      const vehicleId = typeof entry === 'string'
        ? entry
        : entry?.vehicleId ?? entry?.id ?? entry?.vehicle?.vehicleId;
      if (!isBoundedId(vehicleId)) {
        return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, `Invalid vehicle id at index ${index}`);
      }
      if (seenVehicleIds.has(vehicleId)) {
        return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, `Duplicate vehicle id ${vehicleId}`);
      }
      seenVehicleIds.add(vehicleId);
      let state;
      try {
        state = stateFn.call(registry, vehicleId);
      } catch (error) {
        return rejectPlan(PROFILE_REASONS.FLEET_STATE_UNREADABLE, error?.message);
      }
      if (!isPlainObject(state)) {
        return rejectPlan(PROFILE_REASONS.FLEET_STATE_UNREADABLE, `Missing state for ${vehicleId}`);
      }
      if (!isNonNegativeSafeInteger(state.tick)) {
        return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, `Invalid tick for ${vehicleId}`);
      }
      if (!isBoundedId(state.appliedProfileVersion)) {
        return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, `Invalid appliedProfileVersion for ${vehicleId}`);
      }
      const hasControlMode = Object.prototype.hasOwnProperty.call(state, 'controlMode');
      if (hasControlMode && !isBoundedId(state.controlMode)) {
        return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, `Invalid controlMode for ${vehicleId}`);
      }
      if (state.tick > maxFleetTick) maxFleetTick = state.tick;
      plan.push({
        vehicleId,
        tick: state.tick,
        appliedProfileVersion: state.appliedProfileVersion,
        hasControlMode,
        controlMode: hasControlMode ? state.controlMode : undefined,
      });
      vehicleIds.push(vehicleId);
    }
    const commonTick = Math.max(pending.activateAtTick, maxFleetTick);
    if (!Number.isSafeInteger(commonTick) || commonTick < 0) {
      return rejectPlan(PROFILE_REASONS.FLEET_PLAN_INVALID, 'Common tick is not a safe integer');
    }

    const written = [];
    let writeError = null;
    for (let index = 0; index < plan.length; index += 1) {
      const record = plan[index];
      try {
        updateFn.call(registry, record.vehicleId, {
          tick: commonTick,
          appliedProfileVersion: pending.versionId,
        });
        written.push(record);
      } catch (error) {
        writeError = error;
        break;
      }
    }
    if (writeError !== null) {
      counters.writeFailed += 1;
      let restored = 0;
      let allTicksRestored = true;
      const rollbackErrors = [];
      for (let index = written.length - 1; index >= 0; index -= 1) {
        const record = written[index];
        let restoredThis = false;
        let tickRestoredThis = false;
        try {
          updateFn.call(registry, record.vehicleId, {
            tick: record.tick,
            appliedProfileVersion: record.appliedProfileVersion,
            ...(record.hasControlMode ? { controlMode: record.controlMode } : {}),
          });
          restoredThis = true;
          tickRestoredThis = true;
        } catch (exactError) {
          try {
            updateFn.call(registry, record.vehicleId, {
              tick: commonTick,
              appliedProfileVersion: record.appliedProfileVersion,
              ...(record.hasControlMode ? { controlMode: record.controlMode } : {}),
            });
            restoredThis = true;
            tickRestoredThis = record.tick === commonTick;
          } catch (fallbackError) {
            rollbackErrors.push(deepFreeze({
              vehicleId: record.vehicleId,
              reason: PROFILE_REASONS.ROLLBACK_FAILED,
              detail: typeof fallbackError?.message === 'string' ? fallbackError.message.slice(0, 256) : null,
            }));
          }
        }
        if (restoredThis) restored += 1;
        if (!tickRestoredThis) allTicksRestored = false;
      }
      const rolledBack = restored === written.length;
      const tickRestored = rolledBack ? allTicksRestored : false;
      const rollbackExact = rolledBack && tickRestored;
      const rollbackSummary = deepFreeze({
        rolledBack,
        restored,
        restoredCount: restored,
        rollbackExact,
        tickRestored,
        errors: deepFreeze(rollbackErrors),
      });
      return finishRejectedCommand(
        pending,
        PROFILE_REASONS.ACTIVATION_WRITE_FAILED,
        {
          writes: written.length,
          written: written.length,
          restored,
          restoredCount: restored,
          rolledBack,
          rollbackExact,
          tickRestored,
          rollback: rollbackSummary,
          rollbackErrors: deepFreeze(rollbackErrors),
          detail: typeof writeError?.message === 'string'
            ? writeError.message.slice(0, PROFILE_LIMITS.reasonCodeUnits)
            : null,
        },
      );
    }

    const updated = deepFreeze({
      ...pending,
      status: PROFILE_COMMAND_STATUSES.APPLIED,
      appliedAtTick: commonTick,
      rejectionCode: null,
    });
    replaceCommand(updated);
    pendingCommandId = null;
    lastCommandId = updated.commandId;
    lastAppliedTick = commonTick;
    if (lastObservedTick === null || commonTick > lastObservedTick) lastObservedTick = commonTick;
    lastAppliedTarget = deepFreeze({ profileId: pending.profileId, versionId: pending.versionId });
    if (pinnedProfileId === null) pinnedProfileId = pending.profileId;
    counters.applied += 1;
    return deepFreeze({
      status: PROFILE_COMMAND_STATUSES.APPLIED,
      ok: true,
      accepted: true,
      applied: true,
      duplicate: false,
      tick: commonTick,
      appliedTick: commonTick,
      appliedAtTick: commonTick,
      activatedAtTick: pending.activateAtTick,
      late: commonTick > pending.activateAtTick,
      writes: plan.length,
      written: plan.length,
      appliedCount: plan.length,
      vehicleIds: Object.freeze(vehicleIds),
      command: copyCommand(updated),
      rollback: null,
    });
  }

  function getPendingCommand() {
    if (pendingCommandId === null) return null;
    const command = commandsById.get(pendingCommandId);
    if (!command || command.status !== PROFILE_COMMAND_STATUSES.PENDING) return null;
    return copyCommand(command);
  }

  function getCommand(commandId) {
    if (disposed || !isBoundedId(commandId)) return null;
    const command = commandsById.get(commandId);
    return command ? copyCommand(command) : null;
  }

  function listCommands() {
    if (disposed) return Object.freeze([]);
    const out = [];
    for (const id of history) {
      const command = commandsById.get(id);
      if (command) out.push(copyCommand(command));
    }
    return deepFreeze(out);
  }

  function getLastCommand() {
    if (disposed || lastCommandId === null) return null;
    const command = commandsById.get(lastCommandId);
    return command ? copyCommand(command) : null;
  }

  function getLastAppliedTarget() {
    return lastAppliedTarget ? copyFrozen(lastAppliedTarget) : null;
  }

  function stats() {
    const active = activeProfile();
    return deepFreeze({
      version: PROFILES_VERSION,
      engineVersion,
      disposed,
      pending: pendingCommandId !== null,
      history: history.length,
      published: counters.published,
      duplicates: counters.duplicates,
      applied: counters.applied,
      rejected: counters.rejected,
      idle: counters.idle,
      dropped: counters.dropped,
      planInvalid: counters.planInvalid,
      writeFailed: counters.writeFailed,
      cleared: clearedCount,
      lastAppliedTick,
      lastObservedTick,
      activeTarget: active,
      limits: Object.freeze({ maxHistory }),
    });
  }

  function clear() {
    if (disposed) return rejectedResult(PROFILE_REASONS.DISPOSED);
    const removedCommands = history.length;
    commandsById.clear();
    history.length = 0;
    idempotencyIndex.clear();
    pendingCommandId = null;
    lastCommandId = null;
    lastAppliedTarget = initialTarget ? copyFrozen(initialTarget) : null;
    lastAppliedTick = initialTick;
    lastObservedTick = initialTick;
    pinnedProfileId = configuredProfileId;
    counters = {
      published: 0,
      duplicates: 0,
      applied: 0,
      rejected: 0,
      idle: 0,
      dropped: 0,
      planInvalid: 0,
      writeFailed: 0,
    };
    clearedCount += 1;
    return deepFreeze({
      ok: true,
      status: 'CLEARED',
      cleared: true,
      removedCommands,
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true,
        status: 'DISPOSED',
        disposed: true,
        removedCommands: 0,
      });
    }
    const removedCommands = history.length;
    commandsById.clear();
    history.length = 0;
    idempotencyIndex.clear();
    pendingCommandId = null;
    lastCommandId = null;
    lastAppliedTarget = null;
    disposed = true;
    return deepFreeze({
      ok: true,
      status: 'DISPOSED',
      disposed: true,
      removedCommands,
    });
  }

  return Object.freeze({
    version: PROFILES_VERSION,
    engineVersion,
    maxHistory,
    profileSource,
    activeProfile,
    publish,
    applyAt,
    getPendingCommand,
    getCommand,
    listCommands,
    getLastCommand,
    getLastAppliedTarget,
    stats,
    clear,
    dispose,
    isDisposed: () => disposed,
  });
}

/* -------------------------------------------------------------------------- */
/* Maneuver continuity and bounded opportunity decision memo                  */
/* -------------------------------------------------------------------------- */

function readNullableBoundedString(value, field, maxLength = PROFILE_LIMITS.idCodeUnits) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isBoundedId(value, maxLength)) {
    return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, field };
  }
  return { ok: true, value };
}

function readNullableTick(value, field) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isNonNegativeSafeInteger(value)) {
    return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, field };
  }
  return { ok: true, value };
}

function readNullableFinite(value, field) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, field };
  }
  return { ok: true, value };
}

function readFreezableSnapshotValue(value, field, allowNull = true) {
  if (value === undefined || value === null) {
    if (allowNull) return { ok: true, value: null };
    return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, field };
  }
  const cloned = cloneFreezableValue(value, {
    maxDepth: 16,
    maxEntries: 1024,
    maxString: 1024,
    reason: PROFILE_REASONS.INVALID_SNAPSHOT,
  });
  if (!cloned.ok) return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, field: cloned.field ?? field };
  return { ok: true, value: cloned.value };
}

/**
 * Validate, normalize and deeply freeze a maneuver snapshot. Missing optional
 * parts are explicitly `null` (`laneChange`, `opportunity`, `manualAuthority`).
 */
export function createManeuverSnapshot(input) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) {
    throw new ProfileValidationError('Maneuver snapshot must be a plain object', PROFILE_REASONS.INVALID_SNAPSHOT);
  }
  const fields = inspected.fields;
  const allowed = new Set([
    'vehicleId', 'tick', 'position', 'speed', 'heading', 'controlMode',
    'appliedProfileVersion', 'laneChange', 'opportunity', 'manualAuthority',
  ]);
  for (const name of inspected.names) {
    if (!allowed.has(name)) {
      throw new ProfileValidationError('Unknown maneuver snapshot field', PROFILE_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  const vehicleId = fields.get('vehicleId');
  if (!isBoundedId(vehicleId)) {
    throw new ProfileValidationError('Snapshot vehicleId is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'vehicleId' });
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    throw new ProfileValidationError('Snapshot tick is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'tick' });
  }
  const position = readFreezableSnapshotValue(fields.get('position'), 'position');
  if (!position.ok) throw new ProfileValidationError('Snapshot position is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'position' });
  const speed = readNullableFinite(fields.get('speed'), 'speed');
  if (!speed.ok) throw new ProfileValidationError('Snapshot speed is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'speed' });
  const heading = readNullableFinite(fields.get('heading'), 'heading');
  if (!heading.ok) throw new ProfileValidationError('Snapshot heading is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'heading' });
  const controlMode = readNullableBoundedString(fields.get('controlMode'), 'controlMode', 64);
  if (!controlMode.ok) throw new ProfileValidationError('Snapshot controlMode is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'controlMode' });
  const appliedProfileVersion = readNullableBoundedString(fields.get('appliedProfileVersion'), 'appliedProfileVersion');
  if (!appliedProfileVersion.ok) {
    throw new ProfileValidationError('Snapshot appliedProfileVersion is invalid', PROFILE_REASONS.INVALID_SNAPSHOT, { field: 'appliedProfileVersion' });
  }

  let laneChange = null;
  const rawLane = fields.has('laneChange') ? fields.get('laneChange') : null;
  if (rawLane !== undefined && rawLane !== null) {
    const laneInspected = inspectPlainRecord(rawLane);
    if (!laneInspected.ok) throw new ProfileValidationError('laneChange must be a plain object or null', PROFILE_REASONS.INVALID_SNAPSHOT);
    const lf = laneInspected.fields;
    const laneAllowed = new Set([
      'phase', 'targetLane', 'targetLaneId', 'startedTick', 'progress',
      'lastChangeTick', 'cooldownTick', 'lastChangeOrCooldownTick',
    ]);
    for (const name of laneInspected.names) {
      if (!laneAllowed.has(name)) {
        throw new ProfileValidationError('Unknown laneChange field', PROFILE_REASONS.UNKNOWN_FIELD, { field: `laneChange.${name}` });
      }
    }
    const phase = readNullableBoundedString(lf.get('phase'), 'laneChange.phase', 64);
    if (!phase.ok) throw new ProfileValidationError('laneChange phase invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const targetLane = readFreezableSnapshotValue(lf.get('targetLane') ?? lf.get('targetLaneId'), 'laneChange.targetLane');
    if (!targetLane.ok) throw new ProfileValidationError('laneChange targetLane invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const startedTick = readNullableTick(lf.get('startedTick'), 'laneChange.startedTick');
    if (!startedTick.ok) throw new ProfileValidationError('laneChange startedTick invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const progress = readNullableFinite(lf.get('progress'), 'laneChange.progress');
    if (!progress.ok) throw new ProfileValidationError('laneChange progress invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const lastChangeTick = readNullableTick(lf.get('lastChangeTick'), 'laneChange.lastChangeTick');
    if (!lastChangeTick.ok) throw new ProfileValidationError('laneChange lastChangeTick invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const cooldownTick = readNullableTick(
      lf.get('cooldownTick') ?? lf.get('lastChangeOrCooldownTick'),
      'laneChange.cooldownTick',
    );
    if (!cooldownTick.ok) throw new ProfileValidationError('laneChange cooldownTick invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    laneChange = {
      phase: phase.value,
      targetLane: targetLane.value,
      startedTick: startedTick.value,
      progress: progress.value,
      lastChangeTick: lastChangeTick.value,
      cooldownTick: cooldownTick.value,
    };
  }

  let opportunity = null;
  const rawOpportunity = fields.has('opportunity') ? fields.get('opportunity') : null;
  if (rawOpportunity !== undefined && rawOpportunity !== null) {
    const oppInspected = inspectPlainRecord(rawOpportunity);
    if (!oppInspected.ok) throw new ProfileValidationError('opportunity must be a plain object or null', PROFILE_REASONS.INVALID_SNAPSHOT);
    const of = oppInspected.fields;
    const oppAllowed = new Set(['opportunityId', 'occurrence', 'decision', 'sampledTick', 'profileVersion']);
    for (const name of oppInspected.names) {
      if (!oppAllowed.has(name)) {
        throw new ProfileValidationError('Unknown opportunity field', PROFILE_REASONS.UNKNOWN_FIELD, { field: `opportunity.${name}` });
      }
    }
    const opportunityId = readNullableBoundedString(of.get('opportunityId'), 'opportunity.opportunityId');
    if (!opportunityId.ok) throw new ProfileValidationError('opportunity id invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const occurrence = readNullableTick(of.get('occurrence'), 'opportunity.occurrence');
    if (!occurrence.ok) throw new ProfileValidationError('opportunity occurrence invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const decision = readFreezableSnapshotValue(of.get('decision'), 'opportunity.decision');
    if (!decision.ok) throw new ProfileValidationError('opportunity decision invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const sampledTick = readNullableTick(of.get('sampledTick'), 'opportunity.sampledTick');
    if (!sampledTick.ok) throw new ProfileValidationError('opportunity sampledTick invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const profileVersion = readNullableBoundedString(of.get('profileVersion'), 'opportunity.profileVersion');
    if (!profileVersion.ok) throw new ProfileValidationError('opportunity profileVersion invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    opportunity = {
      opportunityId: opportunityId.value,
      occurrence: occurrence.value,
      decision: decision.value,
      sampledTick: sampledTick.value,
      profileVersion: profileVersion.value,
    };
  }

  let manualAuthority = null;
  const rawManual = fields.has('manualAuthority') ? fields.get('manualAuthority') : null;
  if (rawManual !== undefined && rawManual !== null) {
    const manualInspected = inspectPlainRecord(rawManual);
    if (!manualInspected.ok) throw new ProfileValidationError('manualAuthority must be a plain object or null', PROFILE_REASONS.INVALID_SNAPSHOT);
    const mf = manualInspected.fields;
    const manualAllowed = new Set(['seat', 'mode', 'heldCommand']);
    for (const name of manualInspected.names) {
      if (!manualAllowed.has(name)) {
        throw new ProfileValidationError('Unknown manualAuthority field', PROFILE_REASONS.UNKNOWN_FIELD, { field: `manualAuthority.${name}` });
      }
    }
    const seat = readFreezableSnapshotValue(mf.get('seat'), 'manualAuthority.seat');
    if (!seat.ok) throw new ProfileValidationError('manualAuthority seat invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const mode = readNullableBoundedString(mf.get('mode'), 'manualAuthority.mode', 64);
    if (!mode.ok) throw new ProfileValidationError('manualAuthority mode invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    const heldCommand = readFreezableSnapshotValue(mf.get('heldCommand'), 'manualAuthority.heldCommand');
    if (!heldCommand.ok) throw new ProfileValidationError('manualAuthority heldCommand invalid', PROFILE_REASONS.INVALID_SNAPSHOT);
    manualAuthority = {
      seat: seat.value,
      mode: mode.value,
      heldCommand: heldCommand.value,
    };
  }

  return deepFreeze({
    vehicleId,
    tick,
    position: position.value,
    speed: speed.value,
    heading: heading.value,
    controlMode: controlMode.value,
    appliedProfileVersion: appliedProfileVersion.value,
    laneChange,
    opportunity,
    manualAuthority,
  });
}

/**
 * Compare before/after maneuver snapshots at the activation tick with exact
 * equality (Object.is, tolerance 0). Only `appliedProfileVersion` and `tick`
 * may differ; everything else yields closed violation codes. `expectedProfileVersion`
 * confirms that the activation target was actually applied.
 */
export function compareManeuverSnapshots(beforeInput, afterInput, options = {}) {
  const before = createManeuverSnapshot(beforeInput);
  const after = createManeuverSnapshot(afterInput);
  if (!isPlainObject(options)) {
    throw new ProfileValidationError('compare options must be a plain object', PROFILE_REASONS.INVALID_INPUT);
  }
  let expectedProfileVersion = null;
  if (options.expectedProfileVersion !== undefined && options.expectedProfileVersion !== null) {
    if (!isBoundedId(options.expectedProfileVersion)) {
      throw new ProfileValidationError('expectedProfileVersion must be a bounded string', PROFILE_REASONS.INVALID_INPUT);
    }
    expectedProfileVersion = options.expectedProfileVersion;
  }
  if (options.expectedTick !== undefined && options.expectedTick !== null && !isNonNegativeSafeInteger(options.expectedTick)) {
    throw new ProfileValidationError('expectedTick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
  }
  const violationSet = new Set();
  if (!valuesExactlyEqual(before.position, after.position)) violationSet.add(PROFILE_REASONS.POSITION_CHANGED);
  if (!valuesExactlyEqual(before.speed, after.speed)) violationSet.add(PROFILE_REASONS.SPEED_CHANGED);
  if (!valuesExactlyEqual(before.heading, after.heading)) violationSet.add(PROFILE_REASONS.HEADING_CHANGED);
  if (!valuesExactlyEqual(before.controlMode, after.controlMode)) violationSet.add(PROFILE_REASONS.CONTROL_MODE_CHANGED);
  if (!valuesExactlyEqual(before.laneChange, after.laneChange)) violationSet.add(PROFILE_REASONS.LANE_CHANGE_CANCELLED);
  if (!valuesExactlyEqual(before.manualAuthority, after.manualAuthority)) {
    violationSet.add(PROFILE_REASONS.MANUAL_COMMAND_OVERRIDDEN);
  }
  if (!valuesExactlyEqual(before.opportunity, after.opportunity)) violationSet.add(PROFILE_REASONS.OPPORTUNITY_RESAMPLED);
  if (expectedProfileVersion !== null) {
    if (!Object.is(after.appliedProfileVersion, expectedProfileVersion)) {
      violationSet.add(PROFILE_REASONS.VERSION_NOT_APPLIED);
    }
  } else if (Object.is(after.appliedProfileVersion, before.appliedProfileVersion)) {
    violationSet.add(PROFILE_REASONS.VERSION_NOT_APPLIED);
  }
  if (options.expectedTick !== undefined && options.expectedTick !== null
    && !Object.is(after.tick, options.expectedTick)) {
    // Expected activation tick mismatch is a continuity violation; the applied
    // tick is part of the activation report, reported here when requested.
    violationSet.add(PROFILE_REASONS.VERSION_NOT_APPLIED);
  }
  const violations = Object.freeze(
    CONTINUITY_VIOLATION_ORDER.filter((code) => violationSet.has(code)),
  );
  const ok = violations.length === 0;
  return deepFreeze({
    ok,
    status: ok ? 'VALID' : 'BLOCKED',
    vehicleId: after.vehicleId,
    tick: after.tick,
    beforeTick: before.tick,
    expectedProfileVersion,
    appliedProfileVersion: after.appliedProfileVersion,
    violations,
    violationCount: violations.length,
  });
}

/**
 * Combined apply-and-continuity operation: captures snapshots before and after
 * `controller.applyAt(tick)`. Returns `APPLIED` only when the activation
 * applied and every snapshot pair is violation-free; otherwise `BLOCKED` while
 * preserving the real activation report unchanged (writes are never undone by
 * the guard). Pending/idle/rejected activation statuses are passed through.
 */
export function applyActivationWithContinuity(controller, tick, captureSnapshots, options = {}) {
  if (!controller || typeof controller !== 'object' || typeof controller.applyAt !== 'function') {
    throw new ProfileValidationError('controller.applyAt is required', PROFILE_REASONS.INVALID_INPUT);
  }
  if (typeof captureSnapshots !== 'function') {
    throw new ProfileValidationError('captureSnapshots must be a function', PROFILE_REASONS.INVALID_INPUT);
  }
  const normalizeCapture = (raw) => {
    const list = Array.isArray(raw) ? raw : [raw];
    if (list.length === 0) {
      throw new ProfileValidationError('Snapshot capture returned no snapshots', PROFILE_REASONS.INVALID_SNAPSHOT);
    }
    const normalized = list.map((item) => createManeuverSnapshot(item));
    const ids = new Set();
    for (const snapshot of normalized) {
      if (ids.has(snapshot.vehicleId)) {
        throw new ProfileValidationError('Duplicate snapshot vehicleId', PROFILE_REASONS.INVALID_SNAPSHOT);
      }
      ids.add(snapshot.vehicleId);
    }
    return normalized;
  };
  const beforeSnapshots = normalizeCapture(captureSnapshots());
  const activation = controller.applyAt(tick);
  if (!activation || activation.status !== PROFILE_COMMAND_STATUSES.APPLIED) {
    const status = activation?.status ?? PROFILE_REASONS.REJECTED;
    return deepFreeze({
      ok: activation ? activation.ok !== false : false,
      status,
      applied: false,
      blocked: false,
      activation,
      violations: Object.freeze([]),
      violationCount: 0,
      snapshotsChecked: 0,
      reports: Object.freeze([]),
    });
  }
  const afterSnapshots = normalizeCapture(captureSnapshots());
  if (beforeSnapshots.length !== afterSnapshots.length) {
    throw new ProfileValidationError('Snapshot vehicle set changed across activation', PROFILE_REASONS.INVALID_SNAPSHOT);
  }
  const afterByVehicle = new Map(afterSnapshots.map((snapshot) => [snapshot.vehicleId, snapshot]));
  const expectedProfileVersion = options.expectedProfileVersion
    ?? activation.command?.versionId
    ?? null;
  const reports = [];
  const violationSet = new Set();
  for (const before of beforeSnapshots) {
    const after = afterByVehicle.get(before.vehicleId);
    if (!after) {
      throw new ProfileValidationError('Snapshot vehicle set changed across activation', PROFILE_REASONS.INVALID_SNAPSHOT);
    }
    afterByVehicle.delete(before.vehicleId);
    const report = compareManeuverSnapshots(before, after, {
      expectedProfileVersion,
      ...(options.expectedTick !== undefined ? { expectedTick: options.expectedTick } : {}),
    });
    reports.push(report);
    for (const violation of report.violations) violationSet.add(violation);
  }
  if (afterByVehicle.size > 0) {
    throw new ProfileValidationError('Snapshot vehicle set changed across activation', PROFILE_REASONS.INVALID_SNAPSHOT);
  }
  const violations = Object.freeze(
    CONTINUITY_VIOLATION_ORDER.filter((code) => violationSet.has(code)),
  );
  const applied = true;
  const blocked = violations.length > 0;
  return deepFreeze({
    ok: !blocked,
    status: blocked ? 'BLOCKED' : 'APPLIED',
    applied,
    blocked,
    activation,
    violations,
    violationCount: violations.length,
    snapshotsChecked: reports.length,
    reports,
  });
}

/**
 * Bounded FIFO opportunity decision memo. Key is
 * `${vehicleId}\0${opportunityId}\0${occurrence}` (never tick or profile
 * version): the first call samples exactly once and retains the decision,
 * sampled tick and profile version; cache hits never call the sampler again.
 */
export function createOpportunityDecisionMemo(options = {}) {
  if (!isPlainObject(options)) {
    throw new ProfileValidationError('createOpportunityDecisionMemo options must be a plain object', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const rawMax = options.maxEntries ?? PROFILE_LIMITS.maxOpportunityMemoEntries;
  if (!Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > PROFILE_LIMITS.maxOpportunityMemoEntriesMax) {
    throw new ProfileValidationError(
      `maxEntries must be a safe integer in [1, ${PROFILE_LIMITS.maxOpportunityMemoEntriesMax}]`,
      PROFILE_REASONS.INVALID_OPTIONS,
    );
  }
  const maxEntries = rawMax;
  const entries = new Map();
  let disposed = false;
  let clearedCount = 0;
  let counters = { hits: 0, misses: 0, evictions: 0, samples: 0, cleared: 0 };

  const memoKey = (vehicleId, opportunityId, occurrence) => `${vehicleId}\u0000${opportunityId}\u0000${occurrence}`;

  function decide(request, sampler) {
    if (disposed) {
      throw new ProfileValidationError('Opportunity decision memo disposed', PROFILE_REASONS.DISPOSED);
    }
    if (!isPlainObject(request)) {
      throw new ProfileValidationError('decide request must be a plain object', PROFILE_REASONS.INVALID_INPUT);
    }
    if (typeof sampler !== 'function') {
      throw new ProfileValidationError('sampler must be a function', PROFILE_REASONS.INVALID_SAMPLER);
    }
    const vehicleId = request.vehicleId;
    const opportunityId = request.opportunityId;
    const occurrence = request.occurrence ?? 0;
    const tick = request.tick;
    const profileVersion = request.profileVersion;
    if (!isBoundedId(vehicleId)) {
      throw new ProfileValidationError('vehicleId must be a bounded string', PROFILE_REASONS.INVALID_IDENTITY);
    }
    if (!isBoundedId(opportunityId)) {
      throw new ProfileValidationError('opportunityId must be a bounded string', PROFILE_REASONS.INVALID_IDENTITY);
    }
    if (!isNonNegativeSafeInteger(occurrence)) {
      throw new ProfileValidationError('occurrence must be a non-negative safe integer', PROFILE_REASONS.INVALID_IDENTITY);
    }
    if (!isNonNegativeSafeInteger(tick)) {
      throw new ProfileValidationError('tick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    if (!isBoundedId(profileVersion)) {
      throw new ProfileValidationError('profileVersion must be a bounded string', PROFILE_REASONS.INVALID_IDENTITY);
    }
    const key = memoKey(vehicleId, opportunityId, occurrence);
    const cached = entries.get(key);
    if (cached) {
      counters.hits += 1;
      return deepFreeze({
        ...cached,
        hit: true,
        sampled: false,
        miss: false,
      });
    }
    counters.misses += 1;
    const sampleRequest = deepFreeze({
      vehicleId,
      opportunityId,
      occurrence,
      tick,
      profileVersion,
    });
    const decisionRaw = sampler(sampleRequest);
    const decisionClone = cloneFreezableValue(decisionRaw, {
      maxDepth: 16,
      maxEntries: 1024,
      maxString: 4096,
      reason: PROFILE_REASONS.INVALID_SNAPSHOT,
    });
    if (!decisionClone.ok) {
      throw new ProfileValidationError('Sampler decision is not a freezable value', PROFILE_REASONS.INVALID_SNAPSHOT);
    }
    counters.samples += 1;
    const entry = deepFreeze({
      vehicleId,
      opportunityId,
      occurrence,
      tick,
      profileVersion,
      decision: decisionClone.value,
    });
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      entries.delete(oldestKey);
      counters.evictions += 1;
    }
    entries.set(key, entry);
    return deepFreeze({
      ...entry,
      hit: false,
      sampled: true,
      miss: true,
    });
  }

  function get(request) {
    if (disposed) return null;
    if (!isPlainObject(request)) return null;
    const vehicleId = request.vehicleId;
    const opportunityId = request.opportunityId;
    const occurrence = request.occurrence ?? 0;
    if (!isBoundedId(vehicleId) || !isBoundedId(opportunityId) || !isNonNegativeSafeInteger(occurrence)) return null;
    const cached = entries.get(memoKey(vehicleId, opportunityId, occurrence));
    if (!cached) return null;
    return deepFreeze({ ...cached, hit: true, sampled: false, miss: false });
  }

  function size() {
    return entries.size;
  }

  function stats() {
    return deepFreeze({
      maxEntries,
      entries: entries.size,
      disposed,
      hits: counters.hits,
      misses: counters.misses,
      evictions: counters.evictions,
      samples: counters.samples,
      cleared: counters.cleared,
    });
  }

  function clear() {
    if (disposed) return rejectedResult(PROFILE_REASONS.DISPOSED);
    const removedEntries = entries.size;
    entries.clear();
    counters = { hits: 0, misses: 0, evictions: 0, samples: 0, cleared: counters.cleared + 1 };
    clearedCount += 1;
    return deepFreeze({
      ok: true,
      status: 'CLEARED',
      cleared: true,
      removedEntries,
    });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, status: 'DISPOSED', disposed: true, removedEntries: 0 });
    const removedEntries = entries.size;
    entries.clear();
    disposed = true;
    return deepFreeze({ ok: true, status: 'DISPOSED', disposed: true, removedEntries });
  }

  return Object.freeze({
    version: PROFILES_VERSION,
    maxEntries,
    decide,
    get,
    size,
    stats,
    clear,
    dispose,
    isDisposed: () => disposed,
  });
}

/* -------------------------------------------------------------------------- */
/* Restore, reset-style, import and new-profile path helpers                  */
/* -------------------------------------------------------------------------- */

function findBaseVersion(store, profileId) {
  if (!isBoundedId(profileId)) return null;
  const list = store.listVersions(profileId);
  for (const version of list) {
    if (version.parentVersionId === null && version.depth === 0) return version;
  }
  return null;
}

function verifyStoreVersionTarget(store, versionId, { profileId = null, engineVersion = null } = {}) {
  if (!isBoundedId(versionId)) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.INVALID_VERSION_ID,
      reasons: Object.freeze([PROFILE_REASONS.INVALID_VERSION_ID]),
      version: null,
      versionId: null,
    });
  }
  const version = store.getVersion(versionId);
  if (!version) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.VERSION_NOT_FOUND,
      reasons: Object.freeze([PROFILE_REASONS.VERSION_NOT_FOUND]),
      version: null,
      versionId,
    });
  }
  if (profileId !== null && version.profileId !== profileId) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.PROFILE_MISMATCH,
      reasons: Object.freeze([PROFILE_REASONS.PROFILE_MISMATCH]),
      version: null,
      versionId,
    });
  }
  if (engineVersion !== null && version.engineVersion !== engineVersion) {
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: PROFILE_REASONS.ENGINE_MISMATCH,
      reasons: Object.freeze([PROFILE_REASONS.ENGINE_MISMATCH]),
      version: null,
      versionId,
    });
  }
  const checksum = verifyProfileVersionChecksum(version);
  if (!checksum.ok) {
    const code = checksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
    const reasonCode = Object.values(PROFILE_REASONS).includes(code) ? code : PROFILE_REASONS.CHECKSUM_MISMATCH;
    return deepFreeze({
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      code: reasonCode,
      reasons: Object.freeze([reasonCode]),
      version: null,
      versionId,
      checksum,
    });
  }
  return deepFreeze({
    ok: true,
    status: 'READY',
    version: copyFrozen(version),
    versionId,
    profileId: version.profileId,
    versionChecksum: version.checksum,
    parameters: copyFrozen(version.parameters),
  });
}

/**
 * Pure restore target resolution: verifies the version exists, belongs to the
 * profile, matches the engine and has a valid checksum. The immutable version
 * is targeted in place (store count and checksums stay identical). An already
 * active target returns `ALREADY_ACTIVE` and opens no barrier.
 */
export function restoreProfileVersion(store, request = {}) {
  if (!store || typeof store.getVersion !== 'function' || typeof store.listVersions !== 'function') {
    throw new ProfileValidationError('A profile store is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    throw new ProfileValidationError('restore request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
  }
  const fields = inspected.fields;
  const engineVersion = fields.get('engineVersion') ?? store.engineVersion ?? null;
  if (!isBoundedId(engineVersion)) {
    return rejectedResult(PROFILE_REASONS.INVALID_OPTIONS);
  }
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId)) return rejectedResult(PROFILE_REASONS.INVALID_PROFILE_ID);
  const versionId = fields.get('versionId');
  const verified = verifyStoreVersionTarget(store, versionId, { profileId, engineVersion });
  if (!verified.ok) {
    return deepFreeze({
      ...verified,
      path: PROFILE_BARRIER_PATHS.RESTORE,
      provenance: PROFILE_BARRIER_PATHS.RESTORE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
    });
  }
  const activeProfileId = fields.has('activeProfileId') ? fields.get('activeProfileId') : null;
  const activeVersionId = fields.has('activeVersionId') ? fields.get('activeVersionId') : null;
  const baseVersionId = fields.has('baseVersionId') ? fields.get('baseVersionId') : null;
  const sameProfileActive = activeProfileId === null || activeProfileId === undefined || activeProfileId === profileId;
  if (sameProfileActive && activeVersionId !== null && activeVersionId !== undefined
    && activeVersionId === verified.versionId) {
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.ALREADY_ACTIVE,
      alreadyActive: true,
      noBarrier: true,
      path: PROFILE_BARRIER_PATHS.RESTORE,
      provenance: PROFILE_BARRIER_PATHS.RESTORE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
      profileId,
      targetVersionId: verified.versionId,
      versionId: verified.versionId,
      version: verified.version,
      versionChecksum: verified.versionChecksum,
      parameters: verified.parameters,
    });
  }
  if (baseVersionId !== null && baseVersionId !== undefined && baseVersionId === verified.versionId) {
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.SAME_TARGET,
      sameTarget: true,
      noBarrier: true,
      noOp: true,
      path: PROFILE_BARRIER_PATHS.RESTORE,
      provenance: PROFILE_BARRIER_PATHS.RESTORE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
      profileId,
      targetVersionId: verified.versionId,
      versionId: verified.versionId,
      version: verified.version,
      versionChecksum: verified.versionChecksum,
      parameters: verified.parameters,
    });
  }
  return deepFreeze({
    ok: true,
    status: 'READY',
    alreadyActive: false,
    sameTarget: false,
    noBarrier: false,
    path: PROFILE_BARRIER_PATHS.RESTORE,
    provenance: PROFILE_BARRIER_PATHS.RESTORE,
    barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
    activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    storeEffect: 'NONE',
    progressionCalls: 0,
    profileId,
    targetVersionId: verified.versionId,
    versionId: verified.versionId,
    version: verified.version,
    versionChecksum: verified.versionChecksum,
    parameters: verified.parameters,
  });
}

/**
 * Pure style-reset target resolution: targets the profile's base/system
 * version (root, depth 0) through a RESTORE barrier without creating a learned
 * version. Never calls or accepts a progression port; `progressionCalls` is
 * always exactly 0 (XP, level, missions and challenges stay untouched).
 */
export function resetStyleTarget(store, request = {}) {
  if (!store || typeof store.getVersion !== 'function' || typeof store.listVersions !== 'function') {
    throw new ProfileValidationError('A profile store is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    throw new ProfileValidationError('reset request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
  }
  const fields = inspected.fields;
  const engineVersion = fields.get('engineVersion') ?? store.engineVersion ?? null;
  if (!isBoundedId(engineVersion)) return rejectedResult(PROFILE_REASONS.INVALID_OPTIONS);
  const profileId = fields.get('profileId');
  if (!isBoundedId(profileId)) return rejectedResult(PROFILE_REASONS.INVALID_PROFILE_ID);
  const base = findBaseVersion(store, profileId);
  if (!base) {
    return deepFreeze({
      ...rejectedResult(PROFILE_REASONS.BASE_NOT_FOUND),
      path: PROFILE_BARRIER_PATHS.RESET_STYLE,
      provenance: PROFILE_BARRIER_PATHS.RESET_STYLE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
    });
  }
  const verified = verifyStoreVersionTarget(store, base.versionId, { profileId, engineVersion });
  if (!verified.ok) {
    return deepFreeze({
      ...verified,
      path: PROFILE_BARRIER_PATHS.RESET_STYLE,
      provenance: PROFILE_BARRIER_PATHS.RESET_STYLE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
    });
  }
  const activeProfileId = fields.has('activeProfileId') ? fields.get('activeProfileId') : null;
  const activeVersionId = fields.has('activeVersionId') ? fields.get('activeVersionId') : null;
  const baseVersionId = fields.has('baseVersionId') ? fields.get('baseVersionId') : null;
  const sameProfileActive = activeProfileId === null || activeProfileId === undefined || activeProfileId === profileId;
  if (sameProfileActive && activeVersionId !== null && activeVersionId !== undefined
    && activeVersionId === verified.versionId) {
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.ALREADY_ACTIVE,
      alreadyActive: true,
      noBarrier: true,
      path: PROFILE_BARRIER_PATHS.RESET_STYLE,
      provenance: PROFILE_BARRIER_PATHS.RESET_STYLE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
      profileId,
      targetVersionId: verified.versionId,
      versionId: verified.versionId,
      version: verified.version,
      versionChecksum: verified.versionChecksum,
      parameters: verified.parameters,
      baseVersionId: verified.versionId,
    });
  }
  if (baseVersionId !== null && baseVersionId !== undefined && baseVersionId === verified.versionId) {
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.SAME_TARGET,
      sameTarget: true,
      noBarrier: true,
      noOp: true,
      path: PROFILE_BARRIER_PATHS.RESET_STYLE,
      provenance: PROFILE_BARRIER_PATHS.RESET_STYLE,
      barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      storeEffect: 'NONE',
      progressionCalls: 0,
      profileId,
      targetVersionId: verified.versionId,
      versionId: verified.versionId,
      version: verified.version,
      versionChecksum: verified.versionChecksum,
      parameters: verified.parameters,
      baseVersionId: verified.versionId,
    });
  }
  return deepFreeze({
    ok: true,
    status: 'READY',
    alreadyActive: false,
    sameTarget: false,
    noBarrier: false,
    path: PROFILE_BARRIER_PATHS.RESET_STYLE,
    provenance: PROFILE_BARRIER_PATHS.RESET_STYLE,
    barrierReason: PROFILE_BARRIER_REASONS.RESTORE,
    activationOrigin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    storeEffect: 'NONE',
    progressionCalls: 0,
    profileId,
    targetVersionId: verified.versionId,
    versionId: verified.versionId,
    version: verified.version,
    versionChecksum: verified.versionChecksum,
    parameters: verified.parameters,
    baseVersionId: verified.versionId,
  });
}

function rejectedImport(code, reasons = null, extras = {}) {
  const nested = Array.isArray(reasons) ? reasons : [];
  const normalized = normalizeReasonList([code, ...nested]);
  const out = {
    ok: false,
    status: PROFILE_REASONS.REJECTED,
    accepted: false,
    code,
    reason: code,
    reasons: normalized.length > 0 ? normalized : Object.freeze([code]),
    nestedReasons: Object.freeze([...new Set(nested)]),
    created: false,
    deduplicated: false,
    existing: false,
    versionId: null,
    version: null,
    storeEffect: 'NONE',
    path: PROFILE_BARRIER_PATHS.IMPORT,
    provenance: PROFILE_BARRIER_PATHS.IMPORT,
    barrierReason: PROFILE_BARRIER_REASONS.IMPORT,
    activationOrigin: PROFILE_ACTIVATION_ORIGINS.IMPORT,
    progressionCalls: 0,
  };
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function sanitizeImportEvidenceMap(raw, parameterKeys, label) {
  if (raw === undefined || raw === null) return { ok: true, map: new Map() };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok || inspected.names.length > 80) {
    return { ok: false, code: PROFILE_REASONS.EVIDENCE_INVALID, field: label };
  }
  const keySet = new Set(parameterKeys);
  const map = new Map();
  for (const name of inspected.names) {
    if (!keySet.has(name)) {
      return { ok: false, code: PROFILE_REASONS.UNKNOWN_FIELD, field: `${label}.${name}` };
    }
    const entryRaw = inspected.fields.get(name);
    if (entryRaw === undefined || entryRaw === null) continue;
    const entryInspected = inspectPlainRecord(entryRaw);
    if (!entryInspected.ok) {
      return { ok: false, code: PROFILE_REASONS.PROVENANCE_INVALID, field: `${label}.${name}` };
    }
    const ef = entryInspected.fields;
    if (ef.has('origin') && ef.get('origin') !== undefined && ef.get('origin') !== null) {
      const origin = ef.get('origin');
      if (typeof origin !== 'string' || !IMPORT_PROVENANCE_ORIGIN_SET.has(origin)) {
        return { ok: false, code: PROFILE_REASONS.PROVENANCE_INVALID, field: `${label}.${name}.origin` };
      }
    }
    let evidence = null;
    if (ef.has('evidence') && ef.get('evidence') !== undefined && ef.get('evidence') !== null) {
      const cloned = cloneFreezableValue(ef.get('evidence'), {
        maxDepth: PROFILE_LIMITS.maxEvidenceDepth,
        maxEntries: PROFILE_LIMITS.maxEvidenceEntries,
        maxString: PROFILE_LIMITS.maxEvidenceStringCodeUnits,
        reason: PROFILE_REASONS.EVIDENCE_INVALID,
      });
      if (!cloned.ok || !isPlainObject(cloned.value)) {
        return { ok: false, code: PROFILE_REASONS.EVIDENCE_INVALID, field: `${label}.${name}.evidence` };
      }
      evidence = cloned.value;
    }
    let reason = null;
    if (ef.has('reason') && ef.get('reason') !== undefined && ef.get('reason') !== null) {
      if (!isBoundedId(ef.get('reason'), PROFILE_LIMITS.reasonCodeUnits)) {
        return { ok: false, code: PROFILE_REASONS.INVALID_FIELD, field: `${label}.${name}.reason` };
      }
      reason = ef.get('reason');
    }
    map.set(name, { origin: ef.get('origin') ?? null, evidence, reason });
  }
  return { ok: true, map };
}

/**
 * Validate an imported profile payload and derive one new immutable version
 * through the store with an explicit parent. Validation is complete before any
 * store write: schema/catalog/units, SI catalog keys/ranges (no R extension
 * keys), source checksum when a full `sourceVersion` is supplied, parent
 * profile/engine and provenance (`IMPORTED`/`BASE` only; never fabricates
 * `LEARNED`). Invalid input is rejected with no store write and no history
 * change. A newer/unknown schema or catalog is refused before interpreting any
 * value; unavailable migration is reported as `MIGRATION_UNAVAILABLE` while
 * existing history remains untouched. Re-importing the same source version id
 * with matching valid values returns the existing version idempotently
 * (`IDEMPOTENT`) or `ALREADY_ACTIVE` when it is the active target.
 */
export function importValidatedProfile(store, request = {}) {
  if (!store || typeof store.getVersion !== 'function' || typeof store.derive !== 'function') {
    throw new ProfileValidationError('A profile store is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    throw new ProfileValidationError('import request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
  }
  const fields = inspected.fields;
  const allowed = new Set([
    'sourceVersion', 'profileId', 'engineVersion', 'schemaVersion', 'catalogVersion', 'units',
    'parameters', 'sourceParameters', 'provenance', 'origin', 'evidenceByParameter',
    'parentVersionId', 'baseVersionId', 'versionId', 'requestedVersionId', 'profileVersionId',
    'segmentId', 'interventionId', 'reason', 'createdAt', 'createdTick',
    'activeProfileId', 'activeVersionId', 'checksum',
  ]);
  for (const name of inspected.names) {
    if (!allowed.has(name)) return rejectedImport(PROFILE_REASONS.UNKNOWN_FIELD, [PROFILE_REASONS.UNKNOWN_FIELD], { field: name });
  }
  const rawSource = fields.has('sourceVersion') ? fields.get('sourceVersion') : null;
  const hasSource = rawSource !== undefined && rawSource !== null;
  let source = null;
  if (hasSource) {
    const sourceInspected = inspectPlainRecord(rawSource);
    if (!sourceInspected.ok) return rejectedImport(PROFILE_REASONS.SOURCE_VERSION_INVALID, [PROFILE_REASONS.SOURCE_VERSION_INVALID]);
    source = rawSource;
    if (!Object.prototype.hasOwnProperty.call(source, 'checksum') || source.checksum === undefined || source.checksum === null) {
      return rejectedImport(PROFILE_REASONS.CHECKSUM_MISSING, [PROFILE_REASONS.CHECKSUM_MISSING]);
    }
    const checksum = verifyProfileVersionChecksum(source);
    if (!checksum.ok) {
      const code = checksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
      return rejectedImport(code, [PROFILE_REASONS.CHECKSUM_MISMATCH], { checksum });
    }
  }
  const requestProfileId = fields.has('profileId') ? fields.get('profileId') : null;
  const sourceProfileId = source !== null ? source.profileId : null;
  if (requestProfileId !== null && requestProfileId !== undefined && !isBoundedId(requestProfileId)) {
    return rejectedImport(PROFILE_REASONS.INVALID_PROFILE_ID);
  }
  if (source !== null && !isBoundedId(sourceProfileId)) {
    return rejectedImport(PROFILE_REASONS.INVALID_PROFILE_ID);
  }
  if (source !== null && requestProfileId !== null && requestProfileId !== undefined
    && requestProfileId !== sourceProfileId) {
    return rejectedImport(PROFILE_REASONS.PROFILE_MISMATCH);
  }
  const profileId = requestProfileId ?? sourceProfileId;
  if (!isBoundedId(profileId)) return rejectedImport(PROFILE_REASONS.INVALID_PROFILE_ID);

  // Compatibility gate before interpreting any parameter value.
  const schemaVersion = source !== null
    ? source.schemaVersion
    : (fields.has('schemaVersion') ? fields.get('schemaVersion') : PROFILES_SCHEMA_VERSION);
  if (schemaVersion !== PROFILES_SCHEMA_VERSION) {
    if (typeof schemaVersion === 'number' && Number.isFinite(schemaVersion)
      && schemaVersion < PROFILES_SCHEMA_VERSION) {
      return rejectedImport(PROFILE_REASONS.MIGRATION_UNAVAILABLE, [PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED]);
    }
    return rejectedImport(PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED, [PROFILE_REASONS.SCHEMA_VERSION_UNSUPPORTED]);
  }
  const catalogVersion = source !== null
    ? source.catalogVersion
    : (fields.has('catalogVersion') ? fields.get('catalogVersion') : PROFILES_CATALOG_VERSION);
  if (catalogVersion !== PROFILES_CATALOG_VERSION) {
    if (typeof catalogVersion === 'number' && Number.isFinite(catalogVersion)
      && catalogVersion < PROFILES_CATALOG_VERSION) {
      return rejectedImport(PROFILE_REASONS.MIGRATION_UNAVAILABLE, [PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED]);
    }
    return rejectedImport(PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED, [PROFILE_REASONS.CATALOG_VERSION_UNSUPPORTED]);
  }
  const units = source !== null
    ? source.units
    : (fields.has('units') ? fields.get('units') : PROFILES_UNITS);
  if (units !== PROFILES_UNITS) {
    return rejectedImport(PROFILE_REASONS.UNITS_UNSUPPORTED, [PROFILE_REASONS.UNITS_UNSUPPORTED]);
  }
  const storeEngineVersion = store.engineVersion;
  const requestEngineVersion = fields.has('engineVersion') ? fields.get('engineVersion') : null;
  const resolvedEngine = source !== null
    ? source.engineVersion
    : (requestEngineVersion ?? storeEngineVersion);
  if (!isBoundedId(resolvedEngine)) return rejectedImport(PROFILE_REASONS.ENGINE_MISMATCH, [PROFILE_REASONS.ENGINE_MISMATCH]);
  if (resolvedEngine !== storeEngineVersion) return rejectedImport(PROFILE_REASONS.ENGINE_MISMATCH, [PROFILE_REASONS.ENGINE_MISMATCH]);
  if (requestEngineVersion !== null && requestEngineVersion !== undefined
    && requestEngineVersion !== resolvedEngine) {
    return rejectedImport(PROFILE_REASONS.ENGINE_MISMATCH, [PROFILE_REASONS.ENGINE_MISMATCH]);
  }

  // Provenance: only IMPORTED/BASE may enter through this path; never LEARNED.
  let sourceOrigin = null;
  let provenanceReason = null;
  let provenanceRaw = null;
  if (source !== null) {
    provenanceRaw = source.provenance;
    if (!isPlainObject(provenanceRaw)) {
      return rejectedImport(PROFILE_REASONS.SOURCE_PROVENANCE_INVALID, [PROFILE_REASONS.PROVENANCE_INVALID]);
    }
    sourceOrigin = provenanceRaw.origin;
    provenanceReason = provenanceRaw.reason ?? null;
    if (typeof sourceOrigin !== 'string' || !IMPORT_PROVENANCE_ORIGIN_SET.has(sourceOrigin)) {
      return rejectedImport(PROFILE_REASONS.SOURCE_PROVENANCE_INVALID, [PROFILE_REASONS.PROVENANCE_INVALID]);
    }
    if (fields.has('origin') && fields.get('origin') !== undefined && fields.get('origin') !== null) {
      const requestedOrigin = fields.get('origin');
      if (typeof requestedOrigin !== 'string' || !IMPORT_PROVENANCE_ORIGIN_SET.has(requestedOrigin)) {
        return rejectedImport(PROFILE_REASONS.SOURCE_PROVENANCE_INVALID, [PROFILE_REASONS.PROVENANCE_INVALID]);
      }
    }
  } else {
    if (fields.has('provenance') && fields.get('provenance') !== undefined && fields.get('provenance') !== null) {
      const pInspected = inspectPlainRecord(fields.get('provenance'));
      if (!pInspected.ok) {
        return rejectedImport(PROFILE_REASONS.SOURCE_PROVENANCE_INVALID, [PROFILE_REASONS.PROVENANCE_INVALID]);
      }
      provenanceRaw = fields.get('provenance');
      sourceOrigin = pInspected.fields.get('origin') ?? PROFILE_VALUE_ORIGINS.IMPORTED;
      provenanceReason = pInspected.fields.get('reason') ?? null;
    } else {
      sourceOrigin = fields.has('origin') ? fields.get('origin') : PROFILE_VALUE_ORIGINS.IMPORTED;
      provenanceReason = fields.has('reason') ? fields.get('reason') : null;
    }
    if (typeof sourceOrigin !== 'string' || !IMPORT_PROVENANCE_ORIGIN_SET.has(sourceOrigin)) {
      return rejectedImport(PROFILE_REASONS.SOURCE_PROVENANCE_INVALID, [PROFILE_REASONS.PROVENANCE_INVALID]);
    }
    if (provenanceReason !== null && provenanceReason !== undefined
      && !isBoundedId(provenanceReason, PROFILE_LIMITS.reasonCodeUnits)) {
      return rejectedImport(PROFILE_REASONS.INVALID_FIELD, [PROFILE_REASONS.INVALID_FIELD], { field: 'provenance.reason' });
    }
  }

  // Explicit parent existing in the store and in the same profile.
  const parentVersionId = fields.has('parentVersionId')
    ? fields.get('parentVersionId')
    : fields.has('baseVersionId')
      ? fields.get('baseVersionId')
      : (source !== null ? source.parentVersionId : null);
  if (!isBoundedId(parentVersionId)) {
    return rejectedImport(PROFILE_REASONS.PARENT_MISSING, [PROFILE_REASONS.PARENT_MISSING]);
  }
  const parent = store.getVersion(parentVersionId);
  if (!parent) return rejectedImport(PROFILE_REASONS.PARENT_MISSING, [PROFILE_REASONS.PARENT_MISSING]);
  if (parent.profileId !== profileId) {
    return rejectedImport(PROFILE_REASONS.FOREIGN_PROFILE_PARENT, [PROFILE_REASONS.FOREIGN_PROFILE_PARENT]);
  }
  if (parent.engineVersion !== storeEngineVersion) {
    return rejectedImport(PROFILE_REASONS.ENGINE_MISMATCH, [PROFILE_REASONS.ENGINE_MISMATCH]);
  }

  // Parameters: catalog keys, M stage only, canonical units, finite range.
  const rawParameters = source !== null
    ? source.parameters
    : (fields.has('parameters') ? fields.get('parameters') : fields.get('sourceParameters'));
  const parametersResult = validateBaseParameters(rawParameters, { allowDefaults: false });
  if (!parametersResult.ok) {
    const primary = parametersResult.reasons[0] ?? PROFILE_REASONS.INVALID_IMPORT;
    return rejectedImport(primary, parametersResult.reasons, {
      errors: parametersResult.errors,
      field: 'parameters',
    });
  }
  const parameterKeys = parametersResult.keys;
  for (const key of parameterKeys) {
    if (!Object.prototype.hasOwnProperty.call(parent.parameters, key)) {
      return rejectedImport(PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE, [PROFILE_REASONS.DELTA_KEY_NOT_IN_BASE], {
        key,
      });
    }
  }

  // Validate optional imported evidence/provenance summaries (never LEARNED).
  const rawEvidenceMap = source !== null
    ? source.evidenceByParameter
    : (fields.has('evidenceByParameter') ? fields.get('evidenceByParameter') : null);
  const evidenceResult = sanitizeImportEvidenceMap(rawEvidenceMap, parameterKeys, 'evidenceByParameter');
  if (!evidenceResult.ok) {
    return rejectedImport(evidenceResult.code, [evidenceResult.code], { field: evidenceResult.field });
  }
  if (source !== null && rawEvidenceMap !== undefined && rawEvidenceMap !== null) {
    const sourceParamsKeys = new Set(Object.keys(parametersResult.parameters));
    const mapInspected = inspectPlainRecord(rawEvidenceMap);
    if (mapInspected.ok) {
      for (const name of mapInspected.names) {
        if (!sourceParamsKeys.has(name) && !Object.keys(parent.parameters).includes(name)) {
          return rejectedImport(PROFILE_REASONS.UNKNOWN_FIELD, [PROFILE_REASONS.UNKNOWN_FIELD], {
            field: `evidenceByParameter.${name}`,
          });
        }
      }
    }
  }

  const activeProfileId = fields.has('activeProfileId') ? fields.get('activeProfileId') : null;
  const activeVersionId = fields.has('activeVersionId') ? fields.get('activeVersionId') : null;
  const activeMatchesProfile = activeProfileId === null || activeProfileId === undefined || activeProfileId === profileId;

  const requestedVersionRaw = fields.has('versionId')
    ? fields.get('versionId')
    : fields.has('requestedVersionId')
      ? fields.get('requestedVersionId')
      : fields.has('profileVersionId')
        ? fields.get('profileVersionId')
        : (source !== null ? source.versionId : null);
  const requestedVersionId = requestedVersionRaw === undefined || requestedVersionRaw === null ? null : requestedVersionRaw;
  if (requestedVersionId !== null && !isBoundedId(requestedVersionId)) {
    return rejectedImport(PROFILE_REASONS.INVALID_VERSION_ID);
  }
  if (requestedVersionId !== null) {
    const existing = store.getVersion(requestedVersionId);
    if (existing) {
      let idempotentMatch = existing.profileId === profileId
        && existing.engineVersion === storeEngineVersion
        && existing.parentVersionId === parentVersionId;
      if (idempotentMatch) {
        for (const key of parameterKeys) {
          if (!Object.prototype.hasOwnProperty.call(existing.parameters, key)
            || !Object.is(existing.parameters[key], parametersResult.parameters[key])) {
            idempotentMatch = false;
            break;
          }
        }
      }
      if (!idempotentMatch) {
        if (source !== null) return rejectedImport(PROFILE_REASONS.CHECKSUM_MISMATCH, [PROFILE_REASONS.CHECKSUM_MISMATCH]);
        return rejectedImport(PROFILE_REASONS.DUPLICATE_VERSION_ID, [PROFILE_REASONS.DUPLICATE_VERSION_ID]);
      }
      const existingChecksum = verifyProfileVersionChecksum(existing);
      if (!existingChecksum.ok) {
        return rejectedImport(PROFILE_REASONS.CHECKSUM_MISMATCH, [PROFILE_REASONS.CHECKSUM_MISMATCH]);
      }
      const alreadyActive = activeMatchesProfile && activeVersionId !== null && activeVersionId !== undefined
        && activeVersionId === existing.versionId;
      return deepFreeze({
        ok: true,
        status: alreadyActive ? PROFILE_REASONS.ALREADY_ACTIVE : 'IDEMPOTENT',
        code: null,
        accepted: true,
        alreadyActive,
        existing: true,
        created: false,
        deduplicated: true,
        profileId,
        targetVersionId: existing.versionId,
        versionId: existing.versionId,
        version: copyFrozen(existing),
        versionChecksum: existing.checksum,
        parameters: copyFrozen(existing.parameters),
        storeEffect: 'NONE',
        path: PROFILE_BARRIER_PATHS.IMPORT,
        provenance: PROFILE_BARRIER_PATHS.IMPORT,
        barrierReason: PROFILE_BARRIER_REASONS.IMPORT,
        activationOrigin: PROFILE_ACTIVATION_ORIGINS.IMPORT,
        progressionCalls: 0,
        reasons: Object.freeze([]),
      });
    }
    if (requestedVersionId === parent.versionId) {
      return rejectedImport(PROFILE_REASONS.SELF_PARENT, [PROFILE_REASONS.SELF_PARENT]);
    }
  }

  const rawReason = fields.has('reason') ? fields.get('reason') : (provenanceReason ?? 'IMPORTED');
  const importReasonRaw = rawReason === null || rawReason === undefined ? 'IMPORTED' : rawReason;
  if (!isBoundedId(importReasonRaw, PROFILE_LIMITS.reasonCodeUnits)) {
    return rejectedImport(PROFILE_REASONS.REASON_MISSING, [PROFILE_REASONS.REASON_MISSING]);
  }
  const importReason = importReasonRaw;
  let segmentId = null;
  if (fields.has('segmentId') && fields.get('segmentId') !== undefined && fields.get('segmentId') !== null) {
    if (!isBoundedId(fields.get('segmentId'))) return rejectedImport(PROFILE_REASONS.INVALID_IDENTITY);
    segmentId = fields.get('segmentId');
  }
  let interventionId = null;
  if (fields.has('interventionId') && fields.get('interventionId') !== undefined && fields.get('interventionId') !== null) {
    if (!isBoundedId(fields.get('interventionId'))) return rejectedImport(PROFILE_REASONS.INVALID_IDENTITY);
    interventionId = fields.get('interventionId');
  }
  if (segmentId === null && interventionId === null) {
    const fingerprintSource = requestedVersionId !== null
      ? requestedVersionId
      : `${parent.versionId}:${canonicalJSON(parametersResult.parameters)}`;
    interventionId = `import:${fnv1a64Hex(fingerprintSource)}`;
  }

  const createdAtRaw = fields.has('createdAt')
    ? fields.get('createdAt')
    : (source !== null && source.createdAt !== undefined ? source.createdAt : null);
  const createdAtCheck = validateCreatedAtField(createdAtRaw);
  if (!createdAtCheck.ok) return rejectedImport(createdAtCheck.reason, [createdAtCheck.reason]);
  const createdTickRaw = fields.has('createdTick')
    ? fields.get('createdTick')
    : (source !== null && source.createdTick !== undefined ? source.createdTick : null);
  const createdTickCheck = validateCreatedTickField(createdTickRaw);
  if (!createdTickCheck.ok) return rejectedImport(createdTickCheck.reason, [createdTickCheck.reason]);

  const changes = [];
  for (const key of parameterKeys) {
    const parentValue = parent.parameters[key];
    const importedValue = parametersResult.parameters[key];
    if (Object.is(parentValue, importedValue)) continue;
    const definition = getParameter(key);
    const evidenceEntry = evidenceResult.map.get(key);
    changes.push({
      key,
      unit: definition.unit,
      oldValue: parentValue,
      newValue: importedValue,
      origin: PROFILE_VALUE_ORIGINS.IMPORTED,
      reason: importReason,
      segmentId,
      interventionId,
      evidence: evidenceEntry && evidenceEntry.evidence !== null ? evidenceEntry.evidence : null,
    });
  }
  if (changes.length === 0) {
    return deepFreeze({
      ok: true,
      status: PROFILE_REASONS.NO_CHANGE,
      code: PROFILE_REASONS.NO_CHANGE,
      reasons: Object.freeze([PROFILE_REASONS.NO_CHANGE]),
      noChange: true,
      noBarrier: true,
      created: false,
      deduplicated: false,
      existing: false,
      versionId: null,
      version: null,
      storeEffect: 'NONE',
      path: PROFILE_BARRIER_PATHS.IMPORT,
      provenance: PROFILE_BARRIER_PATHS.IMPORT,
      barrierReason: PROFILE_BARRIER_REASONS.IMPORT,
      activationOrigin: PROFILE_ACTIVATION_ORIGINS.IMPORT,
      progressionCalls: 0,
    });
  }
  const delta = {
    baseVersionId: parent.versionId,
    profileId,
    schemaVersion,
    catalogVersion,
    engineVersion: storeEngineVersion,
    units,
    validator: PROFILE_IMPORT_VALIDATOR_DEFAULT,
    segmentId,
    interventionId,
    reason: importReason,
    origin: PROFILE_VALUE_ORIGINS.IMPORTED,
    operation: 'IMPORT',
    changes,
  };
  if (requestedVersionId !== null) delta.profileVersionId = requestedVersionId;
  if (createdAtCheck.value !== null) delta.createdAt = createdAtCheck.value;
  if (createdTickCheck.value !== null) delta.createdTick = createdTickCheck.value;
  let storeResult;
  try {
    storeResult = store.derive(delta);
  } catch (error) {
    return rejectedImport(PROFILE_REASONS.INVALID_IMPORT, [PROFILE_REASONS.INVALID_IMPORT], {
      detail: typeof error?.message === 'string' ? error.message.slice(0, PROFILE_LIMITS.reasonCodeUnits) : null,
    });
  }
  if (!storeResult || storeResult.ok !== true) {
    const code = storeResult?.code ?? PROFILE_REASONS.INVALID_IMPORT;
    const nested = Array.isArray(storeResult?.nestedReasons)
      ? storeResult.nestedReasons
      : Array.isArray(storeResult?.reasons)
        ? storeResult.reasons.filter((item) => item !== code)
        : [];
    return rejectedImport(code, nested, {
      storeResult,
      errors: storeResult?.errors ?? Object.freeze([]),
    });
  }
  const created = storeResult.created === true;
  const deduplicated = storeResult.deduplicated === true;
  const version = storeResult.version;
  const alreadyActive = deduplicated && activeMatchesProfile
    && activeVersionId !== null && activeVersionId !== undefined
    && activeVersionId === version.versionId;
  return deepFreeze({
    ok: true,
    status: created ? 'IMPORTED' : (alreadyActive ? PROFILE_REASONS.ALREADY_ACTIVE : 'IDEMPOTENT'),
    code: null,
    accepted: true,
    alreadyActive,
    created,
    deduplicated,
    existing: !created,
    profileId,
    targetVersionId: version.versionId,
    versionId: version.versionId,
    version: copyFrozen(version),
    versionChecksum: version.checksum,
    parameters: copyFrozen(version.parameters),
    storeEffect: created ? 'NEW_VERSION' : 'NONE',
    path: PROFILE_BARRIER_PATHS.IMPORT,
    provenance: PROFILE_BARRIER_PATHS.IMPORT,
    barrierReason: PROFILE_BARRIER_REASONS.IMPORT,
    activationOrigin: PROFILE_ACTIVATION_ORIGINS.IMPORT,
    progressionCalls: 0,
    reasons: Object.freeze([]),
  });
}

/**
 * Pure new-profile base helper: creates one immutable base version (root,
 * depth 0, BASE provenance) from catalog defaults or validated base parameters.
 * Other profiles' histories are untouched and no progression port exists or is
 * called (`progressionCalls` is always 0).
 */
export function createNewProfileBase(store, request = {}) {
  if (!store || typeof store.createBase !== 'function' || typeof store.listVersions !== 'function') {
    throw new ProfileValidationError('A profile store is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const inspected = inspectPlainRecord(request);
  if (!inspected.ok) {
    throw new ProfileValidationError('new-profile request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
  }
  const fields = inspected.fields;
  const allowed = new Set([
    'profileId', 'versionId', 'requestedVersionId', 'parameters',
    'schemaVersion', 'catalogVersion', 'engineVersion', 'units',
    'reason', 'provenance', 'origin', 'createdAt', 'createdTick',
    'sourceSegmentIds', 'sourceInterventionIds',
  ]);
  for (const name of inspected.names) {
    if (!allowed.has(name)) {
      return rejectedResult(PROFILE_REASONS.UNKNOWN_FIELD, { field: name }, [PROFILE_REASONS.UNKNOWN_FIELD]);
    }
  }
  let origin = fields.get('origin');
  let reason = fields.has('reason') ? fields.get('reason') : undefined;
  if (fields.has('provenance') && fields.get('provenance') !== undefined && fields.get('provenance') !== null) {
    const pInspected = inspectPlainRecord(fields.get('provenance'));
    if (!pInspected.ok) return rejectedResult(PROFILE_REASONS.PROVENANCE_INVALID, {}, [PROFILE_REASONS.PROVENANCE_INVALID]);
    for (const name of pInspected.names) {
      if (!['origin', 'reason', 'operation'].includes(name)) {
        return rejectedResult(PROFILE_REASONS.UNKNOWN_FIELD, { field: `provenance.${name}` }, [PROFILE_REASONS.UNKNOWN_FIELD]);
      }
    }
    if (origin === undefined) origin = pInspected.fields.get('origin');
    if (reason === undefined) reason = pInspected.fields.get('reason');
  }
  if (origin !== undefined && origin !== null
    && origin !== PROFILE_VALUE_ORIGINS.BASE && origin !== PROFILE_BARRIER_PATHS.NEW_PROFILE) {
    return rejectedResult(PROFILE_REASONS.PROVENANCE_INVALID, {}, [PROFILE_REASONS.PROVENANCE_INVALID]);
  }
  const clean = {};
  for (const name of inspected.names) {
    if (name === 'origin' || name === 'provenance') continue;
    if (name === 'reason') {
      if (reason !== undefined) clean.reason = reason;
      continue;
    }
    clean[name] = fields.get(name);
  }
  let storeResult;
  try {
    storeResult = store.createBase(clean);
  } catch (error) {
    return rejectedResult(PROFILE_REASONS.INVALID_IMPORT, {
      detail: typeof error?.message === 'string' ? error.message.slice(0, PROFILE_LIMITS.reasonCodeUnits) : null,
    }, [PROFILE_REASONS.INVALID_IMPORT]);
  }
  if (!storeResult || storeResult.ok !== true) {
    const code = storeResult?.code ?? PROFILE_REASONS.INVALID_IMPORT;
    const nested = Array.isArray(storeResult?.nestedReasons)
      ? storeResult.nestedReasons
      : Array.isArray(storeResult?.reasons)
        ? storeResult.reasons.filter((item) => item !== code)
        : [];
    return rejectedResult(code, {
      errors: storeResult?.errors ?? Object.freeze([]),
      storeResult,
    }, nested);
  }
  const version = storeResult.version;
  return deepFreeze({
    ok: true,
    status: 'CREATED',
    code: null,
    accepted: true,
    created: true,
    deduplicated: false,
    existing: false,
    profileId: version.profileId,
    targetVersionId: version.versionId,
    versionId: version.versionId,
    version: copyFrozen(version),
    versionChecksum: version.checksum,
    parameters: copyFrozen(version.parameters),
    storeEffect: 'NEW_BASE_VERSION',
    path: PROFILE_BARRIER_PATHS.NEW_PROFILE,
    provenance: PROFILE_BARRIER_PATHS.NEW_PROFILE,
    barrierReason: PROFILE_BARRIER_REASONS.NEW_PROFILE,
    activationOrigin: PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING,
    progressionCalls: 0,
    reasons: Object.freeze([]),
  });
}

/* -------------------------------------------------------------------------- */
/* Learning-epoch barrier: two-call commit, restore/import/new/reset         */
/* -------------------------------------------------------------------------- */

const FINGERPRINT_IGNORED_KEYS = new Set([
  'tick',
  'createdAt',
  'createdTick',
  'requestedAt',
  'timestamp',
  'publishedAtTick',
  'activateAtTick',
  'currentTick',
  'nowTick',
  'pinnedBarrier',
  'hostPinnedBarrier',
]);

function errorDetail(error) {
  return typeof error?.message === 'string'
    ? error.message.slice(0, PROFILE_LIMITS.reasonCodeUnits)
    : null;
}

function copyPortValue(value) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value !== 'object') return value;
  try {
    return copyFrozen(value);
  } catch {
    return null;
  }
}

function pathMetadata(path) {
  return {
    path,
    provenance: path,
    barrierReason: path === PROFILE_BARRIER_PATHS.NEW_PROFILE
      ? PROFILE_BARRIER_REASONS.NEW_PROFILE
      : path === PROFILE_BARRIER_PATHS.IMPORT
        ? PROFILE_BARRIER_REASONS.IMPORT
        : PROFILE_BARRIER_REASONS.RESTORE,
    activationOrigin: path === PROFILE_BARRIER_PATHS.NEW_PROFILE
      ? PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING
      : path === PROFILE_BARRIER_PATHS.IMPORT
        ? PROFILE_ACTIVATION_ORIGINS.IMPORT
        : PROFILE_ACTIVATION_ORIGINS.RESTORE,
  };
}

function validateBarrierOptions(options) {
  if (!isPlainObject(options)) {
    throw new ProfileValidationError('createProfileBarrier options must be a plain object', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const store = options.store;
  if (!store || typeof store !== 'object'
    || typeof store.getVersion !== 'function'
    || typeof store.derive !== 'function'
    || typeof store.createBase !== 'function'
    || typeof store.listVersions !== 'function') {
    throw new ProfileValidationError('store port is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const activation = options.activation;
  if (!activation || typeof activation !== 'object'
    || typeof activation.publish !== 'function'
    || typeof activation.applyAt !== 'function'
    || typeof activation.getPendingCommand !== 'function') {
    throw new ProfileValidationError('activation controller port is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const segments = options.segments;
  if (!isPlainObject(segments)
    || typeof segments.current !== 'function'
    || typeof segments.close !== 'function'
    || typeof segments.reopen !== 'function'
    || typeof segments.open !== 'function') {
    throw new ProfileValidationError(
      'segments port must expose current, close, reopen and open',
      PROFILE_REASONS.INVALID_OPTIONS,
    );
  }
  const physical = options.physical;
  if (!isPlainObject(physical) || typeof physical.snapshot !== 'function') {
    throw new ProfileValidationError('physical port must expose snapshot', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const jobs = options.jobs;
  if (!isPlainObject(jobs) || typeof jobs.cancelGeneration !== 'function') {
    throw new ProfileValidationError('jobs port must expose cancelGeneration', PROFILE_REASONS.INVALID_OPTIONS);
  }
  const engineVersion = options.engineVersion ?? store.engineVersion ?? activation.engineVersion ?? null;
  if (!isBoundedId(engineVersion)) {
    throw new ProfileValidationError('engineVersion is required', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (store.engineVersion && store.engineVersion !== engineVersion) {
    throw new ProfileValidationError('engineVersion does not match the store', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (activation.engineVersion && activation.engineVersion !== engineVersion) {
    throw new ProfileValidationError('engineVersion does not match the activation controller', PROFILE_REASONS.INVALID_OPTIONS);
  }
  let maxHistory = PROFILE_LIMITS.maxBarrierHistory;
  if (options.maxHistory !== undefined) {
    if (!Number.isSafeInteger(options.maxHistory) || options.maxHistory < 1) {
      throw new ProfileValidationError('maxHistory must be a positive safe integer', PROFILE_REASONS.INVALID_OPTIONS);
    }
    maxHistory = options.maxHistory;
  }
  let initialProfileId = null;
  if (options.profileId !== undefined && options.profileId !== null) {
    if (!isBoundedId(options.profileId)) {
      throw new ProfileValidationError('profileId must be a bounded non-empty string', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialProfileId = options.profileId;
  }
  let initialBaseVersionId = null;
  if (options.baseVersionId !== undefined && options.baseVersionId !== null) {
    if (!isBoundedId(options.baseVersionId)) {
      throw new ProfileValidationError('baseVersionId must be a bounded non-empty string', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialBaseVersionId = options.baseVersionId;
  }
  let initialActiveVersionId = null;
  if (options.activeVersionId !== undefined && options.activeVersionId !== null) {
    if (!isBoundedId(options.activeVersionId)) {
      throw new ProfileValidationError('activeVersionId must be a bounded non-empty string', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialActiveVersionId = options.activeVersionId;
  }
  if (initialProfileId === null && (initialBaseVersionId !== null || initialActiveVersionId !== null)) {
    throw new ProfileValidationError('baseVersionId/activeVersionId require profileId', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (initialProfileId !== null && initialBaseVersionId === null) {
    throw new ProfileValidationError('profileId requires baseVersionId', PROFILE_REASONS.INVALID_OPTIONS);
  }
  if (initialActiveVersionId === null) initialActiveVersionId = initialBaseVersionId;
  let initialLearningEpoch = 0;
  if (options.learningEpoch !== undefined) {
    if (!isNonNegativeSafeInteger(options.learningEpoch)) {
      throw new ProfileValidationError('learningEpoch must be a non-negative safe integer', PROFILE_REASONS.INVALID_OPTIONS);
    }
    initialLearningEpoch = options.learningEpoch;
  }
  let pinnedProfileIds = Object.freeze([]);
  if (options.pinnedProfileIds !== undefined && options.pinnedProfileIds !== null) {
    if (!Array.isArray(options.pinnedProfileIds)
      || options.pinnedProfileIds.some((id) => !isBoundedId(id))) {
      throw new ProfileValidationError('pinnedProfileIds must be an array of bounded ids', PROFILE_REASONS.INVALID_OPTIONS);
    }
    pinnedProfileIds = Object.freeze([...new Set(options.pinnedProfileIds)]);
  }
  return {
    store,
    activation,
    segments,
    physical,
    jobs,
    engineVersion,
    maxHistory,
    initialProfileId,
    initialBaseVersionId,
    initialActiveVersionId,
    initialLearningEpoch,
    pinnedProfileIds,
  };
}

/**
 * Create the learning-epoch barrier controller. The first request call records
 * a PENDING barrier for `resolveAtTick = tick + 1`; the second call at or after
 * that tick commits the transaction (close current segment with
 * `PROFILE_CHANGE`, verify physical state unchanged, settle/invalidate any old
 * pending activation, publish the target for the next tick, cancel old-
 * generation jobs, rotate `learningEpoch` by exactly one, open the next segment
 * at the same tick and commit). Activation refusal rolls back by reopening the
 * old segment with the same identity while epoch/base stay unchanged and
 * reports whether rollback was exact. Failures after publication never
 * silently roll back the published activation; the real activation,
 * cancellation and state reports are preserved. No progression port is ever
 * called and every result reports `progressionCalls: 0`.
 */
export function createProfileBarrier(options) {
  const config = validateBarrierOptions(options);
  const {
    store,
    activation,
    segments,
    physical,
    jobs,
    engineVersion,
    maxHistory,
    initialProfileId,
    initialBaseVersionId,
    initialActiveVersionId,
    initialLearningEpoch,
    pinnedProfileIds,
  } = config;

  let state = {
    profileId: initialProfileId,
    baseVersionId: initialBaseVersionId,
    activeVersionId: initialActiveVersionId,
    learningEpoch: initialLearningEpoch,
  };
  let pendingBarrier = null;
  let lastBarrier = null;
  let barrierSequence = 0;
  let disposed = false;
  let clearedCount = 0;
  let droppedBarriers = 0;
  const barriersById = new Map();
  const barrierOrder = [];
  const generations = new Map();
  const generationOrder = [];
  let counters = {
    pendingCreated: 0,
    committed: 0,
    rejected: 0,
    failed: 0,
    alreadyActive: 0,
    sameTarget: 0,
    changePending: 0,
    rolledBack: 0,
    rollbackExact: 0,
    invalidatedActivations: 0,
    cancelledJobs: 0,
    initialActivation: 0,
  };

  const generationKey = (profileId, learningEpoch, baseVersionId) => (
    `${profileId}\u0000${learningEpoch}\u0000${baseVersionId}`
  );

  function trimGenerations() {
    const cap = 64;
    while (generationOrder.length > cap) {
      let removeIndex = -1;
      for (let index = 0; index < generationOrder.length; index += 1) {
        const record = generations.get(generationOrder[index]);
        if (record && record.status !== PROFILE_GENERATION_STATUSES.ACTIVE) {
          removeIndex = index;
          break;
        }
      }
      if (removeIndex === -1) break;
      const [key] = generationOrder.splice(removeIndex, 1);
      generations.delete(key);
    }
  }

  function recordGeneration(profileId, learningEpoch, baseVersionId, tick, status) {
    const key = generationKey(profileId, learningEpoch, baseVersionId);
    const existing = generations.get(key);
    const record = deepFreeze({
      profileId,
      learningEpoch,
      baseVersionId,
      status,
      openedAtTick: tick === undefined ? (existing?.openedAtTick ?? null) : tick,
      closedAtTick: status === PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE
        ? (tick === undefined ? (existing?.closedAtTick ?? null) : tick)
        : (existing?.closedAtTick ?? null),
    });
    generations.set(key, record);
    if (!generationOrder.includes(key)) generationOrder.push(key);
    trimGenerations();
    return record;
  }

  if (state.profileId !== null && state.baseVersionId !== null) {
    recordGeneration(state.profileId, state.learningEpoch, state.baseVersionId, null, PROFILE_GENERATION_STATUSES.ACTIVE);
  }

  function trimBarrierHistory(keepPendingId = null) {
    while (barrierOrder.length > maxHistory) {
      let removeIndex = -1;
      for (let index = 0; index < barrierOrder.length; index += 1) {
        const id = barrierOrder[index];
        if (id === keepPendingId) continue;
        const record = barriersById.get(id);
        if (record && record.status !== PROFILE_BARRIER_STATUSES.PENDING) {
          removeIndex = index;
          break;
        }
      }
      if (removeIndex === -1) break;
      const [id] = barrierOrder.splice(removeIndex, 1);
      barriersById.delete(id);
      droppedBarriers += 1;
    }
  }

  function replaceBarrierRecord(record) {
    barriersById.set(record.barrierId, record);
    lastBarrier = record;
    return record;
  }

  function removePendingBarrier(barrierId) {
    if (pendingBarrier !== null && pendingBarrier.barrierId === barrierId) pendingBarrier = null;
  }

  function copyBarrier(barrier) {
    return barrier ? copyFrozen(barrier) : null;
  }

  function rejectBarrier(code, extras = {}, reasons = null) {
    counters.rejected += 1;
    return rejectedResult(code, { noBarrier: true, ...extras }, reasons);
  }

  function rejectPathResult(path, targetResult) {
    counters.rejected += 1;
    const meta = pathMetadata(path);
    return deepFreeze({
      ...targetResult,
      ok: false,
      status: PROFILE_REASONS.REJECTED,
      accepted: false,
      ...meta,
      noBarrier: true,
      progressionCalls: 0,
      activation: null,
      pending: false,
    });
  }

  function noEffectPathResult(path, targetResult, extra = {}) {
    const meta = pathMetadata(path);
    if (targetResult.status === PROFILE_REASONS.ALREADY_ACTIVE) counters.alreadyActive += 1;
    if (targetResult.status === PROFILE_REASONS.SAME_TARGET) counters.sameTarget += 1;
    return deepFreeze({
      ...targetResult,
      ok: true,
      accepted: false,
      ...meta,
      noBarrier: true,
      progressionCalls: 0,
      activation: null,
      pending: false,
      ...extra,
    });
  }

  function readPhysicalSnapshot() {
    try {
      const raw = physical.snapshot();
      const cloned = cloneFreezableValue(raw, {
        maxDepth: 16,
        maxEntries: 4096,
        maxString: 2048,
        reason: PROFILE_REASONS.INVALID_SNAPSHOT,
      });
      if (!cloned.ok) {
        return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, detail: cloned.field ?? null };
      }
      return { ok: true, value: cloned.value };
    } catch (error) {
      return { ok: false, reason: PROFILE_REASONS.INVALID_SNAPSHOT, detail: errorDetail(error) };
    }
  }

  function readCurrentSegment() {
    try {
      const raw = segments.current();
      if (raw === null || raw === undefined) return { ok: true, segment: null };
      if (!isPlainObject(raw) || !isBoundedId(raw.segmentId)) {
        return { ok: false, reason: PROFILE_REASONS.SEGMENT_CLOSE_FAILED, detail: 'Invalid current segment descriptor' };
      }
      return { ok: true, segment: copyFrozen(raw) };
    } catch (error) {
      return { ok: false, reason: PROFILE_REASONS.SEGMENT_CLOSE_FAILED, detail: errorDetail(error) };
    }
  }

  function receiptConfirmsClose(receipt, segment, tick) {
    if (!isPlainObject(receipt)) return false;
    if (receipt.ok === false || receipt.closed === false) return false;
    if (receipt.segmentId !== segment.segmentId) return false;
    if (receipt.reason !== 'PROFILE_CHANGE') return false;
    if (!Object.is(receipt.tick, tick)) return false;
    return true;
  }

  function reopenOldSegment(currentSegment, tick, pending) {
    if (currentSegment === null) {
      return { ok: true, exact: true, reopened: null, detail: null };
    }
    let result;
    try {
      result = segments.reopen(copyFrozen(currentSegment), {
        tick,
        reason: 'ROLLBACK',
        profileId: pending.previousProfileId,
        learningEpoch: pending.previousLearningEpoch,
        baseVersionId: pending.previousBaseVersionId,
        targetProfileId: pending.profileId,
        targetVersionId: pending.targetVersionId,
      });
    } catch (error) {
      return { ok: false, exact: false, reopened: null, detail: errorDetail(error) };
    }
    if (result === null || result === undefined || result === false) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen returned false' };
    }
    if (result === true) {
      return { ok: true, exact: true, reopened: copyFrozen(currentSegment), detail: null };
    }
    if (!isPlainObject(result)) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen returned an invalid receipt' };
    }
    if (result.ok === false || result.opened === false || result.closed === true) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen receipt reported failure' };
    }
    const descriptor = isPlainObject(result.segment) ? result.segment : result;
    if (descriptor.segmentId !== undefined && descriptor.segmentId !== currentSegment.segmentId) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen segmentId mismatch' };
    }
    if (descriptor.profileId !== undefined && descriptor.profileId !== pending.previousProfileId) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen profileId mismatch' };
    }
    if (descriptor.learningEpoch !== undefined && descriptor.learningEpoch !== pending.previousLearningEpoch) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen learningEpoch mismatch' };
    }
    if (descriptor.baseVersionId !== undefined && descriptor.baseVersionId !== pending.previousBaseVersionId) {
      return { ok: false, exact: false, reopened: null, detail: 'reopen baseVersionId mismatch' };
    }
    return { ok: true, exact: true, reopened: copyFrozen(descriptor), detail: null };
  }

  function extractOpenedSegment(rawResult, expected) {
    if (rawResult === null || rawResult === undefined || rawResult === false) {
      return { ok: false, detail: 'open returned false' };
    }
    if (!isPlainObject(rawResult)) {
      return { ok: false, detail: 'open returned an invalid descriptor' };
    }
    if (rawResult.ok === false || rawResult.opened === false) {
      return { ok: false, detail: 'open descriptor reported failure' };
    }
    const descriptor = isPlainObject(rawResult.segment) ? rawResult.segment : rawResult;
    if (!isBoundedId(descriptor.segmentId)) return { ok: false, detail: 'open descriptor missing segmentId' };
    if (descriptor.tick !== undefined && !Object.is(descriptor.tick, expected.tick)) {
      return { ok: false, detail: 'open descriptor tick mismatch' };
    }
    if (descriptor.profileId !== undefined && descriptor.profileId !== expected.profileId) {
      return { ok: false, detail: 'open descriptor profileId mismatch' };
    }
    if (descriptor.learningEpoch !== undefined && !Object.is(descriptor.learningEpoch, expected.learningEpoch)) {
      return { ok: false, detail: 'open descriptor learningEpoch mismatch' };
    }
    if (descriptor.baseVersionId !== undefined && descriptor.baseVersionId !== expected.baseVersionId) {
      return { ok: false, detail: 'open descriptor baseVersionId mismatch' };
    }
    return { ok: true, segment: copyFrozen(descriptor), detail: null };
  }

  function sanitizeFingerprintValue(value, seen, depth) {
    if (depth > 24) {
      throw new ProfileValidationError('Barrier request is too deep', PROFILE_REASONS.INVALID_REQUEST);
    }
    if (value === null) return null;
    const type = typeof value;
    if (type === 'string' || type === 'boolean') return value;
    if (type === 'number') {
      if (!Number.isFinite(value)) {
        throw new ProfileValidationError('Barrier request contains a non-finite number', PROFILE_REASONS.INVALID_REQUEST);
      }
      return value;
    }
    if (type !== 'object') {
      throw new ProfileValidationError('Barrier request contains an unsupported value', PROFILE_REASONS.INVALID_REQUEST);
    }
    if (seen.has(value)) {
      throw new ProfileValidationError('Barrier request contains a cycle', PROFILE_REASONS.INVALID_REQUEST);
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out = new Array(value.length);
        for (let index = 0; index < value.length; index += 1) {
          if (!(index in value)) {
            throw new ProfileValidationError('Barrier request contains a sparse array', PROFILE_REASONS.INVALID_REQUEST);
          }
          out[index] = sanitizeFingerprintValue(value[index], seen, depth + 1);
        }
        return out;
      }
      const inspected = inspectPlainRecord(value);
      if (!inspected.ok) {
        throw new ProfileValidationError('Barrier request contains a non-plain object', PROFILE_REASONS.INVALID_REQUEST);
      }
      const out = {};
      for (const name of inspected.names) {
        if (FINGERPRINT_IGNORED_KEYS.has(name)) continue;
        const child = inspected.fields.get(name);
        if (child === undefined) continue;
        out[name] = sanitizeFingerprintValue(child, seen, depth + 1);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  function computeFingerprint(path, requestInput) {
    const sanitized = sanitizeFingerprintValue(requestInput, new Set(), 0);
    return `fp:${fnv1a64Hex(canonicalJSON({ path, request: sanitized }))}`;
  }

  function extractCancelledCount(result) {
    if (typeof result === 'number' && Number.isFinite(result) && result >= 0) return result;
    if (!isPlainObject(result)) return 0;
    if (typeof result.cancelled === 'number' && Number.isFinite(result.cancelled) && result.cancelled >= 0) {
      return result.cancelled;
    }
    if (typeof result.cancelledCount === 'number' && Number.isFinite(result.cancelledCount) && result.cancelledCount >= 0) {
      return result.cancelledCount;
    }
    if (typeof result.count === 'number' && Number.isFinite(result.count) && result.count >= 0) {
      return result.count;
    }
    if (result.cancelled === true) return 1;
    return 0;
  }

  function publishTargetForTick(pending, tick) {
    try {
      return activation.publish({
        profileId: pending.profileId,
        versionId: pending.targetVersionId,
        engineVersion,
        origin: pending.activationOrigin,
        publishedAtTick: tick,
        activateAtTick: tick + 1,
        currentTick: tick,
        idempotencyKey: `barrier-publish:${pending.barrierId}`,
      });
    } catch (error) {
      return rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, { detail: errorDetail(error) });
    }
  }

  function activationPublishAccepted(result) {
    return Boolean(result)
      && result.ok === true
      && result.accepted === true
      && result.command
      && result.command.status === PROFILE_COMMAND_STATUSES.PENDING;
  }

  function abortBeforePublication(pending, tick, code, detail, context = {}) {
    const {
      currentSegment = null,
      closeCalled = false,
      prePhysicalOk = false,
      prePhysicalValue = null,
      physicalUnchanged: physicalOverride,
      activationResult = null,
      activationReused = false,
      invalidated = 0,
      oldActivationSettlement = null,
      nestedReasons = null,
      extra = {},
    } = context;
    const reopen = closeCalled && currentSegment !== null
      ? reopenOldSegment(currentSegment, tick, pending)
      : { ok: true, exact: true, reopened: null, detail: null };
    let physicalValue = physicalOverride;
    if (physicalValue === undefined) {
      if (prePhysicalOk) {
        const after = readPhysicalSnapshot();
        physicalValue = after.ok && valuesExactlyEqual(prePhysicalValue, after.value);
      } else {
        physicalValue = null;
      }
    }
    const rolledBack = closeCalled && currentSegment !== null ? reopen.ok : true;
    const physicalOkForRollback = physicalValue !== false;
    const rollbackExact = rolledBack && physicalOkForRollback && reopen.exact !== false;
    const updated = deepFreeze({
      ...pending,
      status: PROFILE_BARRIER_STATUSES.REJECTED,
      committedAtTick: null,
      rejectionCode: code,
    });
    replaceBarrierRecord(updated);
    removePendingBarrier(pending.barrierId);
    counters.rejected += 1;
    if (rolledBack) counters.rolledBack += 1;
    if (rollbackExact) counters.rollbackExact += 1;
    const nested = Array.isArray(nestedReasons) ? nestedReasons : [];
    return deepFreeze({
      ok: false,
      status: PROFILE_BARRIER_STATUSES.REJECTED,
      accepted: false,
      committed: false,
      applied: false,
      code,
      reason: code,
      reasons: normalizeReasonList([code, ...nested]),
      nestedReasons: Object.freeze([...new Set(nested)]),
      path: pending.path,
      provenance: pending.provenance,
      barrierReason: pending.barrierReason,
      activationOrigin: pending.activationOrigin,
      profileId: pending.profileId,
      targetVersionId: pending.targetVersionId,
      versionId: pending.targetVersionId,
      previousProfileId: pending.previousProfileId,
      previousBaseVersionId: pending.previousBaseVersionId,
      previousActiveVersionId: pending.previousActiveVersionId,
      previousLearningEpoch: pending.previousLearningEpoch,
      learningEpoch: state.learningEpoch,
      baseVersionId: state.baseVersionId,
      activeVersionId: state.activeVersionId,
      storeEffect: pending.storeEffect,
      progressionCalls: 0,
      activation: activationResult,
      activationReused,
      invalidatedActivations: invalidated,
      oldActivationSettlement,
      closedSegment: currentSegment ? copyFrozen(currentSegment) : null,
      openedSegment: null,
      rolledBack,
      rollbackExact,
      restoredOldSegment: rolledBack
        ? (reopen.reopened ? copyFrozen(reopen.reopened) : (currentSegment ? copyFrozen(currentSegment) : null))
        : null,
      reopenError: reopen.detail ?? null,
      physicalStateUnchanged: physicalValue,
      cancelled: 0,
      cancelledJobs: 0,
      oldGenerationMarked: false,
      oldGenerationStatus: null,
      detail: detail ?? null,
      barrier: copyBarrier(updated),
      violations: Object.freeze([]),
      versionMutationViolation: null,
      ...extra,
    });
  }

  function failAfterPublication(pending, tick, code, detail, context = {}) {
    const {
      activationResult = null,
      activationReused = false,
      invalidated = 0,
      oldActivationSettlement = null,
      oldSegment = null,
      closeReceipt = null,
      cancelledJobs = 0,
      oldGenerationMarked = false,
      oldGenerationStatus = null,
      openedSegment = null,
      physicalStateUnchanged = null,
      extra = {},
    } = context;
    const updated = deepFreeze({
      ...pending,
      status: PROFILE_BARRIER_STATUSES.FAILED,
      committedAtTick: null,
      failureCode: code,
    });
    replaceBarrierRecord(updated);
    removePendingBarrier(pending.barrierId);
    counters.failed += 1;
    return deepFreeze({
      ok: false,
      status: PROFILE_BARRIER_STATUSES.FAILED,
      accepted: false,
      committed: false,
      applied: false,
      failedAfterPublication: true,
      code,
      reason: code,
      reasons: normalizeReasonList([code]),
      path: pending.path,
      provenance: pending.provenance,
      barrierReason: pending.barrierReason,
      activationOrigin: pending.activationOrigin,
      profileId: pending.profileId,
      targetVersionId: pending.targetVersionId,
      versionId: pending.targetVersionId,
      previousProfileId: pending.previousProfileId,
      previousBaseVersionId: pending.previousBaseVersionId,
      previousActiveVersionId: pending.previousActiveVersionId,
      previousLearningEpoch: pending.previousLearningEpoch,
      learningEpoch: state.learningEpoch,
      baseVersionId: state.baseVersionId,
      activeVersionId: state.activeVersionId,
      storeEffect: pending.storeEffect,
      progressionCalls: 0,
      activation: activationResult,
      activationReused,
      invalidatedActivations: invalidated,
      oldActivationSettlement,
      closedSegment: oldSegment ? copyFrozen(oldSegment) : null,
      closeReceipt: copyPortValue(closeReceipt),
      openedSegment: openedSegment ? copyFrozen(openedSegment) : null,
      cancelled: cancelledJobs,
      cancelledJobs,
      oldGenerationMarked,
      oldGenerationStatus,
      rolledBack: false,
      rollbackExact: false,
      restoredOldSegment: null,
      physicalStateUnchanged,
      detail: detail ?? null,
      barrier: copyBarrier(updated),
      violations: Object.freeze([]),
      versionMutationViolation: null,
      ...extra,
    });
  }

  function commitPendingBarrier(tick) {
    const pending = pendingBarrier;
    if (!pending) {
      return rejectBarrier(PROFILE_REASONS.INVALID_REQUEST, { detail: 'No pending barrier to resolve' });
    }
    const preSnap = readPhysicalSnapshot();
    if (!preSnap.ok) {
      return abortBeforePublication(pending, tick, PROFILE_REASONS.INVALID_SNAPSHOT, preSnap.detail, {
        currentSegment: null,
        closeCalled: false,
        prePhysicalOk: false,
        physicalUnchanged: null,
      });
    }
    const segmentRead = readCurrentSegment();
    if (!segmentRead.ok) {
      return abortBeforePublication(pending, tick, PROFILE_REASONS.SEGMENT_CLOSE_FAILED, segmentRead.detail, {
        currentSegment: null,
        closeCalled: false,
        prePhysicalOk: true,
        prePhysicalValue: preSnap.value,
      });
    }
    const oldSegment = segmentRead.segment;
    let closeCalled = false;
    let closeReceipt = null;
    if (oldSegment !== null) {
      closeCalled = true;
      try {
        closeReceipt = segments.close({
          segment: copyFrozen(oldSegment),
          segmentId: oldSegment.segmentId,
          tick,
          reason: 'PROFILE_CHANGE',
          profileId: pending.previousProfileId,
          learningEpoch: pending.previousLearningEpoch,
          baseVersionId: pending.previousBaseVersionId,
          targetProfileId: pending.profileId,
          targetVersionId: pending.targetVersionId,
        });
      } catch (error) {
        return abortBeforePublication(pending, tick, PROFILE_REASONS.SEGMENT_CLOSE_FAILED, errorDetail(error), {
          currentSegment: oldSegment,
          closeCalled: true,
          prePhysicalOk: true,
          prePhysicalValue: preSnap.value,
        });
      }
      if (!receiptConfirmsClose(closeReceipt, oldSegment, tick)) {
        return abortBeforePublication(
          pending,
          tick,
          PROFILE_REASONS.SEGMENT_CLOSE_MISMATCH,
          'Segment close receipt did not confirm segment, reason and tick',
          {
            currentSegment: oldSegment,
            closeCalled: true,
            prePhysicalOk: true,
            prePhysicalValue: preSnap.value,
          },
        );
      }
    }
    const postCloseSnap = readPhysicalSnapshot();
    if (!postCloseSnap.ok || !valuesExactlyEqual(preSnap.value, postCloseSnap.value)) {
      return abortBeforePublication(
        pending,
        tick,
        PROFILE_REASONS.PHYSICAL_STATE_CHANGED,
        postCloseSnap.ok ? 'Physical state changed while closing the segment' : postCloseSnap.detail,
        {
          currentSegment: oldSegment,
          closeCalled,
          prePhysicalOk: true,
          prePhysicalValue: preSnap.value,
          physicalUnchanged: false,
        },
      );
    }

    let activationResult = null;
    let activationReused = false;
    let invalidated = 0;
    let oldActivationSettlement = null;
    let activationFailed = false;
    let activationFailureCode = null;
    const pendingActivation = activation.getPendingCommand();

    if (pendingActivation !== null) {
      const sameTarget = pendingActivation.profileId === pending.profileId
        && pendingActivation.versionId === pending.targetVersionId;
      if (sameTarget) {
        activationReused = true;
        let settle;
        try {
          settle = activation.applyAt(tick);
        } catch (error) {
          settle = rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, { detail: errorDetail(error) });
        }
        activationResult = settle;
        if (!settle || (settle.status !== PROFILE_COMMAND_STATUSES.APPLIED
          && settle.status !== PROFILE_COMMAND_STATUSES.PENDING)) {
          activationFailed = true;
          activationFailureCode = settle?.code ?? PROFILE_REASONS.ACTIVATION_REJECTED;
        }
      } else {
        let settle;
        try {
          settle = activation.applyAt(tick);
        } catch (error) {
          settle = rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, { detail: errorDetail(error) });
        }
        oldActivationSettlement = settle;
        if (settle && settle.status === PROFILE_COMMAND_STATUSES.PENDING) {
          activationFailed = true;
          activationFailureCode = PROFILE_REASONS.OLD_ACTIVATION_PENDING;
          activationResult = settle;
        } else if (settle && (settle.status === PROFILE_COMMAND_STATUSES.APPLIED
          || settle.status === PROFILE_COMMAND_STATUSES.REJECTED)) {
          invalidated += 1;
          const published = publishTargetForTick(pending, tick);
          activationResult = published;
          if (!activationPublishAccepted(published)) {
            activationFailed = true;
            activationFailureCode = published?.code ?? PROFILE_REASONS.ACTIVATION_REJECTED;
          }
        } else {
          activationFailed = true;
          activationFailureCode = PROFILE_REASONS.ACTIVATION_REJECTED;
          activationResult = settle ?? rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED);
        }
      }
    } else {
      const published = publishTargetForTick(pending, tick);
      activationResult = published;
      if (!activationPublishAccepted(published)) {
        activationFailed = true;
        activationFailureCode = published?.code ?? PROFILE_REASONS.ACTIVATION_REJECTED;
      }
    }
    if (activationFailed) {
      if (invalidated > 0) counters.invalidatedActivations += invalidated;
      const nested = activationResult && Array.isArray(activationResult.nestedReasons)
        ? activationResult.nestedReasons
        : (activationResult && Array.isArray(activationResult.reasons)
          ? activationResult.reasons.filter((reason) => reason !== activationFailureCode)
          : []);
      return abortBeforePublication(
        pending,
        tick,
        activationFailureCode ?? PROFILE_REASONS.ACTIVATION_REJECTED,
        activationResult?.detail ?? null,
        {
          currentSegment: oldSegment,
          closeCalled,
          prePhysicalOk: true,
          prePhysicalValue: preSnap.value,
          activationResult,
          activationReused,
          invalidated,
          oldActivationSettlement,
          nestedReasons: nested,
        },
      );
    }
    if (invalidated > 0) counters.invalidatedActivations += invalidated;

    let cancellationResult = null;
    let cancelledJobs = 0;
    try {
      const rawCancel = jobs.cancelGeneration({
        profileId: pending.previousProfileId,
        learningEpoch: pending.previousLearningEpoch,
        baseVersionId: pending.previousBaseVersionId,
        reason: 'CANCELLED_BY_PROFILE_CHANGE',
        targetProfileId: pending.profileId,
        targetVersionId: pending.targetVersionId,
        tick,
      });
      if (rawCancel === false || (isPlainObject(rawCancel) && rawCancel.ok === false)) {
        throw new Error('Job cancellation refused');
      }
      cancellationResult = copyPortValue(rawCancel);
      cancelledJobs = extractCancelledCount(rawCancel);
      counters.cancelledJobs += cancelledJobs;
    } catch (error) {
      return failAfterPublication(pending, tick, PROFILE_REASONS.CANCEL_JOBS_FAILED, errorDetail(error), {
        activationResult,
        activationReused,
        invalidated,
        oldActivationSettlement,
        oldSegment,
        closeReceipt,
        cancelledJobs: 0,
        oldGenerationMarked: false,
        oldGenerationStatus: null,
        openedSegment: null,
        physicalStateUnchanged: null,
      });
    }

    const newEpoch = pending.previousLearningEpoch + 1;
    if (!isNonNegativeSafeInteger(newEpoch)) {
      return failAfterPublication(pending, tick, PROFILE_REASONS.INVALID_FIELD, 'Learning epoch overflow', {
        activationResult,
        activationReused,
        invalidated,
        oldActivationSettlement,
        oldSegment,
        closeReceipt,
        cancelledJobs,
        oldGenerationMarked: false,
        oldGenerationStatus: null,
        openedSegment: null,
        physicalStateUnchanged: null,
      });
    }
    const oldGeneration = recordGeneration(
      pending.previousProfileId,
      pending.previousLearningEpoch,
      pending.previousBaseVersionId,
      tick,
      PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE,
    );
    let openedSegment = null;
    try {
      const expected = {
        tick,
        profileId: pending.profileId,
        learningEpoch: newEpoch,
        baseVersionId: pending.targetVersionId,
      };
      const rawOpen = segments.open({
        tick,
        reason: 'PROFILE_CHANGE',
        closeReason: 'PROFILE_CHANGE',
        profileId: expected.profileId,
        learningEpoch: expected.learningEpoch,
        baseVersionId: expected.baseVersionId,
        previousSegmentId: oldSegment ? oldSegment.segmentId : null,
        previousProfileId: pending.previousProfileId,
        previousLearningEpoch: pending.previousLearningEpoch,
        previousBaseVersionId: pending.previousBaseVersionId,
        targetProfileId: pending.profileId,
        targetVersionId: pending.targetVersionId,
      });
      const extracted = extractOpenedSegment(rawOpen, expected);
      if (!extracted.ok) throw new Error(extracted.detail);
      openedSegment = extracted.segment;
    } catch (error) {
      return failAfterPublication(pending, tick, PROFILE_REASONS.SEGMENT_OPEN_FAILED, errorDetail(error), {
        activationResult,
        activationReused,
        invalidated,
        oldActivationSettlement,
        oldSegment,
        closeReceipt,
        cancelledJobs,
        oldGenerationMarked: true,
        oldGenerationStatus: PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE,
        openedSegment: null,
        physicalStateUnchanged: null,
      });
    }

    state = {
      profileId: pending.profileId,
      baseVersionId: pending.targetVersionId,
      activeVersionId: pending.targetVersionId,
      learningEpoch: newEpoch,
    };
    recordGeneration(
      pending.profileId,
      newEpoch,
      pending.targetVersionId,
      tick,
      PROFILE_GENERATION_STATUSES.ACTIVE,
    );
    const committedBarrier = deepFreeze({
      ...pending,
      status: PROFILE_BARRIER_STATUSES.COMMITTED,
      committedAtTick: tick,
    });
    replaceBarrierRecord(committedBarrier);
    removePendingBarrier(pending.barrierId);
    counters.committed += 1;

    let versionMutationViolation = null;
    const storedAfter = store.getVersion(pending.targetVersionId);
    if (!storedAfter) {
      versionMutationViolation = PROFILE_REASONS.VERSION_MUTATED;
    } else {
      const storedChecksum = verifyProfileVersionChecksum(storedAfter);
      if (!storedChecksum.ok
        || !Object.is(storedAfter.checksum, pending.targetChecksum)
        || !valuesExactlyEqual(storedAfter.parameters, pending.targetParameters)) {
        versionMutationViolation = PROFILE_REASONS.VERSION_MUTATED;
      }
    }
    let physicalStateUnchanged = false;
    const finalSnap = readPhysicalSnapshot();
    if (finalSnap.ok) physicalStateUnchanged = valuesExactlyEqual(preSnap.value, finalSnap.value);
    const violations = [];
    if (!physicalStateUnchanged) violations.push(PROFILE_REASONS.PHYSICAL_STATE_CHANGED);
    if (versionMutationViolation !== null) violations.push(versionMutationViolation);

    return deepFreeze({
      ok: true,
      status: PROFILE_BARRIER_STATUSES.COMMITTED,
      accepted: true,
      committed: true,
      applied: true,
      duplicate: false,
      code: null,
      reasons: Object.freeze([]),
      path: pending.path,
      provenance: pending.provenance,
      barrierReason: pending.barrierReason,
      activationOrigin: pending.activationOrigin,
      profileId: pending.profileId,
      targetVersionId: pending.targetVersionId,
      versionId: pending.targetVersionId,
      previousProfileId: pending.previousProfileId,
      previousBaseVersionId: pending.previousBaseVersionId,
      previousActiveVersionId: pending.previousActiveVersionId,
      previousLearningEpoch: pending.previousLearningEpoch,
      learningEpoch: newEpoch,
      baseVersionId: pending.targetVersionId,
      activeVersionId: pending.targetVersionId,
      storeEffect: pending.storeEffect,
      progressionCalls: 0,
      activation: activationResult,
      activationReused,
      invalidatedActivations: invalidated,
      oldActivationSettlement,
      closedSegment: oldSegment ? copyFrozen(oldSegment) : null,
      closeReceipt: copyPortValue(closeReceipt),
      openedSegment: openedSegment ? copyFrozen(openedSegment) : null,
      cancelled: cancelledJobs,
      cancelledJobs,
      cancellationResult,
      oldGeneration,
      oldGenerationMarked: true,
      oldGenerationStatus: PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE,
      physicalStateUnchanged,
      versionMutationViolation,
      violations: Object.freeze(violations),
      barrier: copyBarrier(committedBarrier),
    });
  }

  function handleRequest(path, requestInput) {
    if (disposed) return rejectBarrier(PROFILE_REASONS.DISPOSED);
    if (!BARRIER_PATH_SET.has(path)) {
      throw new ProfileValidationError('Unknown barrier path', PROFILE_REASONS.INVALID_INPUT);
    }
    const inspected = inspectPlainRecord(requestInput);
    if (!inspected.ok) {
      throw new ProfileValidationError('Barrier request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
    }
    const fields = inspected.fields;
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      throw new ProfileValidationError('Barrier request tick must be a non-negative safe integer', PROFILE_REASONS.INVALID_TICK);
    }
    const fingerprint = computeFingerprint(path, requestInput);

    if (pendingBarrier !== null) {
      if (fingerprint === pendingBarrier.requestFingerprint) {
        if (tick < pendingBarrier.resolveAtTick) {
          return deepFreeze({
            ok: true,
            status: PROFILE_BARRIER_STATUSES.PENDING,
            pending: true,
            duplicate: true,
            path: pendingBarrier.path,
            profileId: pendingBarrier.profileId,
            targetVersionId: pendingBarrier.targetVersionId,
            versionId: pendingBarrier.targetVersionId,
            requestedAtTick: pendingBarrier.requestedAtTick,
            resolveAtTick: pendingBarrier.resolveAtTick,
            provenance: pendingBarrier.provenance,
            barrierReason: pendingBarrier.barrierReason,
            activationOrigin: pendingBarrier.activationOrigin,
            storeEffect: pendingBarrier.storeEffect,
            progressionCalls: 0,
            barrier: copyBarrier(pendingBarrier),
          });
        }
        return commitPendingBarrier(tick);
      }
      counters.changePending += 1;
      return rejectedResult(PROFILE_REASONS.CHANGE_PENDING, {
        path,
        pendingBarrier: copyBarrier(pendingBarrier),
        resolveAtTick: pendingBarrier.resolveAtTick,
      });
    }

    if (lastBarrier !== null
      && lastBarrier.status === PROFILE_BARRIER_STATUSES.COMMITTED
      && lastBarrier.requestFingerprint === fingerprint
      && state.activeVersionId === lastBarrier.targetVersionId
      && state.profileId === lastBarrier.profileId) {
      counters.alreadyActive += 1;
      return deepFreeze({
        ok: true,
        status: PROFILE_REASONS.ALREADY_ACTIVE,
        accepted: false,
        alreadyActive: true,
        duplicate: true,
        noBarrier: true,
        path,
        ...pathMetadata(path),
        progressionCalls: 0,
        profileId: state.profileId,
        targetVersionId: state.activeVersionId,
        versionId: state.activeVersionId,
        activation: null,
        pending: false,
        barrier: copyBarrier(lastBarrier),
      });
    }

    const pathInput = {};
    for (const name of inspected.names) {
      if (FINGERPRINT_IGNORED_KEYS.has(name)) continue;
      pathInput[name] = fields.get(name);
    }
    const requestProfileId = fields.has('profileId') ? fields.get('profileId') : null;
    if (requestProfileId !== null && requestProfileId !== undefined && !isBoundedId(requestProfileId)) {
      return rejectBarrier(PROFILE_REASONS.INVALID_PROFILE_ID, { path });
    }
    const targetProfileId = requestProfileId !== null && requestProfileId !== undefined
      ? requestProfileId
      : (path === PROFILE_BARRIER_PATHS.NEW_PROFILE ? null : state.profileId);
    if (targetProfileId === null && path !== PROFILE_BARRIER_PATHS.NEW_PROFILE) {
      return rejectBarrier(PROFILE_REASONS.INVALID_PROFILE_ID, { path });
    }
    if (path !== PROFILE_BARRIER_PATHS.NEW_PROFILE && (state.profileId === null || state.baseVersionId === null)) {
      return rejectBarrier(PROFILE_REASONS.BASE_NOT_FOUND, { path, profileId: targetProfileId });
    }
    if (state.profileId !== null && targetProfileId !== null && targetProfileId !== state.profileId) {
      const profileExists = store.listVersions(targetProfileId).length > 0;
      const pinned = fields.get('pinnedBarrier') === true
        || fields.get('hostPinnedBarrier') === true
        || pinnedProfileIds.includes(targetProfileId);
      if (profileExists && !pinned) {
        return rejectBarrier(PROFILE_REASONS.HOST_PINNED_BARRIER_REQUIRED, { path, profileId: targetProfileId });
      }
    }

    if (path === PROFILE_BARRIER_PATHS.NEW_PROFILE && state.profileId === null) {
      const created = createNewProfileBase(store, pathInput);
      if (!created.ok) return rejectPathResult(path, created);
      if (created.status !== 'CREATED') return rejectPathResult(path, created);
      const createdProfileId = created.profileId;
      const createdVersionId = created.versionId;
      let publishResult;
      try {
        publishResult = activation.publish({
          profileId: createdProfileId,
          versionId: createdVersionId,
          engineVersion,
          origin: PROFILE_ACTIVATION_ORIGINS.MANUAL_TUNING,
          publishedAtTick: tick,
          activateAtTick: tick + 1,
          currentTick: tick,
        });
      } catch (error) {
        publishResult = rejectedResult(PROFILE_REASONS.ACTIVATION_REJECTED, { detail: errorDetail(error) });
      }
      if (!activationPublishAccepted(publishResult)) {
        const code = publishResult?.code ?? PROFILE_REASONS.ACTIVATION_REJECTED;
        counters.rejected += 1;
        return deepFreeze({
          ok: false,
          status: PROFILE_REASONS.REJECTED,
          accepted: false,
          committed: false,
          initial: true,
          code,
          reason: code,
          reasons: normalizeReasonList([code]),
          ...pathMetadata(path),
          storeEffect: 'NEW_BASE_VERSION',
          progressionCalls: 0,
          profileId: createdProfileId,
          targetVersionId: createdVersionId,
          versionId: createdVersionId,
          activation: publishResult,
          pending: false,
          created: true,
          noBarrier: true,
        });
      }
      state = {
        profileId: createdProfileId,
        baseVersionId: createdVersionId,
        activeVersionId: createdVersionId,
        learningEpoch: state.learningEpoch,
      };
      recordGeneration(
        createdProfileId,
        state.learningEpoch,
        createdVersionId,
        tick,
        PROFILE_GENERATION_STATUSES.ACTIVE,
      );
      counters.initialActivation += 1;
      return deepFreeze({
        ok: true,
        status: 'INITIAL_ACTIVATION',
        accepted: true,
        initial: true,
        committed: false,
        code: null,
        reasons: Object.freeze([]),
        ...pathMetadata(path),
        storeEffect: 'NEW_BASE_VERSION',
        progressionCalls: 0,
        profileId: createdProfileId,
        targetVersionId: createdVersionId,
        versionId: createdVersionId,
        previousProfileId: null,
        previousBaseVersionId: null,
        previousActiveVersionId: null,
        previousLearningEpoch: initialLearningEpoch,
        learningEpoch: state.learningEpoch,
        baseVersionId: createdVersionId,
        activeVersionId: createdVersionId,
        activation: publishResult,
        oldGeneration: null,
        closedSegment: null,
        openedSegment: null,
        cancelled: 0,
        cancelledJobs: 0,
        invalidatedActivations: 0,
        physicalStateUnchanged: true,
        versionMutationViolation: null,
        violations: Object.freeze([]),
        created: true,
        existing: false,
        deduplicated: false,
        version: created.version,
        versionChecksum: created.versionChecksum,
        parameters: created.parameters,
      });
    }

    const requestEngineVersion = fields.has('engineVersion') && fields.get('engineVersion') !== undefined
      && fields.get('engineVersion') !== null
      ? fields.get('engineVersion')
      : engineVersion;
    let targetResult;
    if (path === PROFILE_BARRIER_PATHS.RESTORE) {
      targetResult = restoreProfileVersion(store, {
        engineVersion: requestEngineVersion,
        profileId: targetProfileId,
        versionId: fields.get('versionId'),
        activeProfileId: state.profileId,
        activeVersionId: state.activeVersionId,
        baseVersionId: state.baseVersionId,
      });
    } else if (path === PROFILE_BARRIER_PATHS.RESET_STYLE) {
      targetResult = resetStyleTarget(store, {
        engineVersion: requestEngineVersion,
        profileId: targetProfileId,
        activeProfileId: state.profileId,
        activeVersionId: state.activeVersionId,
        baseVersionId: state.baseVersionId,
      });
    } else if (path === PROFILE_BARRIER_PATHS.IMPORT) {
      targetResult = importValidatedProfile(store, {
        ...pathInput,
        profileId: targetProfileId,
        engineVersion: requestEngineVersion,
        activeProfileId: state.profileId,
        activeVersionId: targetProfileId === state.profileId ? state.activeVersionId : null,
      });
    } else {
      targetResult = createNewProfileBase(store, pathInput);
    }
    if (!targetResult || typeof targetResult !== 'object') {
      return rejectBarrier(PROFILE_REASONS.INVALID_IMPORT, { path });
    }
    if (targetResult.status === PROFILE_REASONS.REJECTED || targetResult.ok === false) {
      return rejectPathResult(path, targetResult);
    }
    if (targetResult.status === PROFILE_REASONS.ALREADY_ACTIVE) {
      return noEffectPathResult(path, targetResult);
    }
    if (targetResult.status === PROFILE_REASONS.SAME_TARGET) {
      return noEffectPathResult(path, targetResult);
    }
    if (targetResult.status === PROFILE_REASONS.NO_CHANGE) {
      return noEffectPathResult(path, targetResult, { noChange: true });
    }
    const targetVersion = targetResult.version;
    const targetVersionId = targetResult.versionId ?? targetResult.targetVersionId ?? targetVersion?.versionId ?? null;
    if (!isPlainObject(targetVersion) || !isBoundedId(targetVersionId)
      || targetVersion.versionId !== targetVersionId) {
      return rejectBarrier(PROFILE_REASONS.INVALID_IMPORT, { path, targetVersionId });
    }
    if (!isBoundedId(targetProfileId) || targetVersion.profileId !== targetProfileId) {
      return rejectBarrier(PROFILE_REASONS.PROFILE_MISMATCH, { path, targetVersionId });
    }
    if (targetVersion.engineVersion !== engineVersion) {
      return rejectBarrier(PROFILE_REASONS.ENGINE_MISMATCH, { path, targetVersionId });
    }
    const targetChecksum = verifyProfileVersionChecksum(targetVersion);
    if (!targetChecksum.ok) {
      const code = targetChecksum.reason ?? PROFILE_REASONS.CHECKSUM_MISMATCH;
      return rejectBarrier(code, { path, targetVersionId }, [PROFILE_REASONS.CHECKSUM_MISMATCH]);
    }
    const storeEffect = path === PROFILE_BARRIER_PATHS.RESTORE || path === PROFILE_BARRIER_PATHS.RESET_STYLE
      ? 'NONE'
      : path === PROFILE_BARRIER_PATHS.IMPORT
        ? (targetResult.created === true ? 'NEW_VERSION' : 'NONE')
        : 'NEW_BASE_VERSION';
    if (state.profileId === targetProfileId && state.activeVersionId !== null
      && targetVersionId === state.activeVersionId) {
      return noEffectPathResult(path, {
        ok: true,
        status: PROFILE_REASONS.ALREADY_ACTIVE,
        alreadyActive: true,
        duplicate: false,
        path,
        ...pathMetadata(path),
        progressionCalls: 0,
        profileId: targetProfileId,
        targetVersionId,
        versionId: targetVersionId,
        version: copyFrozen(targetVersion),
        versionChecksum: targetVersion.checksum,
        parameters: copyFrozen(targetVersion.parameters),
        storeEffect,
      });
    }
    if (state.profileId === targetProfileId && state.baseVersionId !== null
      && targetVersionId === state.baseVersionId && targetVersionId !== state.activeVersionId) {
      return noEffectPathResult(path, {
        ok: true,
        status: PROFILE_REASONS.SAME_TARGET,
        sameTarget: true,
        noOp: true,
        duplicate: false,
        path,
        ...pathMetadata(path),
        progressionCalls: 0,
        profileId: targetProfileId,
        targetVersionId,
        versionId: targetVersionId,
        version: copyFrozen(targetVersion),
        versionChecksum: targetVersion.checksum,
        parameters: copyFrozen(targetVersion.parameters),
        storeEffect,
      });
    }

    const meta = pathMetadata(path);
    barrierSequence += 1;
    const barrier = deepFreeze({
      barrierId: `barrier:${barrierSequence}`,
      sequence: barrierSequence,
      status: PROFILE_BARRIER_STATUSES.PENDING,
      path,
      requestFingerprint: fingerprint,
      requestedAtTick: tick,
      resolveAtTick: tick + 1,
      profileId: targetProfileId,
      previousProfileId: state.profileId,
      targetVersionId,
      previousBaseVersionId: state.baseVersionId,
      previousActiveVersionId: state.activeVersionId,
      previousLearningEpoch: state.learningEpoch,
      provenance: meta.provenance,
      barrierReason: meta.barrierReason,
      activationOrigin: meta.activationOrigin,
      storeEffect,
      targetChecksum: targetVersion.checksum,
      targetParameters: copyFrozen(targetVersion.parameters),
      committedAtTick: null,
    });
    barriersById.set(barrier.barrierId, barrier);
    barrierOrder.push(barrier.barrierId);
    trimBarrierHistory(barrier.barrierId);
    pendingBarrier = barrier;
    lastBarrier = barrier;
    counters.pendingCreated += 1;
    return deepFreeze({
      ok: true,
      status: PROFILE_BARRIER_STATUSES.PENDING,
      accepted: true,
      pending: true,
      duplicate: false,
      path,
      profileId: targetProfileId,
      targetVersionId,
      versionId: targetVersionId,
      requestedAtTick: tick,
      resolveAtTick: tick + 1,
      provenance: meta.provenance,
      barrierReason: meta.barrierReason,
      activationOrigin: meta.activationOrigin,
      storeEffect,
      progressionCalls: 0,
      barrier: copyBarrier(barrier),
    });
  }

  function getPendingBarrier() {
    return copyBarrier(pendingBarrier);
  }

  function getLastBarrier() {
    return copyBarrier(lastBarrier);
  }

  function listBarriers() {
    if (disposed) return Object.freeze([]);
    const out = [];
    for (const id of barrierOrder) {
      const record = barriersById.get(id);
      if (record) out.push(copyFrozen(record));
    }
    return deepFreeze(out);
  }

  function getState() {
    return deepFreeze({
      profileId: state.profileId,
      baseVersionId: state.baseVersionId,
      activeVersionId: state.activeVersionId,
      learningEpoch: state.learningEpoch,
      pending: pendingBarrier !== null,
      pendingBarrierId: pendingBarrier ? pendingBarrier.barrierId : null,
      disposed,
    });
  }

  function getCurrentGeneration() {
    if (disposed || state.profileId === null || state.baseVersionId === null) return null;
    const key = generationKey(state.profileId, state.learningEpoch, state.baseVersionId);
    const record = generations.get(key);
    if (record) return copyFrozen(record);
    return deepFreeze({
      profileId: state.profileId,
      learningEpoch: state.learningEpoch,
      baseVersionId: state.baseVersionId,
      status: PROFILE_GENERATION_STATUSES.ACTIVE,
      openedAtTick: null,
      closedAtTick: null,
    });
  }

  function listGenerations() {
    if (disposed) return Object.freeze([]);
    const out = [];
    for (const key of generationOrder) {
      const record = generations.get(key);
      if (record) out.push(copyFrozen(record));
    }
    return deepFreeze(out);
  }

  function checkGeneration(identity) {
    const inspected = inspectPlainRecord(identity);
    if (!inspected.ok) {
      throw new ProfileValidationError('Generation identity must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
    }
    const fields = inspected.fields;
    const profileId = fields.get('profileId');
    const learningEpoch = fields.get('learningEpoch');
    const baseVersionId = fields.get('baseVersionId');
    if (!isBoundedId(profileId) || !isNonNegativeSafeInteger(learningEpoch) || !isBoundedId(baseVersionId)) {
      return deepFreeze({
        ok: false,
        current: false,
        stale: true,
        status: 'STALE_JOB',
        code: PROFILE_REASONS.STALE_GENERATION,
        reasons: Object.freeze([PROFILE_REASONS.STALE_GENERATION]),
        late: false,
        noVersionCreated: true,
        generation: null,
      });
    }
    const record = generations.get(generationKey(profileId, learningEpoch, baseVersionId)) ?? null;
    if (!disposed
      && state.profileId === profileId
      && state.learningEpoch === learningEpoch
      && state.baseVersionId === baseVersionId
      && (record === null || record.status === PROFILE_GENERATION_STATUSES.ACTIVE)) {
      return deepFreeze({
        ok: true,
        current: true,
        stale: false,
        status: PROFILE_GENERATION_STATUSES.ACTIVE,
        code: null,
        reasons: Object.freeze([]),
        late: false,
        noVersionCreated: false,
        generation: getCurrentGeneration(),
      });
    }
    const cancelled = record !== null
      && record.status === PROFILE_GENERATION_STATUSES.CANCELLED_BY_PROFILE_CHANGE;
    const reasons = cancelled
      ? [PROFILE_REASONS.STALE_GENERATION, PROFILE_REASONS.LATE_RESULT]
      : [PROFILE_REASONS.STALE_GENERATION];
    return deepFreeze({
      ok: false,
      current: false,
      stale: true,
      status: 'STALE_JOB',
      code: PROFILE_REASONS.STALE_GENERATION,
      reasons: normalizeReasonList(reasons),
      late: cancelled,
      noVersionCreated: true,
      generation: record ? copyFrozen(record) : null,
    });
  }

  function stats() {
    return deepFreeze({
      version: PROFILES_VERSION,
      engineVersion,
      disposed,
      pending: pendingBarrier !== null,
      pendingBarrierId: pendingBarrier ? pendingBarrier.barrierId : null,
      history: barrierOrder.length,
      droppedBarriers,
      generations: generationOrder.length,
      pendingCreated: counters.pendingCreated,
      committed: counters.committed,
      rejected: counters.rejected,
      failed: counters.failed,
      alreadyActive: counters.alreadyActive,
      sameTarget: counters.sameTarget,
      changePending: counters.changePending,
      rolledBack: counters.rolledBack,
      rollbackExact: counters.rollbackExact,
      invalidatedActivations: counters.invalidatedActivations,
      cancelledJobs: counters.cancelledJobs,
      initialActivation: counters.initialActivation,
      cleared: clearedCount,
      progressionCalls: 0,
      state: {
        profileId: state.profileId,
        baseVersionId: state.baseVersionId,
        activeVersionId: state.activeVersionId,
        learningEpoch: state.learningEpoch,
      },
      limits: Object.freeze({ maxHistory }),
    });
  }

  function clear() {
    if (disposed) return rejectedResult(PROFILE_REASONS.DISPOSED);
    const removedBarriers = barrierOrder.length;
    const removedGenerations = generationOrder.length;
    barriersById.clear();
    barrierOrder.length = 0;
    generations.clear();
    generationOrder.length = 0;
    pendingBarrier = null;
    lastBarrier = null;
    state = {
      profileId: initialProfileId,
      baseVersionId: initialBaseVersionId,
      activeVersionId: initialActiveVersionId,
      learningEpoch: initialLearningEpoch,
    };
    if (state.profileId !== null && state.baseVersionId !== null) {
      recordGeneration(
        state.profileId,
        state.learningEpoch,
        state.baseVersionId,
        null,
        PROFILE_GENERATION_STATUSES.ACTIVE,
      );
    }
    counters = {
      pendingCreated: 0,
      committed: 0,
      rejected: 0,
      failed: 0,
      alreadyActive: 0,
      sameTarget: 0,
      changePending: 0,
      rolledBack: 0,
      rollbackExact: 0,
      invalidatedActivations: 0,
      cancelledJobs: 0,
      initialActivation: 0,
    };
    droppedBarriers = 0;
    clearedCount += 1;
    return deepFreeze({
      ok: true,
      status: 'CLEARED',
      cleared: true,
      removedBarriers,
      removedGenerations,
    });
  }

  function dispose() {
    if (disposed) {
      return deepFreeze({
        ok: true,
        status: 'DISPOSED',
        disposed: true,
        removedBarriers: 0,
        removedGenerations: 0,
      });
    }
    const removedBarriers = barrierOrder.length;
    const removedGenerations = generationOrder.length;
    barriersById.clear();
    barrierOrder.length = 0;
    generations.clear();
    generationOrder.length = 0;
    pendingBarrier = null;
    lastBarrier = null;
    disposed = true;
    return deepFreeze({
      ok: true,
      status: 'DISPOSED',
      disposed: true,
      removedBarriers,
      removedGenerations,
    });
  }

  function requestChange(requestInput) {
    if (disposed) return rejectBarrier(PROFILE_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(requestInput);
    if (!inspected.ok) {
      throw new ProfileValidationError('Barrier request must be a plain object', PROFILE_REASONS.INVALID_REQUEST);
    }
    const path = inspected.fields.get('path');
    if (typeof path !== 'string' || !BARRIER_PATH_SET.has(path)) {
      throw new ProfileValidationError('Unknown barrier path', PROFILE_REASONS.INVALID_REQUEST);
    }
    const stripped = {};
    for (const name of inspected.names) {
      if (name === 'path') continue;
      stripped[name] = inspected.fields.get(name);
    }
    return handleRequest(path, stripped);
  }

  return Object.freeze({
    version: PROFILES_VERSION,
    engineVersion,
    maxHistory,
    restore: (request) => handleRequest(PROFILE_BARRIER_PATHS.RESTORE, request),
    importProfile: (request) => handleRequest(PROFILE_BARRIER_PATHS.IMPORT, request),
    createNewProfile: (request) => handleRequest(PROFILE_BARRIER_PATHS.NEW_PROFILE, request),
    resetStyle: (request) => handleRequest(PROFILE_BARRIER_PATHS.RESET_STYLE, request),
    requestChange,
    getState,
    getPendingBarrier,
    getLastBarrier,
    listBarriers,
    getCurrentGeneration,
    listGenerations,
    checkGeneration,
    stats,
    clear,
    dispose,
    isDisposed: () => disposed,
  });
}

