/**
 * Durable driving-profile version and activation persistence (PBI 338).
 *
 * Owns the domain rules over the local repository stores `profiles` and
 * `profileActivations` from Docs/PERSISTENCE.md §4.4: immutable checksum-verified
 * profile versions, a single-transaction version+activation commit, explicit
 * activation of an already stored version, monotonic activation sequence and
 * learning epoch, read-time checksum and parent-chain verification with gap
 * reporting (never filling gaps), fail-closed restore of corrupt or incomplete
 * state, non-destructive import and an explicit replace operation. Record
 * shapes are `{ versionId, profileId, body }` for `profiles` (body is the sealed
 * profile version record from `src/sim/profiles.js`) and `{ profileId, body }`
 * for `profileActivations` (body carries both `activeVersionId` and the
 * resulting `learningEpoch`, tick, sequence, identity and audit fields with an
 * FNV-1a 64-bit checksum). All writes go through a repository transaction with
 * optional deterministic `crashAt: 'beforeCommit' | 'afterCommit'` injection;
 * reads and restore never write. No DOM, renderer, wall clock, timers, network
 * or unseeded randomness is used.
 */

import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_LIMITS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  verifyProfileVersionChecksum,
} from '../sim/profiles.js';
import {
  PersistenceError,
  RECORD_LIMITS,
  STORES,
  validateRecord,
} from './persistence.js';

export const PROFILE_PERSISTENCE_VERSION = '338-profile-persistence-v1';
export const PROFILE_ACTIVATION_SCHEMA_VERSION = 1;
export const PROFILE_VERSIONS_STORE = STORES.profiles;
export const PROFILE_ACTIVATIONS_STORE = STORES.profileActivations;

export const PROFILE_PERSISTENCE_STATUSES = Object.freeze({
  COMMITTED: 'COMMITTED',
  CRASHED_AFTER_COMMIT: 'CRASHED_AFTER_COMMIT',
  REJECTED: 'REJECTED',
  FOUND: 'FOUND',
  MISSING: 'MISSING',
  LISTED: 'LISTED',
  CORRUPT: 'CORRUPT',
  RESTORED: 'RESTORED',
});

/** Closed refusal/report codes produced by this module (plus repository codes). */
export const PROFILE_PERSISTENCE_REASONS = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_PROFILE: 'INVALID_PROFILE',
  INVALID_ACTIVATION: 'INVALID_ACTIVATION',
  INVALID_VERSION_ID: 'INVALID_VERSION_ID',
  INVALID_PROFILE_ID: 'INVALID_PROFILE_ID',
  INVALID_RECORD: 'INVALID_RECORD',
  PROFILE_CHECKSUM_MISMATCH: 'PROFILE_CHECKSUM_MISMATCH',
  ACTIVATION_CHECKSUM_MISMATCH: 'ACTIVATION_CHECKSUM_MISMATCH',
  IMMUTABLE_RECORD: 'IMMUTABLE_RECORD',
  STALE_REVISION: 'STALE_REVISION',
  STALE_EPOCH: 'STALE_EPOCH',
  STALE_TICK: 'STALE_TICK',
  DUPLICATE_ACTIVATION: 'DUPLICATE_ACTIVATION',
  REFERENCE_MISSING: 'REFERENCE_MISSING',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  ENGINE_MISMATCH: 'ENGINE_MISMATCH',
  SOURCE_CATEGORY_MISMATCH: 'SOURCE_CATEGORY_MISMATCH',
  PROVENANCE_INVALID: 'PROVENANCE_INVALID',
  MISSING_PARENT_VERSION: 'MISSING_PARENT_VERSION',
  HISTORY_CYCLE: 'HISTORY_CYCLE',
  HISTORY_INCOMPLETE: 'HISTORY_INCOMPLETE',
  HISTORY_TOO_DEEP: 'HISTORY_TOO_DEEP',
  HISTORY_LIMIT: 'HISTORY_LIMIT',
  VERSION_LIMIT: 'VERSION_LIMIT',
  PROFILE_EXISTS: 'PROFILE_EXISTS',
  CHAIN_INVALID: 'CHAIN_INVALID',
  BASE_NOT_FOUND: 'BASE_NOT_FOUND',
  BASE_VERSION_MISSING: 'BASE_VERSION_MISSING',
  VERSION_NOT_FOUND: 'VERSION_NOT_FOUND',
  ACTIVATION_MISSING: 'ACTIVATION_MISSING',
});

export const PROFILE_PERSISTENCE_DEFAULT_LIMITS = Object.freeze({
  maxVersionsPerProfile: PROFILE_LIMITS.maxVersionsPerProfile,
  maxVersionsTotal: PROFILE_LIMITS.maxVersionsTotal,
});

const VALUE_ORIGIN_SET = new Set(Object.values(PROFILE_VALUE_ORIGINS));
const SOURCE_CATEGORY_SET = new Set(Object.values(PROFILE_SOURCE_CATEGORIES));
const ACTIVATION_ORIGIN_SET = new Set(Object.values(PROFILE_ACTIVATION_ORIGINS));
const ACTIVATION_BODY_FIELDS = new Set([
  'schemaVersion',
  'profileId',
  'activeVersionId',
  'baseVersionId',
  'sequence',
  'learningEpoch',
  'tick',
  'activatedAt',
  'playerId',
  'sessionId',
  'origin',
  'engineVersion',
  'checksum',
]);
const ACTIVATION_REQUEST_FIELDS = new Set([
  'profileId',
  'activeVersionId',
  'baseVersionId',
  'sequence',
  'learningEpoch',
  'tick',
  'activatedAt',
  'playerId',
  'sessionId',
  'origin',
  'engineVersion',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEX16 = /^[0-9a-f]{16}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/* -------------------------------------------------------------------------- */
/* Pure deterministic helpers                                                 */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isValidAuditTime(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    return value.length > 0
      && value.length <= PROFILE_LIMITS.reasonCodeUnits
      && !CONTROL_CHARS.test(value);
  }
  return false;
}

function inspectPlainRecord(value) {
  if (!isPlainObject(value)) return { ok: false, reason: 'NON_PLAIN_OBJECT', field: null };
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: 'NON_PLAIN_OBJECT', field: null };
  }
  if (symbols.length > 0) return { ok: false, reason: 'SYMBOL_FIELD', field: null };
  const fields = new Map();
  for (const name of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: 'NON_PLAIN_OBJECT', field: name };
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      return { ok: false, reason: 'ACCESSOR_FIELD', field: name };
    }
    if (!descriptor.enumerable) {
      return { ok: false, reason: 'NON_ENUMERABLE_FIELD', field: name };
    }
    fields.set(name, descriptor.value);
  }
  return { ok: true, reason: null, field: null, names, fields };
}

function setOwnProperty(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => clonePlain(item));
  const copy = {};
  for (const key of Object.keys(value)) setOwnProperty(copy, key, clonePlain(value[key]));
  return copy;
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

function canonicalJSON(value, stack = new Set()) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('Non-finite number in canonical JSON');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type !== 'object') throw new RangeError('Unsupported value in canonical JSON');
  if (stack.has(value)) throw new RangeError('Cyclic value in canonical JSON');
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new RangeError('Sparse array in canonical JSON');
        parts.push(canonicalJSON(value[index], stack));
      }
      return `[${parts.join(',')}]`;
    }
    if (!isPlainObject(value)) throw new RangeError('Non-plain value in canonical JSON');
    const keys = Object.keys(value).sort(compareCodeUnits);
    const parts = [];
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) throw new RangeError(`Dangerous key "${key}" in canonical JSON`);
      const child = value[key];
      if (child === undefined) throw new RangeError('Undefined value in canonical JSON');
      parts.push(`${JSON.stringify(key)}:${canonicalJSON(child, stack)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(value);
  }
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

function describeError(error, fallback = 'INVALID_RECORD') {
  if (!error) return fallback;
  if (typeof error.code === 'string' && error.code) return error.code;
  return fallback;
}

function profileRow(version) {
  return {
    versionId: version.versionId,
    profileId: version.profileId,
    body: version,
  };
}

function activationRow(activation) {
  return {
    profileId: activation.profileId,
    body: activation,
  };
}

/**
 * Derive the stored source category from stored provenance (Docs/PERSISTENCE.md
 * §4.4): `BASE` for a root version, `MANUAL_TUNING` for a version naming
 * interventions and `LEARNING` for a version naming only driving segments.
 * Returns `null` when provenance cannot yield a valid category. Never rewrites
 * individual value provenance (`LEARNED`, `MANUAL_TUNING`, `BASE`, `IMPORTED`).
 */
export function deriveProfileSourceCategory(version) {
  if (!isPlainObject(version)) return null;
  if (version.parentVersionId === null) return PROFILE_SOURCE_CATEGORIES.BASE;
  if (!isBoundedId(version.parentVersionId)) return null;
  const provenance = isPlainObject(version.provenance) ? version.provenance : null;
  if (!provenance) return null;
  const origin = provenance.origin;
  const segmentId = provenance.segmentId ?? null;
  const interventionId = provenance.interventionId ?? null;
  if (origin === PROFILE_VALUE_ORIGINS.MANUAL_TUNING) return PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING;
  if (origin === PROFILE_VALUE_ORIGINS.LEARNED) return PROFILE_SOURCE_CATEGORIES.LEARNING;
  if (origin === PROFILE_VALUE_ORIGINS.IMPORTED) {
    if (segmentId !== null && interventionId === null) return PROFILE_SOURCE_CATEGORIES.LEARNING;
    return PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING;
  }
  if (interventionId !== null) return PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING;
  if (segmentId !== null) return PROFILE_SOURCE_CATEGORIES.LEARNING;
  return null;
}

/** Compute the deterministic FNV-1a 64-bit activation checksum (16 hex). */
export function computeActivationChecksum(activation) {
  if (!isPlainObject(activation)) {
    throw new TypeError('Activation body must be a plain object');
  }
  const content = {};
  for (const key of Object.keys(activation)) {
    if (key === 'checksum') continue;
    content[key] = activation[key];
  }
  return fnv1a64Hex(canonicalJSON(content));
}

/** Verify an activation body checksum; returns `{ ok, valid, expected, actual, reason }`. */
export function verifyActivationChecksum(activation) {
  if (!isPlainObject(activation)) {
    return deepFreeze({
      ok: false,
      valid: false,
      expected: null,
      actual: null,
      reason: 'NON_PLAIN_OBJECT',
    });
  }
  const hasChecksum = Object.prototype.hasOwnProperty.call(activation, 'checksum');
  const actual = hasChecksum ? activation.checksum : undefined;
  let expected;
  try {
    expected = computeActivationChecksum(activation);
  } catch {
    return deepFreeze({
      ok: false,
      valid: false,
      expected: null,
      actual: typeof actual === 'string' ? actual : null,
      reason: 'CHECKSUM_INVALID',
    });
  }
  if (actual === undefined || actual === null) {
    return deepFreeze({ ok: false, valid: false, expected, actual: null, reason: 'CHECKSUM_MISSING' });
  }
  if (typeof actual !== 'string' || !HEX16.test(actual)) {
    return deepFreeze({
      ok: false,
      valid: false,
      expected,
      actual: typeof actual === 'string' ? actual : null,
      reason: 'CHECKSUM_INVALID',
    });
  }
  if (expected !== actual) {
    return deepFreeze({
      ok: false,
      valid: false,
      expected,
      actual,
      reason: 'CHECKSUM_MISMATCH',
    });
  }
  return deepFreeze({ ok: true, valid: true, expected, actual, reason: null });
}

/** Seal a fresh deeply frozen activation body with its checksum attached. */
export function sealActivationBody(content) {
  if (!isPlainObject(content)) {
    throw new TypeError('Activation body must be a plain object');
  }
  const withoutChecksum = {};
  for (const key of Object.keys(content)) {
    if (key === 'checksum') continue;
    withoutChecksum[key] = clonePlain(content[key]);
  }
  const checksum = computeActivationChecksum(withoutChecksum);
  return deepFreeze({ ...withoutChecksum, checksum });
}

/** Build a `profiles` store row from a profile version body (no validation). */
export function buildProfileVersionRow(version) {
  if (!isPlainObject(version)) throw new TypeError('Profile version must be a plain object');
  if (!isBoundedId(version.versionId) || !isBoundedId(version.profileId)) {
    throw new TypeError('Profile version requires bounded versionId and profileId');
  }
  return deepFreeze({
    versionId: version.versionId,
    profileId: version.profileId,
    body: clonePlain(version),
  });
}

/** Build and seal a `profileActivations` store row from activation body content. */
export function buildActivationRow(activation) {
  const sealed = sealActivationBody(activation);
  if (!isBoundedId(sealed.profileId)) {
    throw new TypeError('Activation body requires a bounded profileId');
  }
  return deepFreeze({ profileId: sealed.profileId, body: sealed });
}

/* -------------------------------------------------------------------------- */
/* Pure record validators                                                     */
/* -------------------------------------------------------------------------- */

function validationFailure(code, reason, message, details = {}, extra = {}) {
  return deepFreeze({
    ok: false,
    valid: false,
    code,
    reason: reason || code,
    message: message || code,
    details,
    versionId: null,
    profileId: null,
    version: null,
    activation: null,
    checksum: null,
    sourceCategory: null,
    ...extra,
  });
}

function validateVersionEvidence(evidenceByParameter, profileId, versionId) {
  if (!isPlainObject(evidenceByParameter)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_EVIDENCE_MAP',
      'Version evidenceByParameter must be a plain object',
      { field: 'body.evidenceByParameter' },
      { versionId, profileId },
    );
  }
  for (const key of Object.keys(evidenceByParameter)) {
    if (!isBoundedId(key)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_PARAMETER_KEY',
        'Evidence key must be a bounded identifier',
        { field: 'body.evidenceByParameter' },
        { versionId, profileId },
      );
    }
    const entry = evidenceByParameter[key];
    if (!isPlainObject(entry)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_EVIDENCE_ENTRY',
        `Evidence entry for ${key} must be a plain object`,
        { field: `body.evidenceByParameter.${key}` },
        { versionId, profileId },
      );
    }
    if (entry.key !== undefined && entry.key !== key) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'EVIDENCE_KEY_MISMATCH',
        `Evidence entry key mismatch for ${key}`,
        { field: `body.evidenceByParameter.${key}.key` },
        { versionId, profileId },
      );
    }
    if (!VALUE_ORIGIN_SET.has(entry.origin)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.PROVENANCE_INVALID,
        'INVALID_VALUE_ORIGIN',
        `Evidence entry for ${key} requires a valid value origin`,
        { field: `body.evidenceByParameter.${key}.origin` },
        { versionId, profileId },
      );
    }
    if (entry.reason !== undefined && entry.reason !== null
      && !isBoundedId(entry.reason, PROFILE_LIMITS.reasonCodeUnits)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_EVIDENCE_REASON',
        `Evidence reason for ${key} is invalid`,
        { field: `body.evidenceByParameter.${key}.reason` },
        { versionId, profileId },
      );
    }
    if (entry.segmentId !== undefined && entry.segmentId !== null && !isBoundedId(entry.segmentId)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_EVIDENCE_IDENTITY',
        `Evidence segmentId for ${key} is invalid`,
        { field: `body.evidenceByParameter.${key}.segmentId` },
        { versionId, profileId },
      );
    }
    if (entry.interventionId !== undefined && entry.interventionId !== null
      && !isBoundedId(entry.interventionId)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_EVIDENCE_IDENTITY',
        `Evidence interventionId for ${key} is invalid`,
        { field: `body.evidenceByParameter.${key}.interventionId` },
        { versionId, profileId },
      );
    }
  }
  return null;
}

function validateVersionProvenance(version, profileId) {
  const versionId = version.versionId;
  if (!isPlainObject(version.provenance)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROVENANCE_INVALID,
      'PROVENANCE_MISSING',
      'Version provenance must be a plain object',
      { field: 'body.provenance' },
      { versionId, profileId },
    );
  }
  const provenance = version.provenance;
  if (!VALUE_ORIGIN_SET.has(provenance.origin)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROVENANCE_INVALID,
      'INVALID_VALUE_ORIGIN',
      'Version provenance origin is invalid',
      { field: 'body.provenance.origin' },
      { versionId, profileId },
    );
  }
  if (provenance.reason !== undefined && provenance.reason !== null
    && !isBoundedId(provenance.reason, PROFILE_LIMITS.reasonCodeUnits)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROVENANCE_REASON',
      'Version provenance reason is invalid',
      { field: 'body.provenance.reason' },
      { versionId, profileId },
    );
  }
  if (provenance.operation !== undefined && provenance.operation !== null
    && !isBoundedId(provenance.operation, PROFILE_LIMITS.reasonCodeUnits)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROVENANCE_OPERATION',
      'Version provenance operation is invalid',
      { field: 'body.provenance.operation' },
      { versionId, profileId },
    );
  }
  for (const field of ['segmentId', 'interventionId']) {
    if (provenance[field] !== undefined && provenance[field] !== null && !isBoundedId(provenance[field])) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_PROVENANCE_IDENTITY',
        `Version provenance ${field} is invalid`,
        { field: `body.provenance.${field}` },
        { versionId, profileId },
      );
    }
  }
  if (provenance.parentVersionId !== undefined && provenance.parentVersionId !== version.parentVersionId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'PROVENANCE_PARENT_MISMATCH',
      'Version provenance parentVersionId must match parentVersionId',
      { field: 'body.provenance.parentVersionId' },
      { versionId, profileId },
    );
  }
  return null;
}

function validateVersionDelta(version, profileId) {
  const versionId = version.versionId;
  if (version.parentVersionId === null) {
    if (version.delta !== null) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'BASE_DELTA_NOT_NULL',
        'A base version must have delta: null',
        { field: 'body.delta' },
        { versionId, profileId },
      );
    }
    return null;
  }
  if (!isPlainObject(version.delta)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'DELTA_MISSING',
      'A derived version requires a plain delta object',
      { field: 'body.delta' },
      { versionId, profileId },
    );
  }
  const delta = version.delta;
  if (delta.baseVersionId !== version.parentVersionId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'DELTA_BASE_MISMATCH',
      'Delta baseVersionId must equal parentVersionId',
      { field: 'body.delta.baseVersionId' },
      { versionId, profileId },
    );
  }
  if (delta.profileId !== undefined && delta.profileId !== profileId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
      'DELTA_PROFILE_MISMATCH',
      'Delta profileId must equal version profileId',
      { field: 'body.delta.profileId' },
      { versionId, profileId },
    );
  }
  if (delta.engineVersion !== undefined && delta.engineVersion !== version.engineVersion) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
      'DELTA_ENGINE_MISMATCH',
      'Delta engineVersion must equal version engineVersion',
      { field: 'body.delta.engineVersion' },
      { versionId, profileId },
    );
  }
  if (delta.changes !== undefined) {
    if (!Array.isArray(delta.changes)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_DELTA_CHANGES',
        'Delta changes must be an array',
        { field: 'body.delta.changes' },
        { versionId, profileId },
      );
    }
    for (let index = 0; index < delta.changes.length; index += 1) {
      const change = delta.changes[index];
      if (!isPlainObject(change)) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_DELTA_CHANGE',
          'Each delta change must be a plain object',
          { field: `body.delta.changes[${index}]` },
          { versionId, profileId },
        );
      }
      if (!isBoundedId(change.key)) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_DELTA_CHANGE_KEY',
          'Delta change key must be a bounded identifier',
          { field: `body.delta.changes[${index}].key` },
          { versionId, profileId },
        );
      }
      if (change.oldValue !== undefined
        && (typeof change.oldValue !== 'number' || !Number.isFinite(change.oldValue))) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_DELTA_CHANGE_VALUE',
          'Delta change oldValue must be finite',
          { field: `body.delta.changes[${index}].oldValue` },
          { versionId, profileId },
        );
      }
      if (change.newValue !== undefined
        && (typeof change.newValue !== 'number' || !Number.isFinite(change.newValue))) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_DELTA_CHANGE_VALUE',
          'Delta change newValue must be finite',
          { field: `body.delta.changes[${index}].newValue` },
          { versionId, profileId },
        );
      }
      if (change.origin !== undefined && !VALUE_ORIGIN_SET.has(change.origin)) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.PROVENANCE_INVALID,
          'INVALID_VALUE_ORIGIN',
          'Delta change origin must be a valid value origin',
          { field: `body.delta.changes[${index}].origin` },
          { versionId, profileId },
        );
      }
      if (change.reason !== undefined && change.reason !== null
        && !isBoundedId(change.reason, PROFILE_LIMITS.reasonCodeUnits)) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_DELTA_CHANGE_REASON',
          'Delta change reason is invalid',
          { field: `body.delta.changes[${index}].reason` },
          { versionId, profileId },
        );
      }
    }
  }
  return null;
}

/**
 * Validate and verify a stored `profiles` row (`{ versionId, profileId, body }`)
 * against record limits, the `src/sim/profiles.js` FNV-1a checksum, structural
 * fields, provenance and derived source category. Returns a frozen outcome with
 * a fresh frozen version copy on success. Never mutates or repairs the record.
 */
export function validateProfileVersionRecord(row, options = {}) {
  const optionEngine = options && typeof options.engineVersion === 'string' && options.engineVersion
    ? options.engineVersion
    : null;
  const inspected = inspectPlainRecord(row);
  if (!inspected.ok) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      inspected.reason,
      'Profile row must be a plain object',
      { field: inspected.field },
    );
  }
  for (const name of inspected.names) {
    if (name !== 'versionId' && name !== 'profileId' && name !== 'body') {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'UNKNOWN_FIELD',
        `Unknown profile row field "${name}"`,
        { field: name },
      );
    }
  }
  if (!inspected.fields.has('versionId') || !inspected.fields.has('profileId') || !inspected.fields.has('body')) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'MISSING_FIELD',
      'Profile row requires versionId, profileId and body',
      { field: !inspected.fields.has('versionId') ? 'versionId' : !inspected.fields.has('profileId') ? 'profileId' : 'body' },
    );
  }
  const outerVersionId = inspected.fields.get('versionId');
  const outerProfileId = inspected.fields.get('profileId');
  if (!isBoundedId(outerVersionId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_VERSION_ID',
      'Profile row versionId must be a bounded identifier',
      { field: 'versionId' },
      { versionId: typeof outerVersionId === 'string' ? outerVersionId : null },
    );
  }
  if (!isBoundedId(outerProfileId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROFILE_ID',
      'Profile row profileId must be a bounded identifier',
      { field: 'profileId' },
      { versionId: outerVersionId, profileId: typeof outerProfileId === 'string' ? outerProfileId : null },
    );
  }
  const body = inspected.fields.get('body');
  if (!isPlainObject(body)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_BODY',
      'Profile row body must be a plain object',
      { field: 'body' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  const recordCheck = validateRecord(PROFILE_VERSIONS_STORE, row);
  if (!recordCheck.ok) {
    return validationFailure(
      recordCheck.code,
      recordCheck.reason,
      recordCheck.message,
      recordCheck.details,
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  const checksum = verifyProfileVersionChecksum(body);
  if (!checksum.ok) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROFILE_CHECKSUM_MISMATCH,
      checksum.reason || 'CHECKSUM_MISMATCH',
      'Profile version checksum verification failed',
      { checksumReason: checksum.reason || null, expected: checksum.expected, actual: checksum.actual },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.versionId !== outerVersionId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'ROW_KEY_MISMATCH',
      'Profile row versionId must match body.versionId',
      { field: 'versionId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.profileId !== outerProfileId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
      'ROW_PROFILE_MISMATCH',
      'Profile row profileId must match body.profileId',
      { field: 'profileId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  for (const required of [
    'profileId', 'versionId', 'parentVersionId', 'depth', 'schemaVersion',
    'catalogVersion', 'engineVersion', 'units', 'parameters', 'evidenceByParameter',
    'sourceSegmentIds', 'sourceInterventionIds', 'createdAt', 'createdTick',
    'provenance', 'sourceCategory', 'delta', 'checksum',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(body, required)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'MISSING_FIELD',
        `Profile version body requires ${required}`,
        { field: `body.${required}` },
        { versionId: outerVersionId, profileId: outerProfileId },
      );
    }
  }
  if (!isBoundedId(body.versionId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_VERSION_ID',
      'Version versionId must be a bounded identifier',
      { field: 'body.versionId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.profileId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROFILE_ID',
      'Version profileId must be a bounded identifier',
      { field: 'body.profileId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.parentVersionId !== null && !isBoundedId(body.parentVersionId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PARENT_VERSION_ID',
      'Version parentVersionId must be null or a bounded identifier',
      { field: 'body.parentVersionId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.parentVersionId === body.versionId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'SELF_PARENT',
      'A profile version cannot be its own parent',
      { field: 'body.parentVersionId' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isNonNegativeSafeInteger(body.depth)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_DEPTH',
      'Version depth must be a non-negative safe integer',
      { field: 'body.depth' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.parentVersionId === null && body.depth !== 0) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'BASE_DEPTH_MISMATCH',
      'A base version must have depth 0',
      { field: 'body.depth' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.parentVersionId !== null && body.depth < 1) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'DERIVED_DEPTH_MISMATCH',
      'A derived version must have depth >= 1',
      { field: 'body.depth' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.depth > PROFILE_LIMITS.maxHistory - 1) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.HISTORY_TOO_DEEP,
      'HISTORY_TOO_DEEP',
      `Profile history depth ${body.depth} exceeds ${PROFILE_LIMITS.maxHistory - 1}`,
      { depth: body.depth, limit: PROFILE_LIMITS.maxHistory - 1 },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isPositiveSafeInteger(body.schemaVersion)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_SCHEMA_VERSION',
      'Version schemaVersion must be a positive safe integer',
      { field: 'body.schemaVersion' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isPositiveSafeInteger(body.catalogVersion) && !isBoundedId(body.catalogVersion)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_CATALOG_VERSION',
      'Version catalogVersion must be a positive safe integer or bounded identifier',
      { field: 'body.catalogVersion' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.engineVersion)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_ENGINE_VERSION',
      'Version engineVersion must be a bounded identifier',
      { field: 'body.engineVersion' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (optionEngine !== null && body.engineVersion !== optionEngine) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
      'ENGINE_MISMATCH',
      `Version engineVersion "${body.engineVersion}" does not match "${optionEngine}"`,
      { expected: optionEngine, actual: body.engineVersion },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.units)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_UNITS',
      'Version units must be a bounded identifier',
      { field: 'body.units' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (!isPlainObject(body.parameters) || Object.keys(body.parameters).length === 0) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PARAMETERS',
      'Version parameters must be a non-empty plain object',
      { field: 'body.parameters' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  for (const key of Object.keys(body.parameters)) {
    if (!isBoundedId(key)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_PARAMETER_KEY',
        'Parameter key must be a bounded identifier',
        { field: 'body.parameters' },
        { versionId: outerVersionId, profileId: outerProfileId },
      );
    }
    const value = body.parameters[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_PARAMETER_VALUE',
        `Parameter ${key} must be a finite number`,
        { field: `body.parameters.${key}` },
        { versionId: outerVersionId, profileId: outerProfileId },
      );
    }
  }
  const evidenceFailure = validateVersionEvidence(body.evidenceByParameter, outerProfileId, outerVersionId);
  if (evidenceFailure) return evidenceFailure;
  for (const listField of ['sourceSegmentIds', 'sourceInterventionIds']) {
    const list = body[listField];
    if (!Array.isArray(list) || list.length > PROFILE_LIMITS.maxSourceIds) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_SOURCE_LIST',
        `Version ${listField} must be an array of at most ${PROFILE_LIMITS.maxSourceIds} ids`,
        { field: `body.${listField}` },
        { versionId: outerVersionId, profileId: outerProfileId },
      );
    }
    for (let index = 0; index < list.length; index += 1) {
      if (!isBoundedId(list[index])) {
        return validationFailure(
          PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          'INVALID_SOURCE_ID',
          `Version ${listField}[${index}] must be a bounded identifier`,
          { field: `body.${listField}[${index}]` },
          { versionId: outerVersionId, profileId: outerProfileId },
        );
      }
    }
  }
  if (!isValidAuditTime(body.createdAt)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_CREATED_AT',
      'Version createdAt must be a bounded string, finite number or null',
      { field: 'body.createdAt' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.createdTick !== null && !isNonNegativeSafeInteger(body.createdTick)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_CREATED_TICK',
      'Version createdTick must be null or a non-negative safe integer',
      { field: 'body.createdTick' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  const provenanceFailure = validateVersionProvenance(body, outerProfileId);
  if (provenanceFailure) return provenanceFailure;
  if (!SOURCE_CATEGORY_SET.has(body.sourceCategory)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.SOURCE_CATEGORY_MISMATCH,
      'INVALID_SOURCE_CATEGORY',
      'Version sourceCategory must be BASE, LEARNING or MANUAL_TUNING',
      { field: 'body.sourceCategory' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  const expectedCategory = deriveProfileSourceCategory(body);
  if (expectedCategory === null) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROVENANCE_INVALID,
      'SOURCE_CATEGORY_UNDERIVABLE',
      'Version provenance cannot derive a source category',
      { field: 'body.provenance' },
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  if (body.sourceCategory !== expectedCategory) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.SOURCE_CATEGORY_MISMATCH,
      'SOURCE_CATEGORY_MISMATCH',
      `Version sourceCategory ${body.sourceCategory} does not match derived ${expectedCategory}`,
      { expected: expectedCategory, actual: body.sourceCategory },
      { versionId: outerVersionId, profileId: outerProfileId, sourceCategory: expectedCategory },
    );
  }
  const deltaFailure = validateVersionDelta(body, outerProfileId);
  if (deltaFailure) return deltaFailure;
  let frozenVersion;
  try {
    frozenVersion = deepFreeze(clonePlain(body));
  } catch {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'NON_JSON_VALUE',
      'Profile version contains an unsupported value',
      {},
      { versionId: outerVersionId, profileId: outerProfileId },
    );
  }
  return deepFreeze({
    ok: true,
    valid: true,
    code: null,
    reason: null,
    message: '',
    details: {},
    versionId: frozenVersion.versionId,
    profileId: frozenVersion.profileId,
    version: frozenVersion,
    activation: null,
    checksum,
    sourceCategory: expectedCategory,
  });
}

/**
 * Validate and verify a stored `profileActivations` row (`{ profileId, body }`).
 * Re-verifies the activation FNV-1a checksum and all fields (including the
 * resulting `learningEpoch`, monotonic sequence prerequisites, tick and
 * identity). Returns a frozen outcome with a fresh frozen activation copy.
 */
export function validateActivationRecord(row, options = {}) {
  const optionEngine = options && typeof options.engineVersion === 'string' && options.engineVersion
    ? options.engineVersion
    : null;
  const inspected = inspectPlainRecord(row);
  if (!inspected.ok) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      inspected.reason,
      'Activation row must be a plain object',
      { field: inspected.field },
    );
  }
  for (const name of inspected.names) {
    if (name !== 'profileId' && name !== 'body') {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'UNKNOWN_FIELD',
        `Unknown activation row field "${name}"`,
        { field: name },
      );
    }
  }
  if (!inspected.fields.has('profileId') || !inspected.fields.has('body')) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'MISSING_FIELD',
      'Activation row requires profileId and body',
      { field: inspected.fields.has('profileId') ? 'body' : 'profileId' },
    );
  }
  const outerProfileId = inspected.fields.get('profileId');
  if (!isBoundedId(outerProfileId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROFILE_ID',
      'Activation row profileId must be a bounded identifier',
      { field: 'profileId' },
      { profileId: typeof outerProfileId === 'string' ? outerProfileId : null },
    );
  }
  const body = inspected.fields.get('body');
  if (!isPlainObject(body)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_BODY',
      'Activation row body must be a plain object',
      { field: 'body' },
      { profileId: outerProfileId },
    );
  }
  const recordCheck = validateRecord(PROFILE_ACTIVATIONS_STORE, row);
  if (!recordCheck.ok) {
    return validationFailure(
      recordCheck.code,
      recordCheck.reason,
      recordCheck.message,
      recordCheck.details,
      { profileId: outerProfileId },
    );
  }
  const checksum = verifyActivationChecksum(body);
  if (!checksum.ok) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.ACTIVATION_CHECKSUM_MISMATCH,
      checksum.reason || 'CHECKSUM_MISMATCH',
      'Activation checksum verification failed',
      { checksumReason: checksum.reason || null, expected: checksum.expected, actual: checksum.actual },
      { profileId: outerProfileId },
    );
  }
  for (const name of Object.keys(body)) {
    if (!ACTIVATION_BODY_FIELDS.has(name)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        'UNKNOWN_FIELD',
        `Unknown activation body field "${name}"`,
        { field: `body.${name}` },
        { profileId: outerProfileId },
      );
    }
  }
  for (const required of [
    'schemaVersion', 'profileId', 'activeVersionId', 'baseVersionId',
    'sequence', 'learningEpoch', 'tick', 'activatedAt', 'playerId',
    'sessionId', 'origin', 'engineVersion', 'checksum',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(body, required)) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        'MISSING_FIELD',
        `Activation body requires ${required}`,
        { field: `body.${required}` },
        { profileId: outerProfileId },
      );
    }
  }
  if (body.schemaVersion !== PROFILE_ACTIVATION_SCHEMA_VERSION) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported activation schemaVersion ${String(body.schemaVersion)}`,
      { field: 'body.schemaVersion', supported: PROFILE_ACTIVATION_SCHEMA_VERSION },
      { profileId: outerProfileId },
    );
  }
  if (body.profileId !== outerProfileId) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
      'ROW_PROFILE_MISMATCH',
      'Activation row profileId must match body.profileId',
      { field: 'profileId' },
      { profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.profileId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
      'INVALID_PROFILE_ID',
      'Activation profileId must be a bounded identifier',
      { field: 'body.profileId' },
      { profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.activeVersionId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_ACTIVE_VERSION_ID',
      'Activation activeVersionId must be a bounded identifier',
      { field: 'body.activeVersionId' },
      { profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.baseVersionId)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_BASE_VERSION_ID',
      'Activation baseVersionId must be a bounded identifier',
      { field: 'body.baseVersionId' },
      { profileId: outerProfileId },
    );
  }
  if (!isPositiveSafeInteger(body.sequence)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_SEQUENCE',
      'Activation sequence must be a positive safe integer',
      { field: 'body.sequence' },
      { profileId: outerProfileId },
    );
  }
  if (!isNonNegativeSafeInteger(body.learningEpoch)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_LEARNING_EPOCH',
      'Activation learningEpoch must be a non-negative safe integer',
      { field: 'body.learningEpoch' },
      { profileId: outerProfileId },
    );
  }
  if (!isNonNegativeSafeInteger(body.tick)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_TICK',
      'Activation tick must be a non-negative safe integer',
      { field: 'body.tick' },
      { profileId: outerProfileId },
    );
  }
  if (!isValidAuditTime(body.activatedAt)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_ACTIVATED_AT',
      'Activation activatedAt must be a bounded string, finite number or null',
      { field: 'body.activatedAt' },
      { profileId: outerProfileId },
    );
  }
  for (const field of ['playerId', 'sessionId']) {
    if (body[field] !== undefined && body[field] !== null && !isBoundedId(body[field])) {
      return validationFailure(
        PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        'INVALID_IDENTITY',
        `Activation ${field} must be null or a bounded identifier`,
        { field: `body.${field}` },
        { profileId: outerProfileId },
      );
    }
  }
  if (body.origin !== undefined && body.origin !== null && !ACTIVATION_ORIGIN_SET.has(body.origin)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_ORIGIN',
      'Activation origin must be a known activation origin or null',
      { field: 'body.origin' },
      { profileId: outerProfileId },
    );
  }
  if (!isBoundedId(body.engineVersion)) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'INVALID_ENGINE_VERSION',
      'Activation engineVersion must be a bounded identifier',
      { field: 'body.engineVersion' },
      { profileId: outerProfileId },
    );
  }
  if (optionEngine !== null && body.engineVersion !== optionEngine) {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
      'ENGINE_MISMATCH',
      `Activation engineVersion "${body.engineVersion}" does not match "${optionEngine}"`,
      { expected: optionEngine, actual: body.engineVersion },
      { profileId: outerProfileId },
    );
  }
  let frozenActivation;
  try {
    frozenActivation = deepFreeze(clonePlain(body));
  } catch {
    return validationFailure(
      PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      'NON_JSON_VALUE',
      'Activation contains an unsupported value',
      {},
      { profileId: outerProfileId },
    );
  }
  return deepFreeze({
    ok: true,
    valid: true,
    code: null,
    reason: null,
    message: '',
    details: {},
    profileId: outerProfileId,
    versionId: null,
    version: null,
    activation: frozenActivation,
    checksum,
    sourceCategory: null,
  });
}

/* -------------------------------------------------------------------------- */
/* Chain-link helpers                                                         */
/* -------------------------------------------------------------------------- */

function checkChildAgainstParent(child, parent, expectedParentId = child.parentVersionId) {
  if (parent.profileId !== child.profileId) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
      reason: 'FOREIGN_PROFILE_PARENT',
      message: 'Profile parent belongs to another profile',
      details: { versionId: child.versionId, parentVersionId: parent.versionId },
    };
  }
  if (child.parentVersionId !== expectedParentId || parent.versionId !== expectedParentId) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'PARENT_LINK_MISMATCH',
      message: 'Profile parent link does not match the expected parent version',
      details: { versionId: child.versionId, parentVersionId: expectedParentId, actual: parent.versionId },
    };
  }
  if (child.depth !== parent.depth + 1) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'DEPTH_MISMATCH',
      message: `Version depth ${child.depth} does not follow parent depth ${parent.depth}`,
      details: { versionId: child.versionId, parentVersionId: parent.versionId, expected: parent.depth + 1, actual: child.depth },
    };
  }
  if (child.engineVersion !== parent.engineVersion) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
      reason: 'CHAIN_ENGINE_MISMATCH',
      message: 'Profile chain cannot mix engine versions',
      details: { versionId: child.versionId, parentVersionId: parent.versionId, parentEngine: parent.engineVersion, childEngine: child.engineVersion },
    };
  }
  if (child.schemaVersion !== parent.schemaVersion) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'SCHEMA_MISMATCH',
      message: 'Profile chain cannot mix schema versions',
      details: { versionId: child.versionId, parentVersionId: parent.versionId },
    };
  }
  if (child.catalogVersion !== parent.catalogVersion) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'CATALOG_MISMATCH',
      message: 'Profile chain cannot mix catalog versions',
      details: { versionId: child.versionId, parentVersionId: parent.versionId },
    };
  }
  if (child.units !== parent.units) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'UNITS_MISMATCH',
      message: 'Profile chain cannot mix unit systems',
      details: { versionId: child.versionId, parentVersionId: parent.versionId },
    };
  }
  if (!isPlainObject(child.delta)
    || child.delta.baseVersionId !== parent.versionId
    || (child.delta.profileId !== undefined && child.delta.profileId !== child.profileId)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
      reason: 'DELTA_BASE_MISMATCH',
      message: 'Derived version delta must reference its parent version',
      details: { versionId: child.versionId, parentVersionId: parent.versionId },
    };
  }
  return { ok: true, code: null, reason: null, message: '', details: {} };
}

/* -------------------------------------------------------------------------- */
/* Activation request normalization                                            */
/* -------------------------------------------------------------------------- */

function normalizeActivationBody(raw, defaults) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: inspected.reason,
      message: 'Activation request must be a plain object',
      details: { field: inspected.field },
    };
  }
  for (const name of inspected.names) {
    if (!ACTIVATION_REQUEST_FIELDS.has(name)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        reason: 'UNKNOWN_FIELD',
        message: `Unknown activation field "${name}"`,
        details: { field: `activation.${name}` },
      };
    }
  }
  const pick = (name) => {
    if (inspected.fields.has(name)) return inspected.fields.get(name);
    return Object.prototype.hasOwnProperty.call(defaults, name) ? defaults[name] : null;
  };
  const profileId = pick('profileId');
  if (!isBoundedId(profileId)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_PROFILE_ID',
      message: 'Activation profileId must be a bounded identifier',
      details: { field: 'profileId' },
    };
  }
  const activeVersionId = pick('activeVersionId');
  if (!isBoundedId(activeVersionId)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_ACTIVE_VERSION_ID',
      message: 'Activation activeVersionId must be a bounded identifier',
      details: { field: 'activeVersionId' },
    };
  }
  const baseVersionId = pick('baseVersionId');
  if (!isBoundedId(baseVersionId)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_BASE_VERSION_ID',
      message: 'Activation baseVersionId must be a bounded identifier',
      details: { field: 'baseVersionId' },
    };
  }
  const sequence = pick('sequence');
  if (!isPositiveSafeInteger(sequence)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_SEQUENCE',
      message: 'Activation sequence must be a positive safe integer',
      details: { field: 'sequence' },
    };
  }
  const learningEpoch = pick('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_LEARNING_EPOCH',
      message: 'Activation learningEpoch must be a non-negative safe integer',
      details: { field: 'learningEpoch' },
    };
  }
  const tick = pick('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_TICK',
      message: 'Activation tick must be a non-negative safe integer',
      details: { field: 'tick' },
    };
  }
  const activatedAt = pick('activatedAt');
  if (!isValidAuditTime(activatedAt)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_ACTIVATED_AT',
      message: 'Activation activatedAt must be a bounded string, finite number or null',
      details: { field: 'activatedAt' },
    };
  }
  const playerId = pick('playerId');
  const sessionId = pick('sessionId');
  for (const [field, value] of [['playerId', playerId], ['sessionId', sessionId]]) {
    if (value !== null && value !== undefined && !isBoundedId(value)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        reason: 'INVALID_IDENTITY',
        message: `Activation ${field} must be null or a bounded identifier`,
        details: { field },
      };
    }
  }
  const origin = pick('origin');
  if (origin !== null && origin !== undefined && !ACTIVATION_ORIGIN_SET.has(origin)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_ORIGIN',
      message: 'Activation origin must be a known activation origin or null',
      details: { field: 'origin' },
    };
  }
  const engineVersion = pick('engineVersion');
  if (!isBoundedId(engineVersion)) {
    return {
      ok: false,
      code: PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
      reason: 'INVALID_ENGINE_VERSION',
      message: 'Activation engineVersion must be a bounded identifier',
      details: { field: 'engineVersion' },
    };
  }
  const body = sealActivationBody({
    schemaVersion: PROFILE_ACTIVATION_SCHEMA_VERSION,
    profileId,
    activeVersionId,
    baseVersionId,
    sequence,
    learningEpoch,
    tick,
    activatedAt: activatedAt === undefined ? null : activatedAt,
    playerId: playerId === undefined ? null : playerId,
    sessionId: sessionId === undefined ? null : sessionId,
    origin: origin === undefined ? null : origin,
    engineVersion,
  });
  return { ok: true, body };
}

/* -------------------------------------------------------------------------- */
/* Result helpers                                                             */
/* -------------------------------------------------------------------------- */

function rejectedTransaction(code, message, details = {}, extra = {}) {
  return deepFreeze({
    status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
    ok: false,
    code,
    reason: details && typeof details.reason === 'string' ? details.reason : code,
    message: message || code,
    details: details && typeof details === 'object' ? details : {},
    value: undefined,
    committed: false,
    durable: false,
    rolledBack: false,
    ...extra,
  });
}

function normalizeTransactionResult(result) {
  if (!result || typeof result !== 'object') {
    return rejectedTransaction('TRANSACTION_FAILED', 'Repository returned no transaction result');
  }
  return deepFreeze({
    ...result,
    ok: result.status === 'COMMITTED',
    reason: (result.details && typeof result.details.reason === 'string' ? result.details.reason : null)
      || result.code
      || null,
  });
}

function rejectedRead(code, reason, message, details = {}, extra = {}) {
  return deepFreeze({
    ok: false,
    status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
    code,
    reason: reason || code,
    message: message || reason || code,
    details,
    ...extra,
  });
}

function txFailure(code, message, details = {}) {
  throw new PersistenceError(code, message || code, details);
}

function assertActivationTransition(existingBody, candidateBody, versionAlreadyStored, profileId) {
  const exactReplay = canonicalJSON(existingBody) === canonicalJSON(candidateBody);
  if (exactReplay && versionAlreadyStored) {
    return { idempotent: true, deduplicated: true };
  }
  if (candidateBody.sequence < existingBody.sequence) {
    txFailure(
      PROFILE_PERSISTENCE_REASONS.STALE_REVISION,
      `Activation sequence ${candidateBody.sequence} regresses behind ${existingBody.sequence}`,
      { profileId, existingSequence: existingBody.sequence, candidateSequence: candidateBody.sequence },
    );
  }
  if (candidateBody.sequence === existingBody.sequence) {
    if (candidateBody.activeVersionId !== existingBody.activeVersionId) {
      txFailure(
        PROFILE_PERSISTENCE_REASONS.STALE_REVISION,
        'The same activation sequence cannot point to another version',
        {
          profileId,
          sequence: existingBody.sequence,
          existingActiveVersionId: existingBody.activeVersionId,
          candidateActiveVersionId: candidateBody.activeVersionId,
        },
      );
    }
    txFailure(
      PROFILE_PERSISTENCE_REASONS.DUPLICATE_ACTIVATION,
      'A duplicate activation for the same active version was refused',
      {
        profileId,
        sequence: existingBody.sequence,
        activeVersionId: existingBody.activeVersionId,
      },
    );
  }
  if (candidateBody.activeVersionId === existingBody.activeVersionId) {
    txFailure(
      PROFILE_PERSISTENCE_REASONS.DUPLICATE_ACTIVATION,
      'The active version is already activated',
      {
        profileId,
        existingSequence: existingBody.sequence,
        candidateSequence: candidateBody.sequence,
        activeVersionId: existingBody.activeVersionId,
      },
    );
  }
  if (candidateBody.learningEpoch <= existingBody.learningEpoch) {
    txFailure(
      PROFILE_PERSISTENCE_REASONS.STALE_EPOCH,
      `Activation learningEpoch ${candidateBody.learningEpoch} is not newer than ${existingBody.learningEpoch}`,
      {
        profileId,
        existingLearningEpoch: existingBody.learningEpoch,
        candidateLearningEpoch: candidateBody.learningEpoch,
      },
    );
  }
  if (candidateBody.tick < existingBody.tick) {
    txFailure(
      PROFILE_PERSISTENCE_REASONS.STALE_TICK,
      `Activation tick ${candidateBody.tick} is older than ${existingBody.tick}`,
      { profileId, existingTick: existingBody.tick, candidateTick: candidateBody.tick },
    );
  }
  return { idempotent: false, deduplicated: false };
}

/* -------------------------------------------------------------------------- */
/* Persistence service                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Create the driving-profile persistence service over a repository port
 * (`get`, `getAll`, `runTransaction`, as exposed by
 * `createPersistenceRepository`). The caller owns repository open/claim; every
 * write uses one repository transaction and every read verifies checksums.
 */
export function createProfilePersistence(options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw new TypeError('createProfilePersistence options must be a plain object');
  }
  for (const name of inspected.names) {
    if (name !== 'repository' && name !== 'engineVersion' && name !== 'limits') {
      throw new TypeError(`unknown createProfilePersistence option "${name}"`);
    }
  }
  const repository = inspected.fields.get('repository');
  if (!repository || typeof repository !== 'object'
    || typeof repository.get !== 'function'
    || typeof repository.getAll !== 'function'
    || typeof repository.runTransaction !== 'function') {
    throw new TypeError('repository port must provide get, getAll and runTransaction');
  }
  const rawEngine = inspected.fields.get('engineVersion');
  let engineVersion = null;
  if (rawEngine !== undefined && rawEngine !== null) {
    if (!isBoundedId(rawEngine)) throw new TypeError('engineVersion must be a bounded identifier');
    engineVersion = rawEngine;
  }
  const rawLimits = inspected.fields.get('limits');
  let limits = PROFILE_PERSISTENCE_DEFAULT_LIMITS;
  if (rawLimits !== undefined && rawLimits !== null) {
    if (!isPlainObject(rawLimits)) throw new TypeError('limits must be a plain object');
    for (const name of Object.keys(rawLimits)) {
      if (name !== 'maxVersionsPerProfile' && name !== 'maxVersionsTotal') {
        throw new TypeError(`unknown limits field "${name}"`);
      }
    }
    const perProfile = rawLimits.maxVersionsPerProfile ?? PROFILE_PERSISTENCE_DEFAULT_LIMITS.maxVersionsPerProfile;
    const total = rawLimits.maxVersionsTotal ?? PROFILE_PERSISTENCE_DEFAULT_LIMITS.maxVersionsTotal;
    if (!isPositiveSafeInteger(perProfile) || perProfile > RECORD_LIMITS.maxListRows) {
      throw new TypeError('limits.maxVersionsPerProfile must be a positive safe integer within the list cap');
    }
    if (!isPositiveSafeInteger(total) || total > RECORD_LIMITS.maxListRows) {
      throw new TypeError('limits.maxVersionsTotal must be a positive safe integer within the list cap');
    }
    limits = Object.freeze({ maxVersionsPerProfile: perProfile, maxVersionsTotal: total });
  }

  const validatorOptions = () => (engineVersion ? { engineVersion } : {});

  function preflightVersion(version) {
    if (!isPlainObject(version)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE,
        reason: 'NON_PLAIN_OBJECT',
        message: 'Profile version must be a plain object',
        details: {},
      };
    }
    if (!isBoundedId(version.versionId)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        reason: 'INVALID_VERSION_ID',
        message: 'Profile version requires a bounded versionId',
        details: { field: 'versionId' },
      };
    }
    if (!isBoundedId(version.profileId)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        reason: 'INVALID_PROFILE_ID',
        message: 'Profile version requires a bounded profileId',
        details: { field: 'profileId' },
      };
    }
    const candidateRow = profileRow(version);
    const checked = validateProfileVersionRecord(candidateRow, validatorOptions());
    if (!checked.ok) {
      return {
        ok: false,
        code: checked.code,
        reason: checked.reason,
        message: checked.message,
        details: checked.details,
      };
    }
    return {
      ok: true,
      row: profileRow(checked.version),
      version: checked.version,
      checked,
    };
  }

  function preflightActivation(rawActivation, defaults) {
    const normalized = normalizeActivationBody(rawActivation, defaults);
    if (!normalized.ok) return normalized;
    const row = activationRow(normalized.body);
    const checked = validateActivationRecord(row, validatorOptions());
    if (!checked.ok) {
      return {
        ok: false,
        code: checked.code,
        reason: checked.reason,
        message: checked.message,
        details: checked.details,
      };
    }
    return {
      ok: true,
      row: activationRow(checked.activation),
      activation: checked.activation,
      checked,
    };
  }

  function checkTransactionOptions(opts) {
    const inspectedOptions = inspectPlainRecord(opts);
    if (!inspectedOptions.ok) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        reason: inspectedOptions.reason,
        message: 'Options must be a plain object',
        details: { field: inspectedOptions.field },
      };
    }
    for (const name of inspectedOptions.names) {
      if (name !== 'crashAt') {
        return {
          ok: false,
          code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
          reason: 'UNKNOWN_FIELD',
          message: `Unknown option "${name}"`,
          details: { field: name },
        };
      }
    }
    const crashAt = inspectedOptions.fields.get('crashAt');
    if (crashAt !== undefined && crashAt !== null && crashAt !== 'beforeCommit' && crashAt !== 'afterCommit') {
      return {
        ok: false,
        code: 'INVALID_TRANSACTION',
        reason: 'INVALID_CRASH_POINT',
        message: `Unknown crash injection point "${String(crashAt)}"`,
        details: { crashAt },
      };
    }
    return { ok: true, crashAt: crashAt ?? null };
  }

  /* ------------------------------- reads ---------------------------------- */

  async function readVersion(versionId) {
    if (!isBoundedId(versionId)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_VERSION_ID,
        'INVALID_VERSION_ID',
        'versionId must be a bounded identifier',
        {},
        { versionId: typeof versionId === 'string' ? versionId : null, found: null, version: null, row: null },
      );
    }
    let row;
    try {
      row = await repository.get(PROFILE_VERSIONS_STORE, versionId);
    } catch (error) {
      return rejectedRead(
        describeError(error, 'READ_FAILED'),
        describeError(error, 'READ_FAILED'),
        error && error.message ? error.message : 'Profile version read failed',
        { causeCode: describeError(error, 'READ_FAILED') },
        { versionId, found: null, version: null, row: null },
      );
    }
    if (row === undefined || row === null) {
      return deepFreeze({
        ok: true,
        status: PROFILE_PERSISTENCE_STATUSES.MISSING,
        found: false,
        code: null,
        reason: null,
        message: '',
        details: {},
        versionId,
        version: null,
        row: null,
        checksum: null,
      });
    }
    const checked = validateProfileVersionRecord(row, validatorOptions());
    if (!checked.ok) {
      return deepFreeze({
        ok: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        found: true,
        code: checked.code,
        reason: checked.reason,
        message: checked.message,
        details: checked.details,
        versionId,
        version: null,
        row: null,
        checksum: checked.checksum,
      });
    }
    if (checked.versionId !== versionId) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'ROW_KEY_MISMATCH',
        'Stored profile row does not match the requested versionId',
        { requested: versionId, stored: checked.versionId },
        { versionId, found: true, version: null, row: null },
      );
    }
    return deepFreeze({
      ok: true,
      status: PROFILE_PERSISTENCE_STATUSES.FOUND,
      found: true,
      code: null,
      reason: null,
      message: '',
      details: {},
      versionId,
      version: checked.version,
      row: profileRow(checked.version),
      checksum: checked.checksum,
    });
  }

  async function readActivation(profileId) {
    if (!isBoundedId(profileId)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
        'INVALID_PROFILE_ID',
        'profileId must be a bounded identifier',
        {},
        { profileId: typeof profileId === 'string' ? profileId : null, found: null, activation: null, row: null },
      );
    }
    let row;
    try {
      row = await repository.get(PROFILE_ACTIVATIONS_STORE, profileId);
    } catch (error) {
      const code = describeError(error, 'READ_FAILED');
      return rejectedRead(
        code,
        code,
        error && error.message ? error.message : 'Activation read failed',
        { causeCode: code },
        { profileId, found: null, activation: null, row: null },
      );
    }
    if (row === undefined || row === null) {
      return deepFreeze({
        ok: true,
        status: PROFILE_PERSISTENCE_STATUSES.MISSING,
        found: false,
        code: null,
        reason: null,
        message: '',
        details: {},
        profileId,
        activation: null,
        row: null,
        checksum: null,
      });
    }
    const checked = validateActivationRecord(row, validatorOptions());
    if (!checked.ok) {
      return deepFreeze({
        ok: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        found: true,
        code: checked.code,
        reason: checked.reason,
        message: checked.message,
        details: checked.details,
        profileId,
        activation: null,
        row: null,
        checksum: checked.checksum,
      });
    }
    if (checked.profileId !== profileId) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
        'ROW_PROFILE_MISMATCH',
        'Stored activation row does not match the requested profileId',
        { requested: profileId, stored: checked.profileId },
        { profileId, found: true, activation: null, row: null },
      );
    }
    return deepFreeze({
      ok: true,
      status: PROFILE_PERSISTENCE_STATUSES.FOUND,
      found: true,
      code: null,
      reason: null,
      message: '',
      details: {},
      profileId,
      activation: checked.activation,
      row: activationRow(checked.activation),
      checksum: checked.checksum,
    });
  }

  async function listProfileVersions(profileId) {
    let queryProfileId = null;
    if (profileId !== undefined && profileId !== null) {
      if (!isBoundedId(profileId)) {
        return rejectedRead(
          PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
          'INVALID_PROFILE_ID',
          'profileId must be a bounded identifier',
          {},
          { profileId: null, versions: [], invalid: [], count: 0 },
        );
      }
      queryProfileId = profileId;
    }
    let rows;
    try {
      rows = queryProfileId === null
        ? await repository.getAll(PROFILE_VERSIONS_STORE)
        : await repository.getAll(PROFILE_VERSIONS_STORE, { index: 'byProfile', key: queryProfileId });
    } catch (error) {
      const code = describeError(error, 'READ_FAILED');
      return rejectedRead(
        code,
        code,
        error && error.message ? error.message : 'Profile list read failed',
        { causeCode: code },
        { profileId: queryProfileId, versions: [], invalid: [], count: 0 },
      );
    }
    if (!Array.isArray(rows)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_LIST_RESPONSE',
        'Repository returned an invalid profile list',
        {},
        { profileId: queryProfileId, versions: [], invalid: [], count: 0 },
      );
    }
    const versions = [];
    const invalid = [];
    for (const row of rows) {
      const checked = validateProfileVersionRecord(row, validatorOptions());
      if (checked.ok && (queryProfileId === null || checked.profileId === queryProfileId)) {
        versions.push(checked.version);
        continue;
      }
      const rowVersionId = isPlainObject(row) && isBoundedId(row.versionId) ? row.versionId : null;
      const rowProfileId = isPlainObject(row) && isBoundedId(row.profileId) ? row.profileId : null;
      invalid.push({
        versionId: rowVersionId,
        profileId: rowProfileId,
        code: checked.ok ? PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH : checked.code,
        reason: checked.ok ? 'INDEX_PROFILE_MISMATCH' : checked.reason,
        message: checked.ok ? 'Indexed profile row has a mismatched profileId' : checked.message,
      });
    }
    const complete = invalid.length === 0;
    return deepFreeze({
      ok: complete,
      status: complete ? PROFILE_PERSISTENCE_STATUSES.LISTED : PROFILE_PERSISTENCE_STATUSES.CORRUPT,
      code: complete ? null : invalid[0].code,
      reason: complete ? null : invalid[0].reason,
      message: complete ? '' : invalid[0].message,
      details: complete ? {} : { invalidCount: invalid.length },
      profileId: queryProfileId,
      count: rows.length,
      validCount: versions.length,
      invalidCount: invalid.length,
      complete,
      versions,
      invalid,
    });
  }

  async function listActivations() {
    let rows;
    try {
      rows = await repository.getAll(PROFILE_ACTIVATIONS_STORE);
    } catch (error) {
      const code = describeError(error, 'READ_FAILED');
      return rejectedRead(
        code,
        code,
        error && error.message ? error.message : 'Activation list read failed',
        { causeCode: code },
        { activations: [], invalid: [], count: 0 },
      );
    }
    if (!Array.isArray(rows)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
        'INVALID_LIST_RESPONSE',
        'Repository returned an invalid activation list',
        {},
        { activations: [], invalid: [], count: 0 },
      );
    }
    const activations = [];
    const invalid = [];
    for (const row of rows) {
      const checked = validateActivationRecord(row, validatorOptions());
      if (checked.ok) {
        activations.push(checked.activation);
      } else {
        invalid.push({
          profileId: isPlainObject(row) && isBoundedId(row.profileId) ? row.profileId : null,
          code: checked.code,
          reason: checked.reason,
          message: checked.message,
        });
      }
    }
    const complete = invalid.length === 0;
    return deepFreeze({
      ok: complete,
      status: complete ? PROFILE_PERSISTENCE_STATUSES.LISTED : PROFILE_PERSISTENCE_STATUSES.CORRUPT,
      code: complete ? null : invalid[0].code,
      reason: complete ? null : invalid[0].reason,
      message: complete ? '' : invalid[0].message,
      details: complete ? {} : { invalidCount: invalid.length },
      count: rows.length,
      validCount: activations.length,
      invalidCount: invalid.length,
      activations,
      invalid,
    });
  }

  async function readProfileHistory(profileId, versionId) {
    const baseReport = {
      profileId,
      requestedVersionId: typeof versionId === 'string' ? versionId : null,
      chain: [],
      gaps: [],
      missingVersionIds: [],
      violations: [],
      invalid: [],
      rowCount: 0,
      headVersionId: null,
      baseVersionId: null,
    };
    if (!isBoundedId(profileId)) {
      return deepFreeze({
        ok: false,
        complete: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
        reason: PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
        reasons: [PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID],
        message: 'profileId must be a bounded identifier',
        details: {},
        ...baseReport,
        profileId: null,
      });
    }
    const hasTarget = versionId !== undefined && versionId !== null;
    if (hasTarget && !isBoundedId(versionId)) {
      return deepFreeze({
        ok: false,
        complete: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_VERSION_ID,
        reason: PROFILE_PERSISTENCE_REASONS.INVALID_VERSION_ID,
        reasons: [PROFILE_PERSISTENCE_REASONS.INVALID_VERSION_ID],
        message: 'versionId must be a bounded identifier',
        details: {},
        ...baseReport,
        requestedVersionId: null,
      });
    }
    let rows;
    try {
      rows = await repository.getAll(PROFILE_VERSIONS_STORE, { index: 'byProfile', key: profileId });
    } catch (error) {
      const code = describeError(error, 'READ_FAILED');
      return deepFreeze({
        ok: false,
        complete: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        code,
        reason: code,
        reasons: [code],
        message: error && error.message ? error.message : 'Profile history read failed',
        details: { causeCode: code },
        ...baseReport,
      });
    }
    if (!Array.isArray(rows)) rows = [];
    const validMap = new Map();
    const invalidByVersionId = new Map();
    const invalid = [];
    for (const row of rows) {
      const checked = validateProfileVersionRecord(row, validatorOptions());
      if (checked.ok && checked.profileId === profileId) {
        validMap.set(checked.versionId, checked.version);
      } else {
        const rowVersionId = isPlainObject(row) && isBoundedId(row.versionId) ? row.versionId : null;
        const entry = {
          versionId: rowVersionId,
          profileId: isPlainObject(row) && isBoundedId(row.profileId) ? row.profileId : null,
          code: checked.ok ? PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH : checked.code,
          reason: checked.ok ? 'INDEX_PROFILE_MISMATCH' : checked.reason,
          message: checked.ok ? 'Indexed profile row has a mismatched profileId' : checked.message,
        };
        invalid.push(entry);
        if (rowVersionId !== null) invalidByVersionId.set(rowVersionId, entry);
      }
    }

    let startId = null;
    let activationError = null;
    if (hasTarget) {
      startId = versionId;
    } else {
      let activationRead = null;
      try {
        activationRead = await readActivation(profileId);
      } catch {
        activationRead = null;
      }
      if (activationRead && activationRead.ok && activationRead.found) {
        startId = activationRead.activation.activeVersionId;
      } else if (activationRead && !activationRead.ok) {
        activationError = {
          code: activationRead.code,
          reason: activationRead.reason,
          message: activationRead.message,
        };
      }
      if (startId === null) {
        const parents = new Set();
        for (const version of validMap.values()) {
          if (version.parentVersionId !== null) parents.add(version.parentVersionId);
        }
        let leaf = null;
        for (const version of validMap.values()) {
          if (parents.has(version.versionId)) continue;
          if (leaf === null
            || version.depth > leaf.depth
            || (version.depth === leaf.depth && compareCodeUnits(version.versionId, leaf.versionId) < 0)) {
            leaf = version;
          }
        }
        if (leaf === null && validMap.size > 0) {
          for (const version of validMap.values()) {
            if (leaf === null
              || version.depth > leaf.depth
              || (version.depth === leaf.depth && compareCodeUnits(version.versionId, leaf.versionId) < 0)) {
              leaf = version;
            }
          }
        }
        if (leaf !== null) startId = leaf.versionId;
      }
    }

    if (startId === null) {
      const code = PROFILE_PERSISTENCE_REASONS.BASE_NOT_FOUND;
      const report = deepFreeze({
        ok: false,
        complete: false,
        status: PROFILE_PERSISTENCE_STATUSES.REJECTED,
        code,
        reason: code,
        reasons: [code],
        message: 'No profile version exists for this profile',
        details: { rowCount: rows.length },
        ...baseReport,
        rowCount: rows.length,
        invalid,
        activationError,
      });
      return report;
    }

    const reversed = [];
    const gaps = [];
    const seen = new Set();
    let currentId = startId;
    let missingCode = null;
    while (currentId !== null && currentId !== undefined) {
      const lastId = reversed.length > 0 ? reversed[reversed.length - 1].versionId : null;
      if (seen.has(currentId)) {
        gaps.push({ fromVersionId: lastId, missingVersionId: currentId, code: PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE });
        missingCode = missingCode ?? PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE;
        break;
      }
      seen.add(currentId);
      if (invalidByVersionId.has(currentId)) {
        const invalidEntry = invalidByVersionId.get(currentId);
        gaps.push({ fromVersionId: lastId, missingVersionId: currentId, code: invalidEntry.code });
        missingCode = missingCode ?? invalidEntry.code;
        break;
      }
      const version = validMap.get(currentId);
      if (!version) {
        const code = reversed.length === 0
          ? PROFILE_PERSISTENCE_REASONS.VERSION_NOT_FOUND
          : PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION;
        gaps.push({ fromVersionId: lastId, missingVersionId: currentId, code });
        missingCode = missingCode ?? code;
        break;
      }
      if (version.profileId !== profileId) {
        gaps.push({
          fromVersionId: lastId,
          missingVersionId: currentId,
          code: PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
        });
        missingCode = missingCode ?? PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH;
        break;
      }
      reversed.push(version);
      currentId = version.parentVersionId;
    }

    const chain = reversed.slice().reverse();
    const violations = [];
    if (gaps.length === 0 && chain.length > 0) {
      if (chain[0].parentVersionId !== null) {
        gaps.push({
          fromVersionId: chain.length > 1 ? chain[1].versionId : null,
          missingVersionId: chain[0].parentVersionId,
          code: PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION,
        });
        missingCode = missingCode ?? PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION;
      }
      if (chain[0].depth !== 0) {
        violations.push({
          code: PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID,
          reason: 'BASE_DEPTH_MISMATCH',
          versionId: chain[0].versionId,
        });
      }
    }
    for (let index = 1; index < chain.length; index += 1) {
      const parent = chain[index - 1];
      const child = chain[index];
      const link = checkChildAgainstParent(child, parent, child.parentVersionId);
      if (!link.ok) {
        violations.push({
          code: link.code,
          reason: link.reason,
          message: link.message,
          versionId: child.versionId,
          parentVersionId: parent.versionId,
        });
      }
    }
    const complete = gaps.length === 0 && violations.length === 0;
    const code = complete
      ? null
      : (missingCode
        ?? (violations.length > 0 ? violations[0].code : PROFILE_PERSISTENCE_REASONS.HISTORY_INCOMPLETE));
    const reasons = complete ? [] : [...new Set([code, ...violations.map((item) => item.code)])];
    return deepFreeze({
      ok: complete,
      complete,
      status: complete ? PROFILE_PERSISTENCE_STATUSES.LISTED : PROFILE_PERSISTENCE_STATUSES.REJECTED,
      code,
      reason: complete ? null : (missingCode ?? violations[0]?.reason ?? code),
      reasons,
      message: complete ? '' : 'Profile history is incomplete or invalid',
      details: complete ? {} : { gapCount: gaps.length, violationCount: violations.length },
      profileId,
      requestedVersionId: startId,
      chain,
      gaps,
      missingVersionIds: gaps.map((gap) => gap.missingVersionId),
      violations,
      invalid,
      activationError,
      rowCount: rows.length,
      headVersionId: chain.length > 0 ? chain[chain.length - 1].versionId : null,
      baseVersionId: chain.length > 0 ? chain[0].versionId : null,
    });
  }

  async function restoreProfile(profileId) {
    if (!isBoundedId(profileId)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
        'INVALID_PROFILE_ID',
        'profileId must be a bounded identifier',
        {},
        { profileId: null, preserved: true, activation: null, activeVersion: null, history: null },
      );
    }
    const activationRead = await readActivation(profileId);
    if (!activationRead.ok) {
      return rejectedRead(
        activationRead.code,
        activationRead.reason,
        activationRead.message,
        { ...activationRead.details, restored: false },
        { profileId, preserved: true, activation: null, activeVersion: null, history: null },
      );
    }
    if (!activationRead.found) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.ACTIVATION_MISSING,
        PROFILE_PERSISTENCE_REASONS.ACTIVATION_MISSING,
        'No persisted activation exists for this profile',
        { profileId },
        { profileId, preserved: true, activation: null, activeVersion: null, history: null },
      );
    }
    const activation = activationRead.activation;
    if (engineVersion !== null && activation.engineVersion !== engineVersion) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
        'ACTIVATION_ENGINE_MISMATCH',
        'Stored activation engine does not match this build',
        { expected: engineVersion, actual: activation.engineVersion },
        { profileId, preserved: true, activation, activeVersion: null, history: null },
      );
    }
    const versionRead = await readVersion(activation.activeVersionId);
    if (!versionRead.ok) {
      return rejectedRead(
        versionRead.code,
        versionRead.reason,
        versionRead.message,
        { ...versionRead.details, activeVersionId: activation.activeVersionId, restored: false },
        { profileId, preserved: true, activation, activeVersion: null, history: null },
      );
    }
    if (!versionRead.found) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
        'ACTIVE_VERSION_MISSING',
        `Activation references missing version "${activation.activeVersionId}"`,
        { profileId, activeVersionId: activation.activeVersionId },
        { profileId, preserved: true, activation, activeVersion: null, history: null },
      );
    }
    if (versionRead.version.profileId !== profileId) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
        'ACTIVATION_PROFILE_MISMATCH',
        'Active version belongs to another profile',
        { profileId, activeVersionId: activation.activeVersionId, versionProfileId: versionRead.version.profileId },
        { profileId, preserved: true, activation, activeVersion: null, history: null },
      );
    }
    if (versionRead.version.engineVersion !== activation.engineVersion) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
        'ACTIVATION_VERSION_ENGINE_MISMATCH',
        'Active version engine does not match stored activation engine',
        { activationEngine: activation.engineVersion, versionEngine: versionRead.version.engineVersion },
        { profileId, preserved: true, activation, activeVersion: versionRead.version, history: null },
      );
    }
    const history = await readProfileHistory(profileId, activation.activeVersionId);
    if (history.invalid.length > 0) {
      const firstInvalid = history.invalid[0];
      return rejectedRead(
        firstInvalid.code,
        firstInvalid.reason,
        'Profile history contains a corrupt version record',
        { invalid: history.invalid, gaps: history.gaps, violations: history.violations },
        { profileId, preserved: true, activation, activeVersion: versionRead.version, history },
      );
    }
    if (!history.ok || history.headVersionId !== activation.activeVersionId) {
      let code = PROFILE_PERSISTENCE_REASONS.HISTORY_INCOMPLETE;
      if (history.code === PROFILE_PERSISTENCE_REASONS.PROFILE_CHECKSUM_MISMATCH) {
        code = PROFILE_PERSISTENCE_REASONS.PROFILE_CHECKSUM_MISMATCH;
      } else if (history.code === PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE) {
        code = PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE;
      } else if (history.code === PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID) {
        code = PROFILE_PERSISTENCE_REASONS.CHAIN_INVALID;
      } else if (history.code === PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH) {
        code = PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH;
      }
      return rejectedRead(
        code,
        history.code || code,
        history.message || 'Profile history is incomplete',
        {
          gapCode: history.code,
          gaps: history.gaps,
          missingVersionIds: history.missingVersionIds,
          violations: history.violations,
        },
        { profileId, preserved: true, activation, activeVersion: versionRead.version, history },
      );
    }
    const chainIds = new Set(history.chain.map((version) => version.versionId));
    if (!chainIds.has(activation.baseVersionId)) {
      return rejectedRead(
        PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
        PROFILE_PERSISTENCE_REASONS.BASE_VERSION_MISSING,
        `Activation base version "${activation.baseVersionId}" is missing from the profile chain`,
        {
          profileId,
          baseVersionId: activation.baseVersionId,
          missingVersionId: activation.baseVersionId,
          chain: history.chain.map((version) => version.versionId),
        },
        { profileId, preserved: true, activation, activeVersion: versionRead.version, history },
      );
    }
    return deepFreeze({
      ok: true,
      status: PROFILE_PERSISTENCE_STATUSES.RESTORED,
      found: true,
      code: null,
      reason: null,
      message: '',
      details: {},
      profileId,
      preserved: true,
      activation,
      activationChecksum: activation.checksum,
      activeVersion: versionRead.version,
      activeVersionId: activation.activeVersionId,
      versionId: activation.activeVersionId,
      versionChecksum: versionRead.version.checksum,
      baseVersionId: activation.baseVersionId,
      rootVersionId: history.chain[0].versionId,
      sequence: activation.sequence,
      learningEpoch: activation.learningEpoch,
      tick: activation.tick,
      chain: history.chain,
      history,
    });
  }

  /* ------------------------------- writes --------------------------------- */

  async function commitProfileActivation(request, options = {}) {
    const inspectedRequest = inspectPlainRecord(request);
    if (!inspectedRequest.ok) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        'commitProfileActivation request must be a plain object',
        { reason: inspectedRequest.reason, field: inspectedRequest.field },
      );
    }
    for (const name of inspectedRequest.names) {
      if (name !== 'version' && name !== 'activation') {
        return rejectedTransaction(
          PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
          `Unknown request field "${name}"`,
          { reason: 'UNKNOWN_FIELD', field: name },
        );
      }
    }
    const txOptions = checkTransactionOptions(options);
    if (!txOptions.ok) {
      return rejectedTransaction(txOptions.code, txOptions.message, {
        reason: txOptions.reason,
        ...txOptions.details,
      });
    }
    const versionCheck = preflightVersion(inspectedRequest.fields.get('version'));
    if (!versionCheck.ok) {
      return rejectedTransaction(versionCheck.code, versionCheck.message, {
        reason: versionCheck.reason,
        ...versionCheck.details,
      });
    }
    const version = versionCheck.version;
    const rawActivation = inspectedRequest.fields.get('activation');
    if (!isPlainObject(rawActivation)) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        'commitProfileActivation requires an activation object',
        { reason: 'NON_PLAIN_OBJECT', field: 'activation' },
      );
    }
    const rawProfileId = rawActivation.profileId;
    if (rawProfileId !== undefined && rawProfileId !== null && rawProfileId !== version.profileId) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
        'Activation profileId must match the profile version',
        { reason: 'PROFILE_MISMATCH', profileId: rawProfileId, versionProfileId: version.profileId },
      );
    }
    const rawActiveVersionId = rawActivation.activeVersionId;
    if (rawActiveVersionId !== undefined && rawActiveVersionId !== null
      && rawActiveVersionId !== version.versionId) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
        'Activation must reference exactly the version written by the same transaction',
        {
          reason: 'ACTIVATION_REFERENCE_MISMATCH',
          activeVersionId: rawActiveVersionId,
          versionId: version.versionId,
        },
      );
    }
    const rawEngine = rawActivation.engineVersion;
    if (rawEngine !== undefined && rawEngine !== null && rawEngine !== version.engineVersion) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
        'Activation engineVersion must match the profile version',
        { reason: 'ENGINE_MISMATCH', activationEngine: rawEngine, versionEngine: version.engineVersion },
      );
    }
    const activationCheck = preflightActivation(rawActivation, {
      profileId: version.profileId,
      activeVersionId: version.versionId,
      baseVersionId: version.versionId,
      engineVersion: version.engineVersion,
      activatedAt: null,
      playerId: null,
      sessionId: null,
      origin: null,
    });
    if (!activationCheck.ok) {
      return rejectedTransaction(activationCheck.code, activationCheck.message, {
        reason: activationCheck.reason,
        ...activationCheck.details,
      });
    }
    const activation = activationCheck.activation;
    const candidateVersionRow = versionCheck.row;
    const candidateActivationRow = activationCheck.row;
    let txResult;
    try {
      txResult = await repository.runTransaction({
        stores: [PROFILE_VERSIONS_STORE, PROFILE_ACTIVATIONS_STORE],
        mode: 'readwrite',
        crashAt: txOptions.crashAt,
        execute: async (transaction) => {
          const profileId = version.profileId;
          const existingRawRows = await transaction.getAll(PROFILE_VERSIONS_STORE, {
            index: 'byProfile',
            key: profileId,
          });
          if (!Array.isArray(existingRawRows)) {
            txFailure('INVALID_RECORD', 'Invalid profile index response', { profileId });
          }
          const existingByName = new Map();
          let existingRootId = null;
          for (const rawRow of existingRawRows) {
            const checked = validateProfileVersionRecord(rawRow, validatorOptions());
            if (!checked.ok) {
              txFailure(checked.code, checked.message, {
                reason: checked.reason,
                ...checked.details,
                versionId: isPlainObject(rawRow) ? rawRow.versionId ?? null : null,
              });
            }
            if (checked.profileId !== profileId) {
              txFailure(PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH, 'Profile index returned a foreign version', {
                reason: 'INDEX_PROFILE_MISMATCH',
                profileId,
              });
            }
            existingByName.set(checked.versionId, {
              row: profileRow(checked.version),
              version: checked.version,
            });
            if (checked.version.parentVersionId === null) existingRootId = checked.versionId;
          }

          const sameIdRaw = await transaction.get(PROFILE_VERSIONS_STORE, version.versionId);
          let versionAlreadyStored = false;
          if (sameIdRaw !== undefined && sameIdRaw !== null) {
            const existingSame = validateProfileVersionRecord(sameIdRaw, validatorOptions());
            if (!existingSame.ok) {
              txFailure(existingSame.code, existingSame.message, {
                reason: existingSame.reason,
                ...existingSame.details,
                versionId: version.versionId,
              });
            }
            if (existingSame.profileId !== profileId) {
              txFailure(PROFILE_PERSISTENCE_REASONS.IMMUTABLE_RECORD, 'versionId already belongs to another profile', {
                reason: 'VERSION_ID_COLLISION',
                versionId: version.versionId,
                existingProfileId: existingSame.profileId,
                profileId,
              });
            }
            if (canonicalJSON(profileRow(existingSame.version)) !== canonicalJSON(candidateVersionRow)) {
              txFailure(PROFILE_PERSISTENCE_REASONS.IMMUTABLE_RECORD, 'Stored profile version is immutable', {
                reason: 'CONTENT_MISMATCH',
                versionId: version.versionId,
                existingChecksum: existingSame.version.checksum,
                candidateChecksum: version.checksum,
              });
            }
            versionAlreadyStored = true;
          }

          if (version.parentVersionId !== null) {
            const parentEntry = existingByName.get(version.parentVersionId);
            if (!parentEntry) {
              txFailure(
                PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                `Derived version parent "${version.parentVersionId}" is not stored`,
                {
                  reason: 'PARENT_MISSING',
                  profileId,
                  versionId: version.versionId,
                  parentVersionId: version.parentVersionId,
                },
              );
            }
            const link = checkChildAgainstParent(version, parentEntry.version, version.parentVersionId);
            if (!link.ok) txFailure(link.code, link.message, { ...link.details, reason: link.reason });
            const seenAncestors = new Set([version.versionId]);
            let ancestorId = parentEntry.version.parentVersionId;
            while (ancestorId !== null) {
              if (seenAncestors.has(ancestorId)) {
                txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE, 'Stored profile parent chain contains a cycle', {
                  reason: 'HISTORY_CYCLE',
                  profileId,
                  versionId: ancestorId,
                });
              }
              seenAncestors.add(ancestorId);
              const ancestor = existingByName.get(ancestorId);
              if (!ancestor) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Stored profile chain is missing ancestor "${ancestorId}"`,
                  {
                    reason: 'MISSING_PARENT_VERSION',
                    profileId,
                    versionId: version.versionId,
                    missingVersionId: ancestorId,
                  },
                );
              }
              ancestorId = ancestor.version.parentVersionId;
            }
          } else if (!versionAlreadyStored) {
            if (existingByName.size > 0 || existingRootId !== null) {
              txFailure(PROFILE_PERSISTENCE_REASONS.PROFILE_EXISTS, 'Profile history already has a base version', {
                reason: 'BASE_ALREADY_EXISTS',
                profileId,
                existingBaseVersionId: existingRootId,
                versionId: version.versionId,
              });
            }
          }

          if (!versionAlreadyStored) {
            if (existingRawRows.length >= limits.maxVersionsPerProfile) {
              txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_LIMIT, 'Profile version history limit reached', {
                reason: 'HISTORY_LIMIT',
                profileId,
                limit: limits.maxVersionsPerProfile,
              });
            }
            const total = await transaction.count(PROFILE_VERSIONS_STORE);
            if (total >= limits.maxVersionsTotal) {
              txFailure(PROFILE_PERSISTENCE_REASONS.VERSION_LIMIT, 'Total profile version limit reached', {
                reason: 'VERSION_LIMIT',
                limit: limits.maxVersionsTotal,
              });
            }
          }

          const baseAvailable = activation.baseVersionId === version.versionId
            || existingByName.has(activation.baseVersionId);
          if (!baseAvailable) {
            txFailure(
              PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
              `Activation base version "${activation.baseVersionId}" is not stored`,
              {
                reason: PROFILE_PERSISTENCE_REASONS.BASE_VERSION_MISSING,
                profileId,
                baseVersionId: activation.baseVersionId,
              },
            );
          }

          const existingActivationRaw = await transaction.get(PROFILE_ACTIVATIONS_STORE, profileId);
          let existingActivation = null;
          if (existingActivationRaw !== undefined && existingActivationRaw !== null) {
            const checked = validateActivationRecord(existingActivationRaw, validatorOptions());
            if (!checked.ok) {
              txFailure(checked.code, checked.message, {
                reason: checked.reason,
                ...checked.details,
                profileId,
              });
            }
            existingActivation = checked.activation;
            const existingActiveEntry = existingByName.get(existingActivation.activeVersionId);
            if (!existingActiveEntry) {
              txFailure(
                PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                'Stored activation references a missing active version',
                {
                  reason: 'EXISTING_ACTIVE_VERSION_MISSING',
                  profileId,
                  activeVersionId: existingActivation.activeVersionId,
                },
              );
            }
            const activeAncestorSeen = new Set([existingActivation.activeVersionId]);
            let activeAncestorId = existingActiveEntry.version.parentVersionId;
            while (activeAncestorId !== null) {
              if (activeAncestorSeen.has(activeAncestorId)) {
                txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE, 'Stored profile chain contains a cycle', {
                  reason: 'HISTORY_CYCLE',
                  profileId,
                  versionId: activeAncestorId,
                });
              }
              activeAncestorSeen.add(activeAncestorId);
              const activeAncestor = existingByName.get(activeAncestorId);
              if (!activeAncestor) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  'Stored active version chain is missing a parent',
                  {
                    reason: 'MISSING_PARENT_VERSION',
                    profileId,
                    missingVersionId: activeAncestorId,
                  },
                );
              }
              activeAncestorId = activeAncestor.version.parentVersionId;
            }
            if (!existingByName.has(existingActivation.baseVersionId)) {
              txFailure(
                PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                'Stored activation references a missing base version',
                {
                  reason: 'EXISTING_BASE_VERSION_MISSING',
                  profileId,
                  baseVersionId: existingActivation.baseVersionId,
                },
              );
            }
          }

          let transition = { idempotent: false, deduplicated: false };
          if (existingActivation !== null) {
            transition = assertActivationTransition(
              existingActivation,
              activation,
              versionAlreadyStored,
              profileId,
            );
          }
          if (transition.idempotent) {
            return {
              profileId,
              versionId: version.versionId,
              activeVersionId: activation.activeVersionId,
              baseVersionId: activation.baseVersionId,
              sequence: activation.sequence,
              learningEpoch: activation.learningEpoch,
              tick: activation.tick,
              versionChecksum: version.checksum,
              activationChecksum: activation.checksum,
              versionWritten: false,
              activationWritten: false,
              versionAlreadyStored: true,
              idempotent: true,
              deduplicated: true,
              alreadyDurable: true,
              version,
              activation,
            };
          }

          if (!versionAlreadyStored) {
            await transaction.put(PROFILE_VERSIONS_STORE, candidateVersionRow);
          }
          await transaction.put(PROFILE_ACTIVATIONS_STORE, candidateActivationRow);
          return {
            profileId,
            versionId: version.versionId,
            activeVersionId: activation.activeVersionId,
            baseVersionId: activation.baseVersionId,
            sequence: activation.sequence,
            learningEpoch: activation.learningEpoch,
            tick: activation.tick,
            versionChecksum: version.checksum,
            activationChecksum: activation.checksum,
            versionWritten: !versionAlreadyStored,
            activationWritten: true,
            versionAlreadyStored,
            idempotent: false,
            deduplicated: false,
            alreadyDurable: false,
            version,
            activation,
          };
        },
      });
    } catch (error) {
      const code = describeError(error, 'TRANSACTION_FAILED');
      return rejectedTransaction(code, error && error.message ? error.message : 'Profile commit failed', {
        ...(error && error.details && typeof error.details === 'object' ? error.details : {}),
        reason: error && error.details && error.details.reason ? error.details.reason : code,
      });
    }
    return normalizeTransactionResult(txResult);
  }

  async function activateVersion(request, options = {}) {
    const inspectedRequest = inspectPlainRecord(request);
    if (!inspectedRequest.ok) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        'activateVersion request must be a plain object',
        { reason: inspectedRequest.reason, field: inspectedRequest.field },
      );
    }
    for (const name of inspectedRequest.names) {
      if (!ACTIVATION_REQUEST_FIELDS.has(name)) {
        return rejectedTransaction(
          PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
          `Unknown request field "${name}"`,
          { reason: 'UNKNOWN_FIELD', field: name },
        );
      }
    }
    const txOptions = checkTransactionOptions(options);
    if (!txOptions.ok) {
      return rejectedTransaction(txOptions.code, txOptions.message, {
        reason: txOptions.reason,
        ...txOptions.details,
      });
    }
    const profileId = inspectedRequest.fields.get('profileId');
    const activeVersionId = inspectedRequest.fields.get('activeVersionId');
    if (!isBoundedId(profileId) || !isBoundedId(activeVersionId)) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.INVALID_ACTIVATION,
        'activateVersion requires bounded profileId and activeVersionId',
        { reason: 'INVALID_REFERENCE' },
      );
    }
    const versionRead = await readVersion(activeVersionId);
    if (!versionRead.ok) {
      return rejectedTransaction(versionRead.code, versionRead.message, {
        reason: versionRead.reason,
        ...versionRead.details,
      });
    }
    if (!versionRead.found) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
        `Active version "${activeVersionId}" is not stored`,
        { reason: PROFILE_PERSISTENCE_REASONS.VERSION_NOT_FOUND, profileId, activeVersionId },
      );
    }
    const version = versionRead.version;
    if (version.profileId !== profileId) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH,
        'Active version belongs to another profile',
        { reason: 'PROFILE_MISMATCH', profileId, activeVersionId, versionProfileId: version.profileId },
      );
    }
    const requestEngine = inspectedRequest.fields.get('engineVersion');
    if (requestEngine !== undefined && requestEngine !== null && requestEngine !== version.engineVersion) {
      return rejectedTransaction(
        PROFILE_PERSISTENCE_REASONS.ENGINE_MISMATCH,
        'Requested engineVersion does not match the stored version',
        { reason: 'ENGINE_MISMATCH', requestedEngine: requestEngine, versionEngine: version.engineVersion },
      );
    }
    const rawRequest = {};
    for (const name of inspectedRequest.names) rawRequest[name] = inspectedRequest.fields.get(name);
    const activationCheck = preflightActivation(rawRequest, {
      profileId,
      activeVersionId,
      baseVersionId: activeVersionId,
      engineVersion: version.engineVersion,
      activatedAt: null,
      playerId: null,
      sessionId: null,
      origin: null,
    });
    if (!activationCheck.ok) {
      return rejectedTransaction(activationCheck.code, activationCheck.message, {
        reason: activationCheck.reason,
        ...activationCheck.details,
      });
    }
    const activation = activationCheck.activation;
    const candidateActivationRow = activationCheck.row;
    const expectedVersionRow = profileRow(version);
    let txResult;
    try {
      txResult = await repository.runTransaction({
        stores: [PROFILE_VERSIONS_STORE, PROFILE_ACTIVATIONS_STORE],
        mode: 'readwrite',
        crashAt: txOptions.crashAt,
        execute: async (transaction) => {
          const rawRows = await transaction.getAll(PROFILE_VERSIONS_STORE, {
            index: 'byProfile',
            key: profileId,
          });
          if (!Array.isArray(rawRows)) {
            txFailure('INVALID_RECORD', 'Invalid profile index response', { profileId });
          }
          const byName = new Map();
          for (const rawRow of rawRows) {
            const checked = validateProfileVersionRecord(rawRow, validatorOptions());
            if (!checked.ok) {
              txFailure(checked.code, checked.message, {
                reason: checked.reason,
                ...checked.details,
                versionId: isPlainObject(rawRow) ? rawRow.versionId ?? null : null,
              });
            }
            if (checked.profileId !== profileId) {
              txFailure(PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH, 'Profile index returned a foreign version', {
                reason: 'INDEX_PROFILE_MISMATCH',
                profileId,
              });
            }
            byName.set(checked.versionId, checked.version);
          }
          const storedVersion = byName.get(activeVersionId);
          if (!storedVersion) {
            txFailure(
              PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
              `Active version "${activeVersionId}" is not stored`,
              { reason: PROFILE_PERSISTENCE_REASONS.VERSION_NOT_FOUND, profileId, activeVersionId },
            );
          }
          if (canonicalJSON(profileRow(storedVersion)) !== canonicalJSON(expectedVersionRow)) {
            txFailure(
              PROFILE_PERSISTENCE_REASONS.IMMUTABLE_RECORD,
              'Stored profile version changed while activating',
              { reason: 'CONTENT_MISMATCH', profileId, activeVersionId },
            );
          }
          const walkChain = (startId) => {
            const seen = new Set();
            let currentId = startId;
            while (currentId !== null) {
              if (seen.has(currentId)) {
                txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE, 'Profile parent chain contains a cycle', {
                  reason: 'HISTORY_CYCLE',
                  profileId,
                  versionId: currentId,
                });
              }
              seen.add(currentId);
              const current = byName.get(currentId);
              if (!current) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Profile chain is missing version "${currentId}"`,
                  {
                    reason: PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION,
                    profileId,
                    missingVersionId: currentId,
                  },
                );
              }
              if (current.parentVersionId === null) break;
              const parent = byName.get(current.parentVersionId);
              if (!parent) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Profile chain is missing parent "${current.parentVersionId}"`,
                  {
                    reason: PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION,
                    profileId,
                    missingVersionId: current.parentVersionId,
                    versionId: current.versionId,
                  },
                );
              }
              const link = checkChildAgainstParent(current, parent, current.parentVersionId);
              if (!link.ok) txFailure(link.code, link.message, { ...link.details, reason: link.reason });
              currentId = parent.versionId;
            }
          };
          walkChain(activeVersionId);
          if (!byName.has(activation.baseVersionId)) {
            txFailure(
              PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
              `Activation base version "${activation.baseVersionId}" is not stored`,
              {
                reason: PROFILE_PERSISTENCE_REASONS.BASE_VERSION_MISSING,
                profileId,
                baseVersionId: activation.baseVersionId,
              },
            );
          }
          if (activation.baseVersionId !== activeVersionId) walkChain(activation.baseVersionId);

          const existingActivationRaw = await transaction.get(PROFILE_ACTIVATIONS_STORE, profileId);
          let existingActivation = null;
          if (existingActivationRaw !== undefined && existingActivationRaw !== null) {
            const checked = validateActivationRecord(existingActivationRaw, validatorOptions());
            if (!checked.ok) {
              txFailure(checked.code, checked.message, {
                reason: checked.reason,
                ...checked.details,
                profileId,
              });
            }
            existingActivation = checked.activation;
            if (!byName.has(existingActivation.activeVersionId)) {
              txFailure(
                PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                'Stored activation references a missing active version',
                {
                  reason: 'EXISTING_ACTIVE_VERSION_MISSING',
                  profileId,
                  activeVersionId: existingActivation.activeVersionId,
                },
              );
            }
            if (!byName.has(existingActivation.baseVersionId)) {
              txFailure(
                PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                'Stored activation references a missing base version',
                {
                  reason: 'EXISTING_BASE_VERSION_MISSING',
                  profileId,
                  baseVersionId: existingActivation.baseVersionId,
                },
              );
            }
            walkChain(existingActivation.activeVersionId);
            if (existingActivation.baseVersionId !== existingActivation.activeVersionId) {
              walkChain(existingActivation.baseVersionId);
            }
          }

          let transition = { idempotent: false, deduplicated: false };
          if (existingActivation !== null) {
            transition = assertActivationTransition(existingActivation, activation, true, profileId);
          }
          if (transition.idempotent) {
            return {
              profileId,
              versionId: activeVersionId,
              activeVersionId: activation.activeVersionId,
              baseVersionId: activation.baseVersionId,
              sequence: activation.sequence,
              learningEpoch: activation.learningEpoch,
              tick: activation.tick,
              versionChecksum: version.checksum,
              activationChecksum: activation.checksum,
              versionWritten: false,
              activationWritten: false,
              versionAlreadyStored: true,
              idempotent: true,
              deduplicated: true,
              alreadyDurable: true,
              version,
              activation,
            };
          }
          await transaction.put(PROFILE_ACTIVATIONS_STORE, candidateActivationRow);
          return {
            profileId,
            versionId: activeVersionId,
            activeVersionId: activation.activeVersionId,
            baseVersionId: activation.baseVersionId,
            sequence: activation.sequence,
            learningEpoch: activation.learningEpoch,
            tick: activation.tick,
            versionChecksum: version.checksum,
            activationChecksum: activation.checksum,
            versionWritten: false,
            activationWritten: true,
            versionAlreadyStored: true,
            idempotent: false,
            deduplicated: false,
            alreadyDurable: false,
            version,
            activation,
          };
        },
      });
    } catch (error) {
      const code = describeError(error, 'TRANSACTION_FAILED');
      return rejectedTransaction(code, error && error.message ? error.message : 'Profile activation failed', {
        ...(error && error.details && typeof error.details === 'object' ? error.details : {}),
        reason: error && error.details && error.details.reason ? error.details.reason : code,
      });
    }
    return normalizeTransactionResult(txResult);
  }

  function prepareVersionImport(request, options = {}) {
    const requireCompleteChain = options.requireCompleteChain === true;
    const inspectedRequest = inspectPlainRecord(request);
    if (!inspectedRequest.ok) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        reason: inspectedRequest.reason,
        message: 'Import request must be a plain object',
        details: { field: inspectedRequest.field },
      };
    }
    for (const name of inspectedRequest.names) {
      if (name !== 'profileId' && name !== 'versions') {
        return {
          ok: false,
          code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
          reason: 'UNKNOWN_FIELD',
          message: `Unknown import request field "${name}"`,
          details: { field: name },
        };
      }
    }
    const rawVersions = inspectedRequest.fields.get('versions');
    if (!Array.isArray(rawVersions) || rawVersions.length === 0) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_REQUEST,
        reason: 'VERSIONS_REQUIRED',
        message: 'import requires a non-empty versions array',
        details: { field: 'versions' },
      };
    }
    if (rawVersions.length > limits.maxVersionsPerProfile) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.HISTORY_LIMIT,
        reason: 'HISTORY_LIMIT',
        message: `Import contains more than ${limits.maxVersionsPerProfile} versions`,
        details: { count: rawVersions.length, limit: limits.maxVersionsPerProfile },
      };
    }
    let profileId = inspectedRequest.fields.has('profileId')
      ? inspectedRequest.fields.get('profileId')
      : null;
    if (profileId !== null && !isBoundedId(profileId)) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.INVALID_PROFILE_ID,
        reason: 'INVALID_PROFILE_ID',
        message: 'profileId must be a bounded identifier',
        details: { field: 'profileId' },
      };
    }
    const entries = [];
    const byId = new Map();
    let rootCount = 0;
    for (let index = 0; index < rawVersions.length; index += 1) {
      const checked = preflightVersion(rawVersions[index]);
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          reason: checked.reason,
          message: checked.message,
          details: { ...checked.details, index },
        };
      }
      if (profileId === null) profileId = checked.version.profileId;
      if (checked.version.profileId !== profileId) {
        return {
          ok: false,
          code: PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
          reason: 'FOREIGN_PROFILE_VERSION',
          message: 'Every imported version must belong to the imported profile',
          details: { index, versionId: checked.version.versionId, versionProfileId: checked.version.profileId, profileId },
        };
      }
      if (byId.has(checked.version.versionId)) {
        return {
          ok: false,
          code: PROFILE_PERSISTENCE_REASONS.INVALID_RECORD,
          reason: 'DUPLICATE_VERSION_ID',
          message: `Duplicate versionId "${checked.version.versionId}" in import`,
          details: { index, versionId: checked.version.versionId },
        };
      }
      const entry = { index, row: checked.row, version: checked.version };
      if (checked.version.parentVersionId === null) rootCount += 1;
      byId.set(checked.version.versionId, entry);
      entries.push(entry);
    }
    if (rootCount > 1) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.PROFILE_EXISTS,
        reason: 'MULTIPLE_BASE_ROOTS',
        message: 'Import cannot contain more than one base version for a profile',
        details: { rootCount, profileId },
      };
    }
    if (requireCompleteChain && rootCount !== 1) {
      return {
        ok: false,
        code: PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
        reason: PROFILE_PERSISTENCE_REASONS.BASE_VERSION_MISSING,
        message: 'Replace requires a complete chain starting from a base version',
        details: { profileId },
      };
    }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.version.parentVersionId === null) {
        if (index !== 0 && requireCompleteChain) {
          return {
            ok: false,
            code: PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
            reason: PROFILE_PERSISTENCE_REASONS.BASE_VERSION_MISSING,
            message: 'A base version must be first in a complete chain',
            details: { index, versionId: entry.version.versionId },
          };
        }
        continue;
      }
      const parentEntry = byId.get(entry.version.parentVersionId);
      if (!parentEntry) {
        if (requireCompleteChain) {
          return {
            ok: false,
            code: PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
            reason: 'PARENT_MISSING',
            message: `Imported version "${entry.version.versionId}" is missing parent "${entry.version.parentVersionId}"`,
            details: { index, versionId: entry.version.versionId, parentVersionId: entry.version.parentVersionId },
          };
        }
        continue;
      }
      if (parentEntry.index >= entry.index) {
        return {
          ok: false,
          code: PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
          reason: 'PARENT_ORDER',
          message: 'Every imported parent must be stored earlier or already present',
          details: {
            index,
            versionId: entry.version.versionId,
            parentVersionId: entry.version.parentVersionId,
            parentIndex: parentEntry.index,
          },
        };
      }
      const link = checkChildAgainstParent(entry.version, parentEntry.version, entry.version.parentVersionId);
      if (!link.ok) {
        return {
          ok: false,
          code: link.code,
          reason: link.reason,
          message: link.message,
          details: { ...link.details, index },
        };
      }
    }
    return { ok: true, profileId, entries, byId };
  }

  async function importProfileVersions(request, options = {}) {
    const prepared = prepareVersionImport(request, { requireCompleteChain: false });
    if (!prepared.ok) {
      return rejectedTransaction(prepared.code, prepared.message, {
        reason: prepared.reason,
        ...prepared.details,
      });
    }
    const txOptions = checkTransactionOptions(options);
    if (!txOptions.ok) {
      return rejectedTransaction(txOptions.code, txOptions.message, {
        reason: txOptions.reason,
        ...txOptions.details,
      });
    }
    const { profileId, entries } = prepared;
    let txResult;
    try {
      txResult = await repository.runTransaction({
        stores: [PROFILE_VERSIONS_STORE],
        mode: 'readwrite',
        crashAt: txOptions.crashAt,
        execute: async (transaction) => {
          const existingRawRows = await transaction.getAll(PROFILE_VERSIONS_STORE, {
            index: 'byProfile',
            key: profileId,
          });
          if (!Array.isArray(existingRawRows)) {
            txFailure('INVALID_RECORD', 'Invalid profile index response', { profileId });
          }
          const currentMap = new Map();
          let existingRootId = null;
          for (const rawRow of existingRawRows) {
            const checked = validateProfileVersionRecord(rawRow, validatorOptions());
            if (!checked.ok) {
              txFailure(checked.code, checked.message, {
                reason: checked.reason,
                ...checked.details,
                versionId: isPlainObject(rawRow) ? rawRow.versionId ?? null : null,
              });
            }
            if (checked.profileId !== profileId) {
              txFailure(PROFILE_PERSISTENCE_REASONS.PROFILE_MISMATCH, 'Profile index returned a foreign version', {
                reason: 'INDEX_PROFILE_MISMATCH',
                profileId,
              });
            }
            currentMap.set(checked.versionId, {
              row: profileRow(checked.version),
              version: checked.version,
              existing: true,
            });
            if (checked.version.parentVersionId === null) existingRootId = checked.versionId;
          }
          const assertWalkable = (startId) => {
            const seen = new Set();
            let currentId = startId;
            while (currentId !== null) {
              if (seen.has(currentId)) {
                txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_CYCLE, 'Profile parent chain contains a cycle', {
                  reason: 'HISTORY_CYCLE',
                  profileId,
                  versionId: currentId,
                });
              }
              seen.add(currentId);
              const current = currentMap.get(currentId);
              if (!current) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Profile chain is missing version "${currentId}"`,
                  {
                    reason: PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION,
                    profileId,
                    missingVersionId: currentId,
                  },
                );
              }
              if (current.version.parentVersionId === null) break;
              const parent = currentMap.get(current.version.parentVersionId);
              if (!parent) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Profile chain is missing parent "${current.version.parentVersionId}"`,
                  {
                    reason: PROFILE_PERSISTENCE_REASONS.MISSING_PARENT_VERSION,
                    profileId,
                    missingVersionId: current.version.parentVersionId,
                    versionId: current.version.versionId,
                  },
                );
              }
              const link = checkChildAgainstParent(current.version, parent.version, current.version.parentVersionId);
              if (!link.ok) txFailure(link.code, link.message, { ...link.details, reason: link.reason });
              currentId = parent.version.versionId;
            }
          };
          const writes = [];
          const importedIds = [];
          const deduplicatedIds = [];
          for (const entry of entries) {
            const existing = currentMap.get(entry.version.versionId);
            if (existing) {
              if (existing.existing && canonicalJSON(existing.row) === canonicalJSON(entry.row)) {
                deduplicatedIds.push(entry.version.versionId);
                continue;
              }
              txFailure(PROFILE_PERSISTENCE_REASONS.IMMUTABLE_RECORD, 'Stored profile version is immutable', {
                reason: 'CONTENT_MISMATCH',
                profileId,
                versionId: entry.version.versionId,
                existingChecksum: existing.version.checksum,
                candidateChecksum: entry.version.checksum,
              });
            }
            if (entry.version.parentVersionId === null) {
              if (existingRootId !== null || currentMap.size > 0) {
                txFailure(PROFILE_PERSISTENCE_REASONS.PROFILE_EXISTS, 'Profile history already has a base version', {
                  reason: 'BASE_ALREADY_EXISTS',
                  profileId,
                  existingBaseVersionId: existingRootId,
                  versionId: entry.version.versionId,
                });
              }
              existingRootId = entry.version.versionId;
            } else {
              const parent = currentMap.get(entry.version.parentVersionId);
              if (!parent) {
                txFailure(
                  PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING,
                  `Imported parent "${entry.version.parentVersionId}" is not stored`,
                  {
                    reason: 'PARENT_MISSING',
                    profileId,
                    versionId: entry.version.versionId,
                    parentVersionId: entry.version.parentVersionId,
                  },
                );
              }
              const link = checkChildAgainstParent(entry.version, parent.version, entry.version.parentVersionId);
              if (!link.ok) txFailure(link.code, link.message, { ...link.details, reason: link.reason });
              assertWalkable(entry.version.parentVersionId);
            }
            currentMap.set(entry.version.versionId, {
              row: entry.row,
              version: entry.version,
              existing: false,
            });
            writes.push(entry.row);
            importedIds.push(entry.version.versionId);
          }
          if (existingRawRows.length + writes.length > limits.maxVersionsPerProfile) {
            txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_LIMIT, 'Profile version history limit reached', {
              reason: 'HISTORY_LIMIT',
              profileId,
              limit: limits.maxVersionsPerProfile,
              resulting: existingRawRows.length + writes.length,
            });
          }
          if (writes.length > 0) {
            const total = await transaction.count(PROFILE_VERSIONS_STORE);
            if (total + writes.length > limits.maxVersionsTotal) {
              txFailure(PROFILE_PERSISTENCE_REASONS.VERSION_LIMIT, 'Total profile version limit reached', {
                reason: 'VERSION_LIMIT',
                limit: limits.maxVersionsTotal,
                resulting: total + writes.length,
              });
            }
            for (const row of writes) {
              await transaction.put(PROFILE_VERSIONS_STORE, row);
            }
          }
          return {
            profileId,
            imported: writes.length,
            existing: deduplicatedIds.length,
            total: existingRawRows.length + writes.length,
            importedIds,
            deduplicatedIds,
            versionIds: entries.map((entry) => entry.version.versionId),
            activated: false,
            activation: null,
            rowsWritten: writes.length,
          };
        },
      });
    } catch (error) {
      const code = describeError(error, 'TRANSACTION_FAILED');
      return rejectedTransaction(code, error && error.message ? error.message : 'Profile import failed', {
        ...(error && error.details && typeof error.details === 'object' ? error.details : {}),
        reason: error && error.details && error.details.reason ? error.details.reason : code,
      });
    }
    return normalizeTransactionResult(txResult);
  }

  async function replaceProfileHistory(request, options = {}) {
    const prepared = prepareVersionImport(request, { requireCompleteChain: true });
    if (!prepared.ok) {
      return rejectedTransaction(prepared.code, prepared.message, {
        reason: prepared.reason,
        ...prepared.details,
      });
    }
    const txOptions = checkTransactionOptions(options);
    if (!txOptions.ok) {
      return rejectedTransaction(txOptions.code, txOptions.message, {
        reason: txOptions.reason,
        ...txOptions.details,
      });
    }
    const { profileId, entries } = prepared;
    let txResult;
    try {
      txResult = await repository.runTransaction({
        stores: [PROFILE_VERSIONS_STORE, PROFILE_ACTIVATIONS_STORE],
        mode: 'readwrite',
        crashAt: txOptions.crashAt,
        execute: async (transaction) => {
          const existingRawRows = await transaction.getAll(PROFILE_VERSIONS_STORE, {
            index: 'byProfile',
            key: profileId,
          });
          if (!Array.isArray(existingRawRows)) {
            txFailure('INVALID_RECORD', 'Invalid profile index response', { profileId });
          }
          const existingIds = [];
          for (const rawRow of existingRawRows) {
            if (!isPlainObject(rawRow) || !isBoundedId(rawRow.versionId)) {
              txFailure(PROFILE_PERSISTENCE_REASONS.INVALID_RECORD, 'Existing profile row has no valid versionId', {
                reason: 'INVALID_VERSION_ID',
                profileId,
              });
            }
            existingIds.push(rawRow.versionId);
          }
          const existingActivationRaw = await transaction.get(PROFILE_ACTIVATIONS_STORE, profileId);
          const total = await transaction.count(PROFILE_VERSIONS_STORE);
          const resultingTotal = total - existingIds.length + entries.length;
          if (entries.length > limits.maxVersionsPerProfile) {
            txFailure(PROFILE_PERSISTENCE_REASONS.HISTORY_LIMIT, 'Profile version history limit reached', {
              reason: 'HISTORY_LIMIT',
              profileId,
              limit: limits.maxVersionsPerProfile,
            });
          }
          if (resultingTotal > limits.maxVersionsTotal) {
            txFailure(PROFILE_PERSISTENCE_REASONS.VERSION_LIMIT, 'Total profile version limit reached', {
              reason: 'VERSION_LIMIT',
              limit: limits.maxVersionsTotal,
              resulting: resultingTotal,
            });
          }
          for (const id of existingIds) {
            await transaction.delete(PROFILE_VERSIONS_STORE, id);
          }
          if (existingActivationRaw !== undefined && existingActivationRaw !== null) {
            await transaction.delete(PROFILE_ACTIVATIONS_STORE, profileId);
          }
          for (const entry of entries) {
            await transaction.put(PROFILE_VERSIONS_STORE, entry.row);
          }
          return {
            profileId,
            replaced: true,
            removed: existingIds.length,
            imported: entries.length,
            total: entries.length,
            versionIds: entries.map((entry) => entry.version.versionId),
            activationCleared: existingActivationRaw !== undefined && existingActivationRaw !== null,
            activated: false,
            activation: null,
          };
        },
      });
    } catch (error) {
      const code = describeError(error, 'TRANSACTION_FAILED');
      return rejectedTransaction(code, error && error.message ? error.message : 'Profile replace failed', {
        ...(error && error.details && typeof error.details === 'object' ? error.details : {}),
        reason: error && error.details && error.details.reason ? error.details.reason : code,
      });
    }
    return normalizeTransactionResult(txResult);
  }

  return Object.freeze({
    version: PROFILE_PERSISTENCE_VERSION,
    engineVersion,
    limits,
    readVersion,
    readActivation,
    listProfileVersions,
    listActivations,
    readProfileHistory,
    restoreProfile,
    commitProfileActivation,
    activateVersion,
    importProfileVersions,
    replaceProfileHistory,
  });
}
