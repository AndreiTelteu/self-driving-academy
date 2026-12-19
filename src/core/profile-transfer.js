/**
 * Driving-profile transfer, explicit V1->V2 catalog migration/rollback and
 * activation handoff (PBI 343, PBI 355).
 *
 * Implements Docs/PERSISTENCE.md §8.1-8.3 over the existing immutable profile,
 * persistence, evidence, checkpoint canonicalization and learning-epoch barrier
 * contracts (no second store, clock, loop or renderer). Export documents use
 * `self-driving-academy-profile-export` format/schema version 1, SI units,
 * SHA-256 over SDA-CJSON-1 (reusing the checkpoint canonical JSON/digest
 * helpers) and include aggregated evidence with no raw telemetry unless a
 * caller explicitly requests <= 512 events through the pure builder; the
 * repository export path never exposes raw telemetry. The strict reader caps
 * files at 1 MiB and depth 24, rejects duplicate keys/trailing content/invalid
 * literals, validates catalog keys/units/ranges/reserved keys, every version
 * checksum, complete history, aggregates and telemetry before returning any
 * values. Import writes reconstructed versions atomically through the injected
 * profile-store port and never activates; activation is a separate explicit
 * step that opens the real learning-epoch barrier, closes the current segment
 * with PROFILE_CHANGE, invalidates old-epoch jobs, publishes one common fleet
 * activation and only then persists the activation pointer and resulting
 * learningEpoch through the profile/activation transaction. V1->V2 document
 * migration helpers preserve values/units/provenance and exact V1 rollback.
 *
 * Exports: constants/codes/limits; canonical/seal/checksum helpers; strict
 * profile JSON parser; export builder/reader/validator; import and activation
 * factory; V1->V2 migration and rollback helpers.
 */

import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_LIMITS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  sealProfileVersionRecord,
  verifyProfileVersionChecksum,
} from '../sim/profiles.js';
import {
  RESERVED_PARAMETER_KEYS,
  V1_PARAMETER_KEYS,
  PARAMETER_CATALOG_VERSION,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_UNITS,
  getParameter,
  hasParameter,
  isReservedParameterKey,
  isV1ParameterKey,
} from '../sim/parameters.js';
import {
  V2_MIGRATION_DEFAULT_STRATEGY,
  V2_MIGRATION_MARKERS,
  V2_MIGRATION_STRATEGIES,
  V2_PARAMETER_CATALOG_VERSION,
  V2_PARAMETER_SCHEMA_VERSION,
  V2_PARAMETER_SCHEMA_KEYS,
  V2_RESERVED_PARAMETER_KEYS,
  getParameterV2,
  hasParameterV2,
  isV2ReservedKey,
} from '../sim/parameters-v2.js';
import {
  EVIDENCE_STATES,
  UNCERTAINTY_LEVELS,
} from '../sim/evidence.js';
import {
  canonicalCheckpointJSON,
  checkpointDigest,
} from './checkpoints.js';
import {
  deriveProfileSourceCategory,
  validateActivationRecord,
  validateProfileVersionRecord,
} from './profile-store.js';
import { readAggregateEvidence } from './segment-storage.js';

export const PROFILE_TRANSFER_VERSION = '343-profile-transfer-v1';
export const PROFILE_EXPORT_FORMAT = 'self-driving-academy-profile-export';
export const PROFILE_EXPORT_FORMAT_VERSION = 1;
export const PROFILE_EXPORT_INTEGRITY_VERSION = 1;
export const PROFILE_EXPORT_SCHEMA_VERSION = 1;
export const PROFILE_EXPORT_V2_SCHEMA_VERSION = 2;
export const PROFILE_EXPORT_V2_CATALOG_VERSION = V2_PARAMETER_CATALOG_VERSION;
export const PROFILE_V2_MIGRATION_VERSION = '355-profile-v1-to-v2-catalog-v1';
export const PROFILE_EXPORT_UNITS = 'SI';

export const PROFILE_TRANSFER_LIMITS = Object.freeze({
  maxFileBytes: 1048576,
  maxDepth: 24,
  maxTelemetryEvents: 512,
  maxTelemetrySegmentIds: 512,
  maxVersions: PROFILE_LIMITS.maxVersionsPerProfile,
  maxHistoryDepth: PROFILE_LIMITS.maxHistory - 1,
  maxEvidenceRows: 256,
  maxEvidenceSourceSegments: PROFILE_LIMITS.maxSourceIds,
});

export const PROFILE_TRANSFER_CODES = Object.freeze({
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  PARSE_ERROR: 'PARSE_ERROR',
  TRAILING_CONTENT: 'TRAILING_CONTENT',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  DEPTH_EXCEEDED: 'DEPTH_EXCEEDED',
  INVALID_LITERAL: 'INVALID_LITERAL',
  MISSING_FIELD: 'MISSING_FIELD',
  UNSUPPORTED_ALGORITHM: 'UNSUPPORTED_ALGORITHM',
  UNSUPPORTED_CANONICALIZATION: 'UNSUPPORTED_CANONICALIZATION',
  UNSUPPORTED_INTEGRITY: 'UNSUPPORTED_INTEGRITY',
  FORMAT_VERSION_TOO_NEW: 'FORMAT_VERSION_TOO_NEW',
  SCHEMA_TOO_NEW: 'SCHEMA_TOO_NEW',
  CATALOG_TOO_NEW: 'CATALOG_TOO_NEW',
  CATALOG_UNSUPPORTED: 'CATALOG_UNSUPPORTED',
  INVALID_PROFILE: 'INVALID_PROFILE',
  UNKNOWN_KEY: 'UNKNOWN_KEY',
  UNKNOWN_PARAMETER: 'UNKNOWN_PARAMETER',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  ENGINE_INCOMPATIBLE: 'ENGINE_INCOMPATIBLE',
  IMPORT_PROFILE_MISMATCH: 'IMPORT_PROFILE_MISMATCH',
  IMPORT_PLAYER_MISMATCH: 'IMPORT_PLAYER_MISMATCH',
  HISTORY_TOO_DEEP: 'HISTORY_TOO_DEEP',
  IMPORT_TARGET_NOT_FOUND: 'IMPORT_TARGET_NOT_FOUND',
  IMPORT_TARGET_MISMATCH: 'IMPORT_TARGET_MISMATCH',
  IMPORT_STORE_REJECTED: 'IMPORT_STORE_REJECTED',
  IMPORT_WRITE_FAILED: 'IMPORT_WRITE_FAILED',
  IMPORT_STALE_ACTIVATION: 'IMPORT_STALE_ACTIVATION',
  IMPORT_BARRIER_REJECTED: 'IMPORT_BARRIER_REJECTED',
  IMPORT_ACTIVATION_MISSING: 'IMPORT_ACTIVATION_MISSING',
  IMPORT_ACTIVATION_STALE_TICK: 'IMPORT_ACTIVATION_STALE_TICK',
  PROFILE_CHECKSUM_MISMATCH: 'PROFILE_CHECKSUM_MISMATCH',
  HISTORY_INCOMPLETE: 'HISTORY_INCOMPLETE',
  RESERVED_KEY_SET: 'RESERVED_KEY_SET',
  RESERVED_KEY_MISSING: 'RESERVED_KEY_MISSING',
  RESERVED_KEY_INVALID: 'RESERVED_KEY_INVALID',
  RESERVED_KEY_IN_V1: 'RESERVED_KEY_IN_V1',
  AGGREGATE_MISMATCH: 'AGGREGATE_MISMATCH',
  TELEMETRY_LIMIT_EXCEEDED: 'TELEMETRY_LIMIT_EXCEEDED',
  TICK_NOT_REACHED: 'TICK_NOT_REACHED',
  ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  LATE_RESULT: 'LATE_RESULT',
  STALE_GENERATION: 'STALE_GENERATION',
  MIGRATION_NOT_REPRESENTABLE: 'MIGRATION_NOT_REPRESENTABLE',
  MIGRATION_FAILED: 'MIGRATION_FAILED',
  MIGRATION_OPTIONS_INVALID: 'MIGRATION_OPTIONS_INVALID',
});

export const PROFILE_TRANSFER_STATUSES = Object.freeze({
  BUILT: 'BUILT',
  VALID: 'VALID',
  IMPORTED: 'IMPORTED',
  PENDING: 'PENDING',
  COMMITTED: 'COMMITTED',
  ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
  MIGRATED: 'MIGRATED',
  ROLLED_BACK: 'ROLLED_BACK',
});

const CODES = PROFILE_TRANSFER_CODES;
const LIMITS = PROFILE_TRANSFER_LIMITS;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SOURCE_CATEGORY_VALUES = new Set(Object.values(PROFILE_SOURCE_CATEGORIES));
const VALUE_ORIGIN_VALUES = new Set(Object.values(PROFILE_VALUE_ORIGINS));
const DERIVED_ORIGIN_VALUES = new Set([
  PROFILE_VALUE_ORIGINS.LEARNED,
  PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
  PROFILE_VALUE_ORIGINS.IMPORTED,
]);
const EVIDENCE_STATE_VALUES = new Set(Object.values(EVIDENCE_STATES));
const UNCERTAINTY_VALUES = new Set(Object.values(UNCERTAINTY_LEVELS));

const REQUIRED_DOCUMENT_FIELDS = [
  'format', 'formatVersion', 'schemaVersion', 'units', 'createdAt',
  'engineVersion', 'profile', 'aggregates', 'telemetry', 'checksum',
];
const OPTIONAL_DOCUMENT_FIELDS = new Set([
  'integrityVersion', 'checksumAlgorithm', 'canonicalization',
]);
const DOCUMENT_FIELDS = new Set([
  ...REQUIRED_DOCUMENT_FIELDS, ...OPTIONAL_DOCUMENT_FIELDS,
]);
const PROFILE_FIELDS = new Set([
  'profileId', 'sourceCategory', 'activeVersionId', 'activation',
  'versions', 'reservedKeys', 'playerId',
]);
const VERSION_FIELDS = new Set([
  'profileId', 'versionId', 'parentVersionId', 'depth', 'schemaVersion',
  'catalogVersion', 'engineVersion', 'units', 'parameters',
  'evidenceByParameter', 'sourceSegmentIds', 'sourceInterventionIds',
  'createdAt', 'createdTick', 'provenance', 'sourceCategory', 'delta',
  'checksum',
]);
const EVIDENCE_ENTRY_FIELDS = new Set([
  'key', 'unit', 'origin', 'reason', 'segmentId', 'interventionId', 'evidence',
]);
const PROVENANCE_FIELDS = new Set([
  'origin', 'reason', 'operation', 'validatorContract', 'validatorVersion',
  'segmentId', 'interventionId', 'parentVersionId',
]);
const DELTA_FIELDS = new Set([
  'baseVersionId', 'profileId', 'schemaVersion', 'catalogVersion',
  'engineVersion', 'units', 'validator', 'segmentId', 'interventionId',
  'reason', 'origin', 'operation', 'sourceCategory', 'changes',
]);
const CHANGE_FIELDS = new Set([
  'key', 'unit', 'oldValue', 'newValue', 'origin', 'reason', 'evidence',
  'segmentId', 'interventionId',
]);
const AGGREGATES_FIELDS = new Set(['counts', 'indicators', 'evidence']);
const COUNT_FIELDS = Object.freeze([
  'versions', 'baseVersions', 'derivedVersions', 'manualTuningVersions',
  'learningVersions', 'parameters', 'reservedParameters', 'sourceSegments',
  'sourceInterventions',
]);
const EVIDENCE_ROW_FIELDS = new Set([
  'key', 'unit', 'versionId', 'state', 'effectiveCount', 'quality',
  'uncertainty', 'sourceSegments', 'reason',
]);
const INDICATOR_FIELDS = new Set([
  'id', 'unit', 'state', 'value', 'sampleSize', 'reason',
]);
const TELEMETRY_FIELDS = new Set([
  'included', 'rawEventCount', 'segmentIds', 'events',
]);
const IMPORT_REQUEST_FIELDS = new Set([
  'document', 'text', 'raw', 'expectedProfileId', 'playerId', 'engineVersion',
  'writeOptions', 'limits',
]);
const EXPORT_REQUEST_FIELDS = new Set([
  'profileId', 'createdAt', 'activeVersionId', 'playerId', 'limits',
  'includeRawTelemetry', 'rawTelemetryEvents', 'segmentIds',
]);
const ACTIVATION_REQUEST_FIELDS = new Set([
  'profileId', 'versionId', 'tick', 'playerId', 'sessionId', 'activatedAt',
  'origin', 'pinnedBarrier', 'expectedSequence', 'writeOptions',
]);

/* -------------------------------------------------------------------------- */
/* Generic deterministic helpers                                              */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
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
    if (descriptor.get || descriptor.set) return { ok: false, reason: 'ACCESSOR_FIELD', field: name };
    if (!descriptor.enumerable) return { ok: false, reason: 'NON_ENUMERABLE_FIELD', field: name };
    fields.set(name, descriptor.value);
  }
  return { ok: true, reason: null, field: null, names, fields };
}

function setOwnProperty(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value, enumerable: true, configurable: true, writable: true,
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

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function freezeClone(value) {
  return deepFreeze(clonePlain(value));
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

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidIsoUtc(value) {
  return typeof value === 'string' && value.length <= 64 && ISO_UTC.test(value);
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

function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

function decodeUtf8Strict(bytes) {
  const out = [];
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index];
    let code;
    if (first < 0x80) {
      code = first;
      index += 1;
    } else if ((first & 0xe0) === 0xc0) {
      if (index + 1 >= bytes.length || (bytes[index + 1] & 0xc0) !== 0x80) return null;
      code = ((first & 0x1f) << 6) | (bytes[index + 1] & 0x3f);
      if (code < 0x80) return null;
      index += 2;
    } else if ((first & 0xf0) === 0xe0) {
      if (index + 2 >= bytes.length || (bytes[index + 1] & 0xc0) !== 0x80
        || (bytes[index + 2] & 0xc0) !== 0x80) return null;
      code = ((first & 0x0f) << 12) | ((bytes[index + 1] & 0x3f) << 6) | (bytes[index + 2] & 0x3f);
      if (code < 0x800 || (code >= 0xd800 && code <= 0xdfff)) return null;
      index += 3;
    } else if ((first & 0xf8) === 0xf0) {
      if (index + 3 >= bytes.length || (bytes[index + 1] & 0xc0) !== 0x80
        || (bytes[index + 2] & 0xc0) !== 0x80 || (bytes[index + 3] & 0xc0) !== 0x80) return null;
      code = ((first & 0x07) << 18) | ((bytes[index + 1] & 0x3f) << 12)
        | ((bytes[index + 2] & 0x3f) << 6) | (bytes[index + 3] & 0x3f);
      if (code < 0x10000 || code > 0x10ffff) return null;
      index += 4;
    } else {
      return null;
    }
    if (code <= 0xffff) out.push(String.fromCharCode(code));
    else {
      const offset = code - 0x10000;
      out.push(String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff)));
    }
  }
  return out.join('');
}

function deepEqualJSON(left, right) {
  try {
    return canonicalCheckpointJSON(left) === canonicalCheckpointJSON(right);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Refusals / results                                                         */
/* -------------------------------------------------------------------------- */

function refusal(code, message, path = null, details = {}, extra = {}) {
  const detailReason = isPlainObject(details) && typeof details.reason === 'string' && details.reason
    ? details.reason
    : null;
  return deepFreeze({
    ok: false,
    status: PROFILE_TRANSFER_STATUSES.REJECTED,
    code,
    reason: typeof extra.reason === 'string' && extra.reason ? extra.reason : (detailReason ?? code),
    message: typeof message === 'string' && message ? message : code,
    path: path === undefined ? null : path,
    details: isPlainObject(details) ? details : {},
    ...extra,
  });
}

function success(status, fields = {}) {
  return deepFreeze({
    ok: true,
    status,
    code: null,
    reason: null,
    message: '',
    path: null,
    ...fields,
  });
}

/* -------------------------------------------------------------------------- */
/* Strict JSON parser (SDA-CJSON-1 input)                                     */
/* -------------------------------------------------------------------------- */

function parseStrictJSON(text, limits = LIMITS) {
  if (typeof text !== 'string') {
    return refusal(CODES.PARSE_ERROR, 'Profile export input must be text', '$', { reason: 'NON_TEXT_INPUT' });
  }
  const maxDepth = limits.maxDepth ?? LIMITS.maxDepth;
  let index = 0;
  const length = text.length;

  function fail(code, message, path, reason) {
    return refusal(code, message, path, reason ? { reason } : {}, reason ? { reason } : {});
  }

  function skipWhitespace() {
    while (index < length) {
      const ch = text.charCodeAt(index);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) index += 1;
      else break;
    }
  }

  function parseString(path) {
    if (text[index] !== '"') return { ok: false, error: fail(CODES.PARSE_ERROR, 'Expected string', path) };
    index += 1;
    let out = '';
    while (index < length) {
      const ch = text[index];
      if (ch === '"') {
        index += 1;
        return { ok: true, value: out };
      }
      if (ch === '\\') {
        index += 1;
        if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Truncated string escape', path) };
        const esc = text[index];
        index += 1;
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          if (index + 4 > length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Truncated unicode escape', path) };
          const hex = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid unicode escape', path, 'INVALID_ESCAPE') };
          }
          out += String.fromCharCode(parseInt(hex, 16));
          index += 4;
        } else {
          return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid string escape', path, 'INVALID_ESCAPE') };
        }
        continue;
      }
      const code = text.charCodeAt(index);
      if (code < 0x20) {
        return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unescaped control character in string', path) };
      }
      out += ch;
      index += 1;
    }
    return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unterminated string', path) };
  }

  function parseNumber(path) {
    const start = index;
    if (text[index] === '-') index += 1;
    if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Truncated number', path) };
    if (text[index] === '0') {
      index += 1;
      if (index < length && /[0-9]/.test(text[index])) {
        return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Leading zero in number', path, 'INVALID_NUMBER') };
      }
    } else if (/[1-9]/.test(text[index])) {
      while (index < length && /[0-9]/.test(text[index])) index += 1;
    } else {
      return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid number literal', path, 'INVALID_NUMBER') };
    }
    if (index < length && text[index] === '.') {
      index += 1;
      if (index >= length || !/[0-9]/.test(text[index])) {
        return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid fractional number', path, 'INVALID_NUMBER') };
      }
      while (index < length && /[0-9]/.test(text[index])) index += 1;
    }
    if (index < length && (text[index] === 'e' || text[index] === 'E')) {
      index += 1;
      if (index < length && (text[index] === '+' || text[index] === '-')) index += 1;
      if (index >= length || !/[0-9]/.test(text[index])) {
        return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid exponent', path, 'INVALID_NUMBER') };
      }
      while (index < length && /[0-9]/.test(text[index])) index += 1;
    }
    const token = text.slice(start, index);
    const value = Number(token);
    if (!Number.isFinite(value)) {
      return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Non-finite number literal', path, 'NON_FINITE') };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }

  function parseLiteralWord(path) {
    const start = index;
    while (index < length && /[A-Za-z0-9_$]/.test(text[index])) index += 1;
    const word = text.slice(start, index);
    if (word === 'true') return { ok: true, value: true };
    if (word === 'false') return { ok: true, value: false };
    if (word === 'null') return { ok: true, value: null };
    if (word === 'NaN' || word === 'Infinity' || word === 'undefined' || word === 'undefined'
      || word === '-Infinity') {
      return { ok: false, error: fail(CODES.INVALID_LITERAL, `Invalid literal ${word}`, path, 'INVALID_LITERAL') };
    }
    return { ok: false, error: fail(CODES.INVALID_LITERAL, `Invalid literal ${word || 'token'}`, path, 'INVALID_LITERAL') };
  }

  function parseValue(depth, path) {
    if (depth > maxDepth) {
      return { ok: false, error: fail(CODES.DEPTH_EXCEEDED, `Document depth exceeds ${maxDepth}`, path) };
    }
    skipWhitespace();
    if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unexpected end of input', path) };
    const ch = text[index];
    if (ch === '{') return parseObject(depth, path);
    if (ch === '[') return parseArray(depth, path);
    if (ch === '"') return parseString(path);
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      if (ch === '-' && text[index + 1] === 'I') {
        return { ok: false, error: fail(CODES.INVALID_LITERAL, 'Invalid literal -Infinity', path, 'INVALID_LITERAL') };
      }
      return parseNumber(path);
    }
    if (ch === 't' || ch === 'f' || ch === 'n' || ch === 'N' || ch === 'I' || ch === 'u') {
      return parseLiteralWord(path);
    }
    return { ok: false, error: fail(CODES.PARSE_ERROR, `Unexpected character "${ch}"`, path) };
  }

  function parseObject(depth, path) {
    index += 1;
    skipWhitespace();
    const out = {};
    if (index < length && text[index] === '}') {
      index += 1;
      return { ok: true, value: out };
    }
    while (true) {
      skipWhitespace();
      if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unterminated object', path) };
      if (text[index] !== '"') return { ok: false, error: fail(CODES.PARSE_ERROR, 'Object key must be a string', path) };
      const keyResult = parseString(path);
      if (!keyResult.ok) return keyResult;
      const key = keyResult.value;
      const childPath = path === '$' ? `$.${key}` : `${path}.${key}`;
      if (DANGEROUS_KEYS.has(key)) {
        return { ok: false, error: fail(CODES.PARSE_ERROR, `Dangerous key "${key}" is not allowed`, childPath, 'DANGEROUS_KEY') };
      }
      if (hasOwn(out, key)) {
        return { ok: false, error: fail(CODES.DUPLICATE_KEY, `Duplicate object key "${key}"`, childPath) };
      }
      skipWhitespace();
      if (index >= length || text[index] !== ':') {
        return { ok: false, error: fail(CODES.PARSE_ERROR, 'Expected ":" after object key', childPath) };
      }
      index += 1;
      const valueResult = parseValue(depth + 1, childPath);
      if (!valueResult.ok) return valueResult;
      setOwnProperty(out, key, valueResult.value);
      skipWhitespace();
      if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unterminated object', path) };
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return { ok: true, value: out };
      }
      return { ok: false, error: fail(CODES.PARSE_ERROR, 'Expected "," or "}" in object', path) };
    }
  }

  function parseArray(depth, path) {
    index += 1;
    skipWhitespace();
    const out = [];
    if (index < length && text[index] === ']') {
      index += 1;
      return { ok: true, value: out };
    }
    let itemIndex = 0;
    while (true) {
      const itemPath = `${path}[${itemIndex}]`;
      const valueResult = parseValue(depth + 1, itemPath);
      if (!valueResult.ok) return valueResult;
      out.push(valueResult.value);
      itemIndex += 1;
      skipWhitespace();
      if (index >= length) return { ok: false, error: fail(CODES.PARSE_ERROR, 'Unterminated array', path) };
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return { ok: true, value: out };
      }
      return { ok: false, error: fail(CODES.PARSE_ERROR, 'Expected "," or "]" in array', path) };
    }
  }

  skipWhitespace();
  if (index >= length) return refusal(CODES.PARSE_ERROR, 'Empty input', '$');
  const result = parseValue(1, '$');
  if (!result.ok) return result.error;
  skipWhitespace();
  if (index < length) {
    return refusal(
      CODES.TRAILING_CONTENT,
      'Trailing content after the JSON document',
      `$[${index}]`,
    );
  }
  return { ok: true, value: result.value };
}

function documentDepthExceeds(value, maxDepth) {
  const stack = [[value, 1]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop();
    if (current === null || typeof current !== 'object') continue;
    if (depth > maxDepth) return true;
    if (Array.isArray(current)) {
      for (const item of current) stack.push([item, depth + 1]);
    } else {
      for (const key of Object.keys(current)) stack.push([current[key], depth + 1]);
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Checksum helpers (SDA-CJSON-1 / SHA-256 via checkpoints.js)                */
/* -------------------------------------------------------------------------- */

/** Compute SHA-256 over canonical SDA-CJSON-1 of the document without `checksum`. */
export function computeProfileExportChecksum(document) {
  if (!isPlainObject(document)) throw new TypeError('Profile export document must be a plain object');
  const content = {};
  for (const key of Object.keys(document)) {
    if (key === 'checksum') continue;
    content[key] = document[key];
  }
  return checkpointDigest(content);
}

/** Seal a document content object with its SHA-256 checksum (no semantic validation). */
export function sealProfileExportDocument(content) {
  if (!isPlainObject(content)) throw new TypeError('Profile export document must be a plain object');
  const withoutChecksum = {};
  for (const key of Object.keys(content)) {
    if (key === 'checksum') continue;
    withoutChecksum[key] = clonePlain(content[key]);
  }
  const checksum = checkpointDigest(withoutChecksum);
  return freezeClone({ ...withoutChecksum, checksum });
}

/** Canonical serialized text of an export document (SDA-CJSON-1). */
export function serializeProfileExportDocument(document) {
  return canonicalCheckpointJSON(document);
}

/* -------------------------------------------------------------------------- */
/* Catalog / version document validation                                      */
/* -------------------------------------------------------------------------- */

function validateParameterAgainstCatalog(key, value, path) {
  if (isReservedParameterKey(key)) {
    return refusal(
      CODES.RESERVED_KEY_IN_V1,
      `Reserved parameter "${key}" cannot receive a value in profile schema V1`,
      path,
      { key },
      { reason: 'RESERVED_KEY_IN_V1' },
    );
  }
  if (!isV1ParameterKey(key)) {
    if (hasParameter(key)) {
      return refusal(CODES.RESERVED_KEY_IN_V1, `Parameter "${key}" is not usable in V1`, path, { key });
    }
    if (typeof key === 'string' && key.length > 0) {
      return refusal(CODES.UNKNOWN_PARAMETER, `Unknown parameter "${key}"`, path, { key });
    }
    return refusal(CODES.UNKNOWN_KEY, 'Parameter key is invalid', path, { key: null });
  }
  const definition = getParameter(key);
  if (!isFiniteNumber(value)) {
    return refusal(CODES.INVALID_LITERAL, `Parameter "${key}" value must be a finite number`, path, { key });
  }
  if (value < definition.min || value > definition.max) {
    return refusal(
      CODES.VALUE_OUT_OF_RANGE,
      `Parameter "${key}" value ${value} is outside [${definition.min}, ${definition.max}]`,
      path,
      { key, value, min: definition.min, max: definition.max },
    );
  }
  return null;
}

function validateEvidenceValue(value, path) {
  if (value === null) return null;
  if (!isPlainObject(value)) {
    return refusal(CODES.INVALID_PROFILE, 'Evidence value must be a plain object or null', path, { reason: 'EVIDENCE_INVALID' });
  }
  try {
    canonicalCheckpointJSON(value);
  } catch (error) {
    return refusal(
      CODES.INVALID_PROFILE,
      `Evidence value is not JSON-safe: ${error && error.message ? error.message : 'invalid'}`,
      path,
      { reason: 'EVIDENCE_INVALID' },
    );
  }
  const stack = [[value, 1, 0]];
  let entries = 0;
  while (stack.length > 0) {
    const [current, depth, index] = stack.pop();
    if (depth > PROFILE_LIMITS.maxEvidenceDepth) {
      return refusal(CODES.INVALID_PROFILE, 'Evidence value exceeds depth limit', path, { reason: 'EVIDENCE_INVALID' });
    }
    if (current === null || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        entries += 1;
        if (entries > PROFILE_LIMITS.maxEvidenceEntries) {
          return refusal(CODES.INVALID_PROFILE, 'Evidence value exceeds entry limit', path, { reason: 'EVIDENCE_INVALID' });
        }
        stack.push([current[i], depth + 1]);
      }
    } else {
      for (const key of Object.keys(current)) {
        entries += 1;
        if (entries > PROFILE_LIMITS.maxEvidenceEntries) {
          return refusal(CODES.INVALID_PROFILE, 'Evidence value exceeds entry limit', path, { reason: 'EVIDENCE_INVALID' });
        }
        if (typeof current[key] === 'string' && current[key].length > PROFILE_LIMITS.maxEvidenceStringCodeUnits) {
          return refusal(CODES.INVALID_PROFILE, 'Evidence value string exceeds limit', path, { reason: 'EVIDENCE_INVALID' });
        }
        stack.push([current[key], depth + 1]);
      }
    }
    if (index < 0) continue;
  }
  return null;
}

function validateReservedKeysMap(reservedKeys, path) {
  const inspected = inspectPlainRecord(reservedKeys);
  if (!inspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Profile reservedKeys must be a plain object', path, { reason: inspected.reason });
  }
  const seenReserved = new Set();
  for (const name of inspected.names) {
    const keyPath = `${path}.${name}`;
    if (!isReservedParameterKey(name)) {
      return refusal(
        CODES.RESERVED_KEY_INVALID,
        `Key "${name}" is not a reserved catalog key`,
        keyPath,
        { key: name },
      );
    }
    seenReserved.add(name);
    const value = inspected.fields.get(name);
    if (value !== null) {
      return refusal(
        CODES.RESERVED_KEY_SET,
        `Reserved key "${name}" must remain null`,
        keyPath,
        { key: name, value },
      );
    }
  }
  for (const key of RESERVED_PARAMETER_KEYS) {
    if (!seenReserved.has(key)) {
      return refusal(
        CODES.RESERVED_KEY_MISSING,
        `Reserved key "${key}" is missing from reservedKeys`,
        `${path}.${key}`,
        { key },
      );
    }
  }
  return null;
}

function validateVersionDocument(versionInput, context) {
  const { profileId, index, pathPrefix, limits } = context;
  const basePath = `${pathPrefix}.versions[${index}]`;
  const inspected = inspectPlainRecord(versionInput);
  if (!inspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Profile version must be a plain object', basePath, { reason: inspected.reason });
  }
  for (const name of inspected.names) {
    if (!VERSION_FIELDS.has(name)) {
      return refusal(CODES.INVALID_PROFILE, `Unknown profile version field "${name}"`, `${basePath}.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  for (const field of VERSION_FIELDS) {
    if (!inspected.fields.has(field)) {
      return refusal(CODES.MISSING_FIELD, `Profile version requires field "${field}"`, `${basePath}.${field}`);
    }
  }
  const version = versionInput;
  if (!isPositiveSafeInteger(version.schemaVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'Version schemaVersion must be a positive integer', `${basePath}.schemaVersion`, { reason: 'INVALID_SCHEMA_VERSION' });
  }
  if (version.schemaVersion > PARAMETER_SCHEMA_VERSION) {
    return refusal(CODES.SCHEMA_TOO_NEW, `Unsupported newer profile schemaVersion ${version.schemaVersion}`, `${basePath}.schemaVersion`, { supported: PARAMETER_SCHEMA_VERSION });
  }
  if (version.schemaVersion !== PARAMETER_SCHEMA_VERSION) {
    return refusal(CODES.INVALID_PROFILE, `Unsupported profile schemaVersion ${version.schemaVersion}`, `${basePath}.schemaVersion`, { supported: PARAMETER_SCHEMA_VERSION });
  }
  if (!isPositiveSafeInteger(version.catalogVersion)) {
    return refusal(CODES.CATALOG_UNSUPPORTED, 'Version catalogVersion is not supported', `${basePath}.catalogVersion`, { catalogVersion: version.catalogVersion });
  }
  if (version.catalogVersion > PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.CATALOG_TOO_NEW, `Unsupported newer parameter catalog ${version.catalogVersion}`, `${basePath}.catalogVersion`, { supported: PARAMETER_CATALOG_VERSION });
  }
  if (version.catalogVersion !== PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.CATALOG_UNSUPPORTED, `Unsupported parameter catalog ${version.catalogVersion}`, `${basePath}.catalogVersion`, { supported: PARAMETER_CATALOG_VERSION });
  }
  if (!isBoundedId(version.engineVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'Version engineVersion must be a bounded identifier', `${basePath}.engineVersion`, { reason: 'INVALID_ENGINE_VERSION' });
  }
  if (version.units !== PARAMETER_UNITS) {
    return refusal(CODES.UNIT_MISMATCH, `Version units must be "${PARAMETER_UNITS}"`, `${basePath}.units`, { expected: PARAMETER_UNITS, actual: version.units });
  }
  if (version.profileId !== profileId) {
    return refusal(CODES.IMPORT_PROFILE_MISMATCH, 'Profile version belongs to another profileId', `${basePath}.profileId`, { expected: profileId, actual: version.profileId });
  }
  if (!isBoundedId(version.versionId)) {
    return refusal(CODES.INVALID_PROFILE, 'Version versionId must be a bounded identifier', `${basePath}.versionId`, { reason: 'INVALID_VERSION_ID' });
  }
  if (version.parentVersionId !== null && !isBoundedId(version.parentVersionId)) {
    return refusal(CODES.INVALID_PROFILE, 'Version parentVersionId must be null or a bounded identifier', `${basePath}.parentVersionId`, { reason: 'INVALID_PARENT_VERSION_ID' });
  }
  if (version.parentVersionId === version.versionId) {
    return refusal(CODES.HISTORY_INCOMPLETE, 'A profile version cannot be its own parent', `${basePath}.parentVersionId`, { reason: 'SELF_PARENT' });
  }
  if (!isNonNegativeSafeInteger(version.depth)) {
    return refusal(CODES.INVALID_PROFILE, 'Version depth must be a non-negative safe integer', `${basePath}.depth`, { reason: 'INVALID_DEPTH' });
  }
  if (version.parentVersionId === null && version.depth !== 0) {
    return refusal(CODES.INVALID_PROFILE, 'Base version must have depth 0', `${basePath}.depth`, { reason: 'BASE_DEPTH_MISMATCH' });
  }
  if (version.parentVersionId !== null && version.depth < 1) {
    return refusal(CODES.INVALID_PROFILE, 'Derived version must have depth >= 1', `${basePath}.depth`, { reason: 'DERIVED_DEPTH_MISMATCH' });
  }
  const maxHistoryDepth = limits.maxHistoryDepth ?? LIMITS.maxHistoryDepth;
  if (version.depth > maxHistoryDepth) {
    return refusal(CODES.HISTORY_TOO_DEEP, `Profile history depth ${version.depth} exceeds ${maxHistoryDepth}`, `${basePath}.depth`, { depth: version.depth, limit: maxHistoryDepth });
  }
  if (!isBoundedId(version.sourceCategory) || !SOURCE_CATEGORY_VALUES.has(version.sourceCategory)) {
    return refusal(CODES.INVALID_PROFILE, 'Version sourceCategory is invalid', `${basePath}.sourceCategory`, { reason: 'INVALID_SOURCE_CATEGORY' });
  }
  if (!isValidAuditTime(version.createdAt)) {
    return refusal(CODES.INVALID_PROFILE, 'Version createdAt is invalid', `${basePath}.createdAt`, { reason: 'INVALID_CREATED_AT' });
  }
  if (version.createdTick !== null && !isNonNegativeSafeInteger(version.createdTick)) {
    return refusal(CODES.INVALID_PROFILE, 'Version createdTick must be null or a non-negative safe integer', `${basePath}.createdTick`, { reason: 'INVALID_CREATED_TICK' });
  }
  if (typeof version.checksum !== 'string') {
    return refusal(CODES.PROFILE_CHECKSUM_MISMATCH, 'Version checksum is missing or invalid', `${basePath}.checksum`, { reason: 'CHECKSUM_INVALID' });
  }
  const versionChecksum = verifyProfileVersionChecksum(version);
  if (!versionChecksum.ok) {
    return refusal(
      CODES.PROFILE_CHECKSUM_MISMATCH,
      `Profile version "${version.versionId}" checksum verification failed`,
      `${basePath}.checksum`,
      { checksumReason: versionChecksum.reason, expected: versionChecksum.expected, actual: versionChecksum.actual },
      { reason: versionChecksum.reason || 'CHECKSUM_MISMATCH' },
    );
  }

  // Parameters + catalog checks.
  const parametersInspected = inspectPlainRecord(version.parameters);
  if (!parametersInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Version parameters must be a plain object', `${basePath}.parameters`, { reason: 'INVALID_PARAMETERS' });
  }
  if (parametersInspected.names.length === 0) {
    return refusal(CODES.INVALID_PROFILE, 'Version parameters must not be empty', `${basePath}.parameters`, { reason: 'PARAMETERS_EMPTY' });
  }
  for (const name of parametersInspected.names) {
    const failure = validateParameterAgainstCatalog(name, parametersInspected.fields.get(name), `${basePath}.parameters.${name}`);
    if (failure) return failure;
  }
  for (const key of V1_PARAMETER_KEYS) {
    if (!parametersInspected.fields.has(key)) {
      return refusal(CODES.MISSING_FIELD, `Version parameters are missing V1 key "${key}"`, `${basePath}.parameters.${key}`);
    }
  }

  // Evidence provenance per parameter (carries canonical unit + value origin).
  const evidenceInspected = inspectPlainRecord(version.evidenceByParameter);
  if (!evidenceInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Version evidenceByParameter must be a plain object', `${basePath}.evidenceByParameter`, { reason: 'INVALID_EVIDENCE_MAP' });
  }
  for (const name of evidenceInspected.names) {
    const keyPath = `${basePath}.evidenceByParameter.${name}`;
    if (isReservedParameterKey(name)) {
      return refusal(CODES.RESERVED_KEY_IN_V1, `Reserved parameter "${name}" cannot appear in V1 evidenceByParameter`, keyPath, { key: name });
    }
    if (!isV1ParameterKey(name)) {
      return refusal(CODES.UNKNOWN_PARAMETER, `Unknown parameter "${name}" in evidenceByParameter`, keyPath, { key: name });
    }
    const entry = evidenceInspected.fields.get(name);
    const entryInspected = inspectPlainRecord(entry);
    if (!entryInspected.ok) {
      return refusal(CODES.INVALID_PROFILE, `Evidence entry for "${name}" must be a plain object`, keyPath, { reason: 'INVALID_EVIDENCE_ENTRY' });
    }
    for (const field of entryInspected.names) {
      if (!EVIDENCE_ENTRY_FIELDS.has(field)) {
        return refusal(CODES.INVALID_PROFILE, `Unknown evidence entry field "${field}" for "${name}"`, `${keyPath}.${field}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (entryInspected.fields.has('key') && entryInspected.fields.get('key') !== name) {
      return refusal(CODES.INVALID_PROFILE, `Evidence entry key mismatch for "${name}"`, `${keyPath}.key`, { reason: 'EVIDENCE_KEY_MISMATCH' });
    }
    const definition = getParameter(name);
    const unit = entryInspected.fields.get('unit');
    if (unit !== definition.unit) {
      return refusal(CODES.UNIT_MISMATCH, `Evidence unit for "${name}" must be "${definition.unit}"`, `${keyPath}.unit`, { key: name, expected: definition.unit, actual: unit === undefined ? null : unit });
    }
    const origin = entryInspected.fields.get('origin');
    if (!VALUE_ORIGIN_VALUES.has(origin)) {
      return refusal(CODES.INVALID_PROFILE, `Evidence origin for "${name}" is invalid`, `${keyPath}.origin`, { reason: 'PROVENANCE_INVALID' });
    }
    const reason = entryInspected.fields.get('reason');
    if (reason !== undefined && reason !== null && !isBoundedId(reason, PROFILE_LIMITS.reasonCodeUnits)) {
      return refusal(CODES.INVALID_PROFILE, `Evidence reason for "${name}" is invalid`, `${keyPath}.reason`, { reason: 'INVALID_EVIDENCE_REASON' });
    }
    for (const field of ['segmentId', 'interventionId']) {
      const value = entryInspected.fields.get(field);
      if (value !== undefined && value !== null && !isBoundedId(value)) {
        return refusal(CODES.INVALID_PROFILE, `Evidence ${field} for "${name}" is invalid`, `${keyPath}.${field}`, { reason: 'INVALID_EVIDENCE_IDENTITY' });
      }
    }
    const evidenceFailure = validateEvidenceValue(entryInspected.fields.get('evidence'), `${keyPath}.evidence`);
    if (evidenceFailure) return evidenceFailure;
  }
  for (const key of V1_PARAMETER_KEYS) {
    if (!evidenceInspected.fields.has(key)) {
      return refusal(CODES.MISSING_FIELD, `Version evidenceByParameter is missing V1 key "${key}"`, `${basePath}.evidenceByParameter.${key}`);
    }
  }

  // Unit + provenance + source lists + delta structure.
  const provenanceInspected = inspectPlainRecord(version.provenance);
  if (!provenanceInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Version provenance must be a plain object', `${basePath}.provenance`, { reason: 'PROVENANCE_INVALID' });
  }
  for (const name of provenanceInspected.names) {
    if (!PROVENANCE_FIELDS.has(name)) {
      return refusal(CODES.INVALID_PROFILE, `Unknown provenance field "${name}"`, `${basePath}.provenance.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  const provenanceOrigin = provenanceInspected.fields.get('origin');
  if (!VALUE_ORIGIN_VALUES.has(provenanceOrigin)) {
    return refusal(CODES.INVALID_PROFILE, 'Version provenance origin is invalid', `${basePath}.provenance.origin`, { reason: 'PROVENANCE_INVALID' });
  }
  for (const field of ['reason', 'operation']) {
    const value = provenanceInspected.fields.get(field);
    if (value !== undefined && value !== null && !isBoundedId(value, PROFILE_LIMITS.reasonCodeUnits)) {
      return refusal(CODES.INVALID_PROFILE, `Version provenance ${field} is invalid`, `${basePath}.provenance.${field}`, { reason: 'PROVENANCE_INVALID' });
    }
  }
  for (const field of ['validatorContract', 'validatorVersion']) {
    const value = provenanceInspected.fields.get(field);
    if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
      return refusal(CODES.INVALID_PROFILE, `Version provenance ${field} is invalid`, `${basePath}.provenance.${field}`, { reason: 'PROVENANCE_INVALID' });
    }
  }
  for (const field of ['segmentId', 'interventionId']) {
    const value = provenanceInspected.fields.get(field);
    if (value !== undefined && value !== null && !isBoundedId(value)) {
      return refusal(CODES.INVALID_PROFILE, `Version provenance ${field} is invalid`, `${basePath}.provenance.${field}`, { reason: 'PROVENANCE_INVALID' });
    }
  }
  if (provenanceInspected.fields.has('parentVersionId')
    && provenanceInspected.fields.get('parentVersionId') !== null
    && provenanceInspected.fields.get('parentVersionId') !== version.parentVersionId) {
    return refusal(CODES.INVALID_PROFILE, 'Version provenance parentVersionId must match parentVersionId', `${basePath}.provenance.parentVersionId`, { reason: 'PROVENANCE_PARENT_MISMATCH' });
  }
  for (const field of ['sourceSegmentIds', 'sourceInterventionIds']) {
    const list = version[field];
    if (!Array.isArray(list) || list.length > PROFILE_LIMITS.maxSourceIds) {
      return refusal(CODES.INVALID_PROFILE, `Version ${field} must be an array of at most ${PROFILE_LIMITS.maxSourceIds} ids`, `${basePath}.${field}`, { reason: 'INVALID_SOURCE_LIST' });
    }
    const seen = new Set();
    for (let i = 0; i < list.length; i += 1) {
      if (!isBoundedId(list[i])) {
        return refusal(CODES.INVALID_PROFILE, `Version ${field}[${i}] is invalid`, `${basePath}.${field}[${i}]`, { reason: 'INVALID_SOURCE_ID' });
      }
      if (seen.has(list[i])) {
        return refusal(CODES.INVALID_PROFILE, `Version ${field} contains duplicate id "${list[i]}"`, `${basePath}.${field}[${i}]`, { reason: 'DUPLICATE_SOURCE_ID' });
      }
      seen.add(list[i]);
    }
  }
  const derivedCategory = deriveProfileSourceCategory(version);
  if (derivedCategory === null) {
    return refusal(CODES.INVALID_PROFILE, 'Version provenance cannot derive a source category', `${basePath}.provenance`, { reason: 'SOURCE_CATEGORY_UNDERIVABLE' });
  }
  if (derivedCategory !== version.sourceCategory) {
    return refusal(CODES.INVALID_PROFILE, `Version sourceCategory ${version.sourceCategory} does not match derived ${derivedCategory}`, `${basePath}.sourceCategory`, { reason: 'SOURCE_CATEGORY_MISMATCH', expected: derivedCategory, actual: version.sourceCategory });
  }
  if (version.parentVersionId === null) {
    if (version.delta !== null) {
      return refusal(CODES.INVALID_PROFILE, 'Base version must have delta: null', `${basePath}.delta`, { reason: 'BASE_DELTA_NOT_NULL' });
    }
  } else {
    if (!isPlainObject(version.delta)) {
      return refusal(CODES.INVALID_PROFILE, 'Derived version requires a plain delta object', `${basePath}.delta`, { reason: 'DELTA_MISSING' });
    }
    const delta = version.delta;
    const deltaInspected = inspectPlainRecord(delta);
    if (!deltaInspected.ok) {
      return refusal(CODES.INVALID_PROFILE, 'Version delta must be a plain object', `${basePath}.delta`, { reason: 'INVALID_DELTA' });
    }
    for (const name of deltaInspected.names) {
      if (!DELTA_FIELDS.has(name)) {
        return refusal(CODES.INVALID_PROFILE, `Unknown delta field "${name}"`, `${basePath}.delta.${name}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (delta.baseVersionId !== version.parentVersionId) {
      return refusal(CODES.INVALID_PROFILE, 'Delta baseVersionId must equal parentVersionId', `${basePath}.delta.baseVersionId`, { reason: 'DELTA_BASE_MISMATCH' });
    }
    if (delta.profileId !== undefined && delta.profileId !== profileId) {
      return refusal(CODES.IMPORT_PROFILE_MISMATCH, 'Delta profileId must equal profileId', `${basePath}.delta.profileId`);
    }
    if (delta.engineVersion !== undefined && delta.engineVersion !== version.engineVersion) {
      return refusal(CODES.INVALID_PROFILE, 'Delta engineVersion must equal version engineVersion', `${basePath}.delta.engineVersion`, { reason: 'ENGINE_MISMATCH' });
    }
    if (delta.schemaVersion !== undefined && delta.schemaVersion !== version.schemaVersion) {
      return refusal(CODES.INVALID_PROFILE, 'Delta schemaVersion must equal version schemaVersion', `${basePath}.delta.schemaVersion`, { reason: 'SCHEMA_MISMATCH' });
    }
    if (delta.catalogVersion !== undefined && delta.catalogVersion !== version.catalogVersion) {
      return refusal(CODES.INVALID_PROFILE, 'Delta catalogVersion must equal version catalogVersion', `${basePath}.delta.catalogVersion`, { reason: 'CATALOG_MISMATCH' });
    }
    if (delta.units !== undefined && delta.units !== version.units) {
      return refusal(CODES.UNIT_MISMATCH, 'Delta units must equal version units', `${basePath}.delta.units`);
    }
    if (delta.origin !== undefined && !DERIVED_ORIGIN_VALUES.has(delta.origin)) {
      return refusal(CODES.INVALID_PROFILE, 'Delta origin is invalid', `${basePath}.delta.origin`, { reason: 'PROVENANCE_INVALID' });
    }
    if (!Array.isArray(delta.changes) || delta.changes.length === 0 || delta.changes.length > V1_PARAMETER_KEYS.length) {
      return refusal(CODES.INVALID_PROFILE, 'Delta changes must be a non-empty bounded array', `${basePath}.delta.changes`, { reason: 'INVALID_DELTA_CHANGES' });
    }
    const seenChangeKeys = new Set();
    for (let ci = 0; ci < delta.changes.length; ci += 1) {
      const changePath = `${basePath}.delta.changes[${ci}]`;
      const change = delta.changes[ci];
      const changeInspected = inspectPlainRecord(change);
      if (!changeInspected.ok) {
        return refusal(CODES.INVALID_PROFILE, 'Delta change must be a plain object', changePath, { reason: 'INVALID_DELTA_CHANGE' });
      }
      for (const name of changeInspected.names) {
        if (!CHANGE_FIELDS.has(name)) {
          return refusal(CODES.INVALID_PROFILE, `Unknown delta change field "${name}"`, `${changePath}.${name}`, { reason: 'UNKNOWN_FIELD' });
        }
      }
      const key = change.key;
      if (isReservedParameterKey(key)) {
        return refusal(CODES.RESERVED_KEY_IN_V1, `Reserved parameter "${key}" cannot be changed in V1`, `${changePath}.key`, { key });
      }
      if (!isV1ParameterKey(key)) {
        return refusal(CODES.UNKNOWN_PARAMETER, `Unknown parameter "${key}" in delta`, `${changePath}.key`, { key: typeof key === 'string' ? key : null });
      }
      if (seenChangeKeys.has(key)) {
        return refusal(CODES.DUPLICATE_KEY, `Duplicate delta change key "${key}"`, `${changePath}.key`);
      }
      seenChangeKeys.add(key);
      const definition = getParameter(key);
      if (change.unit !== definition.unit) {
        return refusal(CODES.UNIT_MISMATCH, `Delta unit for "${key}" must be "${definition.unit}"`, `${changePath}.unit`, { key, expected: definition.unit, actual: change.unit });
      }
      if (!isFiniteNumber(change.oldValue) || !isFiniteNumber(change.newValue)) {
        return refusal(CODES.INVALID_LITERAL, `Delta values for "${key}" must be finite numbers`, changePath, { key });
      }
      if (change.oldValue < definition.min || change.oldValue > definition.max) {
        return refusal(CODES.VALUE_OUT_OF_RANGE, `Delta oldValue for "${key}" is outside catalog range`, `${changePath}.oldValue`, { key, value: change.oldValue, min: definition.min, max: definition.max });
      }
      if (change.newValue < definition.min || change.newValue > definition.max) {
        return refusal(CODES.VALUE_OUT_OF_RANGE, `Delta newValue for "${key}" is outside catalog range`, `${changePath}.newValue`, { key, value: change.newValue, min: definition.min, max: definition.max });
      }
      if (Object.is(change.oldValue, change.newValue)) {
        return refusal(CODES.INVALID_PROFILE, `Delta change for "${key}" does not change the value`, changePath, { reason: 'CHANGE_UNCHANGED' });
      }
      if (change.origin !== undefined && !DERIVED_ORIGIN_VALUES.has(change.origin)) {
        return refusal(CODES.INVALID_PROFILE, `Delta change origin for "${key}" is invalid`, `${changePath}.origin`, { reason: 'PROVENANCE_INVALID' });
      }
      if (change.reason !== undefined && change.reason !== null && !isBoundedId(change.reason, PROFILE_LIMITS.reasonCodeUnits)) {
        return refusal(CODES.INVALID_PROFILE, `Delta change reason for "${key}" is invalid`, `${changePath}.reason`, { reason: 'INVALID_REASON' });
      }
      for (const field of ['segmentId', 'interventionId']) {
        const value = change[field];
        if (value !== undefined && value !== null && !isBoundedId(value)) {
          return refusal(CODES.INVALID_PROFILE, `Delta change ${field} for "${key}" is invalid`, `${changePath}.${field}`, { reason: 'INVALID_IDENTITY' });
        }
      }
      const evidenceFailure = validateEvidenceValue(change.evidence, `${changePath}.evidence`);
      if (evidenceFailure) return evidenceFailure;
    }
  }

  // Final store-compatible structural/checksum validation (same validator the
  // durable profile store uses before writing a `profiles` row).
  const checked = validateProfileVersionRecord({
    versionId: version.versionId,
    profileId: version.profileId,
    body: version,
  });
  if (!checked.ok) {
    const mapped = checked.code === CODES.PROFILE_CHECKSUM_MISMATCH
      ? CODES.PROFILE_CHECKSUM_MISMATCH
      : CODES.INVALID_PROFILE;
    return refusal(mapped, checked.message || 'Profile version is invalid', basePath, {
      storeCode: checked.code,
      storeReason: checked.reason,
      ...(checked.details && typeof checked.details === 'object' ? checked.details : {}),
    }, { reason: checked.reason || mapped });
  }
  return { ok: true, version: checked.version };
}

/* -------------------------------------------------------------------------- */
/* Aggregates                                                                 */
/* -------------------------------------------------------------------------- */

function computeExpectedCounts(profile) {
  const counts = {
    versions: profile.versions.length,
    baseVersions: 0,
    derivedVersions: 0,
    manualTuningVersions: 0,
    learningVersions: 0,
    parameters: 0,
    reservedParameters: Object.keys(profile.reservedKeys).length,
    sourceSegments: 0,
    sourceInterventions: 0,
  };
  const segments = new Set();
  const interventions = new Set();
  for (const version of profile.versions) {
    if (version.parentVersionId === null) counts.baseVersions += 1;
    else counts.derivedVersions += 1;
    if (version.sourceCategory === PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING) counts.manualTuningVersions += 1;
    if (version.sourceCategory === PROFILE_SOURCE_CATEGORIES.LEARNING) counts.learningVersions += 1;
    counts.parameters += Object.keys(version.parameters).length;
    for (const id of version.sourceSegmentIds) segments.add(id);
    for (const id of version.sourceInterventionIds) interventions.add(id);
  }
  counts.sourceSegments = segments.size;
  counts.sourceInterventions = interventions.size;
  return counts;
}

function evidenceVersionForProfile(profile) {
  if (isBoundedId(profile.activeVersionId)) {
    const found = profile.versions.find((version) => version.versionId === profile.activeVersionId);
    if (found) return found;
  }
  return profile.versions[profile.versions.length - 1];
}

function buildEvidenceRowsFromSummary(profile, summary, versionId) {
  const rows = [];
  const byKey = new Map();
  const summaries = Array.isArray(summary) ? summary : [];
  for (const row of summaries) {
    if (!isPlainObject(row) || !isBoundedId(row.key)) {
      return refusal(CODES.AGGREGATE_MISMATCH, 'Aggregate evidence summary row is invalid', 'aggregateEvidence.keys', { reason: 'INVALID_EVIDENCE_ROW' });
    }
    if (byKey.has(row.key)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Duplicate aggregate evidence summary for "${row.key}"`, 'aggregateEvidence.keys', { reason: 'DUPLICATE_EVIDENCE_KEY', key: row.key });
    }
    byKey.set(row.key, row);
  }
  if (byKey.size > LIMITS.maxEvidenceRows) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Aggregate evidence rows exceed ${LIMITS.maxEvidenceRows}`, 'aggregateEvidence.keys', { reason: 'EVIDENCE_LIMIT_EXCEEDED', count: byKey.size, limit: LIMITS.maxEvidenceRows });
  }
  for (const key of byKey.keys()) {
    if (!isV1ParameterKey(key)) {
      const code = isReservedParameterKey(key) ? CODES.RESERVED_KEY_IN_V1 : CODES.UNKNOWN_PARAMETER;
      return refusal(code, `Aggregate evidence key "${key}" is not a V1 parameter`, `aggregateEvidence.keys.${key}`, { key });
    }
  }
  for (const key of V1_PARAMETER_KEYS) {
    const definition = getParameter(key);
    const row = byKey.get(key);
    let state = EVIDENCE_STATES.NO_EVIDENCE;
    let effectiveCount = 0;
    let quality = null;
    let uncertainty = null;
    let sourceSegments = [];
    let reason = null;
    if (row) {
      if (row.unit !== undefined && row.unit !== null && row.unit !== definition.unit) {
        return refusal(CODES.UNIT_MISMATCH, `Aggregate evidence unit for "${key}" must be "${definition.unit}"`, `aggregateEvidence.keys.${key}.unit`, { key, expected: definition.unit, actual: row.unit });
      }
      const rawState = row.state ?? row.status ?? EVIDENCE_STATES.NO_EVIDENCE;
      if (!EVIDENCE_STATE_VALUES.has(rawState)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence state for "${key}" is invalid`, `aggregateEvidence.keys.${key}.state`, { reason: 'INVALID_EVIDENCE_STATE', key, state: rawState });
      }
      state = rawState;
      const rawCount = row.effectiveEpisodeCount ?? row.distinctEpisodes ?? row.distinctEpisodeCount ?? 0;
      if (!isNonNegativeSafeInteger(rawCount)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence effective count for "${key}" is invalid`, `aggregateEvidence.keys.${key}.effectiveEpisodeCount`, { reason: 'INVALID_EFFECTIVE_COUNT', key });
      }
      effectiveCount = rawCount;
      const rawQuality = row.quality ?? null;
      if (rawQuality !== null) {
        if (!isFiniteNumber(rawQuality) || rawQuality < 0 || rawQuality > 1) {
          return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence quality for "${key}" is invalid`, `aggregateEvidence.keys.${key}.quality`, { reason: 'INVALID_QUALITY', key });
        }
        quality = rawQuality;
      }
      const rawUncertainty = row.uncertainty ?? null;
      if (rawUncertainty !== null) {
        if (typeof rawUncertainty !== 'string' || !UNCERTAINTY_VALUES.has(rawUncertainty)) {
          return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence uncertainty for "${key}" is invalid`, `aggregateEvidence.keys.${key}.uncertainty`, { reason: 'INVALID_UNCERTAINTY', key });
        }
        uncertainty = rawUncertainty;
      }
      const rawSegments = row.sourceSegments ?? [];
      if (!Array.isArray(rawSegments)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence sourceSegments for "${key}" is invalid`, `aggregateEvidence.keys.${key}.sourceSegments`, { reason: 'INVALID_SOURCE_SEGMENTS', key });
      }
      if (rawSegments.length > LIMITS.maxEvidenceSourceSegments) {
        return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Aggregate evidence sourceSegments for "${key}" exceeds ${LIMITS.maxEvidenceSourceSegments}`, `aggregateEvidence.keys.${key}.sourceSegments`, { reason: 'EVIDENCE_LIMIT_EXCEEDED', key, count: rawSegments.length, limit: LIMITS.maxEvidenceSourceSegments });
      }
      const segSet = new Set();
      for (const segmentId of rawSegments) {
        if (!isBoundedId(segmentId)) {
          return refusal(CODES.INVALID_PROFILE, `Aggregate evidence source segment for "${key}" is invalid`, `aggregateEvidence.keys.${key}.sourceSegments`, { reason: 'INVALID_SOURCE_ID' });
        }
        segSet.add(segmentId);
      }
      sourceSegments = [...segSet].sort(compareCodeUnits);
      const rawReason = row.reason ?? null;
      if (rawReason !== null && !isBoundedId(rawReason, PROFILE_LIMITS.reasonCodeUnits)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence reason for "${key}" is invalid`, `aggregateEvidence.keys.${key}.reason`, { reason: 'INVALID_REASON', key });
      }
      reason = rawReason;
    }
    rows.push({
      key,
      unit: definition.unit,
      versionId,
      state,
      effectiveCount,
      quality,
      uncertainty,
      sourceSegments,
      reason,
    });
  }
  return { ok: true, rows };
}

function buildIndicators(profile, evidenceRows) {
  const active = evidenceVersionForProfile(profile);
  const rowByKey = new Map(evidenceRows.map((row) => [row.key, row]));
  const indicators = [];
  for (const key of V1_PARAMETER_KEYS) {
    const definition = getParameter(key);
    const row = rowByKey.get(key);
    indicators.push({
      id: key,
      unit: definition.unit,
      state: row ? row.state : EVIDENCE_STATES.NO_EVIDENCE,
      value: active.parameters[key],
      sampleSize: row ? row.effectiveCount : 0,
      reason: row ? row.reason : null,
    });
  }
  return indicators;
}

function collectSourceSegments(profile, evidenceRows) {
  const segments = new Set();
  for (const version of profile.versions) {
    for (const id of version.sourceSegmentIds) segments.add(id);
  }
  for (const row of evidenceRows) {
    for (const id of row.sourceSegments) segments.add(id);
  }
  return [...segments].sort(compareCodeUnits);
}

/* -------------------------------------------------------------------------- */
/* Export builder                                                             */
/* -------------------------------------------------------------------------- */

function normalizeAggregateEvidenceInput(input, profileId, versionIds, activeVersionId) {
  const docs = [];
  const push = (doc) => {
    if (doc === null || doc === undefined) return;
    if (!isPlainObject(doc)) {
      return refusal(CODES.INVALID_PROFILE, 'aggregateEvidence entries must be plain objects', 'aggregateEvidence', { reason: 'INVALID_AGGREGATE_EVIDENCE' });
    }
    docs.push(doc);
  };
  if (input === null || input === undefined) return { ok: true, selected: null };
  if (Array.isArray(input)) {
    for (const doc of input) {
      const pushed = push(doc);
      if (pushed) return pushed;
    }
  } else if (isPlainObject(input)) {
    if (Array.isArray(input.keys) || typeof input.format === 'string') {
      const pushed = push(input);
      if (pushed) return pushed;
    } else {
      for (const versionId of Object.keys(input)) {
        const value = input[versionId];
        if (Array.isArray(value)) {
          for (const doc of value) {
            const pushed = push(doc);
            if (pushed) return pushed;
          }
        } else {
          const pushed = push(value);
          if (pushed) return pushed;
        }
      }
    }
  } else {
    return refusal(CODES.INVALID_PROFILE, 'aggregateEvidence must be a document, array or version map', 'aggregateEvidence', { reason: 'INVALID_AGGREGATE_EVIDENCE' });
  }
  let selected = null;
  for (const doc of docs) {
    if (doc.profileId !== undefined && doc.profileId !== profileId) {
      return refusal(CODES.IMPORT_PROFILE_MISMATCH, 'Aggregate evidence belongs to another profile', 'aggregateEvidence.profileId', { expected: profileId, actual: doc.profileId });
    }
    if (doc.versionId !== undefined && !versionIds.has(doc.versionId)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence references unknown version "${doc.versionId}"`, 'aggregateEvidence.versionId', { reason: 'UNKNOWN_VERSION', versionId: doc.versionId });
    }
    if (doc.versionId === activeVersionId) {
      if (selected !== null) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Duplicate aggregate evidence for version "${activeVersionId}"`, 'aggregateEvidence', { reason: 'DUPLICATE_EVIDENCE_DOCUMENT' });
      }
      selected = doc;
    }
  }
  return { ok: true, selected };
}

function buildTelemetrySection(profile, evidenceRows, input) {
  let segmentIds;
  if (input.segmentIds !== undefined) {
    if (!Array.isArray(input.segmentIds)) {
      return refusal(CODES.INVALID_PROFILE, 'segmentIds must be an array', 'segmentIds', { reason: 'INVALID_SEGMENT_IDS' });
    }
    const seen = new Set();
    for (const id of input.segmentIds) {
      if (!isBoundedId(id)) {
        return refusal(CODES.INVALID_PROFILE, 'segmentIds entries must be bounded identifiers', 'segmentIds', { reason: 'INVALID_SEGMENT_ID' });
      }
      seen.add(id);
    }
    segmentIds = [...seen].sort(compareCodeUnits);
  } else {
    segmentIds = collectSourceSegments(profile, evidenceRows);
  }
  if (segmentIds.length > LIMITS.maxTelemetrySegmentIds) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Telemetry segment references exceed ${LIMITS.maxTelemetrySegmentIds}`, 'telemetry.segmentIds', { count: segmentIds.length, limit: LIMITS.maxTelemetrySegmentIds });
  }
  const includeRaw = input.includeRawTelemetry === true;
  if (!includeRaw) {
    return { ok: true, telemetry: { included: false, rawEventCount: 0, segmentIds, events: [] } };
  }
  const events = input.rawTelemetryEvents;
  if (!Array.isArray(events)) {
    return refusal(CODES.INVALID_PROFILE, 'Explicit raw telemetry requires a rawTelemetryEvents array', 'telemetry.events', { reason: 'INVALID_RAW_TELEMETRY' });
  }
  if (events.length > LIMITS.maxTelemetryEvents) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Raw telemetry events exceed the ${LIMITS.maxTelemetryEvents}-event cap`, 'telemetry.events', { count: events.length, limit: LIMITS.maxTelemetryEvents });
  }
  const copiedEvents = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!isPlainObject(event) && !Array.isArray(event)) {
      return refusal(CODES.INVALID_PROFILE, 'Raw telemetry events must be JSON objects or arrays', `telemetry.events[${index}]`, { reason: 'INVALID_RAW_EVENT' });
    }
    try {
      canonicalCheckpointJSON(event);
    } catch (error) {
      return refusal(CODES.INVALID_LITERAL, `Raw telemetry event is not JSON-safe: ${error && error.message ? error.message : 'invalid'}`, `telemetry.events[${index}]`);
    }
    copiedEvents.push(clonePlain(event));
  }
  return {
    ok: true,
    telemetry: {
      included: true,
      rawEventCount: copiedEvents.length,
      segmentIds,
      events: copiedEvents,
    },
  };
}

/**
 * Pure deterministic export builder from validated profile versions plus
 * optional aggregate evidence. Raw telemetry is included only when
 * `includeRawTelemetry === true` and `rawTelemetryEvents` is supplied (capped at
 * 512 events; over the cap is refused, never truncated). Returns `{ ok, document }`
 * or a closed refusal.
 */
export function buildProfileExportDocument(input) {
  if (!isPlainObject(input)) {
    return refusal(CODES.INVALID_PROFILE, 'Export input must be a plain object', '$', { reason: 'INVALID_REQUEST' });
  }
  const engineVersion = input.engineVersion;
  if (!isBoundedId(engineVersion)) {
    return refusal(CODES.MISSING_FIELD, 'Export requires engineVersion', 'engineVersion');
  }
  if (!isValidIsoUtc(input.createdAt)) {
    return refusal(CODES.MISSING_FIELD, 'Export requires an ISO-8601 UTC createdAt', 'createdAt', { reason: 'INVALID_CREATED_AT' });
  }
  if (!Array.isArray(input.versions) || input.versions.length === 0) {
    return refusal(CODES.MISSING_FIELD, 'Export requires a non-empty versions array', 'profile.versions');
  }
  const limits = { ...LIMITS, ...(isPlainObject(input.limits) ? input.limits : {}) };
  if (input.versions.length > limits.maxVersions) {
    return refusal(CODES.HISTORY_TOO_DEEP, `Export contains more than ${limits.maxVersions} versions`, 'profile.versions', { count: input.versions.length, limit: limits.maxVersions });
  }
  const firstProfileId = isPlainObject(input.versions[0]) ? input.versions[0].profileId : null;
  const profileId = input.profileId ?? firstProfileId;
  if (!isBoundedId(profileId)) {
    return refusal(CODES.MISSING_FIELD, 'Export requires a bounded profileId', 'profile.profileId');
  }
  const seenIds = new Set();
  const versions = [];
  for (let index = 0; index < input.versions.length; index += 1) {
    const checked = validateVersionDocument(input.versions[index], {
      profileId,
      index,
      pathPrefix: 'profile',
      limits,
    });
    if (!checked.ok) return checked;
    if (seenIds.has(checked.version.versionId)) {
      return refusal(CODES.INVALID_PROFILE, `Duplicate versionId "${checked.version.versionId}"`, `profile.versions[${index}].versionId`, { reason: 'DUPLICATE_VERSION_ID' });
    }
    seenIds.add(checked.version.versionId);
    versions.push(checked.version);
  }
  // Complete ordered history: parent must appear earlier; exactly one root.
  const byId = new Map();
  let rootCount = 0;
  for (let index = 0; index < versions.length; index += 1) {
    const version = versions[index];
    if (version.versionId !== versions[index].versionId) continue;
    if (version.parentVersionId === null) {
      rootCount += 1;
      if (version.depth !== 0) {
        return refusal(CODES.INVALID_PROFILE, 'Base version depth must be 0', `profile.versions[${index}].depth`, { reason: 'BASE_DEPTH_MISMATCH' });
      }
    } else {
      const parent = byId.get(version.parentVersionId);
      if (!parent) {
        return refusal(
          CODES.HISTORY_INCOMPLETE,
          `Version "${version.versionId}" parent "${version.parentVersionId}" is missing or stored later`,
          `profile.versions[${index}].parentVersionId`,
          { versionId: version.versionId, parentVersionId: version.parentVersionId },
          { reason: 'MISSING_PARENT_VERSION' },
        );
      }
      if (version.depth !== parent.depth + 1) {
        return refusal(CODES.INVALID_PROFILE, `Version "${version.versionId}" depth does not follow parent`, `profile.versions[${index}].depth`, { reason: 'DEPTH_MISMATCH' });
      }
      for (const field of ['engineVersion', 'schemaVersion', 'catalogVersion', 'units']) {
        if (version[field] !== parent[field]) {
          const code = field === 'engineVersion' ? CODES.ENGINE_INCOMPATIBLE
            : field === 'units' ? CODES.UNIT_MISMATCH
              : field === 'schemaVersion' ? CODES.SCHEMA_TOO_NEW : CODES.CATALOG_UNSUPPORTED;
          return refusal(code, `Profile chain cannot mix ${field}`, `profile.versions[${index}].${field}`, { versionId: version.versionId, parentVersionId: parent.versionId });
        }
      }
      if (deltaParametersMismatch(parent, version)) {
        return refusal(CODES.INVALID_PROFILE, `Version "${version.versionId}" delta/parameters are inconsistent with its parent`, `profile.versions[${index}].parameters`, { reason: 'DELTA_INCONSISTENT', versionId: version.versionId });
      }
    }
    byId.set(version.versionId, version);
  }
  if (rootCount !== 1) {
    return refusal(CODES.HISTORY_INCOMPLETE, 'A complete profile history requires exactly one base version', 'profile.versions', { reason: 'MULTIPLE_BASE_ROOTS', rootCount });
  }
  let activeVersionId = input.activeVersionId ?? versions[versions.length - 1].versionId;
  if (activeVersionId !== null && !byId.has(activeVersionId)) {
    return refusal(CODES.MISSING_FIELD, `activeVersionId "${activeVersionId}" is not in versions`, 'profile.activeVersionId');
  }
  const activeVersion = activeVersionId === null ? versions[versions.length - 1] : byId.get(activeVersionId);
  let activation = null;
  if (input.activation !== undefined && input.activation !== null) {
    const activationChecked = validateActivationRecord({
      profileId,
      body: input.activation,
    });
    if (!activationChecked.ok) {
      return refusal(CODES.INVALID_PROFILE, 'Activation metadata is invalid', 'profile.activation', { storeCode: activationChecked.code, storeReason: activationChecked.reason }, { reason: 'INVALID_ACTIVATION' });
    }
    if (activationChecked.activation.activeVersionId !== activeVersionId) {
      return refusal(CODES.INVALID_PROFILE, 'Activation activeVersionId must match profile.activeVersionId', 'profile.activation.activeVersionId', { reason: 'ACTIVATION_TARGET_MISMATCH' });
    }
    if (activationChecked.activation.engineVersion !== engineVersion) {
      return refusal(CODES.ENGINE_INCOMPATIBLE, 'Activation engineVersion does not match the export engineVersion', 'profile.activation.engineVersion');
    }
    for (const version of versions) {
      if (version.engineVersion !== engineVersion) {
        return refusal(CODES.ENGINE_INCOMPATIBLE, `Profile version "${version.versionId}" engineVersion does not match the export engineVersion`, 'profile.versions', { versionId: version.versionId });
      }
    }
    activation = activationChecked.activation;
  } else {
    for (const version of versions) {
      if (version.engineVersion !== engineVersion) {
        return refusal(CODES.ENGINE_INCOMPATIBLE, `Profile version "${version.versionId}" engineVersion does not match the export engineVersion`, 'profile.versions', { versionId: version.versionId });
      }
    }
  }
  const playerIdRaw = input.playerId ?? (activation ? activation.playerId : null) ?? null;
  if (playerIdRaw !== null && !isBoundedId(playerIdRaw)) {
    return refusal(CODES.INVALID_PROFILE, 'playerId must be null or a bounded identifier', 'profile.playerId', { reason: 'INVALID_PLAYER_ID' });
  }
  const reservedKeys = {};
  for (const key of RESERVED_PARAMETER_KEYS) reservedKeys[key] = null;
  const profileSection = {
    profileId,
    sourceCategory: activeVersion.sourceCategory,
    activeVersionId,
    activation,
    versions,
    reservedKeys,
    playerId: playerIdRaw,
  };

  const evidenceSelection = normalizeAggregateEvidenceInput(
    input.aggregateEvidence,
    profileId,
    new Set(versions.map((version) => version.versionId)),
    activeVersionId,
  );
  if (!evidenceSelection.ok) return evidenceSelection;
  const selectedEvidence = evidenceSelection.selected;
  let summaries = [];
  if (selectedEvidence !== null) {
    if (selectedEvidence.rawTelemetryIncluded === true
      || (selectedEvidence.rawEventCount !== undefined && selectedEvidence.rawEventCount !== 0)) {
      return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, 'Aggregate evidence must not contain raw telemetry', 'aggregateEvidence', { reason: 'AGGREGATE_RAW_TELEMETRY_FORBIDDEN' });
    }
    if (selectedEvidence.keys !== undefined) {
      if (!Array.isArray(selectedEvidence.keys)) {
        return refusal(CODES.AGGREGATE_MISMATCH, 'Aggregate evidence keys must be an array', 'aggregateEvidence.keys', { reason: 'INVALID_EVIDENCE_ROW' });
      }
      summaries = selectedEvidence.keys;
    }
  }
  const evidenceBuilt = buildEvidenceRowsFromSummary(profileSection, summaries, activeVersionId);
  if (!evidenceBuilt.ok) return evidenceBuilt;
  const evidenceRows = evidenceBuilt.rows;
  if (evidenceRows.length > limits.maxEvidenceRows) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Aggregate evidence rows exceed ${limits.maxEvidenceRows}`, 'aggregates.evidence', { reason: 'EVIDENCE_LIMIT_EXCEEDED' });
  }
  const telemetryBuilt = buildTelemetrySection(profileSection, evidenceRows, input);
  if (!telemetryBuilt.ok) return telemetryBuilt;

  const aggregates = {
    counts: computeExpectedCounts(profileSection),
    indicators: buildIndicators(profileSection, evidenceRows),
    evidence: evidenceRows,
  };
  const content = {
    format: PROFILE_EXPORT_FORMAT,
    formatVersion: PROFILE_EXPORT_FORMAT_VERSION,
    schemaVersion: PROFILE_EXPORT_SCHEMA_VERSION,
    units: PROFILE_EXPORT_UNITS,
    createdAt: input.createdAt,
    engineVersion,
    profile: profileSection,
    aggregates,
    telemetry: telemetryBuilt.telemetry,
  };
  let document;
  try {
    document = sealProfileExportDocument(content);
  } catch (error) {
    return refusal(CODES.INVALID_PROFILE, `Export document cannot be canonicalized: ${error && error.message ? error.message : 'invalid'}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  const validated = validateProfileExportDocument(document, { engineVersion, limits });
  if (!validated.ok) return validated;
  return success(PROFILE_TRANSFER_STATUSES.BUILT, {
    document: validated.document,
    checksum: validated.document.checksum,
    profileId,
    engineVersion,
    activeVersionId,
    counts: validated.aggregates.counts,
    telemetry: validated.telemetry,
    rawTelemetryIncluded: validated.telemetry.included,
  });
}

function deltaParametersMismatch(parent, child) {
  if (!isPlainObject(child.delta)) return true;
  const changes = child.delta.changes;
  if (!Array.isArray(changes)) return true;
  const changed = new Map();
  for (const change of changes) {
    if (!isPlainObject(change) || typeof change.key !== 'string') return true;
    if (changed.has(change.key)) return true;
    changed.set(change.key, change);
    if (!Object.is(parent.parameters[change.key], change.oldValue)) return true;
    if (!Object.is(child.parameters[change.key], change.newValue)) return true;
  }
  for (const key of V1_PARAMETER_KEYS) {
    if (changed.has(key)) continue;
    if (!Object.is(parent.parameters[key], child.parameters[key])) return true;
  }
  if (Object.keys(child.parameters).length !== V1_PARAMETER_KEYS.length) return true;
  // Source list/provenance consistency with delta.
  const expectedSegments = [...parent.sourceSegmentIds];
  if (isBoundedId(child.delta.segmentId) && !expectedSegments.includes(child.delta.segmentId)) {
    expectedSegments.push(child.delta.segmentId);
  }
  if (!deepEqualJSON(expectedSegments, child.sourceSegmentIds)) return true;
  const expectedInterventions = [...parent.sourceInterventionIds];
  if (isBoundedId(child.delta.interventionId) && !expectedInterventions.includes(child.delta.interventionId)) {
    expectedInterventions.push(child.delta.interventionId);
  }
  if (!deepEqualJSON(expectedInterventions, child.sourceInterventionIds)) return true;
  for (const [key, change] of changed) {
    const childEvidence = child.evidenceByParameter[key];
    if (!isPlainObject(childEvidence)) return true;
    if (change.origin !== undefined && childEvidence.origin !== change.origin) return true;
    if (change.reason !== undefined && change.reason !== null && childEvidence.reason !== change.reason) return true;
    const changeSegment = change.segmentId ?? child.delta.segmentId ?? null;
    const changeIntervention = change.interventionId ?? child.delta.interventionId ?? null;
    if ((childEvidence.segmentId ?? null) !== changeSegment) return true;
    if ((childEvidence.interventionId ?? null) !== changeIntervention) return true;
    if (!deepEqualJSON(childEvidence.evidence ?? null, change.evidence ?? null)) return true;
  }
  const childProvenance = child.provenance;
  if (isPlainObject(child.delta)) {
    if (child.delta.origin !== undefined && childProvenance.origin !== child.delta.origin) return true;
    if ((childProvenance.segmentId ?? null) !== (child.delta.segmentId ?? null)) return true;
    if ((childProvenance.interventionId ?? null) !== (child.delta.interventionId ?? null)) return true;
    if ((childProvenance.parentVersionId ?? null) !== parent.versionId) return true;
    if (child.delta.reason !== undefined && child.delta.reason !== null && childProvenance.reason !== child.delta.reason) return true;
  }
  return false;
}

function validateDocumentEnvelope(rawDocument, options = {}) {
  const limits = { ...LIMITS, ...(isPlainObject(options.limits) ? options.limits : {}) };
  const inspected = inspectPlainRecord(rawDocument);
  if (!inspected.ok) {
    return refusal(CODES.PARSE_ERROR, 'Profile export document must be a plain object', '$', { reason: inspected.reason });
  }
  for (const field of REQUIRED_DOCUMENT_FIELDS) {
    if (!inspected.fields.has(field)) {
      return refusal(CODES.MISSING_FIELD, `Profile export requires field "${field}"`, `$.${field}`);
    }
  }
  const document = rawDocument;
  if (document.format !== PROFILE_EXPORT_FORMAT) {
    return refusal(CODES.INVALID_PROFILE, `Unsupported profile export format "${String(document.format)}"`, '$.format', { reason: 'UNSUPPORTED_FORMAT', expected: PROFILE_EXPORT_FORMAT });
  }
  if (!isPositiveSafeInteger(document.formatVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'formatVersion must be a positive integer', '$.formatVersion', { reason: 'INVALID_FORMAT_VERSION' });
  }
  if (document.formatVersion > PROFILE_EXPORT_FORMAT_VERSION) {
    return refusal(CODES.FORMAT_VERSION_TOO_NEW, `Profile export formatVersion ${document.formatVersion} is newer than supported ${PROFILE_EXPORT_FORMAT_VERSION}`, '$.formatVersion', { supported: PROFILE_EXPORT_FORMAT_VERSION, actual: document.formatVersion });
  }
  if (document.formatVersion !== PROFILE_EXPORT_FORMAT_VERSION) {
    return refusal(CODES.INVALID_PROFILE, `Unsupported profile export formatVersion ${document.formatVersion}`, '$.formatVersion', { reason: 'INVALID_FORMAT_VERSION' });
  }
  if (!isPositiveSafeInteger(document.schemaVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'schemaVersion must be a positive integer', '$.schemaVersion', { reason: 'INVALID_SCHEMA_VERSION' });
  }
  if (document.schemaVersion > PROFILE_EXPORT_SCHEMA_VERSION) {
    return refusal(CODES.SCHEMA_TOO_NEW, `Profile export schemaVersion ${document.schemaVersion} is newer than supported ${PROFILE_EXPORT_SCHEMA_VERSION}`, '$.schemaVersion', { supported: PROFILE_EXPORT_SCHEMA_VERSION, actual: document.schemaVersion });
  }
  if (document.schemaVersion !== PROFILE_EXPORT_SCHEMA_VERSION) {
    return refusal(CODES.INVALID_PROFILE, `Unsupported profile export schemaVersion ${document.schemaVersion}`, '$.schemaVersion', { reason: 'INVALID_SCHEMA_VERSION' });
  }
  for (const name of inspected.names) {
    if (!DOCUMENT_FIELDS.has(name)) {
      return refusal(CODES.INVALID_PROFILE, `Unknown top-level field "${name}"`, `$.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  if (inspected.fields.has('integrityVersion')
    && inspected.fields.get('integrityVersion') !== PROFILE_EXPORT_INTEGRITY_VERSION) {
    return refusal(CODES.UNSUPPORTED_INTEGRITY, `Unsupported integrityVersion ${String(inspected.fields.get('integrityVersion'))}`, '$.integrityVersion', { supported: PROFILE_EXPORT_INTEGRITY_VERSION });
  }
  if (inspected.fields.has('checksumAlgorithm') && inspected.fields.get('checksumAlgorithm') !== 'SHA-256') {
    return refusal(CODES.UNSUPPORTED_ALGORITHM, `Unsupported checksum algorithm ${String(inspected.fields.get('checksumAlgorithm'))}`, '$.checksumAlgorithm', { supported: 'SHA-256' });
  }
  if (inspected.fields.has('canonicalization') && inspected.fields.get('canonicalization') !== 'SDA-CJSON-1') {
    return refusal(CODES.UNSUPPORTED_CANONICALIZATION, `Unsupported canonicalization ${String(inspected.fields.get('canonicalization'))}`, '$.canonicalization', { supported: 'SDA-CJSON-1' });
  }
  if (document.units !== PROFILE_EXPORT_UNITS) {
    return refusal(CODES.UNIT_MISMATCH, `Profile export units must be "${PROFILE_EXPORT_UNITS}"`, '$.units', { expected: PROFILE_EXPORT_UNITS, actual: document.units });
  }
  if (!isValidIsoUtc(document.createdAt)) {
    return refusal(CODES.INVALID_PROFILE, 'createdAt must be an ISO-8601 UTC string', '$.createdAt', { reason: 'INVALID_CREATED_AT' });
  }
  if (!isBoundedId(document.engineVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'engineVersion must be a bounded identifier', '$.engineVersion', { reason: 'INVALID_ENGINE_VERSION' });
  }
  if (typeof document.checksum !== 'string' || !HEX64.test(document.checksum)) {
    return refusal(CODES.CHECKSUM_MISMATCH, 'Document checksum must be 64 lowercase hex characters', '$.checksum', { reason: 'CHECKSUM_INVALID' });
  }
  if (documentDepthExceeds(document, limits.maxDepth)) {
    return refusal(CODES.DEPTH_EXCEEDED, `Profile export depth exceeds ${limits.maxDepth}`, '$');
  }
  let canonicalBytes;
  let expectedChecksum;
  try {
    const withoutChecksum = {};
    for (const key of Object.keys(document)) {
      if (key === 'checksum') continue;
      withoutChecksum[key] = document[key];
    }
    expectedChecksum = checkpointDigest(withoutChecksum);
    canonicalBytes = utf8ByteLength(canonicalCheckpointJSON(document));
  } catch (error) {
    const message = error && error.message ? error.message : 'invalid';
    const code = /non-finite/i.test(message) ? CODES.INVALID_LITERAL : CODES.INVALID_PROFILE;
    return refusal(code, `Profile export is not canonical JSON: ${message}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  if (canonicalBytes > limits.maxFileBytes) {
    return refusal(CODES.FILE_TOO_LARGE, `Profile export exceeds ${limits.maxFileBytes} canonical bytes`, '$', { bytes: canonicalBytes, limit: limits.maxFileBytes });
  }
  if (expectedChecksum !== document.checksum) {
    return refusal(
      CODES.CHECKSUM_MISMATCH,
      'Profile export document checksum does not match SDA-CJSON-1/SHA-256',
      '$.checksum',
      { expected: expectedChecksum, actual: document.checksum },
    );
  }
  return { ok: true, document, expectedChecksum, limits };
}

/**
 * Validate an already-parsed export document. Reads the envelope/version
 * checks before interpreting integrity/checksum, recomputes the document
 * SHA-256, then validates profile/history/reserved keys/aggregates/telemetry
 * and identity options (`engineVersion`, `expectedProfileId`, `playerId`,
 * `limits`). Returns frozen copies only after full validation succeeds.
 */
export function validateProfileExportDocument(rawDocument, options = {}) {
  if (!isPlainObject(options)) options = {};
  const envelope = validateDocumentEnvelope(rawDocument, options);
  if (!envelope.ok) return envelope;
  const { document, expectedChecksum, limits } = envelope;
  const profilePath = '$.profile';
  const profileInput = document.profile;
  const profileInspected = inspectPlainRecord(profileInput);
  if (!profileInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Profile section must be a plain object', profilePath, { reason: profileInspected.reason });
  }
  for (const name of profileInspected.names) {
    if (!PROFILE_FIELDS.has(name)) {
      return refusal(CODES.INVALID_PROFILE, `Unknown profile field "${name}"`, `${profilePath}.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  for (const field of ['profileId', 'sourceCategory', 'activeVersionId', 'activation', 'versions', 'reservedKeys']) {
    if (!profileInspected.fields.has(field)) {
      return refusal(CODES.MISSING_FIELD, `Profile requires field "${field}"`, `${profilePath}.${field}`);
    }
  }
  const profileId = profileInput.profileId;
  if (!isBoundedId(profileId)) {
    return refusal(CODES.INVALID_PROFILE, 'profileId must be a bounded identifier', `${profilePath}.profileId`, { reason: 'INVALID_PROFILE_ID' });
  }
  if (!SOURCE_CATEGORY_VALUES.has(profileInput.sourceCategory)) {
    return refusal(CODES.INVALID_PROFILE, 'profile.sourceCategory is invalid', `${profilePath}.sourceCategory`, { reason: 'INVALID_SOURCE_CATEGORY' });
  }
  const rawVersions = profileInput.versions;
  if (!Array.isArray(rawVersions) || rawVersions.length === 0) {
    return refusal(CODES.INVALID_PROFILE, 'profile.versions must be a non-empty array', `${profilePath}.versions`, { reason: 'VERSIONS_REQUIRED' });
  }
  if (rawVersions.length > (limits.maxVersions ?? LIMITS.maxVersions)) {
    return refusal(CODES.HISTORY_TOO_DEEP, `Profile history contains ${rawVersions.length} versions, limit ${limits.maxVersions ?? LIMITS.maxVersions}`, `${profilePath}.versions`, { count: rawVersions.length, limit: limits.maxVersions ?? LIMITS.maxVersions });
  }
  const reservedFailure = validateReservedKeysMap(profileInput.reservedKeys, `${profilePath}.reservedKeys`);
  if (reservedFailure) return reservedFailure;
  if (profileInput.playerId !== undefined && profileInput.playerId !== null && !isBoundedId(profileInput.playerId)) {
    return refusal(CODES.INVALID_PROFILE, 'profile.playerId must be null or a bounded identifier', `${profilePath}.playerId`, { reason: 'INVALID_PLAYER_ID' });
  }

  const versions = [];
  const byId = new Map();
  let rootCount = 0;
  let maxDepthObserved = 0;
  for (let index = 0; index < rawVersions.length; index += 1) {
    const checked = validateVersionDocument(rawVersions[index], {
      profileId,
      index,
      pathPrefix: profilePath,
      limits,
    });
    if (!checked.ok) return checked;
    const version = checked.version;
    if (byId.has(version.versionId)) {
      return refusal(CODES.INVALID_PROFILE, `Duplicate versionId "${version.versionId}"`, `${profilePath}.versions[${index}].versionId`, { reason: 'DUPLICATE_VERSION_ID' });
    }
    if (version.parentVersionId === null) {
      rootCount += 1;
      if (version.depth !== 0) {
        return refusal(CODES.INVALID_PROFILE, 'Base version depth must be 0', `${profilePath}.versions[${index}].depth`, { reason: 'BASE_DEPTH_MISMATCH' });
      }
    } else {
      const parent = byId.get(version.parentVersionId);
      if (!parent) {
        return refusal(
          CODES.HISTORY_INCOMPLETE,
          `Version "${version.versionId}" parent "${version.parentVersionId}" is missing or appears later`,
          `${profilePath}.versions[${index}].parentVersionId`,
          { versionId: version.versionId, parentVersionId: version.parentVersionId, index },
          { reason: 'MISSING_PARENT_VERSION' },
        );
      }
      if (version.depth !== parent.depth + 1) {
        return refusal(CODES.INVALID_PROFILE, `Version "${version.versionId}" depth does not follow parent`, `${profilePath}.versions[${index}].depth`, { reason: 'DEPTH_MISMATCH', versionId: version.versionId });
      }
      for (const field of ['engineVersion', 'schemaVersion', 'catalogVersion', 'units']) {
        if (version[field] !== parent[field]) {
          const code = field === 'engineVersion' ? CODES.ENGINE_INCOMPATIBLE
            : field === 'units' ? CODES.UNIT_MISMATCH
              : field === 'schemaVersion' ? CODES.SCHEMA_TOO_NEW : CODES.CATALOG_UNSUPPORTED;
          return refusal(code, `Profile chain cannot mix ${field}`, `${profilePath}.versions[${index}].${field}`, { versionId: version.versionId, parentVersionId: parent.versionId });
        }
      }
      if (deltaParametersMismatch(parent, version)) {
        return refusal(CODES.INVALID_PROFILE, `Version "${version.versionId}" delta/parameters are inconsistent with its parent`, `${profilePath}.versions[${index}].parameters`, { reason: 'DELTA_INCONSISTENT', versionId: version.versionId });
      }
    }
    if (version.versionId !== version.versionId) continue;
    if (version.depth > maxDepthObserved) maxDepthObserved = version.depth;
    byId.set(version.versionId, version);
    versions.push(version);
  }
  if (rootCount !== 1) {
    return refusal(CODES.HISTORY_INCOMPLETE, 'A complete profile history requires exactly one base version', `${profilePath}.versions`, { reason: 'MULTIPLE_BASE_ROOTS', rootCount });
  }
  // Every version must be reachable from the single root (no dangling branches).
  for (const version of versions) {
    let current = version;
    const seen = new Set();
    while (current.parentVersionId !== null) {
      if (seen.has(current.versionId)) {
        return refusal(CODES.HISTORY_INCOMPLETE, 'Profile history contains a parent cycle', `${profilePath}.versions`, { reason: 'HISTORY_CYCLE' });
      }
      seen.add(current.versionId);
      current = byId.get(current.parentVersionId);
      if (!current) {
        return refusal(CODES.HISTORY_INCOMPLETE, 'Profile history has a missing parent', `${profilePath}.versions`, { reason: 'MISSING_PARENT_VERSION' });
      }
    }
  }
  let activeVersionId = profileInput.activeVersionId;
  if (!isBoundedId(activeVersionId)) {
    return refusal(CODES.INVALID_PROFILE, 'profile.activeVersionId must be a bounded identifier', `${profilePath}.activeVersionId`, { reason: 'INVALID_ACTIVE_VERSION_ID' });
  }
  if (!byId.has(activeVersionId)) {
    return refusal(CODES.MISSING_FIELD, `profile.activeVersionId "${activeVersionId}" is not in versions`, `${profilePath}.activeVersionId`, { reason: 'ACTIVE_VERSION_MISSING' });
  }
  const activeVersion = byId.get(activeVersionId);
  if (activeVersion.sourceCategory !== profileInput.sourceCategory) {
    return refusal(CODES.INVALID_PROFILE, 'profile.sourceCategory does not match the active version sourceCategory', `${profilePath}.sourceCategory`, { reason: 'SOURCE_CATEGORY_MISMATCH' });
  }
  let activation = null;
  if (profileInput.activation !== null) {
    if (!isPlainObject(profileInput.activation)) {
      return refusal(CODES.INVALID_PROFILE, 'profile.activation must be null or a plain object', `${profilePath}.activation`, { reason: 'INVALID_ACTIVATION' });
    }
    const activationChecked = validateActivationRecord({
      profileId,
      body: profileInput.activation,
    });
    if (!activationChecked.ok) {
      return refusal(CODES.INVALID_PROFILE, 'profile.activation metadata is invalid', `${profilePath}.activation`, { storeCode: activationChecked.code, storeReason: activationChecked.reason }, { reason: 'INVALID_ACTIVATION' });
    }
    activation = activationChecked.activation;
    if (activation.profileId !== profileId) {
      return refusal(CODES.IMPORT_PROFILE_MISMATCH, 'Activation metadata belongs to another profile', `${profilePath}.activation.profileId`);
    }
    if (activation.activeVersionId !== activeVersionId) {
      return refusal(CODES.INVALID_PROFILE, 'Activation activeVersionId must equal profile.activeVersionId', `${profilePath}.activation.activeVersionId`, { reason: 'ACTIVATION_TARGET_MISMATCH' });
    }
    if (activation.engineVersion !== document.engineVersion) {
      return refusal(CODES.ENGINE_INCOMPATIBLE, 'Activation engineVersion does not match document engineVersion', `${profilePath}.activation.engineVersion`);
    }
    if (activation.playerId !== null && profileInput.playerId !== undefined
      && profileInput.playerId !== activation.playerId) {
      return refusal(CODES.IMPORT_PLAYER_MISMATCH, 'profile.playerId does not match activation.playerId', `${profilePath}.playerId`);
    }
  }

  // Aggregate validation (recompute counts + indicators from profile/evidence).
  const aggregatesInspected = inspectPlainRecord(document.aggregates);
  if (!aggregatesInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Aggregates section must be a plain object', '$.aggregates', { reason: aggregatesInspected.reason });
  }
  for (const name of aggregatesInspected.names) {
    if (!AGGREGATES_FIELDS.has(name)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Unknown aggregates field "${name}"`, `$.aggregates.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  for (const field of AGGREGATES_FIELDS) {
    if (!aggregatesInspected.fields.has(field)) {
      return refusal(CODES.MISSING_FIELD, `Aggregates require field "${field}"`, `$.aggregates.${field}`);
    }
  }
  const countsInput = document.aggregates.counts;
  if (!isPlainObject(countsInput)) {
    return refusal(CODES.AGGREGATE_MISMATCH, 'aggregates.counts must be a plain object', '$.aggregates.counts', { reason: 'INVALID_COUNTS' });
  }
  const expectedCounts = computeExpectedCounts({ versions, reservedKeys: profileInput.reservedKeys });
  for (const field of COUNT_FIELDS) {
    if (!hasOwn(countsInput, field)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `aggregates.counts is missing "${field}"`, `$.aggregates.counts.${field}`, { reason: 'COUNTS_MISSING' });
    }
    if (!isNonNegativeSafeInteger(countsInput[field]) || countsInput[field] !== expectedCounts[field]) {
      return refusal(CODES.AGGREGATE_MISMATCH, `aggregates.counts.${field} does not match recomputed ${expectedCounts[field]}`, `$.aggregates.counts.${field}`, { expected: expectedCounts[field], actual: countsInput[field] });
    }
  }
  for (const name of Object.keys(countsInput)) {
    if (!COUNT_FIELDS.includes(name)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Unknown aggregates.counts field "${name}"`, `$.aggregates.counts.${name}`, { reason: 'UNKNOWN_COUNT_FIELD' });
    }
  }
  const rawEvidenceRows = document.aggregates.evidence;
  if (!Array.isArray(rawEvidenceRows)) {
    return refusal(CODES.AGGREGATE_MISMATCH, 'aggregates.evidence must be an array', '$.aggregates.evidence', { reason: 'INVALID_EVIDENCE_ROWS' });
  }
  if (rawEvidenceRows.length > (limits.maxEvidenceRows ?? LIMITS.maxEvidenceRows)) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Aggregate evidence rows exceed ${limits.maxEvidenceRows ?? LIMITS.maxEvidenceRows}`, '$.aggregates.evidence', { reason: 'EVIDENCE_LIMIT_EXCEEDED', count: rawEvidenceRows.length, limit: limits.maxEvidenceRows ?? LIMITS.maxEvidenceRows });
  }
  const evidenceVersionId = activeVersionId;
  const evidenceRows = [];
  const seenEvidenceKeys = new Set();
  for (let index = 0; index < rawEvidenceRows.length; index += 1) {
    const rowPath = `$.aggregates.evidence[${index}]`;
    const row = rawEvidenceRows[index];
    const rowInspected = inspectPlainRecord(row);
    if (!rowInspected.ok) {
      return refusal(CODES.AGGREGATE_MISMATCH, 'Aggregate evidence row must be a plain object', rowPath, { reason: 'INVALID_EVIDENCE_ROW' });
    }
    for (const name of rowInspected.names) {
      if (!EVIDENCE_ROW_FIELDS.has(name)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Unknown aggregate evidence row field "${name}"`, `${rowPath}.${name}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    for (const field of EVIDENCE_ROW_FIELDS) {
      if (!rowInspected.fields.has(field)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence row is missing "${field}"`, `${rowPath}.${field}`, { reason: 'EVIDENCE_ROW_FIELD_MISSING' });
      }
    }
    const key = row.key;
    if (isReservedParameterKey(key)) {
      return refusal(CODES.RESERVED_KEY_IN_V1, `Reserved parameter "${key}" cannot have aggregate evidence in V1`, `${rowPath}.key`, { key });
    }
    if (!isV1ParameterKey(key)) {
      return refusal(CODES.UNKNOWN_PARAMETER, `Unknown aggregate evidence key "${String(key)}"`, `${rowPath}.key`, { key: typeof key === 'string' ? key : null });
    }
    if (seenEvidenceKeys.has(key)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Duplicate aggregate evidence row for "${key}"`, `${rowPath}.key`, { reason: 'DUPLICATE_EVIDENCE_KEY', key });
    }
    seenEvidenceKeys.add(key);
    const definition = getParameter(key);
    if (row.unit !== definition.unit) {
      return refusal(CODES.UNIT_MISMATCH, `Aggregate evidence unit for "${key}" must be "${definition.unit}"`, `${rowPath}.unit`, { key, expected: definition.unit, actual: row.unit });
    }
    if (row.versionId !== evidenceVersionId) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence row versionId must match active version "${evidenceVersionId}"`, `${rowPath}.versionId`, { reason: 'EVIDENCE_VERSION_MISMATCH', expected: evidenceVersionId, actual: row.versionId });
    }
    if (!EVIDENCE_STATE_VALUES.has(row.state)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence state for "${key}" is invalid`, `${rowPath}.state`, { reason: 'INVALID_EVIDENCE_STATE', key });
    }
    if (!isNonNegativeSafeInteger(row.effectiveCount)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence effectiveCount for "${key}" is invalid`, `${rowPath}.effectiveCount`, { reason: 'INVALID_EFFECTIVE_COUNT', key });
    }
    if (row.quality !== null && (!isFiniteNumber(row.quality) || row.quality < 0 || row.quality > 1)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence quality for "${key}" is invalid`, `${rowPath}.quality`, { reason: 'INVALID_QUALITY', key });
    }
    if (row.uncertainty !== null && (typeof row.uncertainty !== 'string' || !UNCERTAINTY_VALUES.has(row.uncertainty))) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence uncertainty for "${key}" is invalid`, `${rowPath}.uncertainty`, { reason: 'INVALID_UNCERTAINTY', key });
    }
    if (!Array.isArray(row.sourceSegments)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence sourceSegments for "${key}" is invalid`, `${rowPath}.sourceSegments`, { reason: 'INVALID_SOURCE_SEGMENTS', key });
    }
    if (row.sourceSegments.length > (limits.maxEvidenceSourceSegments ?? LIMITS.maxEvidenceSourceSegments)) {
      return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Aggregate evidence sourceSegments for "${key}" exceeds ${limits.maxEvidenceSourceSegments ?? LIMITS.maxEvidenceSourceSegments}`, `${rowPath}.sourceSegments`, { reason: 'EVIDENCE_LIMIT_EXCEEDED', key });
    }
    for (const segmentId of row.sourceSegments) {
      if (!isBoundedId(segmentId)) {
        return refusal(CODES.INVALID_PROFILE, `Aggregate evidence source segment for "${key}" is invalid`, `${rowPath}.sourceSegments`, { reason: 'INVALID_SOURCE_ID' });
      }
    }
    if (row.reason !== null && !isBoundedId(row.reason, PROFILE_LIMITS.reasonCodeUnits)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence reason for "${key}" is invalid`, `${rowPath}.reason`, { reason: 'INVALID_REASON', key });
    }
    evidenceRows.push(freezeClone(row));
  }
  for (const key of V1_PARAMETER_KEYS) {
    if (!seenEvidenceKeys.has(key)) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence rows are missing V1 key "${key}"`, '$.aggregates.evidence', { reason: 'EVIDENCE_ROW_MISSING', key });
    }
  }
  if (evidenceRows.length !== V1_PARAMETER_KEYS.length) {
    return refusal(CODES.AGGREGATE_MISMATCH, `Aggregate evidence must contain exactly ${V1_PARAMETER_KEYS.length} V1 key rows`, '$.aggregates.evidence', { reason: 'EVIDENCE_ROW_COUNT' });
  }
  const expectedIndicators = buildIndicators({
    versions,
    activeVersionId,
    reservedKeys: profileInput.reservedKeys,
  }, evidenceRows);
  const rawIndicators = document.aggregates.indicators;
  if (!Array.isArray(rawIndicators)) {
    return refusal(CODES.AGGREGATE_MISMATCH, 'aggregates.indicators must be an array', '$.aggregates.indicators', { reason: 'INVALID_INDICATORS' });
  }
  if (rawIndicators.length !== expectedIndicators.length) {
    return refusal(CODES.AGGREGATE_MISMATCH, 'aggregates.indicators row count does not match the V1 catalog', '$.aggregates.indicators', { expected: expectedIndicators.length, actual: rawIndicators.length });
  }
  for (let index = 0; index < rawIndicators.length; index += 1) {
    const row = rawIndicators[index];
    const rowPath = `$.aggregates.indicators[${index}]`;
    if (!isPlainObject(row)) {
      return refusal(CODES.AGGREGATE_MISMATCH, 'Indicator row must be a plain object', rowPath, { reason: 'INVALID_INDICATOR' });
    }
    for (const name of Object.keys(row)) {
      if (!INDICATOR_FIELDS.has(name)) {
        return refusal(CODES.AGGREGATE_MISMATCH, `Unknown indicator field "${name}"`, `${rowPath}.${name}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (!deepEqualJSON(row, expectedIndicators[index])) {
      return refusal(CODES.AGGREGATE_MISMATCH, `Indicator row ${index} does not match recomputed values`, rowPath, { expected: expectedIndicators[index], actual: row });
    }
  }

  // Telemetry validation (raw events only by explicit opt-in, cap 512).
  const telemetryInspected = inspectPlainRecord(document.telemetry);
  if (!telemetryInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'Telemetry section must be a plain object', '$.telemetry', { reason: telemetryInspected.reason });
  }
  for (const name of telemetryInspected.names) {
    if (!TELEMETRY_FIELDS.has(name)) {
      return refusal(CODES.INVALID_PROFILE, `Unknown telemetry field "${name}"`, `$.telemetry.${name}`, { reason: 'UNKNOWN_FIELD' });
    }
  }
  for (const field of TELEMETRY_FIELDS) {
    if (!telemetryInspected.fields.has(field)) {
      return refusal(CODES.MISSING_FIELD, `Telemetry requires field "${field}"`, `$.telemetry.${field}`);
    }
  }
  const telemetry = document.telemetry;
  if (typeof telemetry.included !== 'boolean') {
    return refusal(CODES.INVALID_PROFILE, 'telemetry.included must be boolean', '$.telemetry.included', { reason: 'INVALID_TELEMETRY_INCLUDED' });
  }
  if (!isNonNegativeSafeInteger(telemetry.rawEventCount)) {
    return refusal(CODES.INVALID_PROFILE, 'telemetry.rawEventCount must be a non-negative safe integer', '$.telemetry.rawEventCount', { reason: 'INVALID_RAW_EVENT_COUNT' });
  }
  if (!Array.isArray(telemetry.segmentIds)) {
    return refusal(CODES.INVALID_PROFILE, 'telemetry.segmentIds must be an array', '$.telemetry.segmentIds', { reason: 'INVALID_SEGMENT_IDS' });
  }
  if (telemetry.segmentIds.length > (limits.maxTelemetrySegmentIds ?? LIMITS.maxTelemetrySegmentIds)) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Telemetry segment references exceed ${limits.maxTelemetrySegmentIds ?? LIMITS.maxTelemetrySegmentIds}`, '$.telemetry.segmentIds', { count: telemetry.segmentIds.length, limit: limits.maxTelemetrySegmentIds ?? LIMITS.maxTelemetrySegmentIds });
  }
  const telemetrySegments = new Set();
  for (let index = 0; index < telemetry.segmentIds.length; index += 1) {
    const id = telemetry.segmentIds[index];
    if (!isBoundedId(id)) {
      return refusal(CODES.INVALID_PROFILE, 'telemetry.segmentIds entries must be bounded identifiers', `$.telemetry.segmentIds[${index}]`, { reason: 'INVALID_SEGMENT_ID' });
    }
    if (telemetrySegments.has(id)) {
      return refusal(CODES.INVALID_PROFILE, `telemetry.segmentIds contains duplicate id "${id}"`, `$.telemetry.segmentIds[${index}]`, { reason: 'DUPLICATE_SEGMENT_ID' });
    }
    telemetrySegments.add(id);
  }
  if (!Array.isArray(telemetry.events)) {
    return refusal(CODES.INVALID_PROFILE, 'telemetry.events must be an array', '$.telemetry.events', { reason: 'INVALID_RAW_EVENTS' });
  }
  const maxEvents = limits.maxTelemetryEvents ?? LIMITS.maxTelemetryEvents;
  if (telemetry.rawEventCount > maxEvents) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Raw telemetry event count ${telemetry.rawEventCount} exceeds ${maxEvents}`, '$.telemetry.rawEventCount', { count: telemetry.rawEventCount, limit: maxEvents });
  }
  if (telemetry.events.length > maxEvents) {
    return refusal(CODES.TELEMETRY_LIMIT_EXCEEDED, `Raw telemetry events exceed ${maxEvents}`, '$.telemetry.events', { count: telemetry.events.length, limit: maxEvents });
  }
  if (!telemetry.included) {
    if (telemetry.rawEventCount !== 0 || telemetry.events.length !== 0) {
      return refusal(CODES.INVALID_PROFILE, 'telemetry.included=false requires rawEventCount 0 and no events', '$.telemetry', { reason: 'RAW_TELEMETRY_INCONSISTENT' });
    }
  } else {
    if (telemetry.rawEventCount !== telemetry.events.length) {
      return refusal(CODES.INVALID_PROFILE, 'telemetry.rawEventCount must equal the raw events length', '$.telemetry.rawEventCount', { reason: 'RAW_EVENT_COUNT_MISMATCH' });
    }
    for (let index = 0; index < telemetry.events.length; index += 1) {
      const event = telemetry.events[index];
      if (!isPlainObject(event) && !Array.isArray(event)) {
        return refusal(CODES.INVALID_PROFILE, 'Raw telemetry events must be JSON objects or arrays', `$.telemetry.events[${index}]`, { reason: 'INVALID_RAW_EVENT' });
      }
    }
  }

  // Identity checks (after full document validation, before any store write).
  if (options.expectedProfileId !== undefined && options.expectedProfileId !== null
    && options.expectedProfileId !== profileId) {
    return refusal(CODES.IMPORT_PROFILE_MISMATCH, `Document profileId "${profileId}" does not match expected "${options.expectedProfileId}"`, `${profilePath}.profileId`, { expected: options.expectedProfileId, actual: profileId });
  }
  if (options.engineVersion !== undefined && options.engineVersion !== null) {
    if (!isBoundedId(options.engineVersion)) {
      return refusal(CODES.ENGINE_INCOMPATIBLE, 'options.engineVersion must be a bounded identifier', 'engineVersion', { reason: 'INVALID_ENGINE_VERSION' });
    }
    if (document.engineVersion !== options.engineVersion) {
      return refusal(CODES.ENGINE_INCOMPATIBLE, `Document engineVersion "${document.engineVersion}" is incompatible with "${options.engineVersion}"`, '$.engineVersion', { expected: options.engineVersion, actual: document.engineVersion });
    }
    for (const version of versions) {
      if (version.engineVersion !== options.engineVersion) {
        return refusal(CODES.ENGINE_INCOMPATIBLE, `Profile version "${version.versionId}" engineVersion "${version.engineVersion}" is incompatible with "${options.engineVersion}"`, '$.profile.versions', { versionId: version.versionId, expected: options.engineVersion, actual: version.engineVersion });
      }
    }
  }
  const docPlayerId = profileInput.playerId !== undefined && profileInput.playerId !== null
    ? profileInput.playerId
    : (activation ? activation.playerId : null);
  if (options.playerId !== undefined && options.playerId !== null) {
    if (!isBoundedId(options.playerId)) {
      return refusal(CODES.IMPORT_PLAYER_MISMATCH, 'options.playerId must be a bounded identifier', 'playerId', { reason: 'INVALID_PLAYER_ID' });
    }
    if (docPlayerId !== options.playerId) {
      return refusal(CODES.IMPORT_PLAYER_MISMATCH, 'Profile document belongs to another player', `${profilePath}.playerId`, { expected: options.playerId, actual: docPlayerId });
    }
  }

  let normalized;
  try {
    normalized = clonePlain(document);
  } catch (error) {
    return refusal(CODES.INVALID_PROFILE, `Profile export cannot be cloned: ${error && error.message ? error.message : 'invalid'}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  const frozenDocument = deepFreeze(normalized);
  return success(PROFILE_TRANSFER_STATUSES.VALID, {
    document: frozenDocument,
    checksum: frozenDocument.checksum,
    expectedChecksum,
    format: PROFILE_EXPORT_FORMAT,
    formatVersion: PROFILE_EXPORT_FORMAT_VERSION,
    schemaVersion: PROFILE_EXPORT_SCHEMA_VERSION,
    units: PROFILE_EXPORT_UNITS,
    createdAt: frozenDocument.createdAt,
    engineVersion: frozenDocument.engineVersion,
    profileId,
    profile: frozenDocument.profile,
    versions: frozenDocument.profile.versions,
    activeVersionId,
    sourceCategory: frozenDocument.profile.sourceCategory,
    reservedKeys: frozenDocument.profile.reservedKeys,
    activation,
    playerId: docPlayerId,
    aggregates: frozenDocument.aggregates,
    telemetry: frozenDocument.telemetry,
    counts: frozenDocument.aggregates.counts,
  });
}

/**
 * Strict reader: enforce the 1 MiB byte cap, parse with duplicate-key/trailing/
 * invalid-literal/depth rejection, then run full document validation. Returns
 * validated frozen values only on success; no partial versions/active values.
 */
export function readProfileExport(input, options = {}) {
  if (!isPlainObject(options)) options = {};
  const limits = { ...LIMITS, ...(isPlainObject(options.limits) ? options.limits : {}) };
  const maxBytes = limits.maxFileBytes ?? LIMITS.maxFileBytes;
  let text;
  if (typeof input === 'string') {
    if (utf8ByteLength(input) > maxBytes) {
      return refusal(CODES.FILE_TOO_LARGE, `Profile export exceeds ${maxBytes} bytes`, '$', { limit: maxBytes });
    }
    text = input;
  } else if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) {
      return refusal(CODES.FILE_TOO_LARGE, `Profile export exceeds ${maxBytes} bytes`, '$', { limit: maxBytes, bytes: input.byteLength });
    }
    const decoded = decodeUtf8Strict(input);
    if (decoded === null) {
      return refusal(CODES.PARSE_ERROR, 'Profile export is not valid UTF-8', '$');
    }
    text = decoded;
  } else {
    return refusal(CODES.PARSE_ERROR, 'Profile export input must be text or UTF-8 bytes', '$', { reason: 'NON_TEXT_INPUT' });
  }
  const parsed = parseStrictJSON(text, limits);
  if (!parsed.ok) return parsed;
  return validateProfileExportDocument(parsed.value, { ...options, limits });
}

/* -------------------------------------------------------------------------- */
/* V1 -> V2 profile document migration (§8.3)                                 */
/* -------------------------------------------------------------------------- */

function cloneAndResealVersionV2(version, addedDefaults) {
  const content = clonePlain(version);
  delete content.checksum;
  content.schemaVersion = PROFILE_EXPORT_V2_SCHEMA_VERSION;
  content.catalogVersion = PARAMETER_CATALOG_VERSION;
  for (const key of Object.keys(addedDefaults)) {
    const entry = addedDefaults[key];
    content.parameters[key] = entry.value;
    content.evidenceByParameter[key] = {
      key,
      unit: entry.unit,
      origin: 'DEFAULT',
      reason: 'CATALOG_DEFAULT',
      segmentId: null,
      interventionId: null,
      evidence: null,
      defaulted: true,
    };
  }
  return sealProfileVersionRecord(content);
}

/**
 * Explicit pure V1->V2 profile document migration: preserves every V1 value,
 * unit and provenance; optional `v2CatalogDefaults` supplies catalog defaults
 * for newly opened keys, marked `DEFAULT`/`CATALOG_DEFAULT` with no fabricated
 * evidence/confidence/uncertainty; reserved keys remain null with
 * `RESERVED_UNSET`; `migratedFrom` retains the complete V1 document and original
 * checksum. The migration is not a V2 runtime reader/writer; V1 export/import
 * stays schema version 1.
 */
export function migrateProfileDocumentV1ToV2(documentInput, options = {}) {
  if (!isPlainObject(options)) {
    return refusal(CODES.INVALID_PROFILE, 'Migration options must be a plain object', '$', { reason: 'INVALID_REQUEST' });
  }
  if (hasOwn(options, 'catalogVersion') || hasOwn(options, 'targetCatalogVersion')
    || hasOwn(options, 'useCatalogV2')) {
    return migrateProfileDocumentV1ToV2Catalog(documentInput, options);
  }
  const v1Check = validateProfileExportDocument(documentInput, {
    ...(options.engineVersion !== undefined ? { engineVersion: options.engineVersion } : {}),
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
  });
  if (!v1Check.ok) return v1Check;
  const v1Document = v1Check.document;
  const rawDefaults = options.v2CatalogDefaults ?? {};
  const defaultsInspected = inspectPlainRecord(rawDefaults);
  if (!defaultsInspected.ok) {
    return refusal(CODES.INVALID_PROFILE, 'v2CatalogDefaults must be a plain object', 'v2CatalogDefaults', { reason: 'INVALID_V2_DEFAULTS' });
  }
  const addedDefaults = {};
  for (const key of defaultsInspected.names) {
    const entry = defaultsInspected.fields.get(key);
    if (!isReservedParameterKey(key)) {
      const code = isV1ParameterKey(key) ? CODES.INVALID_PROFILE : CODES.UNKNOWN_PARAMETER;
      return refusal(code, `v2CatalogDefaults key "${key}" is not a reserved catalog slot`, `v2CatalogDefaults.${key}`, { reason: 'DEFAULT_KEY_INVALID', key });
    }
    const entryInspected = inspectPlainRecord(entry);
    if (!entryInspected.ok || !isFiniteNumber(entryInspected.fields.get('value'))) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults.${key} requires a finite value`, `v2CatalogDefaults.${key}`, { reason: 'INVALID_DEFAULT_VALUE' });
    }
    const unit = entryInspected.fields.get('unit');
    if (typeof unit !== 'string' || unit.length === 0 || unit.length > 64 || CONTROL_CHARS.test(unit)) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults.${key} requires a unit`, `v2CatalogDefaults.${key}.unit`, { reason: 'INVALID_DEFAULT_UNIT' });
    }
    addedDefaults[key] = { value: entryInspected.fields.get('value'), unit };
  }
  const addedKeys = Object.keys(addedDefaults).sort(compareCodeUnits);
  const v2Versions = [];
  for (const version of v1Document.profile.versions) {
    for (const key of addedKeys) {
      if (hasOwn(version.parameters, key) || hasOwn(version.evidenceByParameter, key)) {
        return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `Version "${version.versionId}" already contains migration key "${key}"`, 'profile.versions', { reason: 'DEFAULT_KEY_CONFLICT', key });
      }
    }
    v2Versions.push(cloneAndResealVersionV2(version, addedDefaults));
  }
  const remainingReservedKeys = {};
  const reservedKeyStates = {};
  for (const key of RESERVED_PARAMETER_KEYS) {
    if (!hasOwn(addedDefaults, key)) {
      remainingReservedKeys[key] = null;
      reservedKeyStates[key] = 'RESERVED_UNSET';
    }
  }
  const keyStates = {};
  for (const key of V1_PARAMETER_KEYS) {
    keyStates[key] = { state: 'SUPPORTED', origin: 'INHERITED_V1' };
  }
  for (const key of addedKeys) {
    keyStates[key] = { state: 'DEFAULT_ONLY', origin: 'DEFAULT' };
  }
  for (const key of Object.keys(remainingReservedKeys)) {
    keyStates[key] = { state: 'RESERVED', origin: 'UNSET' };
  }
  const activeVersionId = v1Document.profile.activeVersionId;
  const activeVersion = v2Versions.find((version) => version.versionId === activeVersionId);
  const v1EvidenceRows = v1Document.aggregates.evidence;
  const v2EvidenceRows = [];
  for (const row of v1EvidenceRows) {
    v2EvidenceRows.push(clonePlain(row));
  }
  for (const key of addedKeys) {
    v2EvidenceRows.push({
      key,
      unit: addedDefaults[key].unit,
      versionId: activeVersionId,
      state: EVIDENCE_STATES.NO_EVIDENCE,
      effectiveCount: 0,
      quality: null,
      uncertainty: null,
      sourceSegments: [],
      reason: 'CATALOG_DEFAULT',
    });
  }
  const v2Profile = {
    profileId: v1Document.profile.profileId,
    sourceCategory: v1Document.profile.sourceCategory,
    activeVersionId,
    activation: v1Document.profile.activation,
    versions: v2Versions,
    reservedKeys: remainingReservedKeys,
    playerId: v1Document.profile.playerId ?? null,
    catalogVersion: PARAMETER_CATALOG_VERSION,
    keyStates,
    reservedKeyStates,
  };
  const parameterCount = v2Versions.reduce((sum, version) => sum + Object.keys(version.parameters).length, 0);
  const v2Counts = {
    ...v1Document.aggregates.counts,
    parameters: parameterCount,
    reservedParameters: Object.keys(remainingReservedKeys).length,
  };
  const v2Indicators = [];
  for (const indicator of v1Document.aggregates.indicators) {
    v2Indicators.push(clonePlain(indicator));
  }
  for (const key of addedKeys) {
    v2Indicators.push({
      id: key,
      unit: addedDefaults[key].unit,
      state: EVIDENCE_STATES.NO_EVIDENCE,
      value: activeVersion.parameters[key],
      sampleSize: 0,
      reason: 'CATALOG_DEFAULT',
    });
  }
  const v2Content = {
    format: PROFILE_EXPORT_FORMAT,
    formatVersion: 1,
    schemaVersion: PROFILE_EXPORT_V2_SCHEMA_VERSION,
    units: PROFILE_EXPORT_UNITS,
    createdAt: v1Document.createdAt,
    engineVersion: v1Document.engineVersion,
    profile: v2Profile,
    aggregates: {
      counts: v2Counts,
      indicators: v2Indicators,
      evidence: v2EvidenceRows,
    },
    telemetry: clonePlain(v1Document.telemetry),
    migratedFrom: {
      format: PROFILE_EXPORT_FORMAT,
      formatVersion: 1,
      schemaVersion: 1,
      checksum: v1Document.checksum,
      addedDefaults: clonePlain(addedDefaults),
      document: clonePlain(v1Document),
    },
  };
  let document;
  try {
    document = sealProfileExportDocument(v2Content);
  } catch (error) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `V2 migration document cannot be canonicalized: ${error && error.message ? error.message : 'invalid'}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  return success(PROFILE_TRANSFER_STATUSES.MIGRATED, {
    document,
    checksum: document.checksum,
    schemaVersion: PROFILE_EXPORT_V2_SCHEMA_VERSION,
    catalogVersion: PARAMETER_CATALOG_VERSION,
    addedDefaultKeys: addedKeys,
    preservedV1Checksum: v1Document.checksum,
  });
}

const V2_MIGRATION_OPTION_FIELDS = new Set([
  'engineVersion', 'limits', 'expectedProfileId', 'playerId',
  'strategy', 'missingKeyStrategy', 'v2CatalogDefaults',
  'catalogVersion', 'targetCatalogVersion', 'useCatalogV2',
]);
const V2_MIGRATION_ATOMIC_OPTION_FIELDS = new Set([
  ...V2_MIGRATION_OPTION_FIELDS,
  'repository', 'transactionPort', 'port', 'targetKey', 'targetStore', 'writeOptions',
]);

function parseV2MigrationOptions(options) {
  if (!isPlainObject(options)) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'Migration options must be a plain object', '$', { reason: 'INVALID_REQUEST' });
  }
  for (const name of Object.keys(options)) {
    if (!V2_MIGRATION_OPTION_FIELDS.has(name)) {
      return refusal(CODES.MIGRATION_OPTIONS_INVALID, `Unknown V2 migration option "${name}"`, name, { reason: 'UNKNOWN_FIELD', field: name });
    }
  }
  if (options.catalogVersion !== undefined && options.catalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'Explicit V2 catalog migration requires catalogVersion 2', 'catalogVersion', { reason: 'CATALOG_VERSION_UNSUPPORTED' });
  }
  if (options.targetCatalogVersion !== undefined && options.targetCatalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'Explicit V2 catalog migration requires targetCatalogVersion 2', 'targetCatalogVersion', { reason: 'CATALOG_VERSION_UNSUPPORTED' });
  }
  if (options.useCatalogV2 !== undefined && options.useCatalogV2 !== true) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'useCatalogV2 must be true when provided', 'useCatalogV2', { reason: 'INVALID_OPTION_VALUE' });
  }
  const hasStrategy = hasOwn(options, 'strategy') && options.strategy !== undefined;
  const hasMissing = hasOwn(options, 'missingKeyStrategy') && options.missingKeyStrategy !== undefined;
  if (hasStrategy && hasMissing && options.strategy !== options.missingKeyStrategy) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'strategy and missingKeyStrategy disagree', 'strategy', { reason: 'STRATEGY_CONFLICT' });
  }
  const rawStrategy = hasMissing ? options.missingKeyStrategy : hasStrategy ? options.strategy : undefined;
  const strategy = rawStrategy === undefined ? V2_MIGRATION_DEFAULT_STRATEGY : rawStrategy;
  if (strategy !== V2_MIGRATION_STRATEGIES.CATALOG_DEFAULTS
    && strategy !== V2_MIGRATION_STRATEGIES.RESERVED_UNSET) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, `Unsupported V2 migration strategy "${String(strategy)}"`, 'strategy', { reason: 'INVALID_STRATEGY' });
  }
  return Object.freeze({
    ok: true,
    strategy,
    engineVersion: options.engineVersion,
    limits: options.limits,
    expectedProfileId: options.expectedProfileId,
    playerId: options.playerId,
    v2CatalogDefaults: options.v2CatalogDefaults,
  });
}

function parseV2CatalogDefaults(rawDefaults) {
  if (rawDefaults === undefined) {
    return { ok: true, normalized: {}, explicitKeys: [] };
  }
  const inspected = inspectPlainRecord(rawDefaults);
  if (!inspected.ok) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'v2CatalogDefaults must be a plain object', 'v2CatalogDefaults', { reason: 'INVALID_V2_DEFAULTS' });
  }
  const names = [...inspected.names].sort(compareCodeUnits);
  const normalized = {};
  const explicitKeys = [];
  for (const key of names) {
    const entry = inspected.fields.get(key);
    if (!hasParameterV2(key)) {
      return refusal(CODES.UNKNOWN_PARAMETER, `Unknown parameter "${key}" in v2CatalogDefaults`, `v2CatalogDefaults.${key}`, { key });
    }
    if (!isV2ReservedKey(key)) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults key "${key}" is not a V2 reserved slot`, `v2CatalogDefaults.${key}`, { reason: 'DEFAULT_KEY_NOT_RESERVED', key });
    }
    const definition = getParameterV2(key);
    const entryInspected = inspectPlainRecord(entry);
    if (!entryInspected.ok) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults.${key} must be a plain object`, `v2CatalogDefaults.${key}`, { reason: 'INVALID_DEFAULT_VALUE' });
    }
    for (const field of entryInspected.names) {
      if (field !== 'value' && field !== 'unit') {
        return refusal(CODES.MIGRATION_OPTIONS_INVALID, `Unknown field "${field}" in v2CatalogDefaults.${key}`, `v2CatalogDefaults.${key}.${field}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    const value = entryInspected.fields.get('value');
    if (!isFiniteNumber(value)) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults.${key} requires a finite value`, `v2CatalogDefaults.${key}.value`, { reason: 'INVALID_DEFAULT_VALUE' });
    }
    const unit = entryInspected.fields.get('unit');
    if (typeof unit !== 'string' || unit.length === 0 || unit.length > 64 || CONTROL_CHARS.test(unit)) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults.${key} requires a unit`, `v2CatalogDefaults.${key}.unit`, { reason: 'INVALID_DEFAULT_UNIT' });
    }
    if (unit !== definition.unit) {
      return refusal(CODES.UNIT_MISMATCH, `v2CatalogDefaults unit for "${key}" must be "${definition.unit}"`, `v2CatalogDefaults.${key}.unit`, { key, expected: definition.unit, actual: unit });
    }
    if (value < definition.min || value > definition.max) {
      return refusal(CODES.VALUE_OUT_OF_RANGE, `v2CatalogDefaults value for "${key}" is outside [${definition.min}, ${definition.max}]`, `v2CatalogDefaults.${key}.value`, { key, value, min: definition.min, max: definition.max });
    }
    if (!Object.is(value, definition.default)) {
      return refusal(CODES.INVALID_PROFILE, `v2CatalogDefaults value for "${key}" must equal the documented catalog default ${definition.default}`, `v2CatalogDefaults.${key}.value`, { reason: 'CATALOG_DEFAULT_MISMATCH', key, expected: definition.default, actual: value });
    }
    normalized[key] = Object.freeze({ value: definition.default, unit: definition.unit });
    explicitKeys.push(key);
  }
  return { ok: true, normalized, explicitKeys };
}

function cloneAndResealVersionV2Catalog(version, defaultEntries) {
  const content = clonePlain(version);
  delete content.checksum;
  content.schemaVersion = V2_PARAMETER_SCHEMA_VERSION;
  content.catalogVersion = V2_PARAMETER_CATALOG_VERSION;
  for (const key of Object.keys(defaultEntries)) {
    const entry = defaultEntries[key];
    content.parameters[key] = entry.value;
    content.evidenceByParameter[key] = {
      key,
      unit: entry.unit,
      origin: 'DEFAULT',
      reason: 'CATALOG_DEFAULT',
      segmentId: null,
      interventionId: null,
      evidence: null,
      defaulted: true,
    };
  }
  return sealProfileVersionRecord(content);
}

/**
 * Explicit pure V1->V2 catalog profile document migration (schemaVersion 2,
 * catalogVersion 2, complete 80-key V2 catalog). Preserves every V1 value,
 * unit, provenance, delta, version identity/depth and history; the original
 * V1 document and version checksums remain available in `migratedFrom` for
 * exact rollback. Default strategy `CATALOG_DEFAULTS` opens all missing V2
 * keys with documented catalog defaults marked DEFAULT/CATALOG_DEFAULT and no
 * fabricated evidence/confidence; `RESERVED_UNSET` leaves R keys null with
 * RESERVED_UNSET (optionally opening only verified catalog-default keys).
 * Never writes or mutates the source document.
 */
export function migrateProfileDocumentV1ToV2Catalog(documentInput, options = {}) {
  const parsedOptions = parseV2MigrationOptions(options);
  if (!parsedOptions.ok) return parsedOptions;
  const strategy = parsedOptions.strategy;
  const defaultsParsed = parseV2CatalogDefaults(parsedOptions.v2CatalogDefaults);
  if (!defaultsParsed.ok) return defaultsParsed;
  const v1Check = validateProfileExportDocument(documentInput, {
    ...(parsedOptions.engineVersion !== undefined ? { engineVersion: parsedOptions.engineVersion } : {}),
    ...(parsedOptions.limits !== undefined ? { limits: parsedOptions.limits } : {}),
    ...(parsedOptions.expectedProfileId !== undefined ? { expectedProfileId: parsedOptions.expectedProfileId } : {}),
    ...(parsedOptions.playerId !== undefined ? { playerId: parsedOptions.playerId } : {}),
  });
  if (!v1Check.ok) return v1Check;
  const v1Document = v1Check.document;

  const effectiveKeySet = new Set(
    strategy === V2_MIGRATION_STRATEGIES.CATALOG_DEFAULTS
      ? V2_RESERVED_PARAMETER_KEYS
      : defaultsParsed.explicitKeys,
  );
  const addedKeys = V2_RESERVED_PARAMETER_KEYS
    .filter((key) => effectiveKeySet.has(key))
    .sort(compareCodeUnits);
  const defaultEntries = {};
  for (const key of addedKeys) {
    const definition = getParameterV2(key);
    defaultEntries[key] = Object.freeze({ value: definition.default, unit: definition.unit });
  }

  const v2Versions = [];
  const versionChecksums = {};
  for (let index = 0; index < v1Document.profile.versions.length; index += 1) {
    const version = v1Document.profile.versions[index];
    for (const key of addedKeys) {
      if (hasOwn(version.parameters, key) || hasOwn(version.evidenceByParameter, key)) {
        return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `Version "${version.versionId}" already contains V2 migration key "${key}"`, 'profile.versions', { reason: 'DEFAULT_KEY_CONFLICT', key });
      }
    }
    versionChecksums[version.versionId] = version.checksum;
    v2Versions.push(cloneAndResealVersionV2Catalog(version, defaultEntries));
  }

  const remainingReservedKeys = {};
  const reservedKeyStates = {};
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    if (!effectiveKeySet.has(key)) {
      remainingReservedKeys[key] = null;
      reservedKeyStates[key] = V2_MIGRATION_MARKERS.RESERVED_UNSET;
    }
  }
  const keyStates = {};
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    if (effectiveKeySet.has(key)) {
      keyStates[key] = { state: V2_MIGRATION_MARKERS.STATE_DEFAULT_ONLY, origin: V2_MIGRATION_MARKERS.ORIGIN_DEFAULT };
    }
  }
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    if (!effectiveKeySet.has(key)) {
      keyStates[key] = { state: V2_MIGRATION_MARKERS.STATE_RESERVED, origin: V2_MIGRATION_MARKERS.ORIGIN_UNSET };
    }
  }
  const v1KeyStates = {};
  for (const key of V1_PARAMETER_KEYS) {
    v1KeyStates[key] = { state: V2_MIGRATION_MARKERS.STATE_SUPPORTED, origin: V2_MIGRATION_MARKERS.ORIGIN_INHERITED_V1 };
  }
  const orderedKeyStates = {};
  for (const key of V2_PARAMETER_SCHEMA_KEYS) {
    if (isV1ParameterKey(key)) orderedKeyStates[key] = v1KeyStates[key];
    else orderedKeyStates[key] = keyStates[key];
  }

  const activeVersionId = v1Document.profile.activeVersionId;
  const activeVersion = v2Versions.find((version) => version.versionId === activeVersionId);
  const v2EvidenceRows = v1Document.aggregates.evidence.map((row) => clonePlain(row));
  for (const key of addedKeys) {
    const definition = getParameterV2(key);
    v2EvidenceRows.push({
      key,
      unit: definition.unit,
      versionId: activeVersionId,
      state: EVIDENCE_STATES.NO_EVIDENCE,
      effectiveCount: 0,
      quality: null,
      uncertainty: null,
      sourceSegments: [],
      reason: 'CATALOG_DEFAULT',
    });
  }
  const v2Indicators = v1Document.aggregates.indicators.map((row) => clonePlain(row));
  for (const key of addedKeys) {
    const definition = getParameterV2(key);
    v2Indicators.push({
      id: key,
      unit: definition.unit,
      state: EVIDENCE_STATES.NO_EVIDENCE,
      value: activeVersion.parameters[key],
      sampleSize: 0,
      reason: 'CATALOG_DEFAULT',
    });
  }
  const v2Profile = {
    profileId: v1Document.profile.profileId,
    sourceCategory: v1Document.profile.sourceCategory,
    activeVersionId,
    activation: clonePlain(v1Document.profile.activation),
    versions: v2Versions,
    reservedKeys: remainingReservedKeys,
    playerId: v1Document.profile.playerId ?? null,
    catalogVersion: V2_PARAMETER_CATALOG_VERSION,
    keyStates: orderedKeyStates,
    reservedKeyStates,
  };
  const parameterCount = v2Versions.reduce((sum, version) => sum + Object.keys(version.parameters).length, 0);
  const v2Counts = {
    ...clonePlain(v1Document.aggregates.counts),
    parameters: parameterCount,
    reservedParameters: Object.keys(remainingReservedKeys).length,
  };
  const v2Content = {
    format: PROFILE_EXPORT_FORMAT,
    formatVersion: 1,
    schemaVersion: V2_PARAMETER_SCHEMA_VERSION,
    catalogVersion: V2_PARAMETER_CATALOG_VERSION,
    units: PROFILE_EXPORT_UNITS,
    createdAt: v1Document.createdAt,
    engineVersion: v1Document.engineVersion,
    profile: v2Profile,
    aggregates: {
      counts: v2Counts,
      indicators: v2Indicators,
      evidence: v2EvidenceRows,
    },
    telemetry: clonePlain(v1Document.telemetry),
    migratedFrom: {
      format: PROFILE_EXPORT_FORMAT,
      formatVersion: 1,
      schemaVersion: PROFILE_EXPORT_SCHEMA_VERSION,
      catalogVersion: PARAMETER_CATALOG_VERSION,
      checksum: v1Document.checksum,
      migrationVersion: PROFILE_V2_MIGRATION_VERSION,
      targetSchemaVersion: V2_PARAMETER_SCHEMA_VERSION,
      targetCatalogVersion: V2_PARAMETER_CATALOG_VERSION,
      strategy,
      v2CatalogDefaults: clonePlain(defaultsParsed.normalized),
      addedDefaultKeys: [...addedKeys],
      versionChecksums: clonePlain(versionChecksums),
      document: clonePlain(v1Document),
    },
  };
  let document;
  try {
    document = sealProfileExportDocument(v2Content);
  } catch (error) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `V2 catalog migration document cannot be canonicalized: ${error && error.message ? error.message : 'invalid'}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  return success(PROFILE_TRANSFER_STATUSES.MIGRATED, {
    document,
    checksum: document.checksum,
    schemaVersion: V2_PARAMETER_SCHEMA_VERSION,
    catalogVersion: V2_PARAMETER_CATALOG_VERSION,
    strategy,
    missingKeyStrategy: strategy,
    addedDefaultKeys: addedKeys,
    preservedV1Checksum: v1Document.checksum,
    sourceChecksum: v1Document.checksum,
    v1VersionChecksums: clonePlain(versionChecksums),
    sourceUntouched: true,
  });
}

/**
 * Roll back an unedited V2 migration result to the exact V1 document stored in
 * `migratedFrom`. Supports both the PBI 343 legacy schema-2/catalog-1 helper
 * documents and full PBI 355 schema-2/catalog-2 catalog migration documents.
 * Any post-migration V2 edit that cannot be represented in V1 (including
 * re-stamped value/provenance/key/aggregate/metadata changes) is refused with
 * `MIGRATION_NOT_REPRESENTABLE`; newer/unsupported schema or catalog versions
 * are refused before interpreting values.
 */
export function rollbackProfileV2ToV1(documentInput) {
  if (!isPlainObject(documentInput)) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 document must be a plain object', '$', { reason: 'INVALID_DOCUMENT' });
  }
  if (!isPositiveSafeInteger(documentInput.schemaVersion)) {
    return refusal(CODES.INVALID_PROFILE, 'V2 schemaVersion is invalid', '$.schemaVersion', { reason: 'INVALID_SCHEMA_VERSION' });
  }
  if (documentInput.schemaVersion > PROFILE_EXPORT_V2_SCHEMA_VERSION) {
    return refusal(CODES.SCHEMA_TOO_NEW, `schemaVersion ${documentInput.schemaVersion} is newer than supported`, '$.schemaVersion', { supported: PROFILE_EXPORT_V2_SCHEMA_VERSION });
  }
  if (documentInput.schemaVersion !== PROFILE_EXPORT_V2_SCHEMA_VERSION) {
    return refusal(CODES.INVALID_PROFILE, 'rollbackProfileV2ToV1 requires schemaVersion 2', '$.schemaVersion', { actual: documentInput.schemaVersion });
  }
  if (hasOwn(documentInput, 'integrityVersion')
    && documentInput.integrityVersion !== PROFILE_EXPORT_INTEGRITY_VERSION) {
    return refusal(CODES.UNSUPPORTED_INTEGRITY, 'Unsupported V2 integrityVersion', '$.integrityVersion', { supported: PROFILE_EXPORT_INTEGRITY_VERSION });
  }
  if (hasOwn(documentInput, 'checksumAlgorithm') && documentInput.checksumAlgorithm !== 'SHA-256') {
    return refusal(CODES.UNSUPPORTED_ALGORITHM, 'Unsupported V2 checksum algorithm', '$.checksumAlgorithm', { supported: 'SHA-256' });
  }
  if (hasOwn(documentInput, 'canonicalization') && documentInput.canonicalization !== 'SDA-CJSON-1') {
    return refusal(CODES.UNSUPPORTED_CANONICALIZATION, 'Unsupported V2 canonicalization', '$.canonicalization', { supported: 'SDA-CJSON-1' });
  }
  const profileSection = isPlainObject(documentInput.profile) ? documentInput.profile : null;
  const topCatalog = hasOwn(documentInput, 'catalogVersion') ? documentInput.catalogVersion : undefined;
  const profileCatalog = profileSection && hasOwn(profileSection, 'catalogVersion')
    ? profileSection.catalogVersion
    : undefined;
  if (topCatalog !== undefined && profileCatalog !== undefined && !Object.is(topCatalog, profileCatalog)) {
    if ((typeof topCatalog === 'number' && topCatalog > V2_PARAMETER_CATALOG_VERSION)
      || (typeof profileCatalog === 'number' && profileCatalog > V2_PARAMETER_CATALOG_VERSION)) {
      return refusal(CODES.CATALOG_TOO_NEW, 'V2 catalogVersion is newer than supported', '$.profile.catalogVersion', { supported: V2_PARAMETER_CATALOG_VERSION });
    }
    return refusal(CODES.CATALOG_UNSUPPORTED, 'V2 catalogVersion is inconsistent between document and profile', '$.profile.catalogVersion');
  }
  const catalogVersion = topCatalog ?? profileCatalog;
  if (!isPositiveSafeInteger(catalogVersion)) {
    return refusal(CODES.CATALOG_UNSUPPORTED, 'V2 catalogVersion is unsupported', '$.profile.catalogVersion');
  }
  if (catalogVersion > V2_PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.CATALOG_TOO_NEW, `Parameter catalog ${catalogVersion} is newer than supported ${V2_PARAMETER_CATALOG_VERSION}`, '$.profile.catalogVersion');
  }
  if (catalogVersion !== PARAMETER_CATALOG_VERSION
    && catalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
    return refusal(CODES.CATALOG_UNSUPPORTED, `Parameter catalog ${catalogVersion} is unsupported`, '$.profile.catalogVersion');
  }
  if (documentInput.format !== PROFILE_EXPORT_FORMAT) {
    return refusal(CODES.INVALID_PROFILE, 'Not a profile export document', '$.format', { reason: 'UNSUPPORTED_FORMAT' });
  }
  if (documentInput.formatVersion !== 1) {
    return refusal(documentInput.formatVersion > 1 ? CODES.FORMAT_VERSION_TOO_NEW : CODES.INVALID_PROFILE, 'Unsupported formatVersion', '$.formatVersion');
  }
  if (documentInput.units !== PROFILE_EXPORT_UNITS) {
    return refusal(CODES.UNIT_MISMATCH, 'V2 units must be SI', '$.units');
  }
  if (typeof documentInput.checksum !== 'string' || !HEX64.test(documentInput.checksum)) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 document checksum is missing or invalid', '$.checksum', { reason: 'CHECKSUM_INVALID' });
  }
  let expectedV2Checksum;
  try {
    expectedV2Checksum = computeProfileExportChecksum(documentInput);
  } catch (error) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `V2 document is not canonical JSON: ${error && error.message ? error.message : 'invalid'}`, '$', { reason: 'NON_JSON_VALUE' });
  }
  if (expectedV2Checksum !== documentInput.checksum) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 document checksum mismatch after migration', '$.checksum', { reason: 'CHECKSUM_MISMATCH' });
  }
  const migratedFrom = documentInput.migratedFrom;
  if (!isPlainObject(migratedFrom) || !isPlainObject(migratedFrom.document)) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 document has no migratedFrom V1 document', '$.migratedFrom', { reason: 'MIGRATED_FROM_MISSING' });
  }
  const v1Document = migratedFrom.document;
  if (migratedFrom.checksum !== v1Document.checksum) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'migratedFrom checksum does not match the V1 document', '$.migratedFrom.checksum', { reason: 'MIGRATED_FROM_CHECKSUM_MISMATCH' });
  }
  let computedV1Checksum;
  try {
    computedV1Checksum = computeProfileExportChecksum(v1Document);
  } catch (error) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'migratedFrom V1 document is not canonical JSON', '$.migratedFrom.document', { reason: 'NON_JSON_VALUE' });
  }
  if (computedV1Checksum !== v1Document.checksum) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'migratedFrom V1 document checksum is invalid', '$.migratedFrom.document.checksum', { reason: 'CHECKSUM_MISMATCH' });
  }
  let rerun;
  if (migratedFrom.migrationVersion === PROFILE_V2_MIGRATION_VERSION) {
    if (catalogVersion !== V2_PARAMETER_CATALOG_VERSION
      || topCatalog !== V2_PARAMETER_CATALOG_VERSION
      || profileCatalog !== V2_PARAMETER_CATALOG_VERSION) {
      return refusal(CODES.CATALOG_UNSUPPORTED, 'V2 catalog migration requires catalogVersion 2 on the document and profile', '$.profile.catalogVersion');
    }
    if (migratedFrom.targetSchemaVersion !== undefined
      && migratedFrom.targetSchemaVersion !== V2_PARAMETER_SCHEMA_VERSION) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration targetSchemaVersion metadata is invalid', '$.migratedFrom.targetSchemaVersion', { reason: 'MIGRATION_TARGET_MISMATCH' });
    }
    if (migratedFrom.targetCatalogVersion !== undefined
      && migratedFrom.targetCatalogVersion !== V2_PARAMETER_CATALOG_VERSION) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration targetCatalogVersion metadata is invalid', '$.migratedFrom.targetCatalogVersion', { reason: 'MIGRATION_TARGET_MISMATCH' });
    }
    if (migratedFrom.schemaVersion !== undefined
      && migratedFrom.schemaVersion !== PROFILE_EXPORT_SCHEMA_VERSION) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration source schemaVersion metadata is invalid', '$.migratedFrom.schemaVersion', { reason: 'MIGRATION_SOURCE_MISMATCH' });
    }
    if (migratedFrom.catalogVersion !== undefined
      && migratedFrom.catalogVersion !== PARAMETER_CATALOG_VERSION) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration source catalogVersion metadata is invalid', '$.migratedFrom.catalogVersion', { reason: 'MIGRATION_SOURCE_MISMATCH' });
    }
    const strategy = migratedFrom.strategy;
    if (strategy !== V2_MIGRATION_STRATEGIES.CATALOG_DEFAULTS
      && strategy !== V2_MIGRATION_STRATEGIES.RESERVED_UNSET) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration metadata has an invalid strategy', '$.migratedFrom.strategy', { reason: 'INVALID_MIGRATION_OPTIONS' });
    }
    if (migratedFrom.v2CatalogDefaults !== undefined && !isPlainObject(migratedFrom.v2CatalogDefaults)) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 migration metadata has invalid v2CatalogDefaults', '$.migratedFrom.v2CatalogDefaults', { reason: 'INVALID_MIGRATION_OPTIONS' });
    }
    rerun = migrateProfileDocumentV1ToV2Catalog(v1Document, {
      strategy,
      ...(migratedFrom.v2CatalogDefaults !== undefined
        ? { v2CatalogDefaults: migratedFrom.v2CatalogDefaults }
        : {}),
    });
  } else if (migratedFrom.migrationVersion === undefined) {
    if (catalogVersion !== PARAMETER_CATALOG_VERSION
      || (topCatalog !== undefined && topCatalog !== PARAMETER_CATALOG_VERSION)) {
      return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'Legacy V2 document has no V2 catalog migration metadata', '$.migratedFrom', { reason: 'MIGRATED_FROM_MIGRATION_MISSING' });
    }
    rerun = migrateProfileDocumentV1ToV2(v1Document, {
      v2CatalogDefaults: isPlainObject(migratedFrom.addedDefaults) ? migratedFrom.addedDefaults : {},
    });
  } else {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `Unsupported migrationVersion "${String(migratedFrom.migrationVersion)}"`, '$.migratedFrom.migrationVersion', { reason: 'UNSUPPORTED_MIGRATION_VERSION' });
  }
  if (!rerun.ok) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, `V1 document cannot be migrated again: ${rerun.message}`, '$.migratedFrom', { reason: rerun.code });
  }
  const actualContent = clonePlain(documentInput);
  delete actualContent.checksum;
  const expectedContent = clonePlain(rerun.document);
  delete expectedContent.checksum;
  if (!deepEqualJSON(actualContent, expectedContent)) {
    return refusal(CODES.MIGRATION_NOT_REPRESENTABLE, 'V2 document has post-migration edits that cannot be represented in V1', '$.profile', { reason: 'POST_MIGRATION_EDIT' });
  }
  const restoredDocument = freezeClone(v1Document);
  return success(PROFILE_TRANSFER_STATUSES.ROLLED_BACK, {
    restored: true,
    document: restoredDocument,
    checksum: restoredDocument.checksum,
    schemaVersion: PARAMETER_SCHEMA_VERSION,
  });
}

/**
 * Atomically commit a full V1->V2 catalog migration through an injected
 * repository-style transaction port (`runTransaction({ stores, mode, crashAt,
 * execute })`). The pure migration validates and runs before any port call, so
 * validation refusals never touch storage. On commit exactly one `meta` row
 * `profile-v2-migration:<profileId>` stores the migrated document, source and
 * target checksums and strategy; V1 `profiles`/`profileActivations` rows are
 * never rewritten. A pre-commit failure returns closed `MIGRATION_FAILED` with
 * zero writes, byte-identical source and `retryable: true`; retrying the same
 * request succeeds (a previously committed row is idempotently deduplicated).
 */
export async function commitProfileDocumentV1ToV2Migration(documentInput, options = {}) {
  if (!isPlainObject(options)) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'Migration options must be a plain object', '$', { reason: 'INVALID_REQUEST' });
  }
  for (const name of Object.keys(options)) {
    if (!V2_MIGRATION_ATOMIC_OPTION_FIELDS.has(name)) {
      return refusal(CODES.MIGRATION_OPTIONS_INVALID, `Unknown V2 migration option "${name}"`, name, { reason: 'UNKNOWN_FIELD', field: name });
    }
  }
  const port = options.transactionPort ?? options.repository ?? options.port;
  if (!port || typeof port !== 'object' || typeof port.runTransaction !== 'function') {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'Atomic V2 migration requires a transaction port exposing runTransaction', 'transactionPort', { reason: 'TRANSACTION_PORT_REQUIRED' });
  }
  const targetStore = options.targetStore === undefined ? 'meta' : options.targetStore;
  if (targetStore !== 'meta') {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'V2 migration rows may only target the meta store', 'targetStore', { reason: 'TARGET_STORE_UNSUPPORTED' });
  }
  const writeOptions = {};
  if (options.writeOptions !== undefined) {
    if (!isPlainObject(options.writeOptions)) {
      return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'writeOptions must be a plain object', 'writeOptions', { reason: 'INVALID_WRITE_OPTIONS' });
    }
    for (const name of Object.keys(options.writeOptions)) {
      if (name !== 'crashAt') {
        return refusal(CODES.MIGRATION_OPTIONS_INVALID, `Unknown writeOptions field "${name}"`, `writeOptions.${name}`, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (options.writeOptions.crashAt !== undefined) writeOptions.crashAt = options.writeOptions.crashAt;
  }
  const migrationOptions = {};
  for (const name of V2_MIGRATION_OPTION_FIELDS) {
    if (hasOwn(options, name)) migrationOptions[name] = options[name];
  }
  const migrated = migrateProfileDocumentV1ToV2Catalog(documentInput, migrationOptions);
  if (!migrated.ok) return migrated;
  const profileId = migrated.document.profile.profileId;
  const sourceChecksum = migrated.preservedV1Checksum;
  const targetKey = options.targetKey === undefined
    ? `profile-v2-migration:${profileId}`
    : options.targetKey;
  if (typeof targetKey !== 'string' || targetKey.length === 0
    || targetKey.length > PROFILE_LIMITS.idCodeUnits || CONTROL_CHARS.test(targetKey)) {
    return refusal(CODES.MIGRATION_OPTIONS_INVALID, 'targetKey must be a bounded identifier', 'targetKey', { reason: 'INVALID_TARGET_KEY' });
  }
  const migrationRow = clonePlain({
    key: targetKey,
    kind: 'profile-v2-migration',
    profileId,
    sourceSchemaVersion: PROFILE_EXPORT_SCHEMA_VERSION,
    sourceCatalogVersion: PARAMETER_CATALOG_VERSION,
    sourceChecksum,
    targetSchemaVersion: V2_PARAMETER_SCHEMA_VERSION,
    targetCatalogVersion: V2_PARAMETER_CATALOG_VERSION,
    targetChecksum: migrated.checksum,
    strategy: migrated.strategy,
    migratedDocument: migrated.document,
  });
  const failureFields = {
    sourceUntouched: true,
    sourceUnchanged: true,
    sourceChecksum,
    profileId,
    targetKey,
    targetStore,
    portCalled: true,
  };
  let txResult;
  try {
    const request = {
      stores: [targetStore],
      mode: 'readwrite',
      execute: async (transaction) => {
        if (!transaction || typeof transaction.get !== 'function' || typeof transaction.put !== 'function') {
          const invalid = new Error('Transaction does not expose get/put');
          invalid.code = 'INVALID_RECORD';
          invalid.details = { reason: 'INVALID_TRANSACTION_PORT' };
          throw invalid;
        }
        const existing = await transaction.get(targetStore, targetKey);
        if (existing !== undefined && existing !== null) {
          if (isPlainObject(existing)
            && existing.kind === 'profile-v2-migration'
            && existing.profileId === profileId
            && existing.sourceChecksum === sourceChecksum
            && existing.targetChecksum === migrated.checksum) {
            return { deduplicated: true, rowsWritten: 0, targetChecksum: existing.targetChecksum };
          }
          const conflict = new Error(`Migration target "${targetKey}" already contains different content`);
          conflict.code = CODES.MIGRATION_FAILED;
          conflict.details = { reason: 'TARGET_CONFLICT' };
          throw conflict;
        }
        await transaction.put(targetStore, migrationRow);
        return { deduplicated: false, rowsWritten: 1, targetChecksum: migrated.checksum };
      },
    };
    if (writeOptions.crashAt !== undefined) request.crashAt = writeOptions.crashAt;
    txResult = await port.runTransaction(request);
  } catch (error) {
    const causeCode = error && typeof error.code === 'string' ? error.code : null;
    const reason = error && error.details && typeof error.details.reason === 'string'
      ? error.details.reason
      : (error && typeof error.reason === 'string' ? error.reason : 'TRANSACTION_FAILED');
    return refusal(CODES.MIGRATION_FAILED, error && error.message ? error.message : 'Atomic V2 migration failed', null, {
      causeCode,
      reason,
      rolledBack: true,
      committed: false,
      durable: false,
      rowsWritten: 0,
      retryable: true,
    }, {
      ...failureFields,
      status: PROFILE_TRANSFER_STATUSES.FAILED,
      reason,
      rolledBack: true,
      committed: false,
      durable: false,
      rowsWritten: 0,
      retryable: true,
    });
  }
  if (!txResult || txResult.status !== 'COMMITTED' || txResult.ok !== true) {
    const causeCode = txResult && typeof txResult.code === 'string' ? txResult.code : 'TRANSACTION_FAILED';
    const txReason = txResult && txResult.details && typeof txResult.details.reason === 'string'
      ? txResult.details.reason
      : causeCode;
    const committed = txResult ? txResult.committed === true : false;
    const durable = txResult ? txResult.durable === true : false;
    const rolledBack = committed ? false : (txResult ? txResult.rolledBack !== false : true);
    const rowsWritten = committed ? 1 : 0;
    return refusal(CODES.MIGRATION_FAILED, `Atomic V2 migration did not commit: ${causeCode}`, null, {
      causeCode,
      reason: txReason,
      rolledBack,
      committed,
      durable,
      rowsWritten,
      retryable: true,
    }, {
      ...failureFields,
      status: PROFILE_TRANSFER_STATUSES.FAILED,
      reason: txReason,
      rolledBack,
      committed,
      durable,
      rowsWritten,
      retryable: true,
    });
  }
  const value = txResult.value ?? {};
  const deduplicated = value.deduplicated === true;
  return success(PROFILE_TRANSFER_STATUSES.MIGRATED, {
    document: migrated.document,
    checksum: migrated.checksum,
    schemaVersion: migrated.schemaVersion,
    catalogVersion: migrated.catalogVersion,
    strategy: migrated.strategy,
    missingKeyStrategy: migrated.strategy,
    addedDefaultKeys: migrated.addedDefaultKeys,
    preservedV1Checksum: migrated.preservedV1Checksum,
    sourceChecksum: migrated.preservedV1Checksum,
    v1VersionChecksums: migrated.v1VersionChecksums,
    profileId,
    targetStore,
    targetKey,
    targetChecksum: migrated.checksum,
    migratedChecksum: migrated.checksum,
    rowsWritten: deduplicated ? 0 : 1,
    deduplicated,
    committed: true,
    durable: true,
    portCalled: true,
    sourceUntouched: true,
    sourceUnchanged: true,
    retryable: false,
    sourceDocumentPreservedInMigratedFrom: true,
    status: PROFILE_TRANSFER_STATUSES.MIGRATED,
  });
}

export const migrateProfileDocumentV1ToV2Atomic = commitProfileDocumentV1ToV2Migration;

/* -------------------------------------------------------------------------- */
/* Transfer service (export from store, validated import, explicit activation) */
/* -------------------------------------------------------------------------- */

function validateTransferOptions(options) {
  if (!isPlainObject(options)) throw new TypeError('createProfileTransfer options must be a plain object');
  for (const name of Object.keys(options)) {
    if (!['store', 'engineVersion', 'barrier', 'repository', 'aggregateEvidenceReader', 'limits'].includes(name)) {
      throw new TypeError(`unknown createProfileTransfer option "${name}"`);
    }
  }
  const store = options.store;
  if (!store || typeof store !== 'object'
    || typeof store.importProfileVersions !== 'function'
    || typeof store.readVersion !== 'function'
    || typeof store.readActivation !== 'function'
    || typeof store.listProfileVersions !== 'function'
    || typeof store.activateVersion !== 'function') {
    throw new TypeError('store port must expose importProfileVersions, readVersion, readActivation, listProfileVersions and activateVersion');
  }
  if (!isBoundedId(options.engineVersion)) {
    throw new TypeError('engineVersion must be a bounded identifier');
  }
  const barrier = options.barrier ?? null;
  if (barrier !== null && (typeof barrier !== 'object' || typeof barrier.restore !== 'function'
    || typeof barrier.getState !== 'function' || typeof barrier.stats !== 'function')) {
    throw new TypeError('barrier port must expose restore, getState and stats');
  }
  const repository = options.repository ?? null;
  if (repository !== null && (typeof repository !== 'object' || typeof repository.get !== 'function')) {
    throw new TypeError('repository port is invalid');
  }
  const reader = options.aggregateEvidenceReader ?? null;
  if (reader !== null && typeof reader !== 'function') {
    throw new TypeError('aggregateEvidenceReader must be a function');
  }
  const limits = { ...LIMITS, ...(isPlainObject(options.limits) ? options.limits : {}) };
  return {
    store,
    engineVersion: options.engineVersion,
    barrier,
    repository,
    aggregateEvidenceReader: reader,
    limits,
  };
}

export function createProfileTransfer(options = {}) {
  const config = validateTransferOptions(options);

  async function readAggregateEvidenceFor(profileId, versionId) {
    if (config.aggregateEvidenceReader) {
      return config.aggregateEvidenceReader(profileId, versionId);
    }
    if (config.repository) {
      return readAggregateEvidence(config.repository, profileId, versionId);
    }
    return null;
  }

  async function exportProfile(request = {}) {
    if (!isPlainObject(request)) {
      return refusal(CODES.INVALID_PROFILE, 'Export request must be a plain object', '$', { reason: 'INVALID_REQUEST' });
    }
    for (const name of Object.keys(request)) {
      if (!EXPORT_REQUEST_FIELDS.has(name)) {
        return refusal(CODES.INVALID_PROFILE, `Unknown export request field "${name}"`, name, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (request.includeRawTelemetry === true || request.rawTelemetryEvents !== undefined) {
      return refusal(CODES.INVALID_PROFILE, 'The repository profile export path never exposes raw telemetry', 'telemetry', { reason: 'RAW_TELEMETRY_NOT_ALLOWED' });
    }
    const profileId = request.profileId;
    if (!isBoundedId(profileId)) {
      return refusal(CODES.INVALID_PROFILE, 'Export requires a bounded profileId', 'profile.profileId', { reason: 'INVALID_PROFILE_ID' });
    }
    if (!isValidIsoUtc(request.createdAt)) {
      return refusal(CODES.MISSING_FIELD, 'Export requires an ISO-8601 UTC createdAt', 'createdAt', { reason: 'INVALID_CREATED_AT' });
    }
    let listed;
    try {
      listed = await config.store.listProfileVersions(profileId);
    } catch (error) {
      return refusal(CODES.IMPORT_STORE_REJECTED, error && error.message ? error.message : 'Profile version list failed', 'profile.versions', { cause: 'READ_FAILED' });
    }
    if (!listed || listed.ok !== true) {
      return refusal(
        listed && typeof listed.code === 'string' ? listed.code : CODES.INVALID_PROFILE,
        listed && listed.message ? listed.message : 'Profile version list failed',
        'profile.versions',
        { storeCode: listed && listed.code ? listed.code : null, storeReason: listed && listed.reason ? listed.reason : null },
      );
    }
    if (listed.versions.length === 0) {
      return refusal(CODES.INVALID_PROFILE, `No stored profile versions for "${profileId}"`, 'profile.versions', { reason: 'PROFILE_NOT_FOUND' });
    }
    const sortedVersions = [...listed.versions].sort((left, right) => {
      if (left.depth !== right.depth) return left.depth - right.depth;
      return compareCodeUnits(left.versionId, right.versionId);
    });
    const activeRead = await config.store.readActivation(profileId);
    if (!activeRead || activeRead.ok !== true) {
      return refusal(
        activeRead && typeof activeRead.code === 'string' ? activeRead.code : CODES.INVALID_PROFILE,
        activeRead && activeRead.message ? activeRead.message : 'Profile activation read failed',
        'profile.activation',
        { storeCode: activeRead && activeRead.code ? activeRead.code : null, storeReason: activeRead && activeRead.reason ? activeRead.reason : null },
      );
    }
    let activation = null;
    let activeVersionId = request.activeVersionId ?? null;
    if (activeRead.found) {
      activation = activeRead.activation;
      if (activeVersionId !== null && activeVersionId !== activation.activeVersionId) {
        return refusal(CODES.INVALID_PROFILE, 'request.activeVersionId does not match the durable active version', 'profile.activeVersionId', { durableActiveVersionId: activation.activeVersionId });
      }
      activeVersionId = activation.activeVersionId;
    }
    if (activeVersionId === null) {
      activeVersionId = sortedVersions[sortedVersions.length - 1].versionId;
    }
    if (!sortedVersions.some((version) => version.versionId === activeVersionId)) {
      return refusal(CODES.MISSING_FIELD, `activeVersionId "${activeVersionId}" is not stored`, 'profile.activeVersionId');
    }
    let aggregateEvidence = null;
    try {
      aggregateEvidence = await readAggregateEvidenceFor(profileId, activeVersionId);
    } catch (error) {
      return refusal(CODES.INVALID_PROFILE, error && error.message ? error.message : 'Aggregate evidence read failed', 'aggregateEvidence', { reason: 'AGGREGATE_READ_FAILED' });
    }
    if (aggregateEvidence && aggregateEvidence.ok === false) {
      if (aggregateEvidence.status === 'NOT_FOUND' || aggregateEvidence.code === 'EVIDENCE_NOT_FOUND') {
        aggregateEvidence = null;
      } else {
        return refusal(CODES.AGGREGATE_MISMATCH, 'Stored aggregate evidence is invalid', 'aggregateEvidence', { evidenceCode: aggregateEvidence.code ?? null });
      }
    } else if (aggregateEvidence && aggregateEvidence.ok === true && aggregateEvidence.evidence) {
      aggregateEvidence = aggregateEvidence.evidence;
    }
    const built = buildProfileExportDocument({
      engineVersion: config.engineVersion,
      createdAt: request.createdAt,
      profileId,
      activeVersionId,
      playerId: request.playerId ?? (activation ? activation.playerId : null),
      activation,
      versions: sortedVersions,
      aggregateEvidence,
      ...(request.segmentIds !== undefined ? { segmentIds: request.segmentIds } : {}),
      includeRawTelemetry: false,
      limits: { ...config.limits, ...(isPlainObject(request.limits) ? request.limits : {}) },
    });
    return built;
  }

  async function importProfile(input, requestOptions = {}) {
    if (!isPlainObject(requestOptions)) {
      return refusal(CODES.INVALID_PROFILE, 'Import options must be a plain object', '$', { reason: 'INVALID_REQUEST' });
    }
    for (const name of Object.keys(requestOptions)) {
      if (!IMPORT_REQUEST_FIELDS.has(name)) {
        return refusal(CODES.INVALID_PROFILE, `Unknown import option "${name}"`, name, { reason: 'UNKNOWN_FIELD' });
      }
    }
    let rawDocument = input;
    let rawText = null;
    if (typeof input === 'string' || input instanceof Uint8Array) {
      rawText = input;
      rawDocument = null;
    } else if (isPlainObject(input) && (input.text !== undefined || input.raw !== undefined || input.document !== undefined) && !hasOwn(input, 'format')) {
      if (input.document !== undefined) rawDocument = input.document;
      else rawText = input.text ?? input.raw;
    }
    let validated;
    if (rawText !== null) {
      validated = readProfileExport(rawText, {
        engineVersion: requestOptions.engineVersion ?? config.engineVersion,
        ...(requestOptions.expectedProfileId !== undefined ? { expectedProfileId: requestOptions.expectedProfileId } : {}),
        ...(requestOptions.playerId !== undefined ? { playerId: requestOptions.playerId } : {}),
        limits: { ...config.limits, ...(isPlainObject(requestOptions.limits) ? requestOptions.limits : {}) },
      });
    } else {
      validated = validateProfileExportDocument(rawDocument, {
        engineVersion: requestOptions.engineVersion ?? config.engineVersion,
        ...(requestOptions.expectedProfileId !== undefined ? { expectedProfileId: requestOptions.expectedProfileId } : {}),
        ...(requestOptions.playerId !== undefined ? { playerId: requestOptions.playerId } : {}),
        limits: { ...config.limits, ...(isPlainObject(requestOptions.limits) ? requestOptions.limits : {}) },
      });
    }
    if (!validated.ok) return validated;
    const writeOptions = isPlainObject(requestOptions.writeOptions) ? requestOptions.writeOptions : {};
    let stored;
    try {
      stored = await config.store.importProfileVersions({
        profileId: validated.profileId,
        versions: validated.versions,
      }, writeOptions);
    } catch (error) {
      const causeCode = error && typeof error.code === 'string' && error.code ? error.code : null;
      return refusal(
        CODES.IMPORT_WRITE_FAILED,
        error && error.message ? error.message : 'Profile import write failed',
        null,
        { causeCode, rolledBack: true },
        { activated: false, activation: null, persisted: false, status: PROFILE_TRANSFER_STATUSES.FAILED },
      );
    }
    if (!stored || stored.status !== 'COMMITTED' || stored.ok !== true) {
      const storeCode = stored && typeof stored.code === 'string' ? stored.code : 'TRANSACTION_FAILED';
      const storeReason = stored && typeof stored.reason === 'string' ? stored.reason : null;
      const writeFailure = storeCode === 'CRASH_BEFORE_COMMIT' || storeCode === 'TRANSACTION_FAILED'
        || storeCode === 'CRASHED_AFTER_COMMIT' || storeCode === 'IMPORT_WRITE_FAILED';
      const code = writeFailure ? CODES.IMPORT_WRITE_FAILED : CODES.IMPORT_STORE_REJECTED;
      return refusal(
        code,
        stored && stored.message ? stored.message : 'Profile store rejected the import',
        null,
        {
          storeCode,
          storeReason,
          ...(stored && stored.details && typeof stored.details === 'object' ? stored.details : {}),
          rolledBack: stored ? stored.rolledBack !== false : true,
        },
        {
          reason: storeReason || storeCode,
          activated: false,
          activation: null,
          persisted: false,
          status: writeFailure ? PROFILE_TRANSFER_STATUSES.FAILED : PROFILE_TRANSFER_STATUSES.REJECTED,
        },
      );
    }
    const value = stored.value ?? {};
    return success(PROFILE_TRANSFER_STATUSES.IMPORTED, {
      profileId: validated.profileId,
      engineVersion: validated.engineVersion,
      documentChecksum: validated.checksum,
      importedCount: value.imported ?? 0,
      existingCount: value.existing ?? 0,
      totalVersions: value.total ?? validated.versions.length,
      importedIds: value.importedIds ?? [],
      deduplicatedIds: value.deduplicatedIds ?? [],
      rowsWritten: value.rowsWritten ?? 0,
      versions: validated.versions,
      reservedKeys: validated.reservedKeys,
      activeVersionId: null,
      documentActiveVersionId: validated.activeVersionId,
      activated: false,
      activation: null,
      persisted: true,
      status: PROFILE_TRANSFER_STATUSES.IMPORTED,
    });
  }

  async function activateImportedProfile(request = {}) {
    if (!isPlainObject(request)) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation request must be a plain object', null, { reason: 'INVALID_REQUEST' });
    }
    for (const name of Object.keys(request)) {
      if (!ACTIVATION_REQUEST_FIELDS.has(name)) {
        return refusal(CODES.IMPORT_TARGET_MISMATCH, `Unknown activation request field "${name}"`, name, { reason: 'UNKNOWN_FIELD' });
      }
    }
    if (config.barrier === null) {
      return refusal(CODES.IMPORT_BARRIER_REJECTED, 'A learning-epoch barrier port is required for explicit activation', 'barrier', { reason: 'BARRIER_MISSING' });
    }
    const profileId = request.profileId;
    const versionId = request.versionId;
    const tick = request.tick;
    if (!isBoundedId(profileId) || !isBoundedId(versionId)) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation requires bounded profileId and versionId', 'versionId', { reason: 'INVALID_TARGET' });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return refusal(CODES.IMPORT_ACTIVATION_STALE_TICK, 'Activation tick must be a non-negative safe integer', 'tick', { reason: 'INVALID_TICK' });
    }
    for (const field of ['playerId', 'sessionId']) {
      const value = request[field];
      if (value !== undefined && value !== null && !isBoundedId(value)) {
        return refusal(CODES.IMPORT_TARGET_MISMATCH, `Activation ${field} must be null or a bounded identifier`, field, { reason: 'INVALID_IDENTITY' });
      }
    }
    if (request.activatedAt !== undefined && !isValidAuditTime(request.activatedAt)) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation activatedAt is invalid', 'activatedAt', { reason: 'INVALID_ACTIVATED_AT' });
    }
    const origin = request.origin ?? PROFILE_ACTIVATION_ORIGINS.RESTORE;
    if (!Object.values(PROFILE_ACTIVATION_ORIGINS).includes(origin)) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation origin is invalid', 'origin', { reason: 'INVALID_ORIGIN' });
    }

    const versionRead = await config.store.readVersion(versionId);
    if (!versionRead || versionRead.ok !== true) {
      if (versionRead && versionRead.status === 'MISSING') {
        return refusal(CODES.IMPORT_TARGET_NOT_FOUND, `Activation target version "${versionId}" is not stored`, 'versionId', { profileId, versionId });
      }
      return refusal(
        CODES.IMPORT_TARGET_MISMATCH,
        versionRead && versionRead.message ? versionRead.message : 'Activation target version could not be read',
        'versionId',
        { storeCode: versionRead && versionRead.code ? versionRead.code : null, storeReason: versionRead && versionRead.reason ? versionRead.reason : null },
      );
    }
    if (!versionRead.found) {
      return refusal(CODES.IMPORT_TARGET_NOT_FOUND, `Activation target version "${versionId}" is not stored`, 'versionId', { profileId, versionId });
    }
    const version = versionRead.version;
    if (version.profileId !== profileId) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation target version belongs to another profile', 'versionId', { expectedProfileId: profileId, versionProfileId: version.profileId });
    }
    if (version.engineVersion !== config.engineVersion) {
      return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Activation target engine does not match this build', 'versionId', { expectedEngine: config.engineVersion, versionEngine: version.engineVersion });
    }
    const activationRead = await config.store.readActivation(profileId);
    if (!activationRead || activationRead.ok !== true) {
      return refusal(
        CODES.IMPORT_TARGET_MISMATCH,
        activationRead && activationRead.message ? activationRead.message : 'Activation read failed',
        'profileId',
        { storeCode: activationRead && activationRead.code ? activationRead.code : null },
      );
    }
    const existingActivation = activationRead.found ? activationRead.activation : null;
    if (existingActivation !== null) {
      if (existingActivation.engineVersion !== config.engineVersion) {
        return refusal(CODES.IMPORT_TARGET_MISMATCH, 'Stored activation engine does not match this build', 'profileId', { expectedEngine: config.engineVersion, existingEngine: existingActivation.engineVersion });
      }
      if (existingActivation.activeVersionId === versionId
        && config.barrier.getState().profileId === profileId
        && config.barrier.getState().activeVersionId === versionId) {
        return success(PROFILE_TRANSFER_STATUSES.ALREADY_ACTIVE, {
          alreadyActive: true,
          committed: false,
          activated: false,
          persisted: false,
          barrierCreated: false,
          profileId,
          versionId,
          activeVersionId: versionId,
          learningEpoch: config.barrier.getState().learningEpoch,
          tick: existingActivation.tick,
          sequence: existingActivation.sequence,
          activation: existingActivation,
          activationChecksum: existingActivation.checksum,
          closedSegment: null,
          closeReceipt: null,
          openedSegment: null,
          cancelledJobs: 0,
          progressionCalls: 0,
        });
      }
      if (tick < existingActivation.tick) {
        return refusal(CODES.IMPORT_ACTIVATION_STALE_TICK, `Activation tick ${tick} is older than the stored activation tick ${existingActivation.tick}`, 'tick', { existingTick: existingActivation.tick, tick });
      }
      if (request.expectedSequence !== undefined && request.expectedSequence !== null
        && request.expectedSequence !== existingActivation.sequence) {
        return refusal(CODES.IMPORT_STALE_ACTIVATION, 'Stored activation sequence changed since the activation was prepared', 'expectedSequence', { expected: request.expectedSequence, actual: existingActivation.sequence });
      }
    } else if (request.expectedSequence !== undefined && request.expectedSequence !== null
      && request.expectedSequence !== 0) {
      return refusal(CODES.IMPORT_STALE_ACTIVATION, 'Expected an existing activation sequence that is not present', 'expectedSequence', { expected: request.expectedSequence, actual: null });
    }
    const barrierState = config.barrier.getState();
    if (barrierState.disposed) {
      return refusal(CODES.IMPORT_BARRIER_REJECTED, 'Learning-epoch barrier is disposed', 'barrier', { reason: 'DISPOSED' });
    }
    const lastBarrier = typeof config.barrier.getLastBarrier === 'function' ? config.barrier.getLastBarrier() : null;
    if (lastBarrier && lastBarrier.committedAtTick !== null && lastBarrier.committedAtTick !== undefined
      && tick < lastBarrier.committedAtTick) {
      return refusal(CODES.IMPORT_ACTIVATION_STALE_TICK, `Activation tick ${tick} is older than the last committed barrier tick ${lastBarrier.committedAtTick}`, 'tick', { lastCommittedTick: lastBarrier.committedAtTick, tick });
    }
    const pending = typeof config.barrier.getPendingBarrier === 'function' ? config.barrier.getPendingBarrier() : null;
    if (pending && (pending.profileId !== profileId || pending.targetVersionId !== versionId)) {
      return refusal(CODES.IMPORT_STALE_ACTIVATION, 'A learning-epoch barrier is already pending for another target', 'barrier', { pendingBarrierId: pending.barrierId, pendingProfileId: pending.profileId, pendingVersionId: pending.targetVersionId });
    }
    if (existingActivation !== null) {
      const activeBefore = existingActivation.activeVersionId;
      if (barrierState.profileId === profileId && barrierState.activeVersionId === activeBefore
        && barrierState.learningEpoch !== existingActivation.learningEpoch) {
        return refusal(CODES.IMPORT_STALE_ACTIVATION, 'Barrier learningEpoch disagrees with the stored activation', 'barrier', { barrierEpoch: barrierState.learningEpoch, storedEpoch: existingActivation.learningEpoch });
      }
    }
    const barrierRequest = {
      tick,
      profileId,
      versionId,
      ...(request.pinnedBarrier === true ? { pinnedBarrier: true } : {}),
    };
    let barrierResult;
    try {
      barrierResult = config.barrier.restore(barrierRequest);
    } catch (error) {
      return refusal(
        CODES.IMPORT_BARRIER_REJECTED,
        error && error.message ? error.message : 'Learning-epoch barrier threw',
        'barrier',
        { barrierCode: error && error.code ? error.code : null, reason: error && error.reason ? error.reason : 'BARRIER_ERROR' },
      );
    }
    if (!barrierResult || barrierResult.status === PROFILE_TRANSFER_STATUSES.PENDING
      || barrierResult.pending === true) {
      if (!barrierResult || barrierResult.ok !== true) {
        return refusal(CODES.IMPORT_BARRIER_REJECTED, barrierResult && barrierResult.message ? barrierResult.message : 'Barrier request refused', 'barrier', { barrierCode: barrierResult && barrierResult.code ? barrierResult.code : null }, { barrier: barrierResult ?? null });
      }
      return success(PROFILE_TRANSFER_STATUSES.PENDING, {
        code: CODES.TICK_NOT_REACHED,
        reason: CODES.TICK_NOT_REACHED,
        pending: true,
        duplicate: barrierResult.duplicate === true,
        committed: false,
        activated: false,
        persisted: false,
        profileId,
        versionId,
        tick,
        resolveAtTick: barrierResult.resolveAtTick ?? (tick + 1),
        barrierId: barrierResult.barrierId ?? barrierResult.barrier?.barrierId ?? null,
        barrier: barrierResult.barrier ?? null,
        progressionCalls: 0,
      });
    }
    if (barrierResult.status !== 'COMMITTED' || barrierResult.ok !== true) {
      return refusal(
        CODES.IMPORT_BARRIER_REJECTED,
        `Learning-epoch barrier refused activation: ${barrierResult.code || barrierResult.status || 'REJECTED'}`,
        'barrier',
        {
          barrierCode: barrierResult.code ?? null,
          barrierStatus: barrierResult.status ?? null,
          reasons: barrierResult.reasons ?? [],
          rolledBack: barrierResult.rolledBack === true,
          rollbackExact: barrierResult.rollbackExact === true,
          physicalStateUnchanged: barrierResult.physicalStateUnchanged ?? null,
        },
        {
          reason: barrierResult.code || barrierResult.status || 'BARRIER_REJECTED',
          barrier: barrierResult,
          activated: false,
          activation: null,
          persisted: false,
        },
      );
    }
    const activationCommand = barrierResult.activation;
    if (!activationCommand || !activationCommand.command
      || activationCommand.accepted !== true || activationCommand.ok !== true) {
      return refusal(
        CODES.IMPORT_ACTIVATION_MISSING,
        'Barrier committed without a published activation command',
        'barrier.activation',
        { barrierActivationStatus: activationCommand?.status ?? null },
        { barrier: barrierResult, activated: false, activation: null, persisted: false },
      );
    }
    // Re-read durable activation before writing to detect concurrent changes.
    const recheck = await config.store.readActivation(profileId);
    if (!recheck || recheck.ok !== true) {
      return refusal(CODES.IMPORT_STALE_ACTIVATION, 'Activation re-read failed before persistence', 'profileId', { storeCode: recheck?.code ?? null }, { barrier: barrierResult, activated: false, activation: null, persisted: false });
    }
    const beforeSequence = existingActivation ? existingActivation.sequence : 0;
    const beforeActiveVersionId = existingActivation ? existingActivation.activeVersionId : null;
    const afterRead = recheck.found ? recheck.activation : null;
    if ((afterRead ? afterRead.sequence : 0) !== beforeSequence
      || (afterRead ? afterRead.activeVersionId : null) !== beforeActiveVersionId) {
      return refusal(CODES.IMPORT_STALE_ACTIVATION, 'Stored activation changed while the barrier was resolving', 'profileId', { beforeSequence, beforeActiveVersionId }, { barrier: barrierResult, activated: false, activation: null, persisted: false });
    }
    const expectedEpoch = barrierResult.learningEpoch;
    const persistedSequence = beforeSequence + 1;
    const writeOptions = isPlainObject(request.writeOptions) ? request.writeOptions : {};
    let activated;
    try {
      activated = await config.store.activateVersion({
        profileId,
        activeVersionId: versionId,
        baseVersionId: versionId,
        sequence: persistedSequence,
        learningEpoch: expectedEpoch,
        tick,
        activatedAt: request.activatedAt ?? null,
        playerId: request.playerId ?? existingActivation?.playerId ?? null,
        sessionId: request.sessionId ?? existingActivation?.sessionId ?? null,
        origin,
        engineVersion: config.engineVersion,
      }, writeOptions);
    } catch (error) {
      return refusal(
        CODES.IMPORT_WRITE_FAILED,
        error && error.message ? error.message : 'Activation persistence failed',
        'activation',
        { causeCode: error && error.code ? error.code : null, rolledBack: true },
        { barrier: barrierResult, activated: false, activation: null, persisted: false, status: PROFILE_TRANSFER_STATUSES.FAILED },
      );
    }
    if (!activated || activated.status !== 'COMMITTED' || activated.ok !== true) {
      const storeCode = activated && typeof activated.code === 'string' ? activated.code : 'TRANSACTION_FAILED';
      const stale = storeCode === 'STALE_REVISION' || storeCode === 'STALE_EPOCH'
        || storeCode === 'STALE_TICK' || storeCode === 'DUPLICATE_ACTIVATION';
      return refusal(
        stale ? CODES.IMPORT_STALE_ACTIVATION : CODES.IMPORT_WRITE_FAILED,
        activated && activated.message ? activated.message : 'Activation persistence failed',
        'activation',
        {
          storeCode,
          storeReason: activated && activated.reason ? activated.reason : null,
          ...(activated && activated.details && typeof activated.details === 'object' ? activated.details : {}),
          barrierCommitted: true,
        },
        {
          reason: activated && activated.reason ? activated.reason : storeCode,
          barrier: barrierResult,
          activated: false,
          activation: null,
          persisted: false,
          status: PROFILE_TRANSFER_STATUSES.FAILED,
        },
      );
    }
    const storedValue = activated.value ?? {};
    return success(PROFILE_TRANSFER_STATUSES.COMMITTED, {
      committed: true,
      activated: true,
      persisted: true,
      profileId,
      versionId,
      activeVersionId: versionId,
      previousActiveVersionId: beforeActiveVersionId,
      previousLearningEpoch: barrierResult.previousLearningEpoch,
      learningEpoch: expectedEpoch,
      sequence: persistedSequence,
      tick,
      activation: storedValue.activation ?? null,
      activationChecksum: storedValue.activationChecksum ?? null,
      activationCommand,
      barrier: barrierResult,
      closedSegment: barrierResult.closedSegment ?? null,
      closeReceipt: barrierResult.closeReceipt ?? null,
      openedSegment: barrierResult.openedSegment ?? null,
      cancelledJobs: barrierResult.cancelled ?? 0,
      oldGeneration: barrierResult.oldGeneration ?? null,
      invalidatedActivations: barrierResult.invalidatedActivations ?? 0,
      physicalStateUnchanged: barrierResult.physicalStateUnchanged === true,
      versionMutationViolation: barrierResult.versionMutationViolation ?? null,
      progressionCalls: 0,
    });
  }

  return Object.freeze({
    version: PROFILE_TRANSFER_VERSION,
    engineVersion: config.engineVersion,
    limits: Object.freeze({ ...config.limits }),
    exportProfile,
    importProfile,
    activateImportedProfile,
  });
}
