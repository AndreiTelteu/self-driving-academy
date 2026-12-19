/**
 * Coherent world checkpoints, restore planning and bounded tick autosave (PBI 340).
 *
 * Pure deterministic ES module implementing the persistence contract from
 * Docs/PERSISTENCE.md: frozen checkpoint envelope/snapshot records with a single
 * generation identity and SHA-256 checksums over canonical JSON, bounded
 * protected-fact registry, progression-then-checkpoint commit ordering,
 * newest-valid-generation selection with exact skip reasons, fail-closed restore
 * planning (recovered open segments INCOMPLETE/RELOAD, foreign job
 * invalidation, PAUSED/AUTO launch with zero reward reapplication and zero
 * offline credit) and a non-blocking tick autosave state machine at 1,800-tick
 * multiples that skips tick 0, coalesces slow I/O into one staged generation
 * plus one committing generation, and never publishes a failed generation over
 * older valid data.
 *
 * Factories: `buildCheckpointRecord()`, `validateCheckpointRecord()`,
 * `createProtectedFactRegistry()`, `recoverOpenSegments()`,
 * `recoverOpenSegmentsFromCheckpoint()`, `classifyJobsForRestore()`,
 * `buildProgressionRows()`, `createCheckpointService()`,
 * `createTickAutosave()`. No repository, timer, DOM, renderer, wall clock or
 * randomness is touched at import time; hosts inject the repository port and an
 * optional wallClock function for UI save-time fields.
 */
import { validateRecord } from './persistence.js';

export const CHECKPOINT_VERSION = '340-checkpoints-v1';
export const CHECKPOINT_SCHEMA_VERSION = 1;
export const CHECKPOINT_FORMAT_VERSION = 1;
export const CHECKPOINT_FORMAT = 'self-driving-academy-checkpoint';
export const CHECKPOINT_KIND = 'world-checkpoint';
export const CHECKPOINT_STORE = 'checkpoints';
export const CHECKPOINT_TICK_HZ = 120;
export const AUTOSAVE_INTERVAL_TICKS = 1800;
export const AUTOSAVE_INTERVAL_SECONDS = 15;
export const CHECKPOINT_RESTORE_LAUNCH = Object.freeze({
  paused: true,
  mode: 'AUTO',
  inputReleased: true,
  manualVehicles: 0,
});
export const CHECKPOINT_DEFAULT_VERSIONS = Object.freeze({
  engine: 'shuto-engine-v1',
  physics: 'driver-physics-v1',
  map: 'shuto-grid-v1',
});

export const CHECKPOINT_SESSION_KINDS = Object.freeze({
  ACADEMY: 'ACADEMY',
  CHAOS: 'CHAOS',
});
const SESSION_KIND_SET = new Set(Object.values(CHECKPOINT_SESSION_KINDS));

export const CHECKPOINT_SLOT_NAMES = Object.freeze([
  'settings',
  'profiles',
  'segments',
  'telemetry',
  'modes',
  'fleetActors',
  'taxiService',
  'economyClock',
  'economyTariff',
  'economyLedger',
  'economyReviews',
  'kpi',
  'companyFinance',
  'missions',
  'progress',
  'daily',
  'challenges',
  'campaign',
  'tutorial',
  'jobs',
  'world',
  'decor',
]);
const SLOT_NAME_SET = new Set(CHECKPOINT_SLOT_NAMES);

export const CHECKPOINT_REQUIRED_SLOTS = Object.freeze([
  'settings',
  'profiles',
  'segments',
  'telemetry',
  'modes',
  'fleetActors',
  'taxiService',
  'economyClock',
  'economyTariff',
  'economyLedger',
  'economyReviews',
  'kpi',
  'progress',
  'daily',
  'challenges',
  'campaign',
  'tutorial',
  'jobs',
  'world',
]);
const REQUIRED_SLOT_SET = new Set(CHECKPOINT_REQUIRED_SLOTS);

export const CHECKPOINT_OPTIONAL_SLOTS = Object.freeze([
  'companyFinance',
  'missions',
  'decor',
]);
const OPTIONAL_NULLABLE_SLOT_SET = new Set(CHECKPOINT_OPTIONAL_SLOTS);

export const CHECKPOINT_RESTORE_ORDER = Object.freeze([
  'settings',
  'profiles',
  'progress',
  'missions',
  'campaign',
  'tutorial',
  'daily',
  'challenges',
  'economyClock',
  'economyTariff',
  'economyLedger',
  'economyReviews',
  'kpi',
  'companyFinance',
  'segments',
  'telemetry',
  'modes',
  'fleetActors',
  'taxiService',
  'world',
  'decor',
]);

export const CHECKPOINT_PROTECTED_FACT_KINDS = Object.freeze([
  'COMMERCIAL_EVENT',
  'REWARD_SETTLEMENT',
  'LEARNING_INVALIDATION',
  'OPPORTUNITY_TICK',
]);
const PROTECTED_FACT_KIND_SET = new Set(CHECKPOINT_PROTECTED_FACT_KINDS);

export const CHECKPOINT_LIMITS = Object.freeze({
  maxBodyBytes: 262144,
  maxRecordBytes: 1048576,
  maxSlotBytes: 262144,
  maxSlots: 32,
  maxProtectedFacts: 128,
  maxProtectedBytes: 32768,
  maxIdCodeUnits: 256,
  maxReasonCodeUnits: 512,
  maxGenerationRows: 512,
  maxPendingStaged: 1,
});

export const CHECKPOINT_CODES = Object.freeze({
  OK: 'OK',
  CAPTURED: 'CAPTURED',
  COMMITTED: 'COMMITTED',
  CRASHED_AFTER_COMMIT: 'CRASHED_AFTER_COMMIT',
  COALESCED: 'COALESCED',
  ALREADY_DURABLE: 'ALREADY_DURABLE',
  STAGED: 'STAGED',
  REPLACED_STAGED: 'REPLACED_STAGED',
  COMMITTING: 'COMMITTING',
  SCHEDULED: 'SCHEDULED',
  SKIPPED: 'SKIPPED',
  NOT_DUE: 'NOT_DUE',
  TICK_ZERO: 'TICK_ZERO',
  SAME_TICK: 'SAME_TICK',
  SUSPENDED: 'SUSPENDED',
  CLOSING: 'CLOSING',
  CLOSED: 'CLOSED',
  CLOSED_ALREADY: 'ALREADY_CLOSED',
  SAVED: 'SAVED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
  NOTHING_TO_SAVE: 'NOTHING_TO_SAVE',
  RESTORED: 'RESTORED',
  VALID: 'VALID',
  EMPTY: 'EMPTY',
  BLOCKED: 'BLOCKED',
  REJECTED: 'REJECTED',
  DISPOSED: 'DISPOSED',
  INVALID_TICK: 'INVALID_TICK',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  CHECKPOINT_INVALID: 'CHECKPOINT_INVALID',
  CHECKPOINT_COMMIT_FAILED: 'CHECKPOINT_COMMIT_FAILED',
  CHECKPOINT_CAPTURE_FAILED: 'CHECKPOINT_CAPTURE_FAILED',
  CHECKPOINT_READ_FAILED: 'CHECKPOINT_READ_FAILED',
  FOREIGN_CHECKPOINT: 'FOREIGN_CHECKPOINT',
  INCOMPATIBLE_VERSION: 'INCOMPATIBLE_VERSION',
  TICK_NOT_BOUNDARY: 'TICK_NOT_BOUNDARY',
  SUBSYSTEM_TICK_MISMATCH: 'SUBSYSTEM_TICK_MISMATCH',
  TICK_MISMATCH: 'TICK_MISMATCH',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  LEARNING_EPOCH_MISMATCH: 'LEARNING_EPOCH_MISMATCH',
  STALE_TICK: 'STALE_TICK',
  STALE_GENERATION: 'STALE_GENERATION',
  COMMIT_IN_PROGRESS: 'COMMIT_IN_PROGRESS',
  WRITER_REQUIRED: 'WRITER_REQUIRED',
  WRITER_MISMATCH: 'WRITER_MISMATCH',
  PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
  DUPLICATE_FACT: 'DUPLICATE_FACT',
  PROGRESS_ROW_INVALID: 'PROGRESS_ROW_INVALID',
  RESTORE_FAILED: 'RESTORE_FAILED',
  BODY_TOO_LARGE: 'BODY_TOO_LARGE',
  RECORD_TOO_LARGE: 'RECORD_TOO_LARGE',
  DEPTH_EXCEEDED: 'DEPTH_EXCEEDED',
  ENTRY_LIMIT: 'ENTRY_LIMIT',
  INVALID_RECORD: 'INVALID_RECORD',
  INVALID_STORE: 'INVALID_STORE',
  NOT_READY: 'NOT_READY',
});

export const CHECKPOINT_VIEW_PHASES = Object.freeze([
  'IDLE',
  'PENDING',
  'SUCCESS',
  'ERROR',
  'CLOSING',
  'CLOSED',
]);
export const CHECKPOINT_LABELS = Object.freeze({
  NOT_SAVED_YET: 'NOT_SAVED_YET',
  SAVING: 'SAVING',
  SAVED: 'SAVED',
  SAVE_FAILED: 'SAVE_FAILED',
});

const TOP_LEVEL_FIELDS = Object.freeze([
  'checkpointId', 'format', 'formatVersion', 'schemaVersion', 'kind',
  'sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId',
  'generation', 'tick', 'worldEpoch', 'learningEpoch', 'economyEpoch',
  'engineVersion', 'physicsVersion', 'mapVersion', 'checksum', 'body', 'snapshot',
]);
const BODY_FIELDS = Object.freeze([
  'protectedFacts', 'slotDigests', 'slotSizes', 'totals',
]);
const TOTALS_FIELDS = Object.freeze([
  'slotCount', 'slotBytes', 'protectedFactCount', 'protectedFactBytes', 'snapshotBytes',
]);
const SNAPSHOT_FIELDS = Object.freeze([
  'version', 'schemaVersion', 'formatVersion', 'kind', 'session', 'versions', 'slots',
]);
const SESSION_FIELDS = Object.freeze([
  'sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId',
  'generation', 'tick', 'worldEpoch', 'learningEpoch', 'economyEpoch',
]);
const VERSION_FIELDS = Object.freeze(['engine', 'physics', 'map']);
const HEX_64 = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/* -------------------------------------------------------------------------- */
/* Canonical JSON, digests and plain-data helpers                             */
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

function isBoundedId(value, maxLength = CHECKPOINT_LIMITS.maxIdCodeUnits) {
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

/** Strict canonical JSON (SDA-CJSON-1 subset): sorted keys, finite values only. */
export function canonicalCheckpointJSON(value, stack = new Set()) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalCheckpointJSON: non-finite number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type !== 'object') throw new TypeError(`canonicalCheckpointJSON: unsupported type ${type}`);
  if (stack.has(value)) throw new TypeError('canonicalCheckpointJSON: cyclic structure');
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new TypeError('canonicalCheckpointJSON: sparse array');
        parts.push(canonicalCheckpointJSON(value[index], stack));
      }
      return `[${parts.join(',')}]`;
    }
    if (!isPlainObject(value)) throw new TypeError('canonicalCheckpointJSON: non-plain object');
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError('canonicalCheckpointJSON: symbol keys are not supported');
    }
    const keys = Object.keys(value).sort(compareCodeUnits);
    if (Object.getOwnPropertyNames(value).length !== keys.length) {
      throw new TypeError('canonicalCheckpointJSON: non-enumerable properties are not supported');
    }
    const parts = [];
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) {
        throw new TypeError(`canonicalCheckpointJSON: dangerous key "${key}"`);
      }
      const child = value[key];
      if (child === undefined) throw new TypeError('canonicalCheckpointJSON: undefined value');
      parts.push(`${JSON.stringify(key)}:${canonicalCheckpointJSON(child, stack)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

function utf8Encode(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure synchronous SHA-256 over UTF-8 text, 64 lowercase hex characters. */
function sha256Hex(text) {
  const bytes = utf8Encode(text);
  const bitLength = bytes.length * 8;
  const paddedLength = ((bytes.length + 9 + 63) >> 6) << 6;
  const data = new Uint8Array(paddedLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const s0 = (rotr32(w[index - 15], 7) ^ rotr32(w[index - 15], 18) ^ (w[index - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[index - 2], 17) ^ rotr32(w[index - 2], 19) ^ (w[index - 2] >>> 10)) >>> 0;
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[index] + w[index]) >>> 0;
      const s0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export function checkpointDigest(value) {
  return sha256Hex(canonicalCheckpointJSON(value));
}

function canonicalBytes(value) {
  return utf8Encode(canonicalCheckpointJSON(value)).length;
}

function cloneJSON(value) {
  return JSON.parse(canonicalCheckpointJSON(value));
}

function freezeClone(value) {
  return deepFreeze(cloneJSON(value));
}

function refusal(code, reason, extras = {}) {
  return deepFreeze({
    ok: false,
    code,
    reason: reason ?? code,
    ...extras,
  });
}

function describeError(error, fallback) {
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' && error.code.length > 0
      ? error.code
      : (typeof error.reason === 'string' && error.reason.length > 0 ? error.reason : fallback);
    let message = typeof error.message === 'string' ? error.message : fallback;
    if (message.length > 512) message = message.slice(0, 512);
    return { code, message };
  }
  return { code: fallback, message: String(error).slice(0, 512) };
}

function rejectUnknown(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `UNKNOWN_FIELD:${label}.${key}`;
  }
  return null;
}

function readVersions(raw) {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!VERSION_FIELDS.includes(key)) return null;
  }
  const out = {};
  for (const key of VERSION_FIELDS) {
    const value = raw[key];
    if (!isBoundedId(value)) return null;
    out[key] = value;
  }
  return out;
}

function normalizeContext(contextInput) {
  if (!isPlainObject(contextInput)) return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: 'INVALID_CONTEXT' };
  const allowed = [
    'sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId',
    'worldEpoch', 'learningEpoch', 'economyEpoch', 'versions',
  ];
  const unknown = rejectUnknown(contextInput, allowed, 'context');
  if (unknown) return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: unknown };
  const sessionId = contextInput.sessionId;
  const sessionKind = contextInput.sessionKind ?? CHECKPOINT_SESSION_KINDS.ACADEMY;
  const playerId = contextInput.playerId;
  const profileId = contextInput.profileId;
  const activeVersionId = contextInput.activeVersionId;
  const worldEpoch = contextInput.worldEpoch ?? 0;
  const learningEpoch = contextInput.learningEpoch ?? 0;
  const economyEpoch = contextInput.economyEpoch ?? 0;
  const versions = readVersions(contextInput.versions ?? CHECKPOINT_DEFAULT_VERSIONS);
  for (const [name, value] of [
    ['sessionId', sessionId], ['playerId', playerId], ['profileId', profileId],
    ['activeVersionId', activeVersionId],
  ]) {
    if (!isBoundedId(value)) {
      return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: `INVALID_CONTEXT_${name}` };
    }
  }
  if (!SESSION_KIND_SET.has(sessionKind)) {
    return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: 'INVALID_CONTEXT_sessionKind' };
  }
  if (!isNonNegativeSafeInteger(worldEpoch) || !isNonNegativeSafeInteger(learningEpoch)
    || !isNonNegativeSafeInteger(economyEpoch)) {
    return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: 'INVALID_CONTEXT_EPOCH' };
  }
  if (!versions) {
    return { ok: false, code: CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, reason: 'INVALID_CONTEXT_versions' };
  }
  return {
    ok: true,
    context: deepFreeze({
      sessionId, sessionKind, playerId, profileId, activeVersionId,
      worldEpoch, learningEpoch, economyEpoch, versions,
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* Protected fact registry                                                    */
/* -------------------------------------------------------------------------- */

function normalizeProtectedFact(raw, position) {
  if (!isPlainObject(raw)) return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'FACT_NOT_PLAIN', { position });
  const allowed = ['factId', 'kind', 'tick', 'payload'];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'UNKNOWN_FACT_FIELD', { field: key });
  }
  if (!isBoundedId(raw.factId)) return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'INVALID_FACT_ID', { position });
  if (!isBoundedId(raw.kind) || !PROTECTED_FACT_KIND_SET.has(raw.kind)) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'INVALID_FACT_KIND', { field: 'kind' });
  }
  if (!isNonNegativeSafeInteger(raw.tick)) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'INVALID_FACT_TICK', { field: 'tick' });
  }
  let payload;
  try {
    payload = raw.payload === undefined ? null : cloneJSON(raw.payload);
  } catch (error) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'INVALID_FACT_PAYLOAD', { position });
  }
  const fact = deepFreeze({ factId: raw.factId, kind: raw.kind, tick: raw.tick, payload });
  let bytes;
  try {
    bytes = canonicalBytes(fact);
  } catch (error) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'INVALID_FACT_PAYLOAD', { position });
  }
  return { ok: true, fact, bytes };
}

/**
 * Bounded protected-facts registry (Docs/PERSISTENCE.md §5.3): commercial
 * events, reward settlements, learning invalidations and opportunity ticks are
 * retained across failed commits, attached to the next generation with tick <=
 * generation tick, and released only after durable storage acknowledgment.
 * Overflow suspends the registry/pipeline with PROTECTED_OVERFLOW; caller
 * `resume()` is required after export/cleanup and facts are never dropped
 * silently.
 */
export function createProtectedFactRegistry(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createProtectedFactRegistry options must be a plain object');
  for (const key of Object.keys(options)) {
    if (key !== 'maxFacts' && key !== 'maxBytes') {
      throw new TypeError(`unknown createProtectedFactRegistry option "${key}"`);
    }
  }
  const maxFacts = options.maxFacts ?? CHECKPOINT_LIMITS.maxProtectedFacts;
  const maxBytes = options.maxBytes ?? CHECKPOINT_LIMITS.maxProtectedBytes;
  if (!isPositiveSafeInteger(maxFacts) || maxFacts > CHECKPOINT_LIMITS.maxProtectedFacts) {
    throw new RangeError(`maxFacts must be 1..${CHECKPOINT_LIMITS.maxProtectedFacts}`);
  }
  if (!isPositiveSafeInteger(maxBytes) || maxBytes > CHECKPOINT_LIMITS.maxProtectedBytes) {
    throw new RangeError(`maxBytes must be 1..${CHECKPOINT_LIMITS.maxProtectedBytes}`);
  }
  const facts = new Map();
  const order = [];
  const factBytes = new Map();
  let usedBytes = 0;
  let suspended = false;
  let overflowCount = 0;
  let releasedCount = 0;
  let disposed = false;

  function add(factInput) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    if (suspended) {
      return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'SUSPENDED', {
        suspended: true,
        count: facts.size,
        bytes: usedBytes,
        limits: { maxFacts, maxBytes },
      });
    }
    const normalized = normalizeProtectedFact(factInput, facts.size);
    if (!normalized.ok) return normalized;
    const fact = normalized.fact;
    if (facts.has(fact.factId)) {
      const existing = facts.get(fact.factId);
      if (canonicalCheckpointJSON(existing) === canonicalCheckpointJSON(fact)) {
        return deepFreeze({ ok: true, accepted: true, duplicate: true, alreadyRecorded: true, fact: existing });
      }
      return refusal(CHECKPOINT_CODES.DUPLICATE_FACT, 'CONFLICT', { factId: fact.factId });
    }
    if (facts.size + 1 > maxFacts || usedBytes + normalized.bytes > maxBytes) {
      suspended = true;
      overflowCount += 1;
      return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'CAPACITY', {
        suspended: true,
        count: facts.size,
        bytes: usedBytes,
        incomingBytes: normalized.bytes,
        limits: { maxFacts, maxBytes },
      });
    }
    facts.set(fact.factId, fact);
    factBytes.set(fact.factId, normalized.bytes);
    order.push(fact.factId);
    usedBytes += normalized.bytes;
    return deepFreeze({
      ok: true,
      accepted: true,
      duplicate: false,
      alreadyRecorded: false,
      fact,
      bytes: normalized.bytes,
    });
  }

  function peek(maxTickInput = Number.POSITIVE_INFINITY) {
    if (disposed) return Object.freeze([]);
    const out = [];
    for (const id of order) {
      const fact = facts.get(id);
      if (!fact) continue;
      if (fact.tick <= maxTickInput) out.push(fact);
    }
    return deepFreeze(out.map((fact) => cloneJSON(fact)));
  }

  function list() {
    return peek(Number.POSITIVE_INFINITY);
  }

  function acknowledge(factsOrIds) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    if (!Array.isArray(factsOrIds)) return refusal(CHECKPOINT_CODES.INVALID_RECORD, 'EXPECTED_ARRAY');
    const released = [];
    for (const entry of factsOrIds) {
      const id = typeof entry === 'string' ? entry : (isPlainObject(entry) ? entry.factId : null);
      if (!isBoundedId(id) || !facts.has(id)) continue;
      released.push(id);
      facts.delete(id);
      const bytes = factBytes.get(id) ?? 0;
      factBytes.delete(id);
      usedBytes = Math.max(0, usedBytes - bytes);
      const index = order.indexOf(id);
      if (index !== -1) order.splice(index, 1);
    }
    releasedCount += released.length;
    return deepFreeze({ ok: true, released: released.length, releasedIds: released });
  }

  function resume() {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    const wasSuspended = suspended;
    suspended = false;
    return deepFreeze({ ok: true, resumed: wasSuspended, alreadyResumed: !wasSuspended });
  }

  function stats() {
    return deepFreeze({
      version: CHECKPOINT_VERSION,
      count: disposed ? 0 : facts.size,
      bytes: disposed ? 0 : usedBytes,
      suspended: !disposed && suspended,
      overflowCount,
      releasedCount,
      limits: { maxFacts, maxBytes },
      disposed,
    });
  }

  function reset() {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    facts.clear();
    factBytes.clear();
    order.length = 0;
    usedBytes = 0;
    suspended = false;
    return deepFreeze({ ok: true, reset: true });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    facts.clear();
    factBytes.clear();
    order.length = 0;
    usedBytes = 0;
    suspended = false;
    disposed = true;
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    add,
    peek,
    list,
    acknowledge,
    release: acknowledge,
    resume,
    stats,
    reset,
    dispose,
    get suspended() { return !disposed && suspended; },
    get count() { return disposed ? 0 : facts.size; },
    get bytes() { return disposed ? 0 : usedBytes; },
    get disposed() { return disposed; },
  });
}

/* -------------------------------------------------------------------------- */
/* Record build and validation                                                */
/* -------------------------------------------------------------------------- */

export function checkpointRecordId(sessionId, generation) {
  if (!isBoundedId(sessionId)) throw new TypeError('checkpointRecordId: invalid sessionId');
  if (!isPositiveSafeInteger(generation)) throw new TypeError('checkpointRecordId: invalid generation');
  return `checkpoint:${sessionId}:${generation}`;
}

/**
 * Build a frozen checkpoint record from captured slots (envelope + snapshot +
 * body metadata/protected facts). Synchronous and defensive: missing required
 * slots, unknown fields, non-JSON values, duplicate protected facts and size
 * overflow fail closed without truncation.
 */
export function buildCheckpointRecord(input) {
  if (!isPlainObject(input)) return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'INPUT_NOT_PLAIN');
  const allowedInput = ['context', 'tick', 'generation', 'slots', 'protectedFacts'];
  const unknownInput = rejectUnknown(input, allowedInput, 'input');
  if (unknownInput) return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, unknownInput);
  const contextResult = normalizeContext(input.context);
  if (!contextResult.ok) return contextResult;
  const context = contextResult.context;
  const tick = input.tick;
  const generation = input.generation;
  if (!isNonNegativeSafeInteger(tick)) return refusal(CHECKPOINT_CODES.INVALID_TICK, 'INVALID_TICK');
  if (!isPositiveSafeInteger(generation)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'INVALID_GENERATION');
  }
  if (!isPlainObject(input.slots)) return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'INVALID_SLOTS');
  for (const slotName of Object.keys(input.slots)) {
    if (!SLOT_NAME_SET.has(slotName)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'UNKNOWN_SLOT', { slot: slotName });
    }
  }
  const slots = {};
  for (const slotName of CHECKPOINT_SLOT_NAMES) {
    const present = hasOwn(input.slots, slotName) && input.slots[slotName] !== undefined;
    if (!present) {
      if (REQUIRED_SLOT_SET.has(slotName)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'MISSING_SLOT', { slot: slotName });
      }
      slots[slotName] = null;
      continue;
    }
    const value = input.slots[slotName];
    if (value === null) {
      if (REQUIRED_SLOT_SET.has(slotName)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'MISSING_SLOT', { slot: slotName });
      }
      slots[slotName] = null;
      continue;
    }
    try {
      slots[slotName] = cloneJSON(value);
    } catch (error) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOT_JSON', { slot: slotName });
    }
  }

  const rawFacts = input.protectedFacts === undefined ? [] : input.protectedFacts;
  if (!Array.isArray(rawFacts)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_PROTECTED_FACTS');
  }
  if (rawFacts.length > CHECKPOINT_LIMITS.maxProtectedFacts) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'PROTECTED_FACT_LIMIT', {
      count: rawFacts.length,
      limit: CHECKPOINT_LIMITS.maxProtectedFacts,
    });
  }
  const protectedFacts = [];
  const factIds = new Set();
  let protectedFactBytes = 0;
  for (let index = 0; index < rawFacts.length; index += 1) {
    const normalized = normalizeProtectedFact(rawFacts[index], index);
    if (!normalized.ok) return normalized;
    const fact = normalized.fact;
    if (factIds.has(fact.factId)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DUPLICATE_FACT_ID', { factId: fact.factId });
    }
    if (fact.tick > tick) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'FACT_TICK_FUTURE', {
        factId: fact.factId,
        factTick: fact.tick,
        tick,
      });
    }
    factIds.add(fact.factId);
    protectedFacts.push(fact);
    protectedFactBytes += normalized.bytes;
  }
  if (protectedFactBytes > CHECKPOINT_LIMITS.maxProtectedBytes) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'PROTECTED_BYTE_LIMIT', {
      bytes: protectedFactBytes,
      limit: CHECKPOINT_LIMITS.maxProtectedBytes,
    });
  }

  const slotDigests = {};
  const slotSizes = {};
  let slotBytes = 0;
  for (const slotName of CHECKPOINT_SLOT_NAMES) {
    let canonical;
    try {
      canonical = canonicalCheckpointJSON(slots[slotName]);
    } catch (error) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOT_JSON', { slot: slotName });
    }
    const bytes = utf8Encode(canonical).length;
    if (bytes > CHECKPOINT_LIMITS.maxSlotBytes) {
      return refusal(CHECKPOINT_CODES.BODY_TOO_LARGE, 'SLOT_TOO_LARGE', {
        slot: slotName,
        bytes,
        limit: CHECKPOINT_LIMITS.maxSlotBytes,
      });
    }
    slotDigests[slotName] = sha256Hex(canonical);
    slotSizes[slotName] = bytes;
    slotBytes += bytes;
  }

  const session = {
    sessionId: context.sessionId,
    sessionKind: context.sessionKind,
    playerId: context.playerId,
    profileId: context.profileId,
    activeVersionId: context.activeVersionId,
    generation,
    tick,
    worldEpoch: context.worldEpoch,
    learningEpoch: context.learningEpoch,
    economyEpoch: context.economyEpoch,
  };
  const snapshot = {
    version: CHECKPOINT_VERSION,
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    kind: CHECKPOINT_KIND,
    session,
    versions: {
      engine: context.versions.engine,
      physics: context.versions.physics,
      map: context.versions.map,
    },
    slots,
  };
  let snapshotBytes;
  try {
    snapshotBytes = canonicalBytes(snapshot);
  } catch (error) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SNAPSHOT_JSON');
  }
  const body = {
    protectedFacts,
    slotDigests,
    slotSizes,
    totals: {
      slotCount: CHECKPOINT_SLOT_NAMES.length,
      slotBytes,
      protectedFactCount: protectedFacts.length,
      protectedFactBytes,
      snapshotBytes,
    },
  };
  const recordBase = {
    checkpointId: checkpointRecordId(context.sessionId, generation),
    format: CHECKPOINT_FORMAT,
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    kind: CHECKPOINT_KIND,
    sessionId: context.sessionId,
    sessionKind: context.sessionKind,
    playerId: context.playerId,
    profileId: context.profileId,
    activeVersionId: context.activeVersionId,
    generation,
    tick,
    worldEpoch: context.worldEpoch,
    learningEpoch: context.learningEpoch,
    economyEpoch: context.economyEpoch,
    engineVersion: context.versions.engine,
    physicsVersion: context.versions.physics,
    mapVersion: context.versions.map,
    body,
    snapshot,
  };
  let checksum;
  try {
    checksum = sha256Hex(canonicalCheckpointJSON(recordBase));
  } catch (error) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_RECORD_JSON');
  }
  const record = deepFreeze(cloneJSON({ ...recordBase, checksum }));
  const measured = validateRecord(CHECKPOINT_STORE, record);
  if (!measured.ok) {
    return refusal(measured.code, measured.reason, {
      message: measured.message,
      details: measured.details,
    });
  }
  return deepFreeze({
    ok: true,
    status: CHECKPOINT_CODES.CAPTURED,
    code: null,
    reason: null,
    record,
    checkpointId: record.checkpointId,
    generation,
    tick,
    checksum,
    bytes: measured.bytes,
    bodyBytes: measured.bodyBytes,
    snapshotBytes,
    slotBytes,
    protectedFactCount: protectedFacts.length,
  });
}

function checkFieldSet(object, required, allowed, label) {
  for (const name of required) {
    if (!hasOwn(object, name)) {
      return { ok: false, reason: 'MISSING_FIELD', field: `${label}.${name}` };
    }
  }
  for (const name of Object.keys(object)) {
    if (!allowed.includes(name)) {
      return { ok: false, reason: 'UNKNOWN_FIELD', field: `${label}.${name}` };
    }
  }
  return { ok: true };
}

/**
 * Validate a checkpoint record against the contract: schema/version, session
 * ownership, envelope↔snapshot consistency, canonical SHA-256 checksum, slot
 * digests/sizes, protected-fact bounds and optional slot validators. Returns
 * exact closed skip reasons for corrupt/newer/foreign generations.
 */
export function validateCheckpointRecord(recordInput, options = {}) {
  if (!isPlainObject(recordInput)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'NOT_PLAIN_OBJECT');
  }
  if (!isPlainObject(options)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_OPTIONS');
  }
  const fieldCheck = checkFieldSet(recordInput, TOP_LEVEL_FIELDS, TOP_LEVEL_FIELDS, 'record');
  if (!fieldCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, fieldCheck.reason, { field: fieldCheck.field });
  }
  if (recordInput.format !== CHECKPOINT_FORMAT) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'UNKNOWN_FORMAT', { field: 'format' });
  }
  if (recordInput.kind !== CHECKPOINT_KIND) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'UNKNOWN_KIND', { field: 'kind' });
  }
  if (recordInput.formatVersion !== CHECKPOINT_FORMAT_VERSION
    || recordInput.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
    return refusal(CHECKPOINT_CODES.INCOMPATIBLE_VERSION, 'UNSUPPORTED_RECORD_VERSION', {
      field: 'formatVersion',
      actual: {
        formatVersion: recordInput.formatVersion,
        schemaVersion: recordInput.schemaVersion,
      },
      expected: {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      },
    });
  }
  if (!isBoundedId(recordInput.checkpointId)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_CHECKPOINT_ID', { field: 'checkpointId' });
  }
  for (const field of ['sessionId', 'playerId', 'profileId', 'activeVersionId', 'engineVersion', 'physicsVersion', 'mapVersion']) {
    if (!isBoundedId(recordInput[field])) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_FIELD', { field });
    }
  }
  if (!SESSION_KIND_SET.has(recordInput.sessionKind)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SESSION_KIND', { field: 'sessionKind' });
  }
  if (!isPositiveSafeInteger(recordInput.generation)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_GENERATION', { field: 'generation' });
  }
  if (recordInput.checkpointId !== checkpointRecordId(recordInput.sessionId, recordInput.generation)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'CHECKPOINT_ID_MISMATCH', { field: 'checkpointId' });
  }
  for (const field of ['tick', 'worldEpoch', 'learningEpoch', 'economyEpoch']) {
    if (!isNonNegativeSafeInteger(recordInput[field])) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_FIELD', { field });
    }
  }
  if (typeof recordInput.checksum !== 'string' || !HEX_64.test(recordInput.checksum)) {
    return refusal(CHECKPOINT_CODES.CHECKSUM_MISMATCH, 'INVALID_CHECKSUM_FORMAT', { field: 'checksum' });
  }
  if (!isPlainObject(recordInput.body)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_BODY', { field: 'body' });
  }
  if (!isPlainObject(recordInput.snapshot)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SNAPSHOT', { field: 'snapshot' });
  }

  if (options.expectedSessionId !== undefined && recordInput.sessionId !== options.expectedSessionId) {
    return refusal(CHECKPOINT_CODES.FOREIGN_CHECKPOINT, 'SESSION_MISMATCH', {
      expectedSessionId: options.expectedSessionId,
      actualSessionId: recordInput.sessionId,
    });
  }
  if (options.expectedSessionKind !== undefined && recordInput.sessionKind !== options.expectedSessionKind) {
    return refusal(CHECKPOINT_CODES.FOREIGN_CHECKPOINT, 'SESSION_KIND_MISMATCH', {
      expectedSessionKind: options.expectedSessionKind,
      actualSessionKind: recordInput.sessionKind,
    });
  }
  if (options.expectedPlayerId !== undefined && recordInput.playerId !== options.expectedPlayerId) {
    return refusal(CHECKPOINT_CODES.FOREIGN_CHECKPOINT, 'PLAYER_MISMATCH', {
      expectedPlayerId: options.expectedPlayerId,
      actualPlayerId: recordInput.playerId,
    });
  }
  if (options.expectedProfileId !== undefined && recordInput.profileId !== options.expectedProfileId) {
    return refusal(CHECKPOINT_CODES.PROFILE_MISMATCH, 'PROFILE_MISMATCH', {
      expectedProfileId: options.expectedProfileId,
      actualProfileId: recordInput.profileId,
    });
  }
  if (options.expectedLearningEpoch !== undefined && recordInput.learningEpoch !== options.expectedLearningEpoch) {
    return refusal(CHECKPOINT_CODES.LEARNING_EPOCH_MISMATCH, 'LEARNING_EPOCH_MISMATCH', {
      expectedLearningEpoch: options.expectedLearningEpoch,
      actualLearningEpoch: recordInput.learningEpoch,
    });
  }
  if (options.expectedVersions !== undefined) {
    const expected = readVersions(options.expectedVersions);
    if (!expected) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_EXPECTED_VERSIONS');
    }
    if (recordInput.engineVersion !== expected.engine
      || recordInput.physicsVersion !== expected.physics
      || recordInput.mapVersion !== expected.map) {
      return refusal(CHECKPOINT_CODES.INCOMPATIBLE_VERSION, 'VERSION_MISMATCH', {
        expected,
        actual: {
          engine: recordInput.engineVersion,
          physics: recordInput.physicsVersion,
          map: recordInput.mapVersion,
        },
      });
    }
  }

  let computedChecksum;
  try {
    const { checksum: _checksum, ...withoutChecksum } = recordInput;
    computedChecksum = sha256Hex(canonicalCheckpointJSON(withoutChecksum));
  } catch (error) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_RECORD_JSON');
  }
  if (computedChecksum !== recordInput.checksum) {
    return refusal(CHECKPOINT_CODES.CHECKSUM_MISMATCH, 'ENVELOPE_CHECKSUM_MISMATCH', {
      expected: computedChecksum,
      actual: recordInput.checksum,
    });
  }

  const bodyFieldCheck = checkFieldSet(recordInput.body, BODY_FIELDS, BODY_FIELDS, 'body');
  if (!bodyFieldCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, bodyFieldCheck.reason, { field: bodyFieldCheck.field });
  }
  const snapshotFieldCheck = checkFieldSet(recordInput.snapshot, SNAPSHOT_FIELDS, SNAPSHOT_FIELDS, 'snapshot');
  if (!snapshotFieldCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, snapshotFieldCheck.reason, { field: snapshotFieldCheck.field });
  }
  const snapshot = recordInput.snapshot;
  if (snapshot.version !== CHECKPOINT_VERSION
    || snapshot.schemaVersion !== CHECKPOINT_SCHEMA_VERSION
    || snapshot.formatVersion !== CHECKPOINT_FORMAT_VERSION
    || snapshot.kind !== CHECKPOINT_KIND) {
    return refusal(CHECKPOINT_CODES.INCOMPATIBLE_VERSION, 'UNSUPPORTED_SNAPSHOT_VERSION', { field: 'snapshot.version' });
  }
  if (!isPlainObject(snapshot.session)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SESSION', { field: 'snapshot.session' });
  }
  const sessionCheck = checkFieldSet(snapshot.session, SESSION_FIELDS, SESSION_FIELDS, 'snapshot.session');
  if (!sessionCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, sessionCheck.reason, { field: sessionCheck.field });
  }
  const session = snapshot.session;
  if (session.tick !== recordInput.tick) {
    return refusal(CHECKPOINT_CODES.TICK_MISMATCH, 'ENVELOPE_SNAPSHOT_TICK_MISMATCH', { field: 'tick' });
  }
  if (session.profileId !== recordInput.profileId) {
    return refusal(CHECKPOINT_CODES.PROFILE_MISMATCH, 'ENVELOPE_SNAPSHOT_PROFILE_MISMATCH', { field: 'profileId' });
  }
  if (session.learningEpoch !== recordInput.learningEpoch) {
    return refusal(CHECKPOINT_CODES.LEARNING_EPOCH_MISMATCH, 'ENVELOPE_SNAPSHOT_LEARNING_EPOCH_MISMATCH', {
      field: 'learningEpoch',
    });
  }
  for (const field of [
    'sessionId', 'sessionKind', 'playerId', 'activeVersionId',
    'generation', 'worldEpoch', 'economyEpoch',
  ]) {
    if (session[field] !== recordInput[field]) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'ENVELOPE_SNAPSHOT_MISMATCH', {
        field,
      });
    }
  }
  if (!isPlainObject(snapshot.versions)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_VERSIONS', { field: 'snapshot.versions' });
  }
  const versionsCheck = checkFieldSet(snapshot.versions, VERSION_FIELDS, VERSION_FIELDS, 'snapshot.versions');
  if (!versionsCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, versionsCheck.reason, { field: versionsCheck.field });
  }
  if (snapshot.versions.engine !== recordInput.engineVersion
    || snapshot.versions.physics !== recordInput.physicsVersion
    || snapshot.versions.map !== recordInput.mapVersion) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'ENVELOPE_SNAPSHOT_VERSION_MISMATCH', {
      field: 'snapshot.versions',
    });
  }

  if (!isPlainObject(snapshot.slots)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOTS', { field: 'snapshot.slots' });
  }
  const slotKeys = Object.keys(snapshot.slots);
  if (slotKeys.length > CHECKPOINT_LIMITS.maxSlots) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_LIMIT', { count: slotKeys.length });
  }
  for (const key of slotKeys) {
    if (!SLOT_NAME_SET.has(key)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'UNKNOWN_SLOT', { slot: key });
    }
  }
  for (const requiredSlot of CHECKPOINT_REQUIRED_SLOTS) {
    if (!hasOwn(snapshot.slots, requiredSlot) || snapshot.slots[requiredSlot] === null) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'MISSING_SLOT', { slot: requiredSlot });
    }
  }
  for (const key of CHECKPOINT_OPTIONAL_SLOTS) {
    if (hasOwn(snapshot.slots, key) && snapshot.slots[key] === null) continue;
  }

  if (!isPlainObject(recordInput.body.slotDigests) || !isPlainObject(recordInput.body.slotSizes)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOT_METADATA');
  }
  const digestKeys = Object.keys(recordInput.body.slotDigests).sort(compareCodeUnits);
  const sizeKeys = Object.keys(recordInput.body.slotSizes).sort(compareCodeUnits);
  if (digestKeys.length !== slotKeys.length || sizeKeys.length !== slotKeys.length) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_METADATA_KEYS');
  }
  const sortedSlots = [...slotKeys].sort(compareCodeUnits);
  for (let index = 0; index < sortedSlots.length; index += 1) {
    if (digestKeys[index] !== sortedSlots[index] || sizeKeys[index] !== sortedSlots[index]) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_METADATA_KEYS', { slot: sortedSlots[index] });
    }
  }
  let slotBytes = 0;
  for (const slotName of sortedSlots) {
    let canonical;
    try {
      canonical = canonicalCheckpointJSON(snapshot.slots[slotName]);
    } catch (error) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOT_JSON', { slot: slotName });
    }
    const bytes = utf8Encode(canonical).length;
    if (bytes > CHECKPOINT_LIMITS.maxSlotBytes) {
      return refusal(CHECKPOINT_CODES.BODY_TOO_LARGE, 'SLOT_TOO_LARGE', {
        slot: slotName,
        bytes,
        limit: CHECKPOINT_LIMITS.maxSlotBytes,
      });
    }
    const digest = sha256Hex(canonical);
    if (recordInput.body.slotDigests[slotName] !== digest) {
      return refusal(CHECKPOINT_CODES.CHECKSUM_MISMATCH, 'SLOT_DIGEST_MISMATCH', { slot: slotName });
    }
    if (recordInput.body.slotSizes[slotName] !== bytes) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_SIZE_MISMATCH', {
        slot: slotName,
        expected: bytes,
        actual: recordInput.body.slotSizes[slotName],
      });
    }
    slotBytes += bytes;
  }

  if (!Array.isArray(recordInput.body.protectedFacts)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_PROTECTED_FACTS');
  }
  if (recordInput.body.protectedFacts.length > CHECKPOINT_LIMITS.maxProtectedFacts) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'PROTECTED_FACT_LIMIT', {
      count: recordInput.body.protectedFacts.length,
      limit: CHECKPOINT_LIMITS.maxProtectedFacts,
    });
  }
  const factIds = new Set();
  let protectedFactBytes = 0;
  for (let index = 0; index < recordInput.body.protectedFacts.length; index += 1) {
    const normalized = normalizeProtectedFact(recordInput.body.protectedFacts[index], index);
    if (!normalized.ok) return normalized;
    const fact = normalized.fact;
    if (factIds.has(fact.factId)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DUPLICATE_FACT_ID', { factId: fact.factId });
    }
    if (fact.tick > recordInput.tick) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'FACT_TICK_FUTURE', {
        factId: fact.factId,
        factTick: fact.tick,
        tick: recordInput.tick,
      });
    }
    factIds.add(fact.factId);
    protectedFactBytes += normalized.bytes;
  }
  if (protectedFactBytes > CHECKPOINT_LIMITS.maxProtectedBytes) {
    return refusal(CHECKPOINT_CODES.PROTECTED_OVERFLOW, 'PROTECTED_BYTE_LIMIT', {
      bytes: protectedFactBytes,
      limit: CHECKPOINT_LIMITS.maxProtectedBytes,
    });
  }

  if (!isPlainObject(recordInput.body.totals)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_TOTALS', { field: 'body.totals' });
  }
  const totalsCheck = checkFieldSet(recordInput.body.totals, TOTALS_FIELDS, TOTALS_FIELDS, 'body.totals');
  if (!totalsCheck.ok) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, totalsCheck.reason, { field: totalsCheck.field });
  }
  const totals = recordInput.body.totals;
  let snapshotBytes;
  try {
    snapshotBytes = canonicalBytes(snapshot);
  } catch (error) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SNAPSHOT_JSON');
  }
  if (totals.slotCount !== sortedSlots.length
    || totals.slotBytes !== slotBytes
    || totals.protectedFactCount !== recordInput.body.protectedFacts.length
    || totals.protectedFactBytes !== protectedFactBytes
    || totals.snapshotBytes !== snapshotBytes) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'TOTALS_MISMATCH');
  }

  const measured = validateRecord(CHECKPOINT_STORE, recordInput);
  if (!measured.ok) {
    return refusal(measured.code, measured.reason, {
      message: measured.message,
      details: measured.details,
    });
  }
  if (measured.bodyBytes > CHECKPOINT_LIMITS.maxBodyBytes) {
    return refusal(CHECKPOINT_CODES.BODY_TOO_LARGE, 'BODY_TOO_LARGE', {
      bytes: measured.bodyBytes,
      limit: CHECKPOINT_LIMITS.maxBodyBytes,
    });
  }
  if (measured.bytes > CHECKPOINT_LIMITS.maxRecordBytes) {
    return refusal(CHECKPOINT_CODES.RECORD_TOO_LARGE, 'RECORD_TOO_LARGE', {
      bytes: measured.bytes,
      limit: CHECKPOINT_LIMITS.maxRecordBytes,
    });
  }

  // Light structural integrity checks (dangling references/duplicate IDs).
  const slots = snapshot.slots;
  const segments = slots.segments;
  if (isPlainObject(segments) && Array.isArray(segments.openSegments)) {
    const ids = new Set();
    for (const segment of segments.openSegments) {
      if (!isPlainObject(segment) || !isBoundedId(segment.segmentId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_OPEN_SEGMENT');
      }
      if (ids.has(segment.segmentId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DUPLICATE_SEGMENT_ID', {
          segmentId: segment.segmentId,
        });
      }
      ids.add(segment.segmentId);
    }
  }
  if (isPlainObject(slots.profiles) && Array.isArray(slots.profiles.versions)
    && isBoundedId(slots.profiles.profileId)) {
    if (slots.profiles.profileId !== recordInput.profileId) {
      return refusal(CHECKPOINT_CODES.PROFILE_MISMATCH, 'PROFILE_SLOT_MISMATCH');
    }
    if (slots.profiles.activeVersionId !== recordInput.activeVersionId) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'ACTIVE_VERSION_MISMATCH');
    }
    const versionIds = new Set();
    for (const version of slots.profiles.versions) {
      if (!isPlainObject(version) || !isBoundedId(version.versionId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_PROFILE_VERSION');
      }
      if (versionIds.has(version.versionId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DUPLICATE_PROFILE_VERSION', {
          versionId: version.versionId,
        });
      }
      if (version.profileId !== recordInput.profileId) {
        return refusal(CHECKPOINT_CODES.PROFILE_MISMATCH, 'FOREIGN_PROFILE_VERSION');
      }
      versionIds.add(version.versionId);
    }
    if (!versionIds.has(slots.profiles.activeVersionId)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DANGLING_ACTIVE_VERSION', {
        activeVersionId: slots.profiles.activeVersionId,
      });
    }
  }
  if (isPlainObject(slots.world) && slots.world.sessionId !== undefined
    && slots.world.sessionId !== recordInput.sessionId) {
    return refusal(CHECKPOINT_CODES.FOREIGN_CHECKPOINT, 'WORLD_SESSION_MISMATCH');
  }
  const jobsSlot = slots.jobs;
  if (isPlainObject(jobsSlot)) {
    const jobsList = jobsSlot.jobs ?? jobsSlot.pending;
    if (!Array.isArray(jobsList)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOBS_SLOT');
    }
    const jobIds = new Set();
    for (const job of jobsList) {
      if (!isPlainObject(job)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_DESCRIPTOR');
      }
      const jobId = job.jobId ?? job.jobKey;
      if (!isBoundedId(jobId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_ID');
      }
      if (jobIds.has(jobId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'DUPLICATE_JOB_ID', { jobId });
      }
      jobIds.add(jobId);
      if (!isBoundedId(job.profileId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_PROFILE', { jobId });
      }
      if (!isNonNegativeSafeInteger(job.learningEpoch)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_EPOCH', { jobId });
      }
    }
  }

  if (isPlainObject(options.slotValidators)) {
    for (const slotName of Object.keys(options.slotValidators)) {
      const validator = options.slotValidators[slotName];
      if (typeof validator !== 'function' || !SLOT_NAME_SET.has(slotName)) continue;
      if (!hasOwn(slots, slotName)) continue;
      let result;
      try {
        result = validator(slots[slotName], {
          record: recordInput,
          generation: recordInput.generation,
          tick: recordInput.tick,
          sessionId: recordInput.sessionId,
          profileId: recordInput.profileId,
          learningEpoch: recordInput.learningEpoch,
          activeVersionId: recordInput.activeVersionId,
        });
      } catch (error) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_VALIDATOR_THREW', { slot: slotName });
      }
      if (result === true || result === undefined) continue;
      if (result === false) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'SLOT_INVALID', { slot: slotName });
      }
      if (isPlainObject(result)) {
        if (result.ok === true) continue;
        const allowedCheckpointCodes = new Set([
          CHECKPOINT_CODES.CHECKPOINT_INVALID,
          CHECKPOINT_CODES.CHECKSUM_MISMATCH,
          CHECKPOINT_CODES.TICK_MISMATCH,
          CHECKPOINT_CODES.PROFILE_MISMATCH,
          CHECKPOINT_CODES.LEARNING_EPOCH_MISMATCH,
          CHECKPOINT_CODES.FOREIGN_CHECKPOINT,
          CHECKPOINT_CODES.INCOMPATIBLE_VERSION,
          CHECKPOINT_CODES.BODY_TOO_LARGE,
          CHECKPOINT_CODES.RECORD_TOO_LARGE,
          CHECKPOINT_CODES.PROTECTED_OVERFLOW,
          CHECKPOINT_CODES.DEPTH_EXCEEDED,
          CHECKPOINT_CODES.ENTRY_LIMIT,
        ]);
        const nestedReason = typeof result.reason === 'string' && result.reason.length > 0
          ? result.reason
          : (typeof result.code === 'string' && result.code.length > 0 ? result.code : 'SLOT_INVALID');
        const code = typeof result.code === 'string' && allowedCheckpointCodes.has(result.code)
          ? result.code
          : CHECKPOINT_CODES.CHECKPOINT_INVALID;
        return refusal(code, nestedReason, {
          ...(result.details ?? {}),
          slot: slotName,
          nested: result,
        });
      }
      if (typeof result === 'string') {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, result, { slot: slotName });
      }
    }
  }

  const normalized = freezeClone(recordInput);
  return deepFreeze({
    ok: true,
    status: CHECKPOINT_CODES.VALID,
    code: null,
    reason: null,
    record: normalized,
    checkpointId: normalized.checkpointId,
    checksum: normalized.checksum,
    generation: normalized.generation,
    tick: normalized.tick,
    sessionId: normalized.sessionId,
    sessionKind: normalized.sessionKind,
    playerId: normalized.playerId,
    profileId: normalized.profileId,
    learningEpoch: normalized.learningEpoch,
    worldEpoch: normalized.worldEpoch,
    economyEpoch: normalized.economyEpoch,
    activeVersionId: normalized.activeVersionId,
    bytes: measured.bytes,
    bodyBytes: measured.bodyBytes,
    snapshotBytes,
    slotBytes,
  });
}

/* -------------------------------------------------------------------------- */
/* Segment recovery and job invalidation plans                                */
/* -------------------------------------------------------------------------- */

function cloneSegmentForReload(segment, tick) {
  const openTick = isNonNegativeSafeInteger(segment.openTick) ? segment.openTick : tick;
  const closeTick = Math.max(tick, openTick);
  return {
    ...cloneJSON(segment),
    state: 'INCOMPLETE',
    closeReason: 'RELOAD',
    closeTick,
  };
}

/**
 * Convert open segments from a checkpoint segments slot into INCOMPLETE/RELOAD
 * records. Supports both a real PBI 291 segment-ledger snapshot
 * (`{ entries, openSegmentId, counters }`) and the compact checkpoint recovery
 * shape (`{ openSegments: [...] }`). Returns the transformed snapshot and the
 * recovered segment records/IDs; the original snapshot is never mutated.
 */
export function recoverOpenSegments(slotSnapshot, tick) {
  if (!isNonNegativeSafeInteger(tick)) {
    return refusal(CHECKPOINT_CODES.INVALID_TICK, 'INVALID_TICK');
  }
  if (slotSnapshot === null || slotSnapshot === undefined) {
    return deepFreeze({
      ok: true,
      snapshot: null,
      recoveredSegments: [],
      recoveredIds: [],
    });
  }
  if (!isPlainObject(slotSnapshot)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SEGMENTS_SNAPSHOT');
  }
  if (Array.isArray(slotSnapshot.entries) && hasOwn(slotSnapshot, 'openSegmentId')) {
    const snapshot = cloneJSON(slotSnapshot);
    const recovered = [];
    let converted = 0;
    for (let index = 0; index < snapshot.entries.length; index += 1) {
      const entry = snapshot.entries[index];
      if (!isPlainObject(entry) || !isBoundedId(entry.segmentId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SEGMENTS_SNAPSHOT');
      }
      if (entry.state === 'OPEN') {
        const closed = cloneSegmentForReload(entry, tick);
        snapshot.entries[index] = closed;
        recovered.push(deepFreeze(cloneJSON(closed)));
        converted += 1;
      }
    }
    snapshot.openSegmentId = null;
    if (isPlainObject(snapshot.counters)) {
      snapshot.counters.segmentsClosed = (isNonNegativeSafeInteger(snapshot.counters.segmentsClosed)
        ? snapshot.counters.segmentsClosed : 0) + converted;
      snapshot.counters.segmentsIncomplete = (isNonNegativeSafeInteger(snapshot.counters.segmentsIncomplete)
        ? snapshot.counters.segmentsIncomplete : 0) + converted;
    }
    return deepFreeze({
      ok: true,
      snapshot,
      recoveredSegments: recovered,
      recoveredIds: recovered.map((segment) => segment.segmentId),
      shape: 'ledger',
    });
  }
  if (Array.isArray(slotSnapshot.openSegments)) {
    const snapshot = cloneJSON(slotSnapshot);
    const recovered = [];
    for (const entry of snapshot.openSegments) {
      if (!isPlainObject(entry) || !isBoundedId(entry.segmentId)) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SEGMENTS_SNAPSHOT');
      }
      const closed = cloneSegmentForReload(entry, tick);
      recovered.push(deepFreeze(closed));
    }
    snapshot.openSegments = [];
    return deepFreeze({
      ok: true,
      snapshot,
      recoveredSegments: recovered,
      recoveredIds: [...new Set(recovered.map((segment) => segment.segmentId))],
      shape: 'recovery-list',
    });
  }
  return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SEGMENTS_SNAPSHOT');
}

/**
 * Gather open segments from the checkpoint's `segments`, `modes` and
 * `telemetry` slots and mark all of them INCOMPLETE/RELOAD at the restored
 * generation tick. Modes/telemetry open records are reported with their exact
 * IDs so restore can never silently resume an open segment.
 */
export function recoverOpenSegmentsFromCheckpoint(slots, tick) {
  if (!isPlainObject(slots)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SLOTS');
  }
  const primary = recoverOpenSegments(slots.segments ?? null, tick);
  if (!primary.ok) return primary;
  const recovered = [...primary.recoveredSegments];
  const ids = new Set(primary.recoveredIds);
  const collectFromList = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!isPlainObject(entry) || !isBoundedId(entry.segmentId) || ids.has(entry.segmentId)) continue;
      const closed = deepFreeze(cloneSegmentForReload(entry, tick));
      recovered.push(closed);
      ids.add(entry.segmentId);
    }
  };
  if (isPlainObject(slots.modes) && Array.isArray(slots.modes.openSegments)) {
    collectFromList(slots.modes.openSegments);
  }
  if (isPlainObject(slots.telemetry)) {
    if (Array.isArray(slots.telemetry.openSegments)) collectFromList(slots.telemetry.openSegments);
    if (isPlainObject(slots.telemetry.openSegment)) collectFromList([slots.telemetry.openSegment]);
  }
  return deepFreeze({
    ok: true,
    segmentsSnapshot: primary.snapshot,
    recoveredSegments: recovered,
    recoveredIds: recovered.map((segment) => segment.segmentId),
    recoveredStates: recovered.map((segment) => ({
      segmentId: segment.segmentId,
      state: segment.state,
      closeReason: segment.closeReason,
      closeTick: segment.closeTick,
    })),
    shapes: {
      segments: primary.shape ?? null,
      segmentsTransformed: primary.snapshot !== null,
    },
  });
}

/** Classify stored jobs against the restored profileId + learningEpoch. */
export function classifyJobsForRestore(jobsSnapshot, identity) {
  if (!isPlainObject(identity)
    || !isBoundedId(identity.profileId)
    || !isNonNegativeSafeInteger(identity.learningEpoch)) {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_IDENTITY');
  }
  if (jobsSnapshot === null || jobsSnapshot === undefined) {
    return deepFreeze({ ok: true, relaunch: [], invalidated: [], total: 0 });
  }
  let list;
  if (Array.isArray(jobsSnapshot)) list = jobsSnapshot;
  else if (isPlainObject(jobsSnapshot)) {
    if (Array.isArray(jobsSnapshot.jobs)) list = jobsSnapshot.jobs;
    else if (Array.isArray(jobsSnapshot.pending)) list = jobsSnapshot.pending;
    else return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOBS_SLOT');
  } else {
    return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOBS_SLOT');
  }
  const relaunch = [];
  const invalidated = [];
  for (const rawJob of list) {
    if (!isPlainObject(rawJob)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_DESCRIPTOR');
    }
    const jobId = rawJob.jobId ?? rawJob.jobKey;
    if (!isBoundedId(jobId) || !isBoundedId(rawJob.profileId)
      || !isNonNegativeSafeInteger(rawJob.learningEpoch)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_JOB_DESCRIPTOR');
    }
    const job = deepFreeze(cloneJSON(rawJob));
    const reasons = [];
    if (job.profileId !== identity.profileId) reasons.push(CHECKPOINT_CODES.PROFILE_MISMATCH);
    if (job.learningEpoch !== identity.learningEpoch) reasons.push(CHECKPOINT_CODES.LEARNING_EPOCH_MISMATCH);
    if (job.relaunchable === false) reasons.push('JOB_NOT_RELAUNCHABLE');
    if (reasons.length === 0) {
      relaunch.push(deepFreeze({ status: 'RELAUNCH', jobId, job, profileId: job.profileId, learningEpoch: job.learningEpoch }));
    } else {
      invalidated.push(deepFreeze({
        status: 'INVALIDATED',
        jobId,
        job,
        reasons: Object.freeze(reasons),
        profileId: job.profileId,
        learningEpoch: job.learningEpoch,
      }));
    }
  }
  return deepFreeze({
    ok: true,
    relaunch,
    invalidated,
    total: relaunch.length + invalidated.length,
  });
}

/* -------------------------------------------------------------------------- */
/* Progression rows (written before checkpoint)                               */
/* -------------------------------------------------------------------------- */

/**
 * Derive the progression transaction rows for a coherent generation:
 * settings row plus progress rows (tracker, campaign journal, XP, daily,
 * challenges) all carrying the same generation/tick identity. Callers may
 * replace this via a progression port; rows are validated against repository
 * limits before any transaction runs.
 */
export function buildProgressionRows(recordInput) {
  if (!isPlainObject(recordInput) || !isPlainObject(recordInput.body)
    || !isPlainObject(recordInput.snapshot) || !isPlainObject(recordInput.snapshot.slots)) {
    return refusal(CHECKPOINT_CODES.PROGRESS_ROW_INVALID, 'INVALID_RECORD');
  }
  const record = recordInput;
  const slots = record.snapshot.slots;
  const sessionId = record.sessionId;
  const generation = record.generation;
  const tick = record.tick;
  const rows = [];
  if (isPlainObject(slots.settings) && slots.settings.playerId === record.playerId
    && isPlainObject(slots.settings.controlPreferences)) {
    rows.push({
      store: 'settings',
      record: {
        playerId: record.playerId,
        body: {
          settingsVersion: 1,
          controlPreferences: cloneJSON(slots.settings.controlPreferences),
        },
      },
    });
  }
  const progressRow = (recordId, category, kind, body) => {
    rows.push({
      store: 'progress',
      record: {
        recordId,
        sessionId,
        category,
        kind,
        status: 'ACTIVE',
        generation,
        tick,
        body: {
          kind,
          generation,
          tick,
          ...body,
        },
      },
    });
  };
  const standaloneTracker = isPlainObject(slots.missions) && isPlainObject(slots.missions.tracker)
    ? slots.missions.tracker
    : (isPlainObject(slots.campaign) && isPlainObject(slots.campaign.tracker)
      ? slots.campaign.tracker
      : null);
  if (standaloneTracker !== null) {
    progressRow(`tracker:${sessionId}`, 'PROGRESS', 'mission-tracker', {
      snapshot: cloneJSON(standaloneTracker),
    });
  }
  if (isPlainObject(slots.campaign)) {
    progressRow(`campaign:${sessionId}`, 'CAMPAIGN', 'campaign-journal', {
      catalogDigest: typeof slots.campaign.catalogDigest === 'string'
        ? slots.campaign.catalogDigest
        : null,
      journal: Array.isArray(slots.campaign.journal) ? cloneJSON(slots.campaign.journal) : [],
    });
  }
  if (isPlainObject(slots.progress)) {
    progressRow(`xp:${sessionId}`, 'PROGRESS', 'xp-ledger', {
      snapshot: cloneJSON(slots.progress),
    });
  }
  if (isPlainObject(slots.daily)) {
    progressRow(`daily:${sessionId}`, 'PROGRESS', 'daily-missions', {
      snapshot: cloneJSON(slots.daily),
    });
  }
  if (isPlainObject(slots.challenges)) {
    progressRow(`challenges:${sessionId}`, 'PROGRESS', 'challenge-director', {
      snapshot: cloneJSON(slots.challenges),
    });
  }
  const out = [];
  for (const entry of rows) {
    const measured = validateRecord(entry.store, entry.record);
    if (!measured.ok) {
      return refusal(measured.code, measured.reason, {
        store: entry.store,
        message: measured.message,
        details: measured.details,
      });
    }
    out.push({ store: entry.store, record: freezeClone(entry.record), key: measured.key });
  }
  return deepFreeze({
    ok: true,
    rows: out,
    generation,
    tick,
    count: out.length,
  });
}

/* -------------------------------------------------------------------------- */
/* Checkpoint service (capture, commit, load, restore)                        */
/* -------------------------------------------------------------------------- */

const SERVICE_OPTIONS = new Set([
  'repository', 'getContext', 'context', 'domainAdapters', 'slotValidators',
  'versions', 'protectedFactsRegistry', 'writerToken', 'jobPort',
]);

function normalizeAdapters(input) {
  const adapters = [];
  const seen = new Set();
  if (input === undefined || input === null) return { ok: true, adapters };
  const list = Array.isArray(input)
    ? input
    : (isPlainObject(input) ? Object.entries(input).map(([slot, value]) => ({ ...value, slot })) : null);
  if (!list) return { ok: false, reason: 'INVALID_DOMAIN_ADAPTERS' };
  for (const raw of list) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'INVALID_DOMAIN_ADAPTER' };
    const allowed = ['slot', 'name', 'tick', 'capture', 'validate', 'restore', 'prepare'];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) return { ok: false, reason: `UNKNOWN_ADAPTER_FIELD:${key}` };
    }
    const slot = raw.slot;
    if (!SLOT_NAME_SET.has(slot)) return { ok: false, reason: 'UNKNOWN_ADAPTER_SLOT' };
    if (seen.has(slot)) return { ok: false, reason: 'DUPLICATE_ADAPTER_SLOT' };
    seen.add(slot);
    if (raw.capture !== undefined && typeof raw.capture !== 'function') {
      return { ok: false, reason: 'INVALID_ADAPTER_CAPTURE' };
    }
    for (const fn of ['validate', 'restore', 'prepare']) {
      if (raw[fn] !== undefined && typeof raw[fn] !== 'function') {
        return { ok: false, reason: `INVALID_ADAPTER_${fn.toUpperCase()}` };
      }
    }
    if (raw.tick !== undefined && typeof raw.tick !== 'function' && !isNonNegativeSafeInteger(raw.tick)) {
      return { ok: false, reason: 'INVALID_ADAPTER_TICK' };
    }
    adapters.push(raw);
  }
  return { ok: true, adapters };
}

function readRepositoryState(repository) {
  if (!repository) return { state: 'FAILED', role: 'NONE', reason: 'NO_REPOSITORY' };
  return {
    state: repository.state ?? 'READY',
    role: repository.role ?? 'WRITER',
    reason: repository.reason ?? null,
  };
}

function stateFailureCode(state) {
  if (state === 'CLOSED') return 'CLOSED';
  if (state === 'DISPOSED') return 'DISPOSED';
  if (state === 'OPENING') return 'NOT_READY';
  if (state === 'FAILED' || state === 'BLOCKED_UPGRADE' || state === 'RELEASED_FOR_UPGRADE') return 'NOT_READY';
  return 'NOT_READY';
}

/**
 * Create the checkpoint service over an injected repository port plus explicit
 * domain adapters. The service captures synchronous coherent snapshots at a
 * tick boundary, validates/writes one generation at a time with progression
 * rows committed before the checkpoint transaction, selects the newest valid
 * generation, and restores validated domains in deterministic order with a
 * PAUSED/AUTO launch, recovered INCOMPLETE/RELOAD segments and job
 * relaunch/invalidation classification.
 */
export function createCheckpointService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createCheckpointService options must be a plain object');
  for (const key of Object.keys(options)) {
    if (!SERVICE_OPTIONS.has(key)) throw new TypeError(`unknown createCheckpointService option "${key}"`);
  }
  const repository = options.repository ?? null;
  if (repository !== null) {
    for (const method of ['get', 'getAll', 'runTransaction']) {
      if (typeof repository[method] !== 'function') {
        throw new TypeError(`repository port must provide ${method}`);
      }
    }
  }
  if (options.getContext !== undefined && typeof options.getContext !== 'function') {
    throw new TypeError('getContext must be a function');
  }
  const staticContext = options.context === undefined ? null : options.context;
  if (staticContext !== null && !isPlainObject(staticContext)) {
    throw new TypeError('context must be a plain object');
  }
  const adaptersResult = normalizeAdapters(options.domainAdapters);
  if (!adaptersResult.ok) throw new TypeError(`domainAdapters: ${adaptersResult.reason}`);
  const adapters = adaptersResult.adapters;
  const adapterBySlot = new Map(adapters.map((adapter) => [adapter.slot, adapter]));
  const slotValidators = { ...(isPlainObject(options.slotValidators) ? options.slotValidators : {}) };
  for (const adapter of adapters) {
    if (typeof adapter.validate === 'function') slotValidators[adapter.slot] = adapter.validate;
  }
  const registry = options.protectedFactsRegistry ?? null;
  if (registry !== null && (typeof registry !== 'object' || typeof registry.peek !== 'function')) {
    throw new TypeError('protectedFactsRegistry must provide peek()');
  }
  const fixedVersions = options.versions === undefined ? null : readVersions(options.versions);
  if (options.versions !== undefined && !fixedVersions) throw new TypeError('versions must be complete');
  const expectedWriterToken = options.writerToken ?? null;
  const jobPort = options.jobPort ?? null;

  let disposed = false;
  let generationCounter = 0;
  let lastCommittedGeneration = 0;
  let lastCommittedTick = -1;
  let lastCommittedChecksum = null;
  let activeCommit = null;
  let lastLoad = null;
  let lastCommit = null;
  let commitAttempts = 0;

  function resolveContext(override) {
    const raw = override !== undefined
      ? override
      : (options.getContext ? options.getContext() : staticContext);
    return normalizeContext(raw);
  }

  function buildVersionsFromContext(context) {
    if (fixedVersions) return fixedVersions;
    return context ? context.versions : CHECKPOINT_DEFAULT_VERSIONS;
  }

  function captureAtTick(tick, captureOptions = {}) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED', { tick });
    if (!isNonNegativeSafeInteger(tick)) {
      return refusal(CHECKPOINT_CODES.INVALID_TICK, 'INVALID_TICK', { tick });
    }
    if (!isPlainObject(captureOptions)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'INVALID_CAPTURE_OPTIONS', { tick });
    }
    if (captureOptions.atBoundary === false) {
      return refusal(CHECKPOINT_CODES.TICK_NOT_BOUNDARY, 'INSIDE_FIXED_STEP', { tick });
    }
    const contextOverride = captureOptions.context;
    const contextResult = resolveContext(contextOverride);
    if (!contextResult.ok) return { ...contextResult, tick };
    const context = fixedVersions
      ? deepFreeze({ ...contextResult.context, versions: fixedVersions })
      : contextResult.context;
    const slots = {};
    for (const adapter of adapters) {
      if (typeof adapter.capture !== 'function') continue;
      if (adapter.tick !== undefined) {
        let domainTick;
        try {
          domainTick = typeof adapter.tick === 'function' ? adapter.tick() : adapter.tick;
        } catch (error) {
          return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'SUBSYSTEM_TICK_THREW', {
            tick,
            subsystem: adapter.slot,
          });
        }
        if (domainTick !== tick) {
          return refusal(CHECKPOINT_CODES.SUBSYSTEM_TICK_MISMATCH, 'SUBSYSTEM_TICK_MISMATCH', {
            tick,
            subsystem: adapter.slot,
            expectedTick: tick,
            actualTick: domainTick,
          });
        }
      }
      try {
        const snapshot = adapter.capture({ tick, context });
        if (snapshot === undefined) {
          return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'SUBSYSTEM_CAPTURE_EMPTY', {
            tick,
            subsystem: adapter.slot,
          });
        }
        slots[adapter.slot] = snapshot;
      } catch (error) {
        return refusal(CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED, 'SUBSYSTEM_CAPTURE_THREW', {
          tick,
          subsystem: adapter.slot,
          message: describeError(error, 'CAPTURE_FAILED').message,
        });
      }
    }
    let protectedFacts = [];
    if (captureOptions.protectedFacts !== undefined) {
      protectedFacts = captureOptions.protectedFacts;
    } else if (registry) {
      protectedFacts = registry.peek(tick);
    }
    const generation = captureOptions.generation !== undefined
      ? captureOptions.generation
      : generationCounter + 1;
    if (!isPositiveSafeInteger(generation) || generation <= generationCounter) {
      return refusal(CHECKPOINT_CODES.STALE_GENERATION, 'NON_MONOTONIC_GENERATION', {
        tick,
        generation,
        previous: generationCounter,
      });
    }
    const built = buildCheckpointRecord({
      context,
      tick,
      generation,
      slots,
      protectedFacts,
    });
    if (!built.ok) {
      return { ...built, tick, generation };
    }
    generationCounter = generation;
    return deepFreeze({
      ...built,
      status: CHECKPOINT_CODES.CAPTURED,
      capture: true,
      tick,
      generation,
      context,
    });
  }

  async function commitCapture(captureInput, commitOptions = {}) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    if (!isPlainObject(commitOptions)) {
      return refusal(CHECKPOINT_CODES.INVALID_RECORD, 'INVALID_COMMIT_OPTIONS');
    }
    const recordInput = isPlainObject(captureInput) && isPlainObject(captureInput.record)
      ? captureInput.record
      : captureInput;
    if (isPlainObject(captureInput) && captureInput.ok === false) {
      return refusal(
        captureInput.code || CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED,
        captureInput.reason || captureInput.code,
        { generation: captureInput.generation ?? null, tick: captureInput.tick ?? null },
      );
    }
    if (!repository) {
      return refusal(CHECKPOINT_CODES.WRITER_REQUIRED, 'NO_REPOSITORY');
    }
    const repo = readRepositoryState(repository);
    if (repo.state !== 'READY') {
      return refusal(stateFailureCode(repo.state), repo.reason || stateFailureCode(repo.state), {
        repositoryState: repo.state,
      });
    }
    if (repo.role !== 'WRITER') {
      return refusal(CHECKPOINT_CODES.WRITER_REQUIRED, repo.reason || 'WRITER_REQUIRED', {
        repositoryRole: repo.role,
      });
    }
    if (expectedWriterToken !== null) {
      const token = commitOptions.writerToken;
      if (token !== expectedWriterToken) {
        return refusal(CHECKPOINT_CODES.WRITER_MISMATCH, 'WRITER_TOKEN_MISMATCH');
      }
    }
    const contextCheck = null;
    let expectedVersionsForCommit = fixedVersions ?? undefined;
    if (!expectedVersionsForCommit && (staticContext !== null || options.getContext)) {
      const ctx = resolveContext();
      if (ctx.ok) expectedVersionsForCommit = ctx.context.versions;
    }
    const validated = validateCheckpointRecord(recordInput, {
      expectedVersions: expectedVersionsForCommit,
      slotValidators,
    });
    if (!validated.ok) return validated;
    const record = validated.record;
    if (contextCheck) return contextCheck;

    if (activeCommit) {
      if (activeCommit.checkpointId === record.checkpointId
        && activeCommit.checksum === record.checksum) {
        try {
          const shared = await activeCommit.promise;
          return deepFreeze({ ...shared, coalesced: true });
        } catch (error) {
          return refusal(CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED, describeError(error, 'COMMIT_FAILED').message);
        }
      }
      if (record.generation < activeCommit.generation) {
        return refusal(CHECKPOINT_CODES.STALE_GENERATION, 'OLDER_THAN_COMMITTING', {
          generation: record.generation,
          committingGeneration: activeCommit.generation,
        });
      }
      if (record.tick < activeCommit.tick) {
        return refusal(CHECKPOINT_CODES.STALE_TICK, 'OLDER_THAN_COMMITTING', {
          tick: record.tick,
          committingTick: activeCommit.tick,
        });
      }
      return refusal(CHECKPOINT_CODES.COMMIT_IN_PROGRESS, 'COMMIT_IN_PROGRESS', {
        committingGeneration: activeCommit.generation,
        committingTick: activeCommit.tick,
      });
    }
    if (record.generation < lastCommittedGeneration) {
      return refusal(CHECKPOINT_CODES.STALE_GENERATION, 'OLDER_THAN_DURABLE', {
        generation: record.generation,
        durableGeneration: lastCommittedGeneration,
      });
    }
    if (record.generation === lastCommittedGeneration) {
      if (record.checksum === lastCommittedChecksum) {
        return deepFreeze({
          ok: true,
          status: CHECKPOINT_CODES.ALREADY_DURABLE,
          code: null,
          alreadyDurable: true,
          committed: true,
          durable: true,
          generation: record.generation,
          tick: record.tick,
          checkpointId: record.checkpointId,
          checksum: record.checksum,
        });
      }
      return refusal(CHECKPOINT_CODES.STALE_GENERATION, 'GENERATION_ALREADY_DURABLE', {
        generation: record.generation,
      });
    }
    if (record.tick < lastCommittedTick) {
      return refusal(CHECKPOINT_CODES.STALE_TICK, 'OLDER_THAN_DURABLE', {
        tick: record.tick,
        durableTick: lastCommittedTick,
      });
    }

    let progressionRows;
    if (commitOptions.progressionPort && typeof commitOptions.progressionPort.prepare === 'function') {
      try {
        progressionRows = commitOptions.progressionPort.prepare({
          record,
          context: record.snapshot.session,
          generation: record.generation,
          tick: record.tick,
        });
      } catch (error) {
        return refusal(CHECKPOINT_CODES.PROGRESS_ROW_INVALID, describeError(error, 'PROGRESSION_FAILED').message, {
          part: 'PROGRESS',
        });
      }
    } else if (commitOptions.progressRows !== undefined) {
      progressionRows = { ok: true, rows: commitOptions.progressRows };
    } else {
      progressionRows = buildProgressionRows(record);
    }
    if (!progressionRows || progressionRows.ok !== true || !Array.isArray(progressionRows.rows)) {
      return refusal(
        (progressionRows && progressionRows.code) || CHECKPOINT_CODES.PROGRESS_ROW_INVALID,
        (progressionRows && progressionRows.reason) || 'INVALID_PROGRESS_ROWS',
        { part: 'PROGRESS', checkpoint: { status: 'NOT_REQUESTED' } },
      );
    }
    const rows = [];
    for (const row of progressionRows.rows) {
      if (!isPlainObject(row) || !isPlainObject(row.record)
        || (row.store !== 'progress' && row.store !== 'settings')) {
        return refusal(CHECKPOINT_CODES.PROGRESS_ROW_INVALID, 'INVALID_PROGRESS_ROW', {
          part: 'PROGRESS',
          checkpoint: { status: 'NOT_REQUESTED' },
        });
      }
      const measured = validateRecord(row.store, row.record);
      if (!measured.ok) {
        return refusal(measured.code, measured.reason, {
          part: 'PROGRESS',
          message: measured.message,
          details: measured.details,
          checkpoint: { status: 'NOT_REQUESTED' },
        });
      }
      rows.push({ store: row.store, record: freezeClone(row.record), key: measured.key });
    }

    commitAttempts += 1;
    const entry = {
      record,
      generation: record.generation,
      tick: record.tick,
      checkpointId: record.checkpointId,
      checksum: record.checksum,
      promise: null,
    };
    const run = (async () => {
      const parts = {
        progression: { status: 'SKIPPED' },
        checkpoint: { status: 'SKIPPED' },
      };
      let progressionTransaction = null;
      if (rows.length > 0) {
        let progressResult;
        try {
          progressResult = await repository.runTransaction({
            stores: ['progress', 'settings'],
            mode: 'readwrite',
            crashAt: commitOptions.progressCrashAt ?? null,
            execute: async (tx) => {
              for (const row of rows) await tx.put(row.store, row.record);
              return { rows: rows.map((row) => ({ store: row.store, key: row.key })) };
            },
          });
        } catch (error) {
          const described = describeError(error, 'TRANSACTION_FAILED');
          progressResult = { status: 'REJECTED', code: described.code, message: described.message, committed: false, durable: false };
        }
        const progressDurable = Boolean(
          progressResult && (progressResult.status === 'COMMITTED'
            || progressResult.status === 'CRASHED_AFTER_COMMIT'
            || (progressResult.committed === true && progressResult.durable !== false)),
        );
        progressionTransaction = {
          status: progressResult?.status ?? 'REJECTED',
          code: progressResult?.code ?? null,
          rolledBack: progressResult?.rolledBack === true,
        };
        if (!progressDurable) {
          const code = progressResult?.code || 'SAVE_FAILED';
          const message = progressResult?.message || 'Progression rows were not committed';
          parts.progression = { status: 'REJECTED', code, message };
          parts.checkpoint = { status: 'NOT_REQUESTED' };
          const result = deepFreeze({
            ok: false,
            status: CHECKPOINT_CODES.REJECTED,
            code,
            reason: code,
            message,
            part: 'PROGRESS',
            committed: false,
            durable: false,
            generation: record.generation,
            tick: record.tick,
            checkpointId: record.checkpointId,
            progression: parts.progression,
            checkpoint: parts.checkpoint,
            progressionRows: rows.map((row) => ({ store: row.store, key: row.key })),
            progressionTransaction,
          });
          lastCommit = result;
          return result;
        }
        parts.progression = {
          status: 'COMMITTED',
          transactionStatus: progressResult.status,
          rows: rows.length,
        };
      } else {
        parts.progression = { status: 'SKIPPED', rows: 0 };
      }

      let checkpointResult;
      try {
        checkpointResult = await repository.runTransaction({
          stores: ['checkpoints'],
          mode: 'readwrite',
          crashAt: commitOptions.crashAt ?? null,
          execute: async (tx) => {
            await tx.put(CHECKPOINT_STORE, record);
            return { checkpointId: record.checkpointId };
          },
        });
      } catch (error) {
        const described = describeError(error, 'CHECKPOINT_COMMIT_FAILED');
        checkpointResult = {
          status: 'REJECTED',
          code: described.code,
          message: described.message,
          committed: false,
          durable: false,
        };
      }
      const checkpointDurable = Boolean(
        checkpointResult && (checkpointResult.status === 'COMMITTED'
          || checkpointResult.status === 'CRASHED_AFTER_COMMIT'
          || (checkpointResult.committed === true && checkpointResult.durable !== false)),
      );
      if (!checkpointDurable) {
        const code = checkpointResult?.code || CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED;
        const message = checkpointResult?.message || 'Checkpoint row was not committed';
        parts.checkpoint = { status: 'REJECTED', code, message };
        const result = deepFreeze({
          ok: false,
          status: CHECKPOINT_CODES.REJECTED,
          code,
          reason: code,
          message,
          part: 'CHECKPOINT',
          committed: false,
          durable: false,
          rolledBack: checkpointResult?.rolledBack === true,
          generation: record.generation,
          tick: record.tick,
          checkpointId: record.checkpointId,
          progression: parts.progression,
          checkpoint: parts.checkpoint,
          progressionRows: rows.map((row) => ({ store: row.store, key: row.key })),
          progressionTransaction,
        });
        lastCommit = result;
        return result;
      }
      parts.checkpoint = {
        status: 'COMMITTED',
        transactionStatus: checkpointResult.status,
      };
      lastCommittedGeneration = record.generation;
      lastCommittedTick = record.tick;
      lastCommittedChecksum = record.checksum;
      let protectedFactsReleased = 0;
      if (registry && typeof registry.acknowledge === 'function' && record.body.protectedFacts.length > 0) {
        try {
          const ack = registry.acknowledge(record.body.protectedFacts);
          protectedFactsReleased = ack && ack.released ? ack.released : 0;
        } catch {
          protectedFactsReleased = 0;
        }
      }
      const result = deepFreeze({
        ok: true,
        status: checkpointResult.status === 'CRASHED_AFTER_COMMIT'
          ? CHECKPOINT_CODES.CRASHED_AFTER_COMMIT
          : CHECKPOINT_CODES.COMMITTED,
        code: null,
        reason: null,
        committed: true,
        durable: true,
        generation: record.generation,
        tick: record.tick,
        checkpointId: record.checkpointId,
        checksum: record.checksum,
        progression: parts.progression,
        checkpoint: parts.checkpoint,
        progressionRows: rows.map((row) => ({ store: row.store, key: row.key })),
        progressionTransaction,
        protectedFactsReleased,
        crashedAfterCommit: checkpointResult.status === 'CRASHED_AFTER_COMMIT',
      });
      lastCommit = result;
      return result;
    })();

    entry.promise = run;
    activeCommit = entry;
    try {
      return await run;
    } finally {
      if (activeCommit === entry) activeCommit = null;
    }
  }

  function activeValidators(extra) {
    if (!isPlainObject(extra)) return slotValidators;
    return { ...slotValidators, ...extra };
  }

  async function loadLatest(loadOptions = {}) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    if (!isPlainObject(loadOptions)) return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_LOAD_OPTIONS');
    if (!repository) return refusal(CHECKPOINT_CODES.NOT_READY, 'NO_REPOSITORY');
    const repo = readRepositoryState(repository);
    if (repo.state !== 'READY') {
      return refusal(stateFailureCode(repo.state), repo.reason || stateFailureCode(repo.state), {
        status: CHECKPOINT_CODES.BLOCKED,
        skipped: [],
      });
    }
    let context = null;
    if (loadOptions.sessionId === undefined || loadOptions.sessionKind === undefined
      || loadOptions.playerId === undefined) {
      const ctxResult = resolveContext(loadOptions.context);
      if (ctxResult.ok) context = ctxResult.context;
    }
    const sessionId = loadOptions.sessionId ?? context?.sessionId;
    const sessionKind = loadOptions.sessionKind ?? context?.sessionKind ?? null;
    const playerId = loadOptions.playerId ?? context?.playerId;
    if (!isBoundedId(sessionId)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_SESSION_ID', { status: CHECKPOINT_CODES.BLOCKED });
    }
    let rows;
    try {
      rows = await repository.getAll(CHECKPOINT_STORE, { index: 'bySession', key: sessionId, limit: 512 });
    } catch (error) {
      const described = describeError(error, CHECKPOINT_CODES.CHECKPOINT_READ_FAILED);
      lastLoad = deepFreeze({
        ok: false,
        status: CHECKPOINT_CODES.BLOCKED,
        code: described.code,
        reason: 'READ_FAILED',
        skipped: [],
      });
      return { ...lastLoad, message: described.message };
    }
    if (!Array.isArray(rows)) rows = [];
    let maxGenerationSeen = 0;
    const preparedRows = [];
    for (const row of rows) {
      const generation = isPlainObject(row) && isPositiveSafeInteger(row.generation) ? row.generation : 0;
      if (generation > maxGenerationSeen) maxGenerationSeen = generation;
      preparedRows.push({ row, generation });
    }
    preparedRows.sort((left, right) => {
      if (right.generation !== left.generation) return right.generation - left.generation;
      const leftId = isPlainObject(left.row) && typeof left.row.checkpointId === 'string' ? left.row.checkpointId : '';
      const rightId = isPlainObject(right.row) && typeof right.row.checkpointId === 'string' ? right.row.checkpointId : '';
      return compareCodeUnits(rightId, leftId);
    });
    if (maxGenerationSeen > generationCounter) generationCounter = maxGenerationSeen;
    if (preparedRows.length === 0) {
      lastLoad = deepFreeze({
        ok: false,
        status: CHECKPOINT_CODES.EMPTY,
        code: 'NO_CHECKPOINT',
        reason: 'EMPTY',
        skipped: [],
        rowsScanned: 0,
        maxGeneration: maxGenerationSeen,
      });
      return lastLoad;
    }
    const skipped = [];
    let scanned = 0;
    for (const candidate of preparedRows) {
      scanned += 1;
      const row = candidate.row;
      if (!isPlainObject(row)) {
        skipped.push(deepFreeze({
          checkpointId: null,
          generation: candidate.generation,
          tick: null,
          code: CHECKPOINT_CODES.CHECKPOINT_INVALID,
          reason: 'NOT_PLAIN_OBJECT',
        }));
        continue;
      }
      if (row.sessionId !== sessionId) {
        skipped.push(deepFreeze({
          checkpointId: typeof row.checkpointId === 'string' ? row.checkpointId : null,
          generation: candidate.generation,
          tick: isNonNegativeSafeInteger(row.tick) ? row.tick : null,
          code: CHECKPOINT_CODES.FOREIGN_CHECKPOINT,
          reason: 'SESSION_MISMATCH',
        }));
        continue;
      }
      const validated = validateCheckpointRecord(row, {
        expectedSessionId: sessionId,
        expectedSessionKind: sessionKind ?? undefined,
        expectedPlayerId: playerId ?? undefined,
        expectedProfileId: loadOptions.expectedProfileId,
        expectedLearningEpoch: loadOptions.expectedLearningEpoch,
        expectedVersions: fixedVersions ?? loadOptions.expectedVersions,
        slotValidators: activeValidators(loadOptions.slotValidators),
      });
      if (validated.ok !== true) {
        skipped.push(deepFreeze({
          checkpointId: typeof row.checkpointId === 'string' ? row.checkpointId : null,
          generation: candidate.generation,
          tick: isNonNegativeSafeInteger(row.tick) ? row.tick : null,
          code: validated.code,
          reason: validated.reason ?? validated.code,
          field: validated.field ?? null,
        }));
        continue;
      }
      const ageTicks = isNonNegativeSafeInteger(loadOptions.currentTick)
        ? Math.max(0, loadOptions.currentTick - validated.tick)
        : 0;
      const result = deepFreeze({
        ok: true,
        status: CHECKPOINT_CODES.VALID,
        code: null,
        reason: null,
        record: validated.record,
        checkpointId: validated.checkpointId,
        checksum: validated.checksum,
        generation: validated.generation,
        tick: validated.tick,
        ageTicks,
        skipped,
        rowsScanned: scanned,
        maxGeneration: maxGenerationSeen,
        bytes: validated.bytes,
      });
      lastLoad = result;
      return result;
    }
    const result = deepFreeze({
      ok: false,
      status: CHECKPOINT_CODES.BLOCKED,
      code: CHECKPOINT_CODES.CHECKPOINT_INVALID,
      reason: 'NO_VALID_CHECKPOINT',
      skipped,
      rowsScanned: scanned,
      maxGeneration: maxGenerationSeen,
    });
    lastLoad = result;
    return result;
  }

  async function restoreLatest(restoreOptions = {}) {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    if (!isPlainObject(restoreOptions)) {
      return refusal(CHECKPOINT_CODES.CHECKPOINT_INVALID, 'INVALID_RESTORE_OPTIONS');
    }
    const load = await loadLatest(restoreOptions);
    if (load.ok !== true) {
      return deepFreeze({
        ok: false,
        status: load.status === CHECKPOINT_CODES.EMPTY ? CHECKPOINT_CODES.EMPTY : CHECKPOINT_CODES.BLOCKED,
        code: load.code ?? CHECKPOINT_CODES.CHECKPOINT_INVALID,
        reason: load.reason ?? 'NO_VALID_CHECKPOINT',
        skipped: load.skipped ?? [],
        generation: null,
        tick: null,
        checkpointId: null,
        rewardsReapplied: 0,
        offlineTicksCredited: 0,
        launch: null,
      });
    }
    const record = load.record;
    const slots = record.snapshot.slots;
    const recovery = recoverOpenSegmentsFromCheckpoint(slots, record.tick);
    if (!recovery.ok) {
      return refusal(recovery.code, recovery.reason, {
        status: CHECKPOINT_CODES.BLOCKED,
        generation: record.generation,
        tick: record.tick,
        skipped: load.skipped,
      });
    }
    const jobsPlan = classifyJobsForRestore(slots.jobs, {
      profileId: record.profileId,
      learningEpoch: record.learningEpoch,
    });
    if (!jobsPlan.ok) {
      return refusal(jobsPlan.code, jobsPlan.reason, {
        status: CHECKPOINT_CODES.BLOCKED,
        generation: record.generation,
        tick: record.tick,
        skipped: load.skipped,
      });
    }
    const restoreContext = deepFreeze({
      generation: record.generation,
      tick: record.tick,
      checkpointId: record.checkpointId,
      sessionId: record.sessionId,
      sessionKind: record.sessionKind,
      playerId: record.playerId,
      profileId: record.profileId,
      activeVersionId: record.activeVersionId,
      worldEpoch: record.worldEpoch,
      learningEpoch: record.learningEpoch,
      economyEpoch: record.economyEpoch,
      launch: { ...CHECKPOINT_RESTORE_LAUNCH },
      rewardsReapplied: 0,
      offlineTicksCredited: 0,
      recoveredSegmentIds: recovery.recoveredIds,
      isRestore: true,
    });
    const prepared = [];
    const orderedSlots = [];
    for (const slotName of CHECKPOINT_RESTORE_ORDER) {
      const adapter = adapterBySlot.get(slotName);
      if (!adapter) {
        if (hasOwn(slots, slotName)) orderedSlots.push(slotName);
        continue;
      }
      if (typeof adapter.restore !== 'function' && typeof adapter.prepare !== 'function') {
        orderedSlots.push(slotName);
        continue;
      }
      const snapshot = slotName === 'segments' ? recovery.segmentsSnapshot : slots[slotName];
      if (snapshot === null && OPTIONAL_NULLABLE_SLOT_SET.has(slotName)) {
        orderedSlots.push(slotName);
        continue;
      }
      let preparedEntry;
      if (typeof adapter.prepare === 'function') {
        try {
          const outcome = adapter.prepare(snapshot, restoreContext);
          if (outcome && outcome.ok === false) {
            return refusal(outcome.code || CHECKPOINT_CODES.RESTORE_FAILED, outcome.reason || 'PREPARE_FAILED', {
              status: CHECKPOINT_CODES.BLOCKED,
              part: slotName,
              generation: record.generation,
              tick: record.tick,
              skipped: load.skipped,
            });
          }
          const apply = outcome && typeof outcome.apply === 'function'
            ? outcome.apply
            : (typeof outcome === 'function' ? outcome : null);
          if (!apply) {
            return refusal(CHECKPOINT_CODES.RESTORE_FAILED, 'PREPARE_DID_NOT_RETURN_APPLY', {
              status: CHECKPOINT_CODES.BLOCKED,
              part: slotName,
              generation: record.generation,
              tick: record.tick,
            });
          }
          preparedEntry = { slotName, apply, snapshot };
        } catch (error) {
          return refusal(CHECKPOINT_CODES.RESTORE_FAILED, 'PREPARE_THREW', {
            status: CHECKPOINT_CODES.BLOCKED,
            part: slotName,
            generation: record.generation,
            tick: record.tick,
            message: describeError(error, 'PREPARE_FAILED').message,
          });
        }
      } else {
        preparedEntry = {
          slotName,
          snapshot,
          apply: () => adapter.restore(snapshot, restoreContext),
        };
      }
      prepared.push(preparedEntry);
    }
    const restoredSlots = [];
    for (const entry of prepared) {
      let outcome;
      try {
        outcome = entry.apply();
        if (outcome && typeof outcome.then === 'function') outcome = await outcome;
      } catch (error) {
        return refusal(CHECKPOINT_CODES.RESTORE_FAILED, 'RESTORE_THREW', {
          status: CHECKPOINT_CODES.BLOCKED,
          part: entry.slotName,
          restoredSlots,
          generation: record.generation,
          tick: record.tick,
          skipped: load.skipped,
          message: describeError(error, 'RESTORE_FAILED').message,
        });
      }
      if (outcome === false || (isPlainObject(outcome) && outcome.ok === false)) {
        return refusal(
          (isPlainObject(outcome) && outcome.code) || CHECKPOINT_CODES.RESTORE_FAILED,
          (isPlainObject(outcome) && outcome.reason) || 'RESTORE_REFUSED',
          {
            status: CHECKPOINT_CODES.BLOCKED,
            part: entry.slotName,
            restoredSlots,
            generation: record.generation,
            tick: record.tick,
            skipped: load.skipped,
            nested: isPlainObject(outcome) ? outcome : null,
          },
        );
      }
      restoredSlots.push(entry.slotName);
    }

    const port = restoreOptions.jobPort ?? jobPort;
    const relaunchResults = [];
    const invalidatedResults = [];
    for (const item of jobsPlan.relaunch) {
      let portOutcome = null;
      if (port && typeof port.relaunch === 'function') {
        try {
          portOutcome = port.relaunch(item.job);
        } catch (error) {
          portOutcome = { ok: false, code: 'RELAUNCH_FAILED', message: describeError(error, 'RELAUNCH_FAILED').message };
        }
      }
      relaunchResults.push(deepFreeze({
        jobId: item.jobId,
        status: 'RELAUNCH',
        portResult: portOutcome === undefined ? null : portOutcome,
      }));
    }
    for (const item of jobsPlan.invalidated) {
      let portOutcome = null;
      if (port && typeof port.invalidate === 'function') {
        try {
          portOutcome = port.invalidate(item.job, item.reasons);
        } catch (error) {
          portOutcome = { ok: false, code: 'INVALIDATE_FAILED', message: describeError(error, 'INVALIDATE_FAILED').message };
        }
      }
      invalidatedResults.push(deepFreeze({
        jobId: item.jobId,
        status: 'INVALIDATED',
        reasons: item.reasons,
        portResult: portOutcome === undefined ? null : portOutcome,
      }));
    }

    const result = deepFreeze({
      ok: true,
      status: CHECKPOINT_CODES.RESTORED,
      code: null,
      reason: null,
      checkpointId: record.checkpointId,
      checksum: record.checksum,
      generation: record.generation,
      tick: record.tick,
      ageTicks: load.ageTicks,
      launch: { ...CHECKPOINT_RESTORE_LAUNCH },
      rewardsReapplied: 0,
      offlineTicksCredited: 0,
      recoveredSegments: recovery.recoveredSegments,
      recoveredSegmentIds: recovery.recoveredIds,
      recoveredSegmentStates: recovery.recoveredStates,
      jobs: {
        relaunch: jobsPlan.relaunch,
        invalidated: jobsPlan.invalidated,
        relaunchResults,
        invalidatedResults,
        total: jobsPlan.total,
      },
      restoredSlots,
      slotNames: Object.keys(slots).sort(compareCodeUnits),
      orderedSlots,
      skipped: load.skipped,
      rowsScanned: load.rowsScanned,
      maxGeneration: load.maxGeneration,
    });
    lastLoad = { ...load, restored: true, restoreResult: result };
    return result;
  }

  function status() {
    return deepFreeze({
      version: CHECKPOINT_VERSION,
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      format: CHECKPOINT_FORMAT,
      kind: CHECKPOINT_KIND,
      disposed,
      repository: repository ? readRepositoryState(repository) : { state: 'NONE', role: 'NONE', reason: 'NO_REPOSITORY' },
      generationCounter,
      lastCommittedGeneration,
      lastCommittedTick,
      activeCommit: activeCommit ? {
        generation: activeCommit.generation,
        tick: activeCommit.tick,
        checkpointId: activeCommit.checkpointId,
      } : null,
      commitAttempts,
      lastCommit,
      lastLoad,
      adapters: adapters.map((adapter) => adapter.slot),
      protectedFacts: registry && typeof registry.stats === 'function' ? registry.stats() : null,
    });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    disposed = true;
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    version: CHECKPOINT_VERSION,
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    captureAtTick,
    commitCapture,
    writeGeneration: commitCapture,
    loadLatest,
    restoreLatest,
    status,
    dispose,
    get disposed() { return disposed; },
    get generationCounter() { return generationCounter; },
    get activeCommit() { return activeCommit !== null; },
  });
}

/* -------------------------------------------------------------------------- */
/* Bounded tick autosave state machine                                        */
/* -------------------------------------------------------------------------- */

const AUTOSAVE_NOT_DUE = deepFreeze({
  ok: true,
  status: CHECKPOINT_CODES.SKIPPED,
  code: CHECKPOINT_CODES.NOT_DUE,
  due: false,
});

const AUTOSAVE_OPTIONS = new Set([
  'service', 'intervalTicks', 'wallClock', 'onCommitted', 'onFailed', 'onStatus',
]);

function nowOrNull(wallClock) {
  if (typeof wallClock !== 'function') return null;
  try {
    const value = wallClock();
    return isFiniteNumber(value) ? value : null;
  } catch {
    return null;
  }
}

function summarizeCommitResult(result) {
  if (!isPlainObject(result)) return null;
  return deepFreeze({
    ok: result.ok === true,
    status: result.status ?? null,
    code: result.code ?? null,
    reason: result.reason ?? null,
    message: result.message ?? null,
    committed: result.committed === true,
    durable: result.durable === true,
    generation: result.generation ?? null,
    tick: result.tick ?? null,
    checkpointId: result.checkpointId ?? null,
    checksum: result.checksum ?? null,
    part: result.part ?? null,
    progression: isPlainObject(result.progression) ? { ...result.progression } : null,
    checkpoint: isPlainObject(result.checkpoint) ? { ...result.checkpoint } : null,
    protectedFactsReleased: result.protectedFactsReleased ?? 0,
    crashedAfterCommit: result.crashedAfterCommit === true,
  });
}

/**
 * Create the bounded tick autosave pipeline. `onTick(tick)` performs one cheap
 * due check (multiples of `intervalTicks`, default 1,800 = 15 s at 120 Hz; tick
 * 0 is always skipped with zero clock reads, captures or storage writes). Due
 * captures are synchronous at the tick boundary and commit asynchronously off
 * the tick. At most one generation is committing and one newest staged
 * generation is kept; overlapping due ticks replace the staged slot instead of
 * queueing. A failed commit keeps the previous durable generation visible,
 * retains protected facts and discards staged work. `close()`/`retryClose()`
 * produce per-part status; `status()` reports simulated-time and save-time
 * fields and never claims a completed save without a durable commit and zero
 * unsaved ticks.
 */
export function createTickAutosave(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createTickAutosave options must be a plain object');
  for (const key of Object.keys(options)) {
    if (!AUTOSAVE_OPTIONS.has(key)) throw new TypeError(`unknown createTickAutosave option "${key}"`);
  }
  const service = options.service;
  if (!service || typeof service.captureAtTick !== 'function'
    || typeof service.commitCapture !== 'function') {
    throw new TypeError('service must expose captureAtTick and commitCapture');
  }
  const intervalTicks = options.intervalTicks ?? AUTOSAVE_INTERVAL_TICKS;
  if (!isPositiveSafeInteger(intervalTicks)) throw new RangeError('intervalTicks must be a positive integer');
  const wallClock = options.wallClock ?? null;
  if (wallClock !== null && typeof wallClock !== 'function') {
    throw new TypeError('wallClock must be a function or null');
  }
  const callbacks = {
    onCommitted: typeof options.onCommitted === 'function' ? options.onCommitted : null,
    onFailed: typeof options.onFailed === 'function' ? options.onFailed : null,
    onStatus: typeof options.onStatus === 'function' ? options.onStatus : null,
  };

  let disposed = false;
  let closed = false;
  let periodicFrozen = false;
  let suspended = false;
  let currentTick = 0;
  let lastDueTick = null;
  let lastSavedTick = null;
  let lastSuccessTick = null;
  let lastCommittedGeneration = 0;
  let lastAttemptTick = null;
  let lastError = null;
  let lastResultSummary = null;
  let activeCommit = null;
  let staged = null;
  let closingPromise = null;
  let closeState = null;
  let closeTickTarget = null;
  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let lastErrorAt = null;
  let lastAttemptInfo = null;
  let lastCaptureBytes = 0;
  let lastProtectedFactsReleased = 0;
  let idleWaiters = [];
  const counters = {
    dueTicks: 0,
    captures: 0,
    captureFailures: 0,
    commitsStarted: 0,
    commitsCommitted: 0,
    commitsFailed: 0,
    coalescedStaged: 0,
    replacedStaged: 0,
    discardedStagedOnFailure: 0,
    protectedFactsReleased: 0,
    closeAttempts: 0,
  };

  function notify(kind, result) {
    if (!callbacks.onStatus) return;
    try {
      const view = status();
      if (kind === 'committed' && callbacks.onCommitted) callbacks.onCommitted(result, view);
      else if (kind === 'failed' && callbacks.onFailed) callbacks.onFailed(result, view);
      callbacks.onStatus(kind, result, view);
    } catch {
      // Observer failures cannot corrupt autosave state.
    }
  }

  function resolveIdleWaiters() {
    if (activeCommit !== null || staged !== null || closingPromise !== null) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    const snapshot = status();
    for (const resolveWait of waiters) resolveWait(snapshot);
  }

  function startCommit(entry, source) {
    counters.commitsStarted += 1;
    lastAttemptTick = entry.tick;
    lastAttemptInfo = { tick: entry.tick, generation: entry.generation, source };
    if (wallClock !== null) lastAttemptAt = nowOrNull(wallClock);
    const commitEntry = {
      capture: entry.capture,
      generation: entry.generation,
      tick: entry.tick,
      checksum: entry.checksum,
      checkpointId: entry.checkpointId,
      source,
      promise: null,
    };
    commitEntry.promise = (async () => {
      let result;
      try {
        result = await service.commitCapture(entry.capture);
      } catch (error) {
        const described = describeError(error, CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED);
        result = {
          ok: false,
          status: CHECKPOINT_CODES.REJECTED,
          code: described.code,
          reason: described.code,
          message: described.message,
          committed: false,
          durable: false,
          generation: entry.generation,
          tick: entry.tick,
          checkpointId: entry.checkpointId,
        };
      }
      if (activeCommit === commitEntry) activeCommit = null;
      lastResultSummary = summarizeCommitResult(result);
      if (result && result.ok === true && result.durable === true) {
        lastSavedTick = result.tick;
        lastSuccessTick = result.tick;
        lastCommittedGeneration = Math.max(lastCommittedGeneration, result.generation ?? entry.generation);
        lastError = null;
        counters.commitsCommitted += 1;
        lastProtectedFactsReleased = result.protectedFactsReleased ?? 0;
        counters.protectedFactsReleased += lastProtectedFactsReleased;
        if (wallClock !== null) lastSuccessAt = nowOrNull(wallClock);
        notify('committed', result);
        if (!disposed && !periodicFrozen && staged !== null && !closed) {
          const next = staged;
          staged = null;
          startCommit(next, 'staged');
          return result;
        }
        if (staged !== null && (periodicFrozen || closed)) {
          staged = null;
          counters.discardedStagedOnFailure += 0;
        }
        resolveIdleWaiters();
        return result;
      }
      counters.commitsFailed += 1;
      const code = result?.code || CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED;
      const message = result?.message || result?.reason || 'Checkpoint commit failed';
      lastError = { code, message, tick: entry.tick, generation: entry.generation };
      if (wallClock !== null) lastErrorAt = nowOrNull(wallClock);
      if (staged !== null) {
        staged = null;
        counters.discardedStagedOnFailure += 1;
      }
      notify('failed', result);
      resolveIdleWaiters();
      return result;
    })();
    activeCommit = commitEntry;
    return commitEntry.promise;
  }

  function onTick(tick, tickOptions = {}) {
    if (disposed) {
      return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED', { status: CHECKPOINT_CODES.DISPOSED, tick });
    }
    if (!isNonNegativeSafeInteger(tick)) {
      return refusal(CHECKPOINT_CODES.INVALID_TICK, 'INVALID_TICK', { status: CHECKPOINT_CODES.REJECTED, tick });
    }
    if (tick <= 0) {
      if (tick > currentTick) currentTick = tick;
      return deepFreeze({
        ok: true,
        status: CHECKPOINT_CODES.SKIPPED,
        code: CHECKPOINT_CODES.TICK_ZERO,
        due: false,
        tick,
      });
    }
    if (closed) {
      return deepFreeze({ ok: false, status: CHECKPOINT_CODES.CLOSED_ALREADY, code: CHECKPOINT_CODES.CLOSED, tick });
    }
    if (periodicFrozen) {
      return deepFreeze({ ok: false, status: CHECKPOINT_CODES.SKIPPED, code: CHECKPOINT_CODES.CLOSING, tick });
    }
    if (tick > currentTick) currentTick = tick;
    if (tick % intervalTicks !== 0) return AUTOSAVE_NOT_DUE;
    if (suspended) {
      return deepFreeze({ ok: false, status: CHECKPOINT_CODES.SKIPPED, code: CHECKPOINT_CODES.SUSPENDED, due: true, tick });
    }
    if (lastDueTick !== null) {
      if (tick === lastDueTick) {
        return deepFreeze({
          ok: true,
          status: CHECKPOINT_CODES.COALESCED,
          code: CHECKPOINT_CODES.SAME_TICK,
          due: true,
          tick,
        });
      }
      if (tick < lastDueTick) {
        return refusal(CHECKPOINT_CODES.STALE_TICK, 'STALE_TICK', { status: CHECKPOINT_CODES.REJECTED, tick });
      }
    }
    lastDueTick = tick;
    counters.dueTicks += 1;
    const capture = service.captureAtTick(tick, {
      atBoundary: tickOptions.atBoundary !== false,
    });
    if (!capture || capture.ok !== true) {
      counters.captureFailures += 1;
      const code = capture?.code || CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED;
      const message = capture?.message || capture?.reason || code;
      lastError = { code, message, tick, generation: capture?.generation ?? null };
      if (wallClock !== null) lastErrorAt = nowOrNull(wallClock);
      if (code === CHECKPOINT_CODES.PROTECTED_OVERFLOW) {
        suspended = true;
        notify('failed', capture);
        return deepFreeze({
          ok: false,
          status: CHECKPOINT_CODES.SUSPENDED,
          code,
          reason: capture?.reason ?? code,
          due: true,
          tick,
        });
      }
      notify('failed', capture);
      return deepFreeze({
        ok: false,
        status: CHECKPOINT_CODES.REJECTED,
        code,
        reason: capture?.reason ?? code,
        due: true,
        tick,
      });
    }
    counters.captures += 1;
    lastCaptureBytes = capture.bytes ?? 0;
    const entry = {
      capture,
      generation: capture.generation,
      tick: capture.tick,
      checksum: capture.checksum,
      checkpointId: capture.checkpointId,
    };
    if (activeCommit !== null) {
      const replaced = staged !== null;
      if (replaced) {
        counters.replacedStaged += 1;
        counters.coalescedStaged += 1;
      }
      staged = entry;
      notify('status', null);
      return deepFreeze({
        ok: true,
        status: replaced ? CHECKPOINT_CODES.REPLACED_STAGED : CHECKPOINT_CODES.STAGED,
        code: null,
        due: true,
        staged: true,
        tick,
        generation: entry.generation,
        committingGeneration: activeCommit.generation,
      });
    }
    startCommit(entry, 'periodic');
    notify('status', null);
    return deepFreeze({
      ok: true,
      status: CHECKPOINT_CODES.COMMITTING,
      code: null,
      due: true,
      staged: false,
      tick,
      generation: entry.generation,
    });
  }

  function waitForIdle() {
    if (disposed) return Promise.resolve(status());
    if (activeCommit === null && staged === null && closingPromise === null) {
      return Promise.resolve(status());
    }
    return new Promise((resolveWait) => {
      idleWaiters.push(resolveWait);
    });
  }

  function buildPartView(result) {
    const progressionResult = result && isPlainObject(result.progression) ? result.progression : null;
    const checkpointResult = result && isPlainObject(result.checkpoint) ? result.checkpoint : null;
    let progressionStatus = 'NOT_REQUESTED';
    if (progressionResult) {
      if (progressionResult.status === 'COMMITTED') progressionStatus = 'COMMITTED';
      else if (progressionResult.status === 'SKIPPED') progressionStatus = 'SKIPPED';
      else if (progressionResult.status === 'REJECTED') progressionStatus = 'REJECTED';
    }
    let checkpointStatus = 'NOT_REQUESTED';
    if (result && result.ok === true && result.durable === true) checkpointStatus = 'COMMITTED';
    else if (checkpointResult) {
      if (checkpointResult.status === 'COMMITTED') checkpointStatus = 'COMMITTED';
      else if (checkpointResult.status === 'NOT_REQUESTED') checkpointStatus = 'NOT_REQUESTED';
      else if (checkpointResult.status === 'SKIPPED') checkpointStatus = 'SKIPPED';
      else if (checkpointResult.status === 'REJECTED') checkpointStatus = 'REJECTED';
    } else if (result && result.part === 'PROGRESS') {
      checkpointStatus = 'NOT_REQUESTED';
    } else if (result && result.ok === false) {
      checkpointStatus = 'REJECTED';
    }
    return {
      progression: { ...progressionResult, status: progressionStatus },
      checkpoint: { ...checkpointResult, status: checkpointStatus },
    };
  }

  async function runClose(targetTick) {
    periodicFrozen = true;
    counters.closeAttempts += 1;
    const requestedTick = isNonNegativeSafeInteger(targetTick) ? targetTick : currentTick;
    if (requestedTick > currentTick) currentTick = requestedTick;
    closeTickTarget = requestedTick;
    while (activeCommit !== null) {
      try {
        await activeCommit.promise;
      } catch {
        // Commit failures already recorded; close proceeds with final attempt.
      }
      if (disposed) break;
    }
    if (staged !== null) {
      staged = null;
      counters.discardedStagedOnFailure += 1;
    }
    if (disposed) {
      return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED', {
        status: CHECKPOINT_CODES.DISPOSED,
        durableTick: lastSavedTick,
        unsavedTicks: Math.max(0, currentTick - (lastSavedTick ?? 0)),
      });
    }
    if (requestedTick <= 0) {
      const result = deepFreeze({
        ok: true,
        status: CHECKPOINT_CODES.NOTHING_TO_SAVE,
        code: CHECKPOINT_CODES.NOTHING_TO_SAVE,
        reason: 'TICK_ZERO',
        retryable: false,
        durableTick: lastSavedTick,
        unsavedTicks: Math.max(0, currentTick - (lastSavedTick ?? 0)),
        parts: {
          progression: { status: 'SKIPPED' },
          checkpoint: { status: 'NOT_REQUESTED' },
        },
        progression: { status: 'SKIPPED', reason: 'NOTHING_TO_SAVE' },
        checkpoint: { status: 'NOT_REQUESTED', reason: 'NOTHING_TO_SAVE' },
      });
      closeState = result;
      closed = true;
      return result;
    }
    const capture = service.captureAtTick(requestedTick, { atBoundary: true });
    if (!capture || capture.ok !== true) {
      const code = capture?.code || CHECKPOINT_CODES.CHECKPOINT_CAPTURE_FAILED;
      const message = capture?.message || capture?.reason || code;
      lastError = { code, message, tick: requestedTick, generation: capture?.generation ?? null };
      if (wallClock !== null) lastErrorAt = nowOrNull(wallClock);
      const result = deepFreeze({
        ok: false,
        status: CHECKPOINT_CODES.FAILED,
        code,
        reason: capture?.reason ?? code,
        message,
        retryable: true,
        durableTick: lastSavedTick,
        unsavedTicks: Math.max(0, requestedTick - (lastSavedTick ?? 0)),
        parts: {
          progression: { status: 'SKIPPED', code },
          checkpoint: { status: 'NOT_REQUESTED', code },
        },
        progression: { status: 'SKIPPED', code },
        checkpoint: { status: 'NOT_REQUESTED', code },
      });
      closeState = result;
      if (wallClock !== null) lastAttemptAt = nowOrNull(wallClock);
      return result;
    }
    counters.captures += 1;
    lastCaptureBytes = capture.bytes ?? 0;
    lastAttemptTick = requestedTick;
    lastAttemptInfo = { tick: requestedTick, generation: capture.generation, source: 'close' };
    if (wallClock !== null) lastAttemptAt = nowOrNull(wallClock);
    counters.commitsStarted += 1;
    let result;
    try {
      result = await service.commitCapture(capture);
    } catch (error) {
      const described = describeError(error, CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED);
      result = {
        ok: false,
        status: CHECKPOINT_CODES.REJECTED,
        code: described.code,
        reason: described.code,
        message: described.message,
        committed: false,
        durable: false,
        generation: capture.generation,
        tick: capture.tick,
        checkpointId: capture.checkpointId,
      };
    }
    lastResultSummary = summarizeCommitResult(result);
    const parts = buildPartView(result);
    if (result && result.ok === true && result.durable === true) {
      lastSavedTick = result.tick;
      lastSuccessTick = result.tick;
      lastCommittedGeneration = Math.max(lastCommittedGeneration, result.generation ?? capture.generation);
      lastError = null;
      counters.commitsCommitted += 1;
      lastProtectedFactsReleased = result.protectedFactsReleased ?? 0;
      counters.protectedFactsReleased += lastProtectedFactsReleased;
      if (wallClock !== null) lastSuccessAt = nowOrNull(wallClock);
      const savedParts = {
        progression: parts.progression.status === 'COMMITTED' || parts.progression.status === 'SKIPPED'
          ? parts.progression
          : parts.progression,
        checkpoint: { ...parts.checkpoint, status: 'COMMITTED' },
      };
      const unsavedTicks = Math.max(0, requestedTick - lastSavedTick);
      const saved = deepFreeze({
        ok: true,
        status: CHECKPOINT_CODES.SAVED,
        code: CHECKPOINT_CODES.SAVED,
        reason: null,
        message: '',
        retryable: false,
        durableTick: lastSavedTick,
        unsavedTicks,
        parts: savedParts,
        progression: savedParts.progression,
        checkpoint: savedParts.checkpoint,
        generation: result.generation ?? capture.generation,
        tick: result.tick ?? capture.tick,
        checkpointId: result.checkpointId ?? capture.checkpointId,
      });
      closeState = saved;
      closed = true;
      notify('committed', result);
      return saved;
    }
    counters.commitsFailed += 1;
    const code = result?.code || CHECKPOINT_CODES.CHECKPOINT_COMMIT_FAILED;
    const message = result?.message || result?.reason || 'Checkpoint close commit failed';
    lastError = { code, message, tick: requestedTick, generation: capture.generation };
    if (wallClock !== null) lastErrorAt = nowOrNull(wallClock);
    const unsavedTicks = Math.max(0, requestedTick - (lastSavedTick ?? 0));
    const checkpointDurable = parts.checkpoint.status === 'COMMITTED';
    const progressionCommitted = parts.progression.status === 'COMMITTED';
    let overallStatus;
    let ok;
    if (checkpointDurable) {
      overallStatus = CHECKPOINT_CODES.SAVED;
      ok = true;
    } else if (progressionCommitted) {
      overallStatus = CHECKPOINT_CODES.PARTIAL;
      ok = false;
    } else {
      overallStatus = CHECKPOINT_CODES.FAILED;
      ok = false;
    }
    const closeResult = deepFreeze({
      ok,
      status: overallStatus,
      code,
      reason: result?.reason ?? code,
      message,
      retryable: true,
      durableTick: lastSavedTick,
      unsavedTicks,
      parts,
      progression: parts.progression,
      checkpoint: parts.checkpoint,
      generation: capture.generation,
      tick: requestedTick,
      checkpointId: capture.checkpointId,
    });
    closeState = closeResult;
    if (overallStatus === CHECKPOINT_CODES.SAVED) closed = true;
    notify('failed', result);
    return closeResult;
  }

  function close(closeOptions = {}) {
    if (disposed) {
      return Promise.resolve(refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED', {
        status: CHECKPOINT_CODES.DISPOSED,
        durableTick: lastSavedTick,
      }));
    }
    if (closingPromise) return closingPromise;
    if (closeState !== null) {
      return Promise.resolve(deepFreeze({
        ...closeState,
        status: CHECKPOINT_CODES.CLOSED_ALREADY,
        previousStatus: closeState.status,
      }));
    }
    if (!isPlainObject(closeOptions)) {
      return Promise.resolve(refusal(CHECKPOINT_CODES.INVALID_RECORD, 'INVALID_CLOSE_OPTIONS', {
        status: CHECKPOINT_CODES.FAILED,
      }));
    }
    const targetTick = closeOptions.tick === undefined ? currentTick : closeOptions.tick;
    if (!isNonNegativeSafeInteger(targetTick)) {
      return Promise.resolve(refusal(CHECKPOINT_CODES.INVALID_TICK, 'INVALID_TICK', {
        status: CHECKPOINT_CODES.FAILED,
      }));
    }
    closingPromise = (async () => {
      try {
        return await runClose(targetTick);
      } finally {
        closingPromise = null;
        if (closed === true) {
          // no-op: resolved waiters below
        }
        resolveIdleWaiters();
      }
    })();
    return closingPromise;
  }

  async function retryClose(closeOptions = {}) {
    if (disposed) {
      return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED', {
        status: CHECKPOINT_CODES.DISPOSED,
        durableTick: lastSavedTick,
      });
    }
    if (closingPromise) return closingPromise;
    if (closeState === null) {
      return refusal(CHECKPOINT_CODES.CLOSED_ALREADY, 'NOT_CLOSED_YET', {
        status: CHECKPOINT_CODES.FAILED,
      });
    }
    if (closeState.status === CHECKPOINT_CODES.SAVED) {
      return deepFreeze({ ...closeState, status: CHECKPOINT_CODES.CLOSED_ALREADY, previousStatus: CHECKPOINT_CODES.SAVED });
    }
    if (!isPlainObject(closeOptions)) {
      return refusal(CHECKPOINT_CODES.INVALID_RECORD, 'INVALID_CLOSE_OPTIONS', {
        status: CHECKPOINT_CODES.FAILED,
      });
    }
    const targetTick = closeOptions.tick === undefined
      ? (closeTickTarget ?? currentTick)
      : closeOptions.tick;
    closeState = null;
    closed = false;
    closingPromise = (async () => {
      try {
        return await runClose(targetTick);
      } finally {
        closingPromise = null;
        resolveIdleWaiters();
      }
    })();
    return closingPromise;
  }

  function resume() {
    if (disposed) return refusal(CHECKPOINT_CODES.DISPOSED, 'DISPOSED');
    const wasSuspended = suspended;
    suspended = false;
    const registry = service && service.status ? null : null;
    return deepFreeze({
      ok: true,
      status: 'RESUMED',
      resumed: wasSuspended,
      alreadyResumed: !wasSuspended,
      protectedFactsRegistryNote: registry,
    });
  }

  function status() {
    let viewPhase = 'IDLE';
    let label = CHECKPOINT_LABELS.NOT_SAVED_YET;
    if (disposed) {
      viewPhase = 'CLOSED';
      label = lastSuccessTick !== null ? CHECKPOINT_LABELS.SAVED : CHECKPOINT_LABELS.NOT_SAVED_YET;
    } else if (closingPromise !== null) {
      viewPhase = 'CLOSING';
      label = CHECKPOINT_LABELS.SAVING;
    } else if (activeCommit !== null) {
      viewPhase = 'PENDING';
      label = CHECKPOINT_LABELS.SAVING;
    } else if (lastError !== null) {
      viewPhase = 'ERROR';
      label = CHECKPOINT_LABELS.SAVE_FAILED;
    } else if (closed) {
      viewPhase = 'CLOSED';
      label = closeState?.status === CHECKPOINT_CODES.SAVED
        ? CHECKPOINT_LABELS.SAVED
        : CHECKPOINT_LABELS.NOT_SAVED_YET;
    } else if (lastSuccessTick !== null) {
      viewPhase = 'SUCCESS';
      label = CHECKPOINT_LABELS.SAVED;
    }
    if (disposed && lastError !== null && lastSuccessTick === null) {
      viewPhase = 'CLOSED';
      label = CHECKPOINT_LABELS.SAVE_FAILED;
    }
    const unsavedTicks = lastSavedTick === null
      ? currentTick
      : Math.max(0, currentTick - lastSavedTick);
    const commitAgeTicks = activeCommit !== null
      ? Math.max(0, currentTick - activeCommit.tick)
      : null;
    const nextDueTick = (Math.floor(currentTick / intervalTicks) + 1) * intervalTicks;
    const claimsCompletedSave = !disposed
      && lastSuccessTick !== null
      && lastSavedTick !== null
      && lastSavedTick === lastSuccessTick
      && currentTick === lastSavedTick
      && unsavedTicks === 0
      && activeCommit === null
      && staged === null
      && closingPromise === null
      && (closeState === null || closeState.status === CHECKPOINT_CODES.SAVED)
      && lastError === null;
    const phase = disposed
      ? 'DISPOSED'
      : (activeCommit !== null
        ? 'COMMITTING'
        : (closingPromise !== null ? 'PREPARING' : 'IDLE'));
    return deepFreeze({
      version: CHECKPOINT_VERSION,
      phase,
      viewPhase,
      label,
      tick: currentTick,
      lastSavedTick,
      lastSuccessTick,
      unsavedTicks,
      commitAgeTicks,
      nextDueTick,
      intervalTicks,
      intervalSeconds: intervalTicks / CHECKPOINT_TICK_HZ,
      lastAttemptAt,
      lastSuccessAt,
      lastErrorAt,
      lastAttemptTick,
      lastAttempt: lastAttemptInfo ? { ...lastAttemptInfo } : null,
      lastError: lastError ? { ...lastError } : null,
      lastResult: lastResultSummary,
      lastCaptureBytes,
      lastProtectedFactsReleased,
      staged: staged ? {
        generation: staged.generation,
        tick: staged.tick,
        checkpointId: staged.checkpointId,
      } : null,
      committing: activeCommit ? {
        generation: activeCommit.generation,
        tick: activeCommit.tick,
        checkpointId: activeCommit.checkpointId,
        source: activeCommit.source,
      } : null,
      stagedCount: staged ? 1 : 0,
      suspended,
      closed,
      periodicFrozen,
      closing: closingPromise !== null,
      closeState,
      claimsCompletedSave,
      costs: {
        dueTicks: counters.dueTicks,
        captures: counters.captures,
        captureFailures: counters.captureFailures,
        commitsStarted: counters.commitsStarted,
        commitsCommitted: counters.commitsCommitted,
        commitsFailed: counters.commitsFailed,
        coalescedStaged: counters.coalescedStaged,
        replacedStaged: counters.replacedStaged,
        discardedStagedOnFailure: counters.discardedStagedOnFailure,
        protectedFactsReleased: counters.protectedFactsReleased,
        closeAttempts: counters.closeAttempts,
        lastCaptureBytes,
      },
      disposed,
    });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    disposed = true;
    staged = null;
    idleWaiters = [];
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    version: CHECKPOINT_VERSION,
    intervalTicks,
    onTick,
    status,
    close,
    retryClose,
    resume,
    whenIdle: waitForIdle,
    drain: waitForIdle,
    dispose,
    get disposed() { return disposed; },
    get closed() { return closed; },
    get suspended() { return suspended; },
  });
}
