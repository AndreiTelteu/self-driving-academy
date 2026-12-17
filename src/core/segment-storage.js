/**
 * Segment and telemetry storage with a bounded write queue (PBI 339).
 *
 * Implements the segment storage contract from Docs/PERSISTENCE.md §4.5/§6.2
 * and Docs/TELEMETRY.md "Segment compaction and storage":
 *
 * - three-step segment write: manifest -> ordered event chunks -> seal with
 *   FNV-1a 64 digest over the ordered event list; reading reconstructs the
 *   stored reality and reports INCOMPLETE with UNSEALED_WRITE, MISSING_CHUNKS,
 *   ORDER_VIOLATION, DIGEST_MISMATCH or SOURCE_INCOMPLETE without fabricating
 *   missing events;
 * - incremental bounded segment compactor at the 20 Hz analysis cadence (every
 *   6 ticks at 120 Hz), 4 KiB chunks, at most 64 chunks / 4 MiB per segment,
 *   exact discrete-event ticks, continuity links and fail-closed incomplete
 *   sources;
 * - bounded FIFO write queue (`maxPending`) whose `enqueue` returns immediately
 *   without synchronous I/O; overflow is refused with `STORAGE_FULL` and
 *   reported in result/stats (`overflowCount`, `lastOverflow`), never hidden;
 *   duplicate segment writes coalesce or are refused by policy;
 * - profile aggregate evidence linked by profile/version identity and stored
 *   separately as protected rows, distinct from raw telemetry; aggregate
 *   summaries never contain raw samples/events;
 * - deletion/eviction of stored telemetry segments only removes segment
 *   manifest/chunk/seal rows from the `segments` store and never touches
 *   profiles, progress, aggregate evidence or other protected rows.
 *
 * Nothing is constructed at import time. Pure CPU factories/helpers export
 * frozen results with closed codes; repository functions are async over the
 * injected PBI 337 repository. No DOM, wall clock, timer, network, renderer or
 * `Math.random` is used.
 *
 * Exports: versions/limits/closed vocabularies; FNV-1a digest helpers;
 * segment prepare/build/read/verify/write/seal/delete/evict functions; segment
 * compactor and recorder source; bounded write queue; aggregate evidence
 * builder/linker/row service; combined `createSegmentStorage` service.
 */

import { SAMPLE_CADENCE_TICKS, TELEMETRY_TICK_HZ, isSampleTick } from '../sim/telemetry.js';
import { evaluateEvidenceConfidence } from '../sim/evidence.js';
import { PersistenceError, validateRecord } from './persistence.js';

export const SEGMENT_STORAGE_VERSION = '339-segment-storage-v1';
export const SEGMENT_STORAGE_SCHEMA_VERSION = 1;
export const SEGMENT_STORAGE_UNITS = 'SI';
export const SEGMENT_STORAGE_TICK_HZ = TELEMETRY_TICK_HZ;
export const SEGMENT_STORAGE_FIXED_DT = 1 / SEGMENT_STORAGE_TICK_HZ;
export const ANALYSIS_CADENCE_TICKS = SAMPLE_CADENCE_TICKS;

export const SEGMENT_STORAGE_LIMITS = Object.freeze({
  analysisCadenceTicks: ANALYSIS_CADENCE_TICKS,
  chunkTargetBytes: 4096,
  minChunkTargetBytes: 64,
  maxChunkTargetBytes: 16384,
  maxChunksPerSegment: 64,
  maxSegmentBytes: 4 * 1024 * 1024,
  minTestSegmentBytes: 256,
  defaultMaxPending: 8,
  maxPendingUpperBound: 256,
  maxTicketHistory: 64,
  maxEventsPerSegment: 65536,
  maxSeenSegmentIds: 4096,
  idCodeUnits: 256,
  reasonCodeUnits: 64,
  maxReasons: 16,
  maxSkipEventIds: 1024,
});

export const SEGMENT_DOMAINS = Object.freeze({
  INTERVENTION_TELEMETRY: 'INTERVENTION_TELEMETRY',
  WORLD_RECORDER: 'WORLD_RECORDER',
  PROFILE_EVIDENCE: 'PROFILE_EVIDENCE',
});

export const SEGMENT_RECORD_KINDS = Object.freeze({
  MANIFEST: 'segment-manifest',
  CHUNK: 'segment-chunk',
  SEAL: 'segment-seal',
  AGGREGATE_EVIDENCE: 'profile-aggregate-evidence',
});

export const SEGMENT_ROW_STATUSES = Object.freeze({
  UNSEALED: 'UNSEALED',
  CHUNK: 'CHUNK',
  SEALED: 'SEALED',
  PROTECTED: 'PROTECTED',
});

export const PROTECTED_SEGMENT_KINDS = Object.freeze([SEGMENT_RECORD_KINDS.AGGREGATE_EVIDENCE]);

export const SEGMENT_COMPLETENESS = Object.freeze({
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
  TRUNCATED: 'TRUNCATED',
  INCOMPLETE: 'INCOMPLETE',
});

export const SEGMENT_COMPACTOR_DEGREES = Object.freeze({
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
  TRUNCATED: 'TRUNCATED',
});

export const SEGMENT_EVENT_KINDS = Object.freeze({
  SAMPLE: 'SAMPLE',
  OPPORTUNITY: 'OPPORTUNITY',
  DISCRETE: 'DISCRETE',
});

export const SEGMENT_STORAGE_STATUSES = Object.freeze({
  COMPLETE: 'COMPLETE',
  INCOMPLETE: 'INCOMPLETE',
  NOT_FOUND: 'NOT_FOUND',
  MISSING: 'MISSING',
  SEALED: 'SEALED',
  UNSEALED: 'UNSEALED',
  CHUNK: 'CHUNK',
  QUEUED: 'QUEUED',
  WRITING: 'WRITING',
  WRITTEN: 'WRITTEN',
  FAILED: 'FAILED',
  ABANDONED: 'ABANDONED',
  ALREADY_STORED: 'ALREADY_STORED',
  REJECTED: 'REJECTED',
});

export const SEGMENT_DUPLICATE_POLICIES = Object.freeze({
  COALESCE: 'COALESCE',
  REJECT: 'REJECT',
});

export const SEGMENT_STORAGE_CODES = Object.freeze({
  // Documented incomplete-read reasons (Docs/PERSISTENCE.md §4.5).
  UNSEALED_WRITE: 'UNSEALED_WRITE',
  MISSING_CHUNKS: 'MISSING_CHUNKS',
  ORDER_VIOLATION: 'ORDER_VIOLATION',
  DIGEST_MISMATCH: 'DIGEST_MISMATCH',
  SOURCE_INCOMPLETE: 'SOURCE_INCOMPLETE',
  // Write / seal / queue / retention codes.
  STORAGE_FULL: 'STORAGE_FULL',
  WRITER_REQUIRED: 'WRITER_REQUIRED',
  SEGMENT_NOT_CLOSED: 'SEGMENT_NOT_CLOSED',
  SEGMENT_NOT_FOUND: 'SEGMENT_NOT_FOUND',
  DUPLICATE_SEGMENT_ID: 'DUPLICATE_SEGMENT_ID',
  DUPLICATE_EVENT_ID: 'DUPLICATE_EVENT_ID',
  IMMUTABLE_RECORD: 'IMMUTABLE_RECORD',
  CHUNK_TOO_LARGE: 'CHUNK_TOO_LARGE',
  CHUNK_LIMIT: 'CHUNK_LIMIT',
  SEGMENT_TOO_LARGE: 'SEGMENT_TOO_LARGE',
  MISSING_MANIFEST: 'MISSING_MANIFEST',
  MANIFEST_MISMATCH: 'MANIFEST_MISMATCH',
  MANIFEST_INVALID: 'MANIFEST_INVALID',
  SEAL_MISMATCH: 'SEAL_MISMATCH',
  PROTECTED_EVICTION: 'PROTECTED_EVICTION',
  REQUEST_INVALID: 'REQUEST_INVALID',
  NOTHING_TO_EVICT: 'NOTHING_TO_EVICT',
  INVALID_TICKET: 'INVALID_TICKET',
  INVALID_STATE: 'INVALID_STATE',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_FIELD: 'INVALID_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_SOURCE: 'INVALID_SOURCE',
  TICK_ORDER: 'TICK_ORDER',
  EVIDENCE_INVALID: 'EVIDENCE_INVALID',
  EVIDENCE_NOT_FOUND: 'EVIDENCE_NOT_FOUND',
  TRANSACTION_FAILED: 'TRANSACTION_FAILED',
  DISPOSED: 'DISPOSED',
  LIST_LIMIT: 'LIST_LIMIT',
});

export const SEGMENT_AGGREGATE_EVIDENCE_FORMAT = 'self-driving-academy-profile-aggregate-evidence';
export const SEGMENT_AGGREGATE_EVIDENCE_FORMAT_VERSION = 1;

/* -------------------------------------------------------------------------- */
/* Shared pure helpers                                                        */
/* -------------------------------------------------------------------------- */

const CODES = SEGMENT_STORAGE_CODES;
const LIMITS = SEGMENT_STORAGE_LIMITS;
const DOMAIN_VALUES = Object.freeze(Object.values(SEGMENT_DOMAINS));
const COMPLETENESS_VALUES = Object.freeze(Object.values(SEGMENT_COMPLETENESS));
const COMPACTOR_DEGREE_VALUES = Object.freeze(Object.values(SEGMENT_COMPACTOR_DEGREES));
const EVENT_KIND_VALUES = Object.freeze(Object.values(SEGMENT_EVENT_KINDS));
const DUPLICATE_POLICY_VALUES = Object.freeze(Object.values(SEGMENT_DUPLICATE_POLICIES));
const INCOMPLETE_REASON_ORDER = Object.freeze([
  CODES.UNSEALED_WRITE,
  CODES.MISSING_CHUNKS,
  CODES.ORDER_VIOLATION,
  CODES.DIGEST_MISMATCH,
  CODES.SOURCE_INCOMPLETE,
]);
// Closed PBI 291 artifact-window reasons accepted for truthful PARTIAL/TRUNCATED
// compaction declarations (kept local as the storage boundary contract).
const ARTIFACT_COMPLETENESS_REASONS = new Set(Object.values({
  NO_ARTIFACT: 'NO_ARTIFACT',
  ARTIFACT_PREFIX_USABLE: 'ARTIFACT_PREFIX_USABLE',
  SUPPRESSED_AT_START: 'SUPPRESSED_AT_START',
  NO_USABLE_PREFIX: 'NO_USABLE_PREFIX',
  INCOMPLETE_SOURCE: 'INCOMPLETE_SOURCE',
  MISSING_SAMPLES: 'MISSING_SAMPLES',
  EMPTY_WINDOW: 'EMPTY_WINDOW',
}));
const REASON_TOKEN = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const COPY_SIGNAL = Symbol('segment-storage-copy');

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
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

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedId(value, maxLength = LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNullableBoundedId(value, maxLength = LIMITS.idCodeUnits) {
  return value === null || value === undefined || isBoundedId(value, maxLength);
}

function isReasonToken(value) {
  return typeof value === 'string' && REASON_TOKEN.test(value);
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

function copyFail(code, message) {
  throw { [COPY_SIGNAL]: true, code, message };
}

function copyJsonValue(value, depth, seen, state) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) copyFail(CODES.INVALID_FIELD, 'non-finite number');
    return Object.is(value, -0) ? 0 : value;
  }
  if (type !== 'object') copyFail(CODES.INVALID_FIELD, `unsupported value type ${type}`);
  if (depth > 32) copyFail(CODES.INVALID_FIELD, 'maximum JSON depth exceeded');
  if (seen.has(value)) copyFail(CODES.INVALID_FIELD, 'cyclic value');
  seen.add(value);
  state.entries += 1;
  if (state.entries > 200000) copyFail(CODES.SEGMENT_TOO_LARGE, 'value entry limit exceeded');
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) copyFail(CODES.INVALID_FIELD, 'sparse arrays are not supported');
        out.push(copyJsonValue(value[index], depth + 1, seen, state));
      }
      return out;
    }
    if (!isPlainObject(value)) copyFail(CODES.INVALID_FIELD, 'non-plain object');
    if (Object.getOwnPropertySymbols(value).length > 0) {
      copyFail(CODES.INVALID_FIELD, 'symbol keys are not supported');
    }
    const names = Object.getOwnPropertyNames(value);
    const out = {};
    for (const name of names) {
      if (DANGEROUS_KEYS.has(name)) copyFail(CODES.INVALID_FIELD, `dangerous key "${name}"`);
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(value, name);
      } catch {
        copyFail(CODES.INVALID_FIELD, `cannot read property "${name}"`);
      }
      if (!desc || desc.get || desc.set || !desc.enumerable) {
        copyFail(CODES.INVALID_FIELD, `unsupported property "${name}"`);
      }
      setOwnProperty(out, name, copyJsonValue(desc.value, depth + 1, seen, state));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function cloneJson(value) {
  try {
    return {
      ok: true,
      value: copyJsonValue(value, 0, new Set(), { entries: 0 }),
    };
  } catch (error) {
    if (error && error[COPY_SIGNAL]) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
}

function canonicalize(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON: non-finite number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type !== 'object') throw new TypeError('canonical JSON: unsupported value');
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new TypeError('canonical JSON: sparse array');
      parts.push(canonicalize(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (!isPlainObject(value)) throw new TypeError('canonical JSON: non-plain object');
  const keys = Object.keys(value).sort(compareCodeUnits);
  const parts = [];
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) throw new TypeError(`canonical JSON: dangerous key "${key}"`);
    const child = value[key];
    if (child === undefined) throw new TypeError('canonical JSON: undefined is not a JSON value');
    parts.push(`${JSON.stringify(key)}:${canonicalize(child)}`);
  }
  return `{${parts.join(',')}}`;
}

function canonicalJsonSafe(value) {
  try {
    return { ok: true, text: canonicalize(value) };
  } catch (error) {
    return { ok: false, message: error && error.message ? error.message : 'invalid JSON value' };
  }
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Deterministic FNV-1a 64-bit hex digest over UTF-16 code units (16 lowercase hex). */
export function fnv1a64Hex(text) {
  if (typeof text !== 'string') throw new TypeError('fnv1a64Hex expects a string');
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** FNV-1a 64 digest over the canonical JSON of the ordered event list. */
export function computeSegmentDigest(events) {
  if (!Array.isArray(events)) throw new TypeError('computeSegmentDigest expects an array');
  return fnv1a64Hex(canonicalize(events));
}

function canonicalEqual(left, right) {
  const a = canonicalJsonSafe(left);
  const b = canonicalJsonSafe(right);
  return a.ok && b.ok && a.text === b.text;
}

function reject(code, message, extras = {}) {
  const out = { ok: false, status: SEGMENT_STORAGE_STATUSES.REJECTED, code, reason: code };
  if (message) out.message = message;
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function refuse(code, message, extras = {}) {
  const out = { ok: false, code, reason: code };
  if (message) out.message = message;
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function accept(extras = {}) {
  return deepFreeze({ ok: true, code: null, reason: null, ...extras });
}

function makeConfigError(message, reason = CODES.INVALID_OPTIONS, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

function normalizeReasons(list) {
  const out = [];
  const seen = new Set();
  for (const reason of list) {
    if (typeof reason !== 'string' || !reason || seen.has(reason)) continue;
    seen.add(reason);
    out.push(reason);
  }
  return Object.freeze(out);
}

function orderIncompleteReasons(reasons) {
  const set = new Set(reasons);
  return Object.freeze(INCOMPLETE_REASON_ORDER.filter((reason) => set.has(reason)));
}

/* -------------------------------------------------------------------------- */
/* Row id helpers                                                             */
/* -------------------------------------------------------------------------- */

export function manifestRecordId(segmentId) {
  if (!isBoundedId(segmentId)) throw new TypeError('manifestRecordId requires a bounded segmentId');
  return `segment:${segmentId}:manifest`;
}

export function chunkRecordId(segmentId, sequence) {
  if (!isBoundedId(segmentId)) throw new TypeError('chunkRecordId requires a bounded segmentId');
  if (!isNonNegativeSafeInteger(sequence)) throw new TypeError('chunkRecordId requires a sequence');
  return `segment:${segmentId}:chunk:${String(sequence).padStart(6, '0')}`;
}

export function sealRecordId(segmentId) {
  if (!isBoundedId(segmentId)) throw new TypeError('sealRecordId requires a bounded segmentId');
  return `segment:${segmentId}:seal`;
}

export function aggregateEvidenceRecordId(profileId, versionId) {
  if (!isBoundedId(profileId) || !isBoundedId(versionId)) {
    throw new TypeError('aggregateEvidenceRecordId requires bounded profileId and versionId');
  }
  return `aggregate-evidence:${profileId}:${versionId}`;
}

/* -------------------------------------------------------------------------- */
/* Event and chunk normalization                                              */
/* -------------------------------------------------------------------------- */

function normalizeCompleteness(input, { allowIncomplete = false, label = 'completeness' } = {}) {
  if (input === undefined || input === null) {
    return { ok: true, degree: SEGMENT_COMPLETENESS.COMPLETE, reason: null };
  }
  let degree;
  let reason;
  if (typeof input === 'string') {
    degree = input;
    reason = null;
  } else if (isPlainObject(input)) {
    const keys = Object.keys(input);
    for (const key of keys) {
      if (key !== 'degree' && key !== 'reason') {
        return { ok: false, code: CODES.UNKNOWN_FIELD, message: `${label} has unknown field "${key}"` };
      }
    }
    degree = input.degree;
    reason = input.reason === undefined ? null : input.reason;
  } else {
    return { ok: false, code: CODES.INVALID_FIELD, message: `${label} must be an object or degree` };
  }
  const allowed = allowIncomplete ? COMPLETENESS_VALUES : COMPACTOR_DEGREE_VALUES;
  if (typeof degree !== 'string' || !allowed.includes(degree)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `${label}.degree is not a closed degree` };
  }
  if (degree === SEGMENT_COMPLETENESS.COMPLETE) {
    if (reason !== null && reason !== undefined) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `${label}.reason must be null for COMPLETE` };
    }
    return { ok: true, degree, reason: null };
  }
  if (!isReasonToken(reason)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `${label}.reason is required and must be a closed token` };
  }
  return { ok: true, degree, reason };
}

function normalizeStorageEvent(raw, index, context) {
  if (!isPlainObject(raw)) {
    return { ok: false, code: CODES.INVALID_INPUT, message: `event ${index} must be a plain object` };
  }
  let kind = raw.kind;
  if (kind === undefined) {
    if (isPlainObject(raw.sample)) kind = SEGMENT_EVENT_KINDS.SAMPLE;
    else if (isPlainObject(raw.opportunity)) kind = SEGMENT_EVENT_KINDS.OPPORTUNITY;
    else if (typeof raw.eventId === 'string' && hasOwn(raw, 'event')) kind = SEGMENT_EVENT_KINDS.DISCRETE;
  }
  if (typeof kind !== 'string' || !EVENT_KIND_VALUES.includes(kind)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `event ${index} has invalid kind` };
  }
  if (hasOwn(raw, 'eventSeq') && raw.eventSeq !== undefined) {
    if (!isNonNegativeSafeInteger(raw.eventSeq) || raw.eventSeq !== index) {
      return { ok: false, code: CODES.ORDER_VIOLATION, message: `event ${index} has out-of-order eventSeq` };
    }
  }
  const tick = raw.tick;
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `event ${index} has an invalid tick` };
  }
  const allowed = kind === SEGMENT_EVENT_KINDS.SAMPLE
    ? ['eventSeq', 'tick', 'kind', 'sample']
    : kind === SEGMENT_EVENT_KINDS.OPPORTUNITY
      ? ['eventSeq', 'tick', 'kind', 'eventId', 'opportunity']
      : ['eventSeq', 'tick', 'kind', 'eventId', 'event'];
  for (const name of Object.keys(raw)) {
    if (!allowed.includes(name)) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `event ${index} has unknown field "${name}"` };
    }
  }
  if (context.previousEventTick !== null && tick < context.previousEventTick) {
    return { ok: false, code: CODES.ORDER_VIOLATION, message: `event ${index} tick regresses` };
  }

  let event;
  if (kind === SEGMENT_EVENT_KINDS.SAMPLE) {
    if (!hasOwn(raw, 'sample') || !isPlainObject(raw.sample)) {
      return { ok: false, code: CODES.MISSING_FIELD, message: `sample event ${index} requires sample` };
    }
    const copied = cloneJson(raw.sample);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    if (hasOwn(copied.value, 'tick') && copied.value.tick !== tick) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `sample event ${index} tick mismatch` };
    }
    if (context.lastSampleTick !== null && tick <= context.lastSampleTick) {
      return { ok: false, code: CODES.ORDER_VIOLATION, message: `sample event ${index} tick not increasing` };
    }
    event = { eventSeq: index, tick, kind, sample: copied.value };
  } else if (kind === SEGMENT_EVENT_KINDS.OPPORTUNITY) {
    if (!hasOwn(raw, 'opportunity') || !isPlainObject(raw.opportunity)) {
      return { ok: false, code: CODES.MISSING_FIELD, message: `opportunity event ${index} requires opportunity` };
    }
    const copied = cloneJson(raw.opportunity);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    let derivedId = null;
    if (typeof copied.value.opportunityId === 'string'
      && isNonNegativeSafeInteger(copied.value.occurrence)) {
      derivedId = `${copied.value.opportunityId}#${copied.value.occurrence}`;
    }
    let eventId = raw.eventId === undefined ? derivedId : raw.eventId;
    if (!isBoundedId(eventId)) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `opportunity event ${index} requires a bounded eventId` };
    }
    if (raw.eventId !== undefined && derivedId !== null && raw.eventId !== derivedId) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `opportunity event ${index} eventId mismatch` };
    }
    if (context.discreteIds.has(eventId)) {
      return { ok: false, code: CODES.DUPLICATE_EVENT_ID, message: `duplicate discrete eventId "${eventId}"` };
    }
    context.discreteIds.add(eventId);
    event = { eventSeq: index, tick, kind, eventId, opportunity: copied.value };
  } else {
    if (!isBoundedId(raw.eventId)) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `discrete event ${index} requires a bounded eventId` };
    }
    if (!hasOwn(raw, 'event')) {
      return { ok: false, code: CODES.MISSING_FIELD, message: `discrete event ${index} requires event` };
    }
    const copied = cloneJson(raw.event);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    if (context.discreteIds.has(raw.eventId)) {
      return { ok: false, code: CODES.DUPLICATE_EVENT_ID, message: `duplicate discrete eventId "${raw.eventId}"` };
    }
    context.discreteIds.add(raw.eventId);
    event = { eventSeq: index, tick, kind, eventId: raw.eventId, event: copied.value };
  }
  context.previousEventTick = tick;
  if (kind === SEGMENT_EVENT_KINDS.SAMPLE) context.lastSampleTick = tick;
  return { ok: true, event };
}

function normalizeStorageEvents(rawEvents) {
  if (!Array.isArray(rawEvents)) {
    return { ok: false, code: CODES.INVALID_INPUT, message: 'events must be an array' };
  }
  if (rawEvents.length > LIMITS.maxEventsPerSegment) {
    return { ok: false, code: CODES.SEGMENT_TOO_LARGE, message: `event count exceeds ${LIMITS.maxEventsPerSegment}` };
  }
  const events = [];
  const context = {
    previousEventTick: null,
    lastSampleTick: null,
    discreteIds: new Set(),
  };
  for (let index = 0; index < rawEvents.length; index += 1) {
    const normalized = normalizeStorageEvent(rawEvents[index], index, context);
    if (!normalized.ok) return normalized;
    events.push(deepFreeze(normalized.event));
  }
  return { ok: true, events: Object.freeze(events), duplicatesRemoved: 0 };
}

function chunkEventBytes(events) {
  const canonical = canonicalJsonSafe(events);
  if (!canonical.ok) return { ok: false, message: canonical.message };
  return { ok: true, bytes: utf8ByteLength(canonical.text), canonical: canonical.text };
}

function buildChunkDescriptorFields(sequence, chunkCount, eventList, byteLength, cadenceTicks, alignmentTick, continuity) {
  const first = eventList[0];
  const last = eventList[eventList.length - 1];
  return {
    sequence,
    cadenceTicks,
    alignmentTick,
    completeness: null,
    continuity: {
      previousChunkSequence: sequence > 0 ? sequence - 1 : null,
      nextChunkSequence: sequence < chunkCount - 1 ? sequence + 1 : null,
      continuedFromPrevious: sequence > 0,
      continuesToNext: sequence < chunkCount - 1,
      previousSegmentId: continuity.previousSegmentId,
      nextSegmentId: continuity.nextSegmentId,
      rolloverIndex: continuity.rolloverIndex,
      firstEventSeq: first.eventSeq,
      lastEventSeq: last.eventSeq,
      firstTick: first.tick,
      lastTick: last.tick,
    },
    eventCount: eventList.length,
    firstEventSeq: first.eventSeq,
    lastEventSeq: last.eventSeq,
    firstTick: first.tick,
    lastTick: last.tick,
    byteLength,
  };
}

function makeStoredChunk({ sequence, chunkCount, events, cadenceTicks, alignmentTick, completeness, continuity, byteLength, digest }) {
  const base = buildChunkDescriptorFields(
    sequence,
    chunkCount,
    events,
    byteLength,
    cadenceTicks,
    alignmentTick,
    continuity,
  );
  return {
    ...base,
    completeness: { degree: completeness.degree, reason: completeness.reason },
    digest,
    events,
  };
}

function chunkRowFromChunk(chunk, { segmentId, sessionId, domain, digest }) {
  return {
    recordId: chunkRecordId(segmentId, chunk.sequence),
    kind: SEGMENT_RECORD_KINDS.CHUNK,
    domain,
    sessionId,
    status: SEGMENT_ROW_STATUSES.CHUNK,
    segmentId,
    sequence: chunk.sequence,
    chunkCount: chunk.chunkCount,
    cadenceTicks: chunk.cadenceTicks,
    alignmentTick: chunk.alignmentTick,
    completeness: chunk.completeness,
    continuity: chunk.continuity,
    eventCount: chunk.eventCount,
    firstEventSeq: chunk.firstEventSeq,
    lastEventSeq: chunk.lastEventSeq,
    firstTick: chunk.firstTick,
    lastTick: chunk.lastTick,
    byteLength: chunk.byteLength,
    digest: digest ?? chunk.digest,
    events: chunk.events,
  };
}

function normalizeContinuity(input) {
  if (input === undefined || input === null) {
    return { ok: true, continuity: { previousSegmentId: null, nextSegmentId: null, rolloverIndex: 0 } };
  }
  if (!isPlainObject(input)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: 'continuity must be a plain object' };
  }
  for (const key of Object.keys(input)) {
    if (key !== 'previousSegmentId' && key !== 'nextSegmentId' && key !== 'rolloverIndex') {
      return { ok: false, code: CODES.UNKNOWN_FIELD, message: `continuity has unknown field "${key}"` };
    }
  }
  const previousSegmentId = input.previousSegmentId === undefined ? null : input.previousSegmentId;
  const nextSegmentId = input.nextSegmentId === undefined ? null : input.nextSegmentId;
  const rolloverIndex = input.rolloverIndex === undefined ? 0 : input.rolloverIndex;
  if (!isNullableBoundedId(previousSegmentId) || !isNullableBoundedId(nextSegmentId)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: 'continuity segment ids must be bounded ids or null' };
  }
  if (!isNonNegativeSafeInteger(rolloverIndex)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: 'continuity.rolloverIndex must be a non-negative integer' };
  }
  return {
    ok: true,
    continuity: {
      previousSegmentId: previousSegmentId === undefined ? null : previousSegmentId,
      nextSegmentId: nextSegmentId === undefined ? null : nextSegmentId,
      rolloverIndex,
    },
  };
}

function normalizePayloadConfig(options = {}) {
  const config = {
    chunkTargetBytes: LIMITS.chunkTargetBytes,
    maxChunksPerSegment: LIMITS.maxChunksPerSegment,
    maxSegmentBytes: LIMITS.maxSegmentBytes,
    domain: SEGMENT_DOMAINS.INTERVENTION_TELEMETRY,
    analysisCadenceTicks: ANALYSIS_CADENCE_TICKS,
    alignmentTick: 0,
  };
  if (options === undefined || options === null) return { ok: true, config };
  if (!isPlainObject(options)) {
    return { ok: false, code: CODES.INVALID_OPTIONS, message: 'options must be a plain object' };
  }
  const allowed = [
    'chunkTargetBytes', 'maxChunksPerSegment', 'maxSegmentBytes',
    'domain', 'analysisCadenceTicks', 'alignmentTick',
  ];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      return { ok: false, code: CODES.UNKNOWN_FIELD, message: `unknown option "${key}"` };
    }
  }
  if (hasOwn(options, 'chunkTargetBytes')) {
    const value = options.chunkTargetBytes;
    if (!Number.isSafeInteger(value) || value < LIMITS.minChunkTargetBytes || value > LIMITS.maxChunkTargetBytes) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'chunkTargetBytes is out of range' };
    }
    config.chunkTargetBytes = value;
  }
  if (hasOwn(options, 'maxChunksPerSegment')) {
    const value = options.maxChunksPerSegment;
    if (!Number.isSafeInteger(value) || value < 1 || value > LIMITS.maxChunksPerSegment) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'maxChunksPerSegment must be 1..64' };
    }
    config.maxChunksPerSegment = value;
  }
  if (hasOwn(options, 'maxSegmentBytes')) {
    const value = options.maxSegmentBytes;
    if (!Number.isSafeInteger(value) || value < LIMITS.minTestSegmentBytes || value > LIMITS.maxSegmentBytes) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'maxSegmentBytes is out of range' };
    }
    config.maxSegmentBytes = value;
  }
  if (hasOwn(options, 'domain')) {
    if (!DOMAIN_VALUES.includes(options.domain)) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'domain is not a closed domain' };
    }
    config.domain = options.domain;
  }
  if (hasOwn(options, 'analysisCadenceTicks')) {
    const value = options.analysisCadenceTicks;
    if (!Number.isSafeInteger(value) || value < 1 || value > SEGMENT_STORAGE_TICK_HZ) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'analysisCadenceTicks must be 1..120' };
    }
    config.analysisCadenceTicks = value;
  }
  if (hasOwn(options, 'alignmentTick')) {
    const value = options.alignmentTick;
    if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, code: CODES.INVALID_OPTIONS, message: 'alignmentTick must be a non-negative integer' };
    }
    config.alignmentTick = value;
  }
  return { ok: true, config };
}

/**
 * Prepare a closed segment write payload: validates the closed segment header
 * and ordered events, builds at most 64 chunks of <= 4 KiB events (or accepts
 * prebuilt chunk boundaries), computes the FNV-1a 64 digest over ordered
 * events and pre-validates the repository rows. Pure and synchronous; performs
 * no I/O and mutates nothing.
 */
export function prepareSegmentStoragePayload(input, options = {}) {
  const configResult = normalizePayloadConfig(options);
  if (!configResult.ok) return reject(configResult.code, configResult.message);
  const config = configResult.config;
  if (!isPlainObject(input)) return reject(CODES.INVALID_INPUT, 'payload must be a plain object');

  const rawSegment = input.segment;
  if (!isPlainObject(rawSegment)) return reject(CODES.INVALID_INPUT, 'payload.segment is required');
  if (!isBoundedId(rawSegment.segmentId)) return reject(CODES.INVALID_FIELD, 'segment.segmentId is invalid');
  if (!isBoundedId(rawSegment.sessionId)) return reject(CODES.INVALID_FIELD, 'segment.sessionId is invalid');
  if (rawSegment.state === 'OPEN') {
    return reject(CODES.SEGMENT_NOT_CLOSED, 'open segments cannot be stored', { segmentId: rawSegment.segmentId });
  }
  if (rawSegment.state !== 'CLOSED' && rawSegment.state !== 'INCOMPLETE') {
    return reject(CODES.INVALID_FIELD, 'segment.state must be CLOSED or INCOMPLETE');
  }
  if (!isNonNegativeSafeInteger(rawSegment.openTick)) {
    return reject(CODES.INVALID_FIELD, 'segment.openTick must be a non-negative integer');
  }
  if (!isNonNegativeSafeInteger(rawSegment.closeTick) || rawSegment.closeTick < rawSegment.openTick) {
    return reject(CODES.INVALID_FIELD, 'segment.closeTick must be >= openTick');
  }
  if (rawSegment.closeReason !== null && rawSegment.closeReason !== undefined
    && !isBoundedId(rawSegment.closeReason, LIMITS.reasonCodeUnits)) {
    return reject(CODES.INVALID_FIELD, 'segment.closeReason is invalid');
  }
  const segmentCopy = cloneJson(rawSegment);
  if (!segmentCopy.ok) return reject(segmentCopy.code, segmentCopy.message);
  const segment = deepFreeze(segmentCopy.value);
  const segmentId = segment.segmentId;
  const sessionId = segment.sessionId;
  const openTick = segment.openTick;
  const closeTick = segment.closeTick;

  const domain = input.domain === undefined ? config.domain : input.domain;
  if (!DOMAIN_VALUES.includes(domain)) return reject(CODES.INVALID_FIELD, 'domain is not a closed domain');

  let sourceCompletenessRaw = input.sourceCompleteness;
  if (sourceCompletenessRaw === undefined) {
    if (typeof input.status === 'string' && COMPLETENESS_VALUES.includes(input.status)) {
      sourceCompletenessRaw = input.status;
    } else {
      sourceCompletenessRaw = segment.state === 'INCOMPLETE'
        ? SEGMENT_COMPLETENESS.INCOMPLETE
        : SEGMENT_COMPLETENESS.COMPLETE;
    }
  }
  if (!COMPLETENESS_VALUES.includes(sourceCompletenessRaw)) {
    return reject(CODES.INVALID_FIELD, 'sourceCompleteness is not a closed degree');
  }
  let sourceReasonRaw = input.sourceCompletenessReason;
  if (sourceReasonRaw === undefined) sourceReasonRaw = input.reason;
  if (sourceReasonRaw === undefined) {
    sourceReasonRaw = input.completeness && typeof input.completeness === 'object'
      ? input.completeness.reason
      : undefined;
  }
  let sourceCompletenessReason = sourceReasonRaw === undefined ? null : sourceReasonRaw;
  if (sourceCompletenessRaw === SEGMENT_COMPLETENESS.COMPLETE) {
    if (sourceCompletenessReason !== null) {
      return reject(CODES.INVALID_FIELD, 'COMPLETE sourceCompleteness must not carry a reason');
    }
  } else if (sourceCompletenessRaw === SEGMENT_COMPLETENESS.INCOMPLETE) {
    if (sourceCompletenessReason === null) {
      sourceCompletenessReason = typeof segment.closeReason === 'string' && isReasonToken(segment.closeReason)
        ? segment.closeReason
        : CODES.SOURCE_INCOMPLETE;
    }
    if (!isReasonToken(sourceCompletenessReason)) {
      return reject(CODES.INVALID_FIELD, 'sourceCompletenessReason must be a closed token');
    }
  } else if (!isReasonToken(sourceCompletenessReason)) {
    return reject(CODES.INVALID_FIELD, 'PARTIAL/TRUNCATED sourceCompleteness requires a closed reason');
  }

  const cadence = input.analysisCadenceTicks === undefined
    ? (input.cadenceTicks === undefined ? config.analysisCadenceTicks : input.cadenceTicks)
    : input.analysisCadenceTicks;
  if (!Number.isSafeInteger(cadence) || cadence < 1 || cadence > SEGMENT_STORAGE_TICK_HZ) {
    return reject(CODES.INVALID_FIELD, 'analysisCadenceTicks must be 1..120');
  }
  const alignmentTick = input.alignmentTick === undefined ? config.alignmentTick : input.alignmentTick;
  if (!isNonNegativeSafeInteger(alignmentTick)) {
    return reject(CODES.INVALID_FIELD, 'alignmentTick must be a non-negative integer');
  }
  const continuityResult = normalizeContinuity(input.continuity);
  if (!continuityResult.ok) return reject(continuityResult.code, continuityResult.message);
  const continuity = continuityResult.continuity;

  const hasChunks = input.chunks !== undefined && input.chunks !== null;
  const hasEvents = input.events !== undefined && input.events !== null;
  if (!hasChunks && !hasEvents) {
    return reject(CODES.MISSING_FIELD, 'payload requires events or chunks');
  }

  let rawEventsFromChunks = null;
  let chunkBoundaries = null;
  if (hasChunks) {
    if (!Array.isArray(input.chunks)) return reject(CODES.INVALID_INPUT, 'payload.chunks must be an array');
    if (input.chunks.length > config.maxChunksPerSegment) {
      return reject(CODES.CHUNK_LIMIT, `chunk count ${input.chunks.length} exceeds ${config.maxChunksPerSegment}`);
    }
    chunkBoundaries = [];
    rawEventsFromChunks = [];
    for (let index = 0; index < input.chunks.length; index += 1) {
      const rawChunk = input.chunks[index];
      if (!isPlainObject(rawChunk)) return reject(CODES.INVALID_INPUT, `chunk ${index} must be a plain object`);
      if (hasOwn(rawChunk, 'sequence') && rawChunk.sequence !== undefined && rawChunk.sequence !== index) {
        return reject(CODES.ORDER_VIOLATION, `chunk ${index} has out-of-order sequence`);
      }
      if (!Array.isArray(rawChunk.events) || rawChunk.events.length === 0) {
        return reject(CODES.INVALID_INPUT, `chunk ${index} requires non-empty events`);
      }
      chunkBoundaries.push(rawChunk.events.length);
      for (const event of rawChunk.events) rawEventsFromChunks.push(event);
    }
  }

  let eventsResult;
  if (hasEvents) {
    const normalized = normalizeStorageEvents(input.events);
    if (!normalized.ok) return reject(normalized.code, normalized.message);
    eventsResult = normalized;
    if (rawEventsFromChunks !== null) {
      const fromChunks = normalizeStorageEvents(rawEventsFromChunks);
      if (!fromChunks.ok) return reject(fromChunks.code, fromChunks.message);
      if (!canonicalEqual(fromChunks.events, normalized.events)) {
        return reject(CODES.ORDER_VIOLATION, 'payload.events and payload.chunks disagree');
      }
    }
  } else {
    const fromChunks = normalizeStorageEvents(rawEventsFromChunks);
    if (!fromChunks.ok) return reject(fromChunks.code, fromChunks.message);
    eventsResult = fromChunks;
  }
  const events = eventsResult.events;
  const eventCount = events.length;

  for (let index = 0; index < events.length; index += 1) {
    const tick = events[index].tick;
    if (tick < openTick || tick > closeTick) {
      return reject(CODES.TICK_ORDER, `event ${index} tick ${tick} is outside [${openTick}, ${closeTick}]`);
    }
  }

  let digest;
  try {
    digest = computeSegmentDigest(events);
  } catch (error) {
    return reject(CODES.INVALID_FIELD, error && error.message ? error.message : 'event digest failed');
  }
  if (input.digest !== undefined && input.digest !== null) {
    if (typeof input.digest !== 'string' || !HEX16.test(input.digest)) {
      return reject(CODES.INVALID_FIELD, 'digest must be 16 lowercase hex characters');
    }
    if (input.digest !== digest) {
      return reject(CODES.DIGEST_MISMATCH, 'declared digest does not match ordered events', {
        expectedDigest: input.digest,
        actualDigest: digest,
      });
    }
  }

  const chunkCompletenessDegree = sourceCompletenessRaw === SEGMENT_COMPLETENESS.INCOMPLETE
    ? SEGMENT_COMPLETENESS.TRUNCATED
    : sourceCompletenessRaw;
  const chunkCompleteness = {
    degree: chunkCompletenessDegree,
    reason: sourceCompletenessReason,
  };

  let chunkSlices = [];
  if (chunkBoundaries !== null) {
    let cursor = 0;
    for (const count of chunkBoundaries) {
      chunkSlices.push(events.slice(cursor, cursor + count));
      cursor += count;
    }
  } else {
    let current = [];
    for (const event of events) {
      const candidate = current.length === 0 ? [event] : [...current, event];
      const measured = chunkEventBytes(candidate);
      if (!measured.ok) return reject(CODES.INVALID_FIELD, measured.message);
      if (measured.bytes > config.chunkTargetBytes) {
        if (current.length === 0) {
          return reject(CODES.CHUNK_TOO_LARGE, `event exceeds chunk target ${config.chunkTargetBytes} bytes`, {
            bytes: measured.bytes,
          });
        }
        chunkSlices.push(current);
        current = [event];
        const single = chunkEventBytes(current);
        if (!single.ok) return reject(CODES.INVALID_FIELD, single.message);
        if (single.bytes > config.chunkTargetBytes) {
          return reject(CODES.CHUNK_TOO_LARGE, `event exceeds chunk target ${config.chunkTargetBytes} bytes`, {
            bytes: single.bytes,
          });
        }
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) chunkSlices.push(current);
    if (chunkSlices.length > config.maxChunksPerSegment) {
      return reject(CODES.CHUNK_LIMIT, `chunk count ${chunkSlices.length} exceeds ${config.maxChunksPerSegment}`);
    }
  }

  const chunkCount = chunkSlices.length;
  const chunks = [];
  let totalBytes = 0;
  for (let sequence = 0; sequence < chunkSlices.length; sequence += 1) {
    const slice = chunkSlices[sequence];
    const measured = chunkEventBytes(slice);
    if (!measured.ok) return reject(CODES.INVALID_FIELD, measured.message);
    if (measured.bytes > config.chunkTargetBytes) {
      return reject(CODES.CHUNK_TOO_LARGE, `chunk ${sequence} exceeds chunk target`, { bytes: measured.bytes });
    }
    totalBytes += measured.bytes;
    if (totalBytes > config.maxSegmentBytes) {
      return reject(CODES.SEGMENT_TOO_LARGE, `segment bytes exceed ${config.maxSegmentBytes}`);
    }
    const chunkDigest = fnv1a64Hex(measured.canonical);
    const base = buildChunkDescriptorFields(
      sequence,
      chunkCount,
      slice,
      measured.bytes,
      cadence,
      alignmentTick,
      continuity,
    );
    const chunk = {
      ...base,
      chunkCount,
      completeness: chunkCompleteness,
      digest: chunkDigest,
      events: slice,
    };
    chunks.push(chunk);
  }

  const manifestKey = manifestRecordId(segmentId);
  const sealKey = sealRecordId(segmentId);
  const chunkDescriptors = chunks.map((chunk) => ({
    sequence: chunk.sequence,
    recordId: chunkRecordId(segmentId, chunk.sequence),
    eventCount: chunk.eventCount,
    firstEventSeq: chunk.firstEventSeq,
    lastEventSeq: chunk.lastEventSeq,
    firstTick: chunk.firstTick,
    lastTick: chunk.lastTick,
    byteLength: chunk.byteLength,
    digest: chunk.digest,
  }));

  const manifestRow = {
    recordId: manifestKey,
    kind: SEGMENT_RECORD_KINDS.MANIFEST,
    domain,
    sessionId,
    status: SEGMENT_ROW_STATUSES.UNSEALED,
    segmentId,
    sealed: false,
    segment,
    sourceCompleteness: sourceCompletenessRaw,
    sourceCompletenessReason,
    analysisCadenceTicks: cadence,
    alignmentTick,
    continuity,
    chunkCount,
    eventCount,
    digest,
    totalBytes,
    chunkDescriptors,
  };

  const chunkRows = chunks.map((chunk) => chunkRowFromChunk(chunk, {
    segmentId,
    sessionId,
    domain,
    digest: chunk.digest,
  }));

  const manifestValidation = validateRecord('segments', manifestRow);
  if (!manifestValidation.ok) {
    return reject(manifestValidation.code, manifestValidation.message, { details: manifestValidation.details });
  }
  for (let index = 0; index < chunkRows.length; index += 1) {
    const validation = validateRecord('segments', chunkRows[index]);
    if (!validation.ok) {
      return reject(validation.code, validation.message, {
        details: { ...validation.details, chunkSequence: index },
      });
    }
  }

  const frozenChunks = deepFreeze(chunks);
  const frozenChunkRows = deepFreeze(chunkRows);
  const frozenManifestRow = deepFreeze(manifestRow);
  const signature = fnv1a64Hex(canonicalize({ segment, digest, eventCount, chunkCount }));

  return deepFreeze({
    ok: true,
    version: SEGMENT_STORAGE_VERSION,
    schemaVersion: SEGMENT_STORAGE_SCHEMA_VERSION,
    segmentId,
    sessionId,
    domain,
    segment,
    events,
    chunks: frozenChunks,
    chunkRows: frozenChunkRows,
    manifestRow: frozenManifestRow,
    manifestRecordId: manifestKey,
    sealRecordId: sealKey,
    chunkCount,
    eventCount,
    digest,
    totalBytes,
    sourceCompleteness: sourceCompletenessRaw,
    sourceCompletenessReason,
    analysisCadenceTicks: cadence,
    alignmentTick,
    continuity,
    signature,
  });
}

function resolvePreparedForWrite(input, options, config = {}) {
  if (isPlainObject(input) && input.ok === true && Array.isArray(input.chunkRows) && isPlainObject(input.manifestRow)) {
    return { ok: true, prepared: input };
  }
  const prepared = prepareSegmentStoragePayload(input, { ...config, ...(options || {}) });
  if (!prepared.ok) return prepared;
  return { ok: true, prepared };
}

/* -------------------------------------------------------------------------- */
/* Repository transaction bridge                                              */
/* -------------------------------------------------------------------------- */

function mapRepoFailure(result, extras = {}) {
  return deepFreeze({
    ok: false,
    status: SEGMENT_STORAGE_STATUSES.REJECTED,
    code: result && result.code ? result.code : CODES.TRANSACTION_FAILED,
    reason: result && result.code ? result.code : CODES.TRANSACTION_FAILED,
    message: result && result.message ? result.message : 'transaction failed',
    details: result && result.details ? result.details : {},
    committed: false,
    durable: false,
    ...extras,
  });
}

async function runSegmentTransaction(repository, options) {
  if (!repository || typeof repository.runTransaction !== 'function') {
    return { ok: false, result: { status: 'REJECTED', code: CODES.INVALID_INPUT, message: 'repository.runTransaction is required' } };
  }
  try {
    const result = await repository.runTransaction(options);
    if (!result || typeof result !== 'object') {
      return { ok: false, result: { status: 'REJECTED', code: CODES.TRANSACTION_FAILED, message: 'empty transaction result' } };
    }
    if (result.committed === true) return { ok: true, result };
    return { ok: false, result };
  } catch (error) {
    return {
      ok: false,
      result: {
        status: 'REJECTED',
        code: error && typeof error.code === 'string' ? error.code : CODES.TRANSACTION_FAILED,
        message: error && error.message ? error.message : 'transaction threw',
        details: error && error.details ? error.details : {},
      },
    };
  }
}

function persistenceError(code, message, details = {}) {
  return new PersistenceError(code, message || code, details);
}

function manifestIdentityMatches(existing, candidate) {
  if (!isPlainObject(existing) || !isPlainObject(candidate)) return false;
  const fields = [
    'segmentId', 'sessionId', 'domain', 'kind', 'digest', 'eventCount', 'chunkCount',
    'totalBytes', 'sourceCompleteness', 'sourceCompletenessReason', 'analysisCadenceTicks',
    'alignmentTick', 'continuity', 'chunkDescriptors', 'segment',
  ];
  for (const field of fields) {
    if (!canonicalEqual(existing[field], candidate[field])) return false;
  }
  return true;
}

function manifestBriefMatches(manifest, candidate) {
  if (!isPlainObject(manifest) || !isPlainObject(candidate)) return false;
  const fields = [
    'segmentId', 'sessionId', 'domain', 'kind', 'digest', 'eventCount', 'chunkCount',
    'sourceCompleteness', 'sourceCompletenessReason', 'analysisCadenceTicks', 'alignmentTick',
    'continuity', 'chunkDescriptors',
  ];
  for (const field of fields) {
    if (!canonicalEqual(manifest[field], candidate[field])) return false;
  }
  return true;
}

function chunkRowMatches(existing, candidate) {
  return canonicalEqual(existing, candidate);
}

function finalizeManifestRow(manifest, digest, sealKey, eventCount, chunkCount) {
  return {
    ...manifest,
    status: SEGMENT_ROW_STATUSES.SEALED,
    sealed: true,
    sealedDigest: digest,
    sealDigest: digest,
    sealRecordId: sealKey,
    sealConfirmed: true,
    sealedEventCount: eventCount,
    sealedChunkCount: chunkCount,
  };
}

function buildSealRow(manifest, digest) {
  return {
    recordId: sealRecordId(manifest.segmentId),
    kind: SEGMENT_RECORD_KINDS.SEAL,
    domain: manifest.domain,
    sessionId: manifest.sessionId,
    status: SEGMENT_ROW_STATUSES.SEALED,
    segmentId: manifest.segmentId,
    sealed: true,
    digest,
    eventCount: manifest.eventCount,
    chunkCount: manifest.chunkCount,
    sourceCompleteness: manifest.sourceCompleteness,
    sourceCompletenessReason: manifest.sourceCompletenessReason ?? null,
    continuity: manifest.continuity ?? { previousSegmentId: null, nextSegmentId: null, rolloverIndex: 0 },
    manifestRecordId: manifest.recordId,
  };
}

/* -------------------------------------------------------------------------- */
/* Three-step segment write                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Step 1: write the unsealed manifest declaring chunk count and ordered-event
 * digest. Idempotent for the same content; differing or sealed duplicates are
 * never overwritten.
 */
export async function writeSegmentManifest(repository, input, options = {}) {
  const resolved = resolvePreparedForWrite(input, options);
  if (!resolved.ok) return resolved;
  const prepared = resolved.prepared;
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readwrite',
    execute: async (tx) => {
      const existing = await tx.get('segments', prepared.manifestRecordId);
      if (existing !== undefined) {
        if (!isPlainObject(existing) || existing.kind !== SEGMENT_RECORD_KINDS.MANIFEST) {
          throw persistenceError(CODES.IMMUTABLE_RECORD, 'manifest record id is occupied by another record');
        }
        if (!manifestIdentityMatches(existing, prepared.manifestRow)) {
          throw persistenceError(CODES.IMMUTABLE_RECORD, 'manifest already exists with different content');
        }
        return {
          written: false,
          alreadySealed: existing.sealed === true && existing.status === SEGMENT_ROW_STATUSES.SEALED,
        };
      }
      await tx.put('segments', prepared.manifestRow);
      return { written: true, alreadySealed: false };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { segmentId: prepared.segmentId });
  return accept({
    status: run.result.value.alreadySealed ? SEGMENT_STORAGE_STATUSES.SEALED : SEGMENT_STORAGE_STATUSES.UNSEALED,
    segmentId: prepared.segmentId,
    sessionId: prepared.sessionId,
    recordId: prepared.manifestRecordId,
    written: run.result.value.written,
    deduplicated: !run.result.value.written,
    alreadySealed: run.result.value.alreadySealed,
    sealed: run.result.value.alreadySealed,
    digest: prepared.digest,
    chunkCount: prepared.chunkCount,
    eventCount: prepared.eventCount,
    transactionStatus: run.result.status,
  });
}

/**
 * Step 2: write one ordered event chunk. Requires the manifest; chunks are
 * immutable and sealed manifests accept no further writes.
 */
export async function writeSegmentChunk(repository, input, sequence, options = {}) {
  const resolved = resolvePreparedForWrite(input, options);
  if (!resolved.ok) return resolved;
  const prepared = resolved.prepared;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= prepared.chunkRows.length) {
    return reject(CODES.INVALID_INPUT, `chunk sequence ${String(sequence)} is out of range`, {
      segmentId: prepared.segmentId,
    });
  }
  const chunkRow = prepared.chunkRows[sequence];
  const chunkKey = chunkRow.recordId;
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readwrite',
    execute: async (tx) => {
      const manifest = await tx.get('segments', prepared.manifestRecordId);
      if (manifest === undefined) {
        throw persistenceError(CODES.MISSING_MANIFEST, 'manifest must be written before chunks', {
          segmentId: prepared.segmentId,
        });
      }
      if (!isPlainObject(manifest) || manifest.kind !== SEGMENT_RECORD_KINDS.MANIFEST) {
        throw persistenceError(CODES.MANIFEST_INVALID, 'manifest record is invalid');
      }
      if (!manifestBriefMatches(manifest, prepared.manifestRow)) {
        throw persistenceError(CODES.MANIFEST_MISMATCH, 'chunk does not belong to the stored manifest');
      }
      const existing = await tx.get('segments', chunkKey);
      if (existing !== undefined) {
        if (!isPlainObject(existing) || existing.kind !== SEGMENT_RECORD_KINDS.CHUNK
          || !chunkRowMatches(existing, chunkRow)) {
          throw persistenceError(CODES.IMMUTABLE_RECORD, 'chunk already exists with different content');
        }
        return { written: false, sealed: manifest.sealed === true };
      }
      if (manifest.sealed === true || manifest.status === SEGMENT_ROW_STATUSES.SEALED) {
        throw persistenceError(CODES.IMMUTABLE_RECORD, 'sealed segment refuses new chunks', {
          segmentId: prepared.segmentId,
          sequence,
        });
      }
      await tx.put('segments', chunkRow);
      return { written: true, sealed: false };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { segmentId: prepared.segmentId, sequence });
  return accept({
    status: SEGMENT_STORAGE_STATUSES.CHUNK,
    segmentId: prepared.segmentId,
    sequence,
    recordId: chunkKey,
    written: run.result.value.written,
    deduplicated: !run.result.value.written,
    sealed: run.result.value.sealed,
    eventCount: chunkRow.eventCount,
    byteLength: chunkRow.byteLength,
    transactionStatus: run.result.status,
  });
}

/* -------------------------------------------------------------------------- */
/* Stored-row verification shared by seal and read                            */
/* -------------------------------------------------------------------------- */

function evaluateStoredRows(manifest, seal, chunkRows) {
  const reasons = [];
  const missingSequences = [];
  const orderIssues = [];
  let digest = null;
  let events = [];
  let eventCount = null;
  let chunkCount = null;
  let manifestValid = isPlainObject(manifest) && manifest.kind === SEGMENT_RECORD_KINDS.MANIFEST;
  let sourceIncomplete = false;
  let digestMismatch = false;

  if (!manifestValid) {
    reasons.push(CODES.SOURCE_INCOMPLETE);
    return {
      reasons: orderIncompleteReasons(reasons),
      missingSequences: Object.freeze([]),
      orderIssues: Object.freeze(['manifest']),
      digest: null,
      events: null,
      eventCount: null,
      chunkCount: null,
      sourceIncomplete: true,
      digestMismatch: false,
    };
  }

  if (manifest.sealed !== true || manifest.status !== SEGMENT_ROW_STATUSES.SEALED
    || !isPlainObject(seal) || seal.kind !== SEGMENT_RECORD_KINDS.SEAL || seal.sealed !== true) {
    reasons.push(CODES.UNSEALED_WRITE);
  }

  const count = manifest.chunkCount;
  if (Number.isSafeInteger(count) && count >= 0 && count <= LIMITS.maxChunksPerSegment) {
    chunkCount = count;
  } else {
    orderIssues.push('manifest.chunkCount');
    chunkCount = 0;
  }
  if (!Number.isSafeInteger(manifest.eventCount) || manifest.eventCount < 0) {
    orderIssues.push('manifest.eventCount');
  }
  if (typeof manifest.digest !== 'string' || !HEX16.test(manifest.digest)) {
    digestMismatch = true;
  }

  const rows = [];
  for (let sequence = 0; sequence < chunkCount; sequence += 1) {
    const row = Array.isArray(chunkRows) ? chunkRows[sequence] : undefined;
    if (!isPlainObject(row)) {
      missingSequences.push(sequence);
      continue;
    }
    rows.push(row);
    if (row.kind !== SEGMENT_RECORD_KINDS.CHUNK) orderIssues.push(`chunk.${sequence}.kind`);
    if (row.segmentId !== manifest.segmentId) orderIssues.push(`chunk.${sequence}.segmentId`);
    if (row.sessionId !== manifest.sessionId) orderIssues.push(`chunk.${sequence}.sessionId`);
    if (row.sequence !== sequence) orderIssues.push(`chunk.${sequence}.sequence`);
    if (row.chunkCount !== count) orderIssues.push(`chunk.${sequence}.chunkCount`);
    if (!Array.isArray(row.events) || row.events.length === 0) {
      orderIssues.push(`chunk.${sequence}.events`);
      continue;
    }
    if (row.eventCount !== row.events.length) orderIssues.push(`chunk.${sequence}.eventCount`);
    const first = row.events[0];
    const last = row.events[row.events.length - 1];
    if (!isPlainObject(first) || !isPlainObject(last)) {
      orderIssues.push(`chunk.${sequence}.events`);
      continue;
    }
    if (row.firstEventSeq !== first.eventSeq || row.lastEventSeq !== last.eventSeq
      || row.firstTick !== first.tick || row.lastTick !== last.tick) {
      orderIssues.push(`chunk.${sequence}.boundary`);
    }
    const continuity = row.continuity;
    if (isPlainObject(continuity)) {
      if (continuity.previousChunkSequence !== (sequence > 0 ? sequence - 1 : null)
        || continuity.nextChunkSequence !== (sequence < count - 1 ? sequence + 1 : null)
        || continuity.continuedFromPrevious !== (sequence > 0)
        || continuity.continuesToNext !== (sequence < count - 1)) {
        orderIssues.push(`chunk.${sequence}.continuity`);
      }
    } else {
      orderIssues.push(`chunk.${sequence}.continuity`);
    }
    const measured = chunkEventBytes(row.events);
    if (!measured.ok) {
      orderIssues.push(`chunk.${sequence}.json`);
      continue;
    }
    if (row.byteLength !== measured.bytes) digestMismatch = true;
    if (typeof row.digest !== 'string' || row.digest !== fnv1a64Hex(measured.canonical)) {
      digestMismatch = true;
    }
    const descriptor = Array.isArray(manifest.chunkDescriptors)
      ? manifest.chunkDescriptors.find((entry) => isPlainObject(entry) && entry.sequence === sequence)
      : null;
    if (descriptor && (descriptor.digest !== row.digest
      || descriptor.eventCount !== row.eventCount
      || descriptor.byteLength !== row.byteLength)) {
      digestMismatch = true;
    }
  }

  // Flatten ordered events and verify global sequence/tick/continuity. When a
  // chunk is missing the gap is reported as MISSING_CHUNKS rather than being
  // misclassified as an event-order or digest corruption.
  if (missingSequences.length === 0) {
    let expectedEventSeq = 0;
    let lastTick = null;
    let lastSampleTick = null;
    const flattened = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!Array.isArray(row.events)) continue;
      for (const event of row.events) {
        if (!isPlainObject(event) || event.eventSeq !== expectedEventSeq) {
          orderIssues.push(`event.${expectedEventSeq}.eventSeq`);
        }
        const tick = event && event.tick;
        if (!isNonNegativeSafeInteger(tick)) {
          orderIssues.push(`event.${expectedEventSeq}.tick`);
        } else {
          if (lastTick !== null && tick < lastTick) orderIssues.push(`event.${expectedEventSeq}.tickOrder`);
          if (event.kind === SEGMENT_EVENT_KINDS.SAMPLE) {
            if (lastSampleTick !== null && tick <= lastSampleTick) {
              orderIssues.push(`event.${expectedEventSeq}.sampleTickOrder`);
            }
            lastSampleTick = tick;
          }
          lastTick = tick;
        }
        flattened.push(event);
        expectedEventSeq += 1;
      }
    }
    const canonical = canonicalJsonSafe(flattened);
    if (!canonical.ok) {
      digestMismatch = true;
    } else {
      digest = fnv1a64Hex(canonical.text);
      if (digest !== manifest.digest) digestMismatch = true;
      if (isPlainObject(seal) && seal.kind === SEGMENT_RECORD_KINDS.SEAL && seal.digest !== digest) {
        digestMismatch = true;
      }
      if (isPlainObject(seal) && seal.digest !== manifest.digest) digestMismatch = true;
    }
    events = flattened;
    eventCount = flattened.length;
    if (eventCount !== manifest.eventCount) digestMismatch = true;
  }

  if (missingSequences.length > 0) {
    reasons.push(CODES.MISSING_CHUNKS);
  }
  if (orderIssues.length > 0) {
    reasons.push(CODES.ORDER_VIOLATION);
  }
  if (digestMismatch) reasons.push(CODES.DIGEST_MISMATCH);

  if (manifest.sourceCompleteness !== SEGMENT_COMPLETENESS.COMPLETE) sourceIncomplete = true;
  if (!isPlainObject(manifest.segment)) {
    sourceIncomplete = true;
  } else {
    if (manifest.segment.segmentId !== manifest.segmentId || manifest.segment.state === 'INCOMPLETE') {
      sourceIncomplete = true;
    }
    if (manifest.segment.state !== 'CLOSED' && manifest.segment.state !== 'INCOMPLETE') {
      orderIssues.push('segment.state');
    }
  }
  if (sourceIncomplete) reasons.push(CODES.SOURCE_INCOMPLETE);

  const orderedReasons = orderIncompleteReasons(reasons);
  return {
    reasons: orderedReasons,
    missingSequences: Object.freeze(missingSequences),
    orderIssues: Object.freeze(orderIssues),
    digest,
    events: orderedReasons.length === 0 ? Object.freeze(events) : null,
    eventCount,
    chunkCount,
    sourceIncomplete,
    digestMismatch,
  };
}

/**
 * Step 3: confirm the stored chunk structure and digest, write the seal row
 * and finish the manifest atomically. Refuses missing/out-of-order chunks or
 * digest mismatch without writing; an already sealed segment is idempotent.
 */
export async function sealStoredSegment(repository, segmentId, options = {}) {
  if (!isBoundedId(segmentId)) return reject(CODES.INVALID_INPUT, 'segmentId is invalid');
  if (options !== undefined && options !== null && !isPlainObject(options)) {
    return reject(CODES.INVALID_INPUT, 'options must be a plain object');
  }
  const opts = options || {};
  for (const key of Object.keys(opts)) {
    if (key !== 'digest' && key !== 'expectedDigest') {
      return reject(CODES.UNKNOWN_FIELD, `unknown option "${key}"`);
    }
  }
  const expectedDigestRaw = opts.digest !== undefined ? opts.digest : opts.expectedDigest;
  const expectedDigest = expectedDigestRaw === undefined || expectedDigestRaw === null ? null : expectedDigestRaw;
  if (expectedDigest !== null && (typeof expectedDigest !== 'string' || !HEX16.test(expectedDigest))) {
    return reject(CODES.INVALID_FIELD, 'expected digest must be 16 lowercase hex characters');
  }
  const manifestKey = manifestRecordId(segmentId);
  const sealKey = sealRecordId(segmentId);

  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readwrite',
    execute: async (tx) => {
      const manifest = await tx.get('segments', manifestKey);
      if (manifest === undefined) {
        throw persistenceError(CODES.SEGMENT_NOT_FOUND, 'segment manifest not found', { segmentId });
      }
      if (!isPlainObject(manifest) || manifest.kind !== SEGMENT_RECORD_KINDS.MANIFEST
        || manifest.segmentId !== segmentId) {
        throw persistenceError(CODES.MANIFEST_INVALID, 'segment manifest is invalid', { segmentId });
      }
      const existingSeal = await tx.get('segments', sealKey);
      if (manifest.sealed === true) {
        if (!isPlainObject(existingSeal) || existingSeal.kind !== SEGMENT_RECORD_KINDS.SEAL
          || existingSeal.sealed !== true || existingSeal.digest !== manifest.digest) {
          throw persistenceError(CODES.SEAL_MISMATCH, 'sealed manifest has a missing or mismatched seal', {
            segmentId,
          });
        }
        if (expectedDigest !== null && expectedDigest !== manifest.digest) {
          throw persistenceError(CODES.DIGEST_MISMATCH, 'expected digest differs from sealed digest', {
            segmentId,
            expectedDigest,
            actualDigest: manifest.digest,
          });
        }
        return {
          alreadySealed: true,
          digest: manifest.digest,
          eventCount: manifest.eventCount,
          chunkCount: manifest.chunkCount,
        };
      }
      if (existingSeal !== undefined) {
        throw persistenceError(CODES.SEAL_MISMATCH, 'unsealed manifest has an existing seal row', { segmentId });
      }
      const count = manifest.chunkCount;
      if (!Number.isSafeInteger(count) || count < 0 || count > LIMITS.maxChunksPerSegment) {
        throw persistenceError(CODES.MANIFEST_INVALID, 'manifest chunkCount is invalid', { segmentId });
      }
      const chunkRows = [];
      for (let sequence = 0; sequence < count; sequence += 1) {
        chunkRows.push(await tx.get('segments', chunkRecordId(segmentId, sequence)));
      }
      const evaluated = evaluateStoredRows(
        { ...manifest, sealed: true, status: SEGMENT_ROW_STATUSES.SEALED },
        { kind: SEGMENT_RECORD_KINDS.SEAL, sealed: true, digest: manifest.digest },
        chunkRows,
      );
      const structural = evaluated.reasons.filter((reason) => reason !== CODES.SOURCE_INCOMPLETE);
      if (structural.length > 0) {
        throw persistenceError(structural[0], 'segment cannot be sealed', {
          segmentId,
          reasons: structural,
          missingSequences: evaluated.missingSequences,
        });
      }
      if (expectedDigest !== null && evaluated.digest !== expectedDigest) {
        throw persistenceError(CODES.DIGEST_MISMATCH, 'expected digest differs from stored events', {
          segmentId,
          expectedDigest,
          actualDigest: evaluated.digest,
        });
      }
      if (evaluated.digest !== manifest.digest) {
        throw persistenceError(CODES.DIGEST_MISMATCH, 'stored events digest differs from manifest', {
          segmentId,
          expectedDigest: manifest.digest,
          actualDigest: evaluated.digest,
        });
      }
      const sealRow = buildSealRow(manifest, evaluated.digest);
      const nextManifest = finalizeManifestRow(
        manifest,
        evaluated.digest,
        sealKey,
        manifest.eventCount,
        manifest.chunkCount,
      );
      const sealValidation = validateRecord('segments', sealRow);
      if (!sealValidation.ok) {
        throw persistenceError(sealValidation.code, sealValidation.message, sealValidation.details);
      }
      const manifestValidation = validateRecord('segments', nextManifest);
      if (!manifestValidation.ok) {
        throw persistenceError(manifestValidation.code, manifestValidation.message, manifestValidation.details);
      }
      await tx.put('segments', sealRow);
      await tx.put('segments', nextManifest);
      return {
        alreadySealed: false,
        digest: evaluated.digest,
        eventCount: manifest.eventCount,
        chunkCount: manifest.chunkCount,
      };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { segmentId });
  const value = run.result.value;
  return accept({
    status: SEGMENT_STORAGE_STATUSES.SEALED,
    segmentId,
    sealed: true,
    digest: value.digest,
    eventCount: value.eventCount,
    chunkCount: value.chunkCount,
    deduplicated: value.alreadySealed,
    alreadySealed: value.alreadySealed,
    written: !value.alreadySealed,
    sealRecordId: sealKey,
    transactionStatus: run.result.status,
  });
}

/** Convenience three-step write: manifest, every chunk in order, then seal. */
export async function writeStoredSegment(repository, input, options = {}) {
  const resolved = resolvePreparedForWrite(input, options);
  if (!resolved.ok) return resolved;
  const prepared = resolved.prepared;
  const manifestResult = await writeSegmentManifest(repository, prepared);
  if (!manifestResult.ok) return manifestResult;
  if (!manifestResult.alreadySealed) {
    for (let sequence = 0; sequence < prepared.chunkRows.length; sequence += 1) {
      const chunkResult = await writeSegmentChunk(repository, prepared, sequence);
      if (!chunkResult.ok) return chunkResult;
    }
    const sealResult = await sealStoredSegment(repository, prepared.segmentId, {
      digest: prepared.digest,
    });
    if (!sealResult.ok) return sealResult;
    return deepFreeze({
      ...sealResult,
      manifestWritten: manifestResult.written,
      chunksWritten: prepared.chunkRows.length,
      existingManifestDeduplicated: manifestResult.deduplicated,
    });
  }
  return accept({
    status: SEGMENT_STORAGE_STATUSES.SEALED,
    segmentId: prepared.segmentId,
    sealed: true,
    digest: manifestResult.digest,
    eventCount: prepared.eventCount,
    chunkCount: prepared.chunkCount,
    deduplicated: true,
    alreadySealed: true,
    alreadyStored: true,
    written: false,
    manifestWritten: false,
    chunksWritten: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Reading and verification                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Reconstruct a stored segment from its manifest, chunks and seal. Returns
 * `COMPLETE` only when the seal, chunk sequence/continuity, ordered events,
 * digest and source completeness all verify; otherwise `INCOMPLETE` with all
 * applicable closed reasons and `events: null` (never fabricated events).
 */
export async function readStoredSegment(repository, segmentId) {
  if (!isBoundedId(segmentId)) return reject(CODES.INVALID_INPUT, 'segmentId is invalid');
  const manifestKey = manifestRecordId(segmentId);
  const sealKey = sealRecordId(segmentId);
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readonly',
    execute: async (tx) => {
      const manifest = await tx.get('segments', manifestKey);
      if (manifest === undefined) return { found: false };
      const seal = await tx.get('segments', sealKey);
      const count = isPlainObject(manifest)
        && Number.isSafeInteger(manifest.chunkCount)
        && manifest.chunkCount >= 0
        && manifest.chunkCount <= LIMITS.maxChunksPerSegment
        ? manifest.chunkCount
        : 0;
      const chunkRows = [];
      for (let sequence = 0; sequence < count; sequence += 1) {
        chunkRows.push(await tx.get('segments', chunkRecordId(segmentId, sequence)));
      }
      return { found: true, manifest, seal: seal === undefined ? null : seal, chunkRows };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { segmentId });
  const raw = run.result.value;
  if (!raw.found) {
    return deepFreeze({
      ok: false,
      status: SEGMENT_STORAGE_STATUSES.NOT_FOUND,
      code: CODES.SEGMENT_NOT_FOUND,
      reasons: Object.freeze([CODES.SEGMENT_NOT_FOUND]),
      segmentId,
      sessionId: null,
      manifest: null,
      seal: null,
      chunks: null,
      events: null,
      verified: false,
    });
  }
  const evaluated = evaluateStoredRows(raw.manifest, raw.seal, raw.chunkRows);
  const sessionId = isPlainObject(raw.manifest) && typeof raw.manifest.sessionId === 'string'
    ? raw.manifest.sessionId
    : null;
  if (evaluated.reasons.length > 0) {
    return deepFreeze({
      ok: false,
      status: SEGMENT_STORAGE_STATUSES.INCOMPLETE,
      code: evaluated.reasons[0],
      reasons: evaluated.reasons,
      segmentId,
      sessionId,
      manifest: raw.manifest === undefined ? null : raw.manifest,
      seal: raw.seal,
      chunks: null,
      events: null,
      missingSequences: evaluated.missingSequences,
      orderIssues: evaluated.orderIssues,
      expectedDigest: isPlainObject(raw.manifest) ? raw.manifest.digest ?? null : null,
      actualDigest: evaluated.digest,
      verified: false,
    });
  }
  const chunks = raw.chunkRows.map((row, sequence) => deepFreeze({
    ...row,
    sequence,
  }));
  const manifest = deepFreeze({ ...raw.manifest });
  const seal = raw.seal ? deepFreeze({ ...raw.seal }) : null;
  return deepFreeze({
    ok: true,
    status: SEGMENT_STORAGE_STATUSES.COMPLETE,
    code: null,
    reasons: Object.freeze([]),
    segmentId,
    sessionId,
    segment: manifest.segment,
    sourceCompleteness: manifest.sourceCompleteness,
    sourceCompletenessReason: manifest.sourceCompletenessReason ?? null,
    digest: manifest.digest,
    verified: true,
    eventCount: manifest.eventCount,
    chunkCount: manifest.chunkCount,
    totalBytes: manifest.totalBytes,
    manifest,
    seal,
    chunks,
    events: evaluated.events,
  });
}

/** Verify a stored segment's seal/digest; returns a compact frozen result. */
export async function verifyStoredSegment(repository, segmentId) {
  const read = await readStoredSegment(repository, segmentId);
  return deepFreeze({
    ok: read.ok === true,
    status: read.status,
    verified: read.verified === true,
    code: read.code ?? null,
    reasons: read.reasons ?? Object.freeze([]),
    segmentId: typeof segmentId === 'string' ? segmentId : null,
    digest: read.ok ? read.digest : null,
    expectedDigest: read.ok
      ? read.digest
      : (read.expectedDigest ?? (read.manifest && typeof read.manifest === 'object' ? read.manifest.digest ?? null : null)),
    actualDigest: read.ok ? read.digest : (read.actualDigest ?? null),
    eventCount: read.ok ? read.eventCount : null,
    chunkCount: read.ok ? read.chunkCount : null,
  });
}

/** Pure digest verification helper over an ordered event list. */
export function verifySegmentDigest(events, expectedDigest) {
  if (!Array.isArray(events)) return freezeVerification(false, CODES.INVALID_INPUT, null, null);
  if (typeof expectedDigest !== 'string' || !HEX16.test(expectedDigest)) {
    return freezeVerification(false, CODES.INVALID_FIELD, expectedDigest ?? null, null);
  }
  const canonical = canonicalJsonSafe(events);
  if (!canonical.ok) return freezeVerification(false, CODES.INVALID_FIELD, expectedDigest, null);
  const actual = fnv1a64Hex(canonical.text);
  if (actual !== expectedDigest) return freezeVerification(false, CODES.DIGEST_MISMATCH, expectedDigest, actual);
  return freezeVerification(true, null, expectedDigest, actual);
}

function freezeVerification(ok, code, expectedDigest, actualDigest) {
  return deepFreeze({
    ok,
    verified: ok,
    code,
    expectedDigest: expectedDigest ?? null,
    actualDigest: actualDigest ?? null,
  });
}

/* -------------------------------------------------------------------------- */
/* Deletion and eviction of stored telemetry segments                         */
/* -------------------------------------------------------------------------- */

function telemetryDeleteKeys(manifest) {
  const segmentId = manifest.segmentId;
  const keys = [manifestRecordId(segmentId), sealRecordId(segmentId)];
  const count = Number.isSafeInteger(manifest.chunkCount)
    && manifest.chunkCount >= 0
    && manifest.chunkCount <= LIMITS.maxChunksPerSegment
    ? manifest.chunkCount
    : 0;
  for (let sequence = 0; sequence < count; sequence += 1) {
    keys.push(chunkRecordId(segmentId, sequence));
  }
  return keys;
}

/**
 * Delete one stored telemetry segment (manifest, chunks, seal) from the
 * `segments` store only. Protected records (aggregate evidence or explicitly
 * protected manifests) refuse eviction; profiles/progress rows are never in
 * the transaction.
 */
export async function deleteStoredSegment(repository, segmentId) {
  if (!isBoundedId(segmentId)) return reject(CODES.INVALID_INPUT, 'segmentId is invalid');
  const manifestKey = manifestRecordId(segmentId);
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readwrite',
    execute: async (tx) => {
      const manifest = await tx.get('segments', manifestKey);
      if (manifest === undefined) {
        throw persistenceError(CODES.SEGMENT_NOT_FOUND, 'segment not found', { segmentId });
      }
      if (!isPlainObject(manifest) || manifest.kind !== SEGMENT_RECORD_KINDS.MANIFEST) {
        throw persistenceError(CODES.PROTECTED_EVICTION, 'record is not a deletable segment manifest', { segmentId });
      }
      if (manifest.protected === true) {
        throw persistenceError(CODES.PROTECTED_EVICTION, 'protected segment cannot be deleted', { segmentId });
      }
      const keys = telemetryDeleteKeys(manifest);
      let deleted = 0;
      for (const key of keys) {
        const row = await tx.get('segments', key);
        if (row === undefined) continue;
        if (isPlainObject(row) && (row.protected === true
          || PROTECTED_SEGMENT_KINDS.includes(row.kind)
          || ![SEGMENT_RECORD_KINDS.MANIFEST, SEGMENT_RECORD_KINDS.CHUNK, SEGMENT_RECORD_KINDS.SEAL].includes(row.kind))) {
          throw persistenceError(CODES.PROTECTED_EVICTION, 'refusing to delete a protected or non-segment row', {
            segmentId,
            recordId: key,
          });
        }
        await tx.delete('segments', key);
        deleted += 1;
      }
      return { deleted, chunkCount: keys.length - 2 };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { segmentId });
  return accept({
    status: SEGMENT_STORAGE_STATUSES.COMPLETE,
    segmentId,
    deletedRecords: run.result.value.deleted,
    touchedStores: Object.freeze(['segments']),
  });
}

function normalizeEvictRequest(request) {
  if (request === undefined || request === null) {
    return { ok: false, code: CODES.REQUEST_INVALID, message: 'eviction request requires maxSegmentsToKeep or maxEvictions' };
  }
  if (!isPlainObject(request)) return { ok: false, code: CODES.REQUEST_INVALID, message: 'request must be a plain object' };
  const allowed = ['domain', 'maxSegmentsToKeep', 'maxEvictions', 'keepSegmentIds', 'dryRun'];
  for (const key of Object.keys(request)) {
    if (!allowed.includes(key)) return { ok: false, code: CODES.UNKNOWN_FIELD, message: `unknown field "${key}"` };
  }
  const domain = request.domain === undefined ? SEGMENT_DOMAINS.INTERVENTION_TELEMETRY : request.domain;
  if (!DOMAIN_VALUES.includes(domain)) {
    return { ok: false, code: CODES.REQUEST_INVALID, message: 'domain is not a closed domain' };
  }
  const hasKeep = request.maxSegmentsToKeep !== undefined;
  const hasMaxEvictions = request.maxEvictions !== undefined;
  if (!hasKeep && !hasMaxEvictions) {
    return { ok: false, code: CODES.REQUEST_INVALID, message: 'request requires maxSegmentsToKeep or maxEvictions' };
  }
  let maxSegmentsToKeep = null;
  if (hasKeep) {
    if (!isNonNegativeSafeInteger(request.maxSegmentsToKeep)) {
      return { ok: false, code: CODES.REQUEST_INVALID, message: 'maxSegmentsToKeep must be a non-negative integer' };
    }
    maxSegmentsToKeep = request.maxSegmentsToKeep;
  }
  let maxEvictions = null;
  if (hasMaxEvictions) {
    if (!Number.isSafeInteger(request.maxEvictions) || request.maxEvictions < 1) {
      return { ok: false, code: CODES.REQUEST_INVALID, message: 'maxEvictions must be a positive integer' };
    }
    maxEvictions = request.maxEvictions;
  }
  const keepSegmentIds = new Set();
  if (request.keepSegmentIds !== undefined) {
    if (!Array.isArray(request.keepSegmentIds)) {
      return { ok: false, code: CODES.REQUEST_INVALID, message: 'keepSegmentIds must be an array' };
    }
    for (const id of request.keepSegmentIds) {
      if (!isBoundedId(id)) return { ok: false, code: CODES.REQUEST_INVALID, message: 'keepSegmentIds contains an invalid id' };
      keepSegmentIds.add(id);
    }
  }
  const dryRun = request.dryRun === undefined ? false : request.dryRun;
  if (typeof dryRun !== 'boolean') {
    return { ok: false, code: CODES.REQUEST_INVALID, message: 'dryRun must be boolean' };
  }
  return { ok: true, domain, maxSegmentsToKeep, maxEvictions, keepSegmentIds, dryRun };
}

function compareManifestAge(a, b) {
  const aClose = a.closeTick ?? 0;
  const bClose = b.closeTick ?? 0;
  if (aClose !== bClose) return aClose - bClose;
  const aOpen = a.openTick ?? 0;
  const bOpen = b.openTick ?? 0;
  if (aOpen !== bOpen) return aOpen - bOpen;
  return compareCodeUnits(a.segmentId, b.segmentId);
}

/**
 * Deterministic eviction of stored telemetry segments for one domain. Only
 * unprotected segment manifests/chunks/seals are candidates; protected
 * segments, aggregate evidence rows, profiles and progress are never deleted.
 * The transaction only touches the `segments` store.
 */
export async function evictStoredSegments(repository, request) {
  const normalized = normalizeEvictRequest(request);
  if (!normalized.ok) return reject(normalized.code, normalized.message);
  const { domain, maxSegmentsToKeep, maxEvictions, keepSegmentIds, dryRun } = normalized;

  const scan = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readonly',
    execute: async (tx) => {
      const sealedRows = await tx.getAll('segments', { index: 'byStatus', key: SEGMENT_ROW_STATUSES.SEALED });
      const unsealedRows = await tx.getAll('segments', { index: 'byStatus', key: SEGMENT_ROW_STATUSES.UNSEALED });
      const manifests = [...sealedRows, ...unsealedRows]
        .filter((row) => isPlainObject(row)
          && row.kind === SEGMENT_RECORD_KINDS.MANIFEST
          && row.domain === domain);
      const byId = new Map();
      for (const manifest of manifests) {
        if (!isBoundedId(manifest.segmentId)) continue;
        if (!byId.has(manifest.segmentId)) byId.set(manifest.segmentId, manifest);
      }
      return [...byId.values()].map((manifest) => ({
        segmentId: manifest.segmentId,
        sessionId: manifest.sessionId,
        openTick: isPlainObject(manifest.segment) ? manifest.segment.openTick : null,
        closeTick: isPlainObject(manifest.segment) ? manifest.segment.closeTick : null,
        protected: manifest.protected === true,
        chunkCount: Number.isSafeInteger(manifest.chunkCount) ? manifest.chunkCount : 0,
        sealed: manifest.sealed === true,
      }));
    },
  });
  if (!scan.ok) return mapRepoFailure(scan.result, { domain });

  const inventory = scan.result.value.slice().sort(compareManifestAge);
  const protectedSegmentIds = inventory.filter((entry) => entry.protected).map((entry) => entry.segmentId);
  let totalCount = inventory.length;
  const victims = [];
  for (const entry of inventory) {
    if (entry.protected) continue;
    if (keepSegmentIds.has(entry.segmentId)) continue;
    if (maxSegmentsToKeep !== null && totalCount <= maxSegmentsToKeep) break;
    if (maxEvictions !== null && victims.length >= maxEvictions) break;
    victims.push(entry);
    totalCount -= 1;
  }
  const victimIds = victims.map((entry) => entry.segmentId);
  const evictedRecordCount = victims.reduce(
    (sum, entry) => sum + 1 + entry.chunkCount + (entry.sealed ? 1 : 0),
    0,
  );
  if (dryRun) {
    return accept({
      status: SEGMENT_STORAGE_STATUSES.COMPLETE,
      domain,
      dryRun: true,
      evictedSegmentIds: Object.freeze(victimIds),
      evictedRecords: evictedRecordCount,
      retainedSegmentIds: Object.freeze(inventory.filter((e) => !victimIds.includes(e.segmentId)).map((e) => e.segmentId)),
      protectedSegmentIds: Object.freeze(protectedSegmentIds),
      touchedStores: Object.freeze(['segments']),
      nothingToEvict: victimIds.length === 0,
    });
  }
  if (victims.length > 0) {
    const removal = await runSegmentTransaction(repository, {
      stores: ['segments'],
      mode: 'readwrite',
      execute: async (tx) => {
        let deleted = 0;
        for (const victim of victims) {
          const keys = [
            manifestRecordId(victim.segmentId),
            sealRecordId(victim.segmentId),
          ];
          for (let sequence = 0; sequence < victim.chunkCount; sequence += 1) {
            keys.push(chunkRecordId(victim.segmentId, sequence));
          }
          for (const key of keys) {
            const row = await tx.get('segments', key);
            if (row === undefined) continue;
            if (isPlainObject(row) && (row.protected === true || PROTECTED_SEGMENT_KINDS.includes(row.kind))) {
              throw persistenceError(CODES.PROTECTED_EVICTION, 'refusing to evict protected record', {
                recordId: key,
              });
            }
            await tx.delete('segments', key);
            deleted += 1;
          }
        }
        return deleted;
      },
    });
    if (!removal.ok) return mapRepoFailure(removal.result, { domain });
  }
  return accept({
    status: SEGMENT_STORAGE_STATUSES.COMPLETE,
    code: victimIds.length === 0 ? CODES.NOTHING_TO_EVICT : null,
    domain,
    dryRun: false,
    evictedSegmentIds: Object.freeze(victimIds),
    evictedRecords: evictedRecordCount,
    retainedSegmentIds: Object.freeze(inventory.filter((e) => !victimIds.includes(e.segmentId)).map((e) => e.segmentId)),
    protectedSegmentIds: Object.freeze(protectedSegmentIds),
    touchedStores: Object.freeze(['segments']),
    nothingToEvict: victimIds.length === 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Segment compactor (compaction consumes recorder segments incrementally)    */
/* -------------------------------------------------------------------------- */

/**
 * Wrap a PBI 291 tick recorder as a bounded-row compaction source port.
 * `readRows` resolves the segment's retained row range with a logarithmic
 * `readRow` lookup and then reads at most `maxItems` rows via `readRow`, so a
 * compaction step never materializes the whole recorder sample array.
 */
export function createRecorderCompactionSource(recorder) {
  if (!recorder || typeof recorder.getSegment !== 'function'
    || typeof recorder.readRow !== 'function'
    || typeof recorder.stats !== 'function'
    || typeof recorder.readSegmentSamples !== 'function') {
    throw new TypeError('createRecorderCompactionSource requires a tick recorder');
  }
  const startCache = new Map();

  function findSegmentStartRow(segment) {
    const stats = recorder.stats();
    const baseRow = stats.baseRow;
    const nextRow = stats.nextRow;
    if (segment.retainedSampleCount === 0 || baseRow >= nextRow) return null;
    const targetTick = segment.firstSampleTick !== null && segment.firstSampleTick !== undefined
      ? segment.firstSampleTick
      : segment.openTick;
    let low = baseRow;
    let high = nextRow - 1;
    let found = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const row = recorder.readRow(mid);
      if (!row) break;
      if (row.tick < targetTick) low = mid + 1;
      else {
        found = mid;
        high = mid - 1;
      }
    }
    if (found === null) return null;
    const check = recorder.readRow(found);
    return check && check.tick === targetTick ? found : null;
  }

  return Object.freeze({
    getSegment(segmentId) {
      return recorder.getSegment(segmentId);
    },
    readRows(segmentId, cursor, maxItems) {
      const segment = recorder.getSegment(segmentId);
      if (!segment) return { rows: [], nextCursor: cursor, done: true };
      const total = Number.isSafeInteger(segment.retainedSampleCount) ? segment.retainedSampleCount : null;
      if (total === null) {
        const samples = recorder.readSegmentSamples(segmentId) ?? [];
        const end = Math.min(cursor + maxItems, samples.length);
        return { rows: samples.slice(cursor, end), nextCursor: end, done: end >= samples.length };
      }
      if (total === 0) return { rows: [], nextCursor: 0, done: true };
      const firstTickKey = segment.firstSampleTick === undefined ? null : segment.firstSampleTick;
      const cached = startCache.get(segmentId);
      let startRow;
      if (cached && cached.firstTick === firstTickKey) {
        startRow = cached.startRow;
      } else {
        startRow = findSegmentStartRow(segment);
        if (startRow === null) {
          // Fallback: locate the segment rows through the frozen sample read.
          const samples = recorder.readSegmentSamples(segmentId) ?? [];
          const start = cursor;
          const end = Math.min(cursor + maxItems, samples.length);
          return {
            rows: samples.slice(start, end),
            nextCursor: end,
            done: end >= samples.length,
          };
        }
        startCache.set(segmentId, { firstTick: firstTickKey, startRow });
      }
      const end = Math.min(cursor + maxItems, total);
      const rows = [];
      for (let offset = cursor; offset < end; offset += 1) {
        const row = recorder.readRow(startRow + offset);
        if (!row) break;
        rows.push(row);
      }
      const nextCursor = cursor + rows.length;
      return {
        rows,
        nextCursor,
        done: rows.length === 0 || nextCursor >= total,
      };
    },
  });
}

function normalizeDiscreteInput(raw, index) {
  if (!isPlainObject(raw)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `discrete event ${index} must be a plain object` };
  }
  let tick = raw.tick;
  let eventId = raw.eventId;
  let kind = raw.kind === undefined ? SEGMENT_EVENT_KINDS.DISCRETE : raw.kind;
  let payload;
  if (kind === SEGMENT_EVENT_KINDS.OPPORTUNITY || isPlainObject(raw.opportunity)) {
    kind = SEGMENT_EVENT_KINDS.OPPORTUNITY;
    if (!isPlainObject(raw.opportunity)) {
      return { ok: false, code: CODES.INVALID_FIELD, message: `opportunity event ${index} requires opportunity` };
    }
    const copied = cloneJson(raw.opportunity);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    payload = copied.value;
    if (tick === undefined) {
      tick = payload.outcomeTick ?? payload.truncatedTick ?? payload.lastSeenTick ?? null;
    }
    if (eventId === undefined && typeof payload.opportunityId === 'string'
      && isNonNegativeSafeInteger(payload.occurrence)) {
      eventId = `${payload.opportunityId}#${payload.occurrence}`;
    }
  } else if (kind === SEGMENT_EVENT_KINDS.DISCRETE) {
    const value = hasOwn(raw, 'event') ? raw.event : (hasOwn(raw, 'payload') ? raw.payload : undefined);
    if (value === undefined) {
      return { ok: false, code: CODES.MISSING_FIELD, message: `discrete event ${index} requires event` };
    }
    const copied = cloneJson(value);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    payload = copied.value;
  } else {
    return { ok: false, code: CODES.INVALID_FIELD, message: `discrete event ${index} has invalid kind` };
  }
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `discrete event ${index} requires a tick` };
  }
  if (!isBoundedId(eventId)) {
    return { ok: false, code: CODES.INVALID_FIELD, message: `discrete event ${index} requires a bounded eventId` };
  }
  return {
    ok: true,
    event: {
      tick,
      kind,
      eventId,
      ...(kind === SEGMENT_EVENT_KINDS.OPPORTUNITY ? { opportunity: payload } : { event: payload }),
    },
  };
}

function normalizeCompactorOptions(options) {
  if (!isPlainObject(options)) throw makeConfigError('compactor options must be a plain object');
  const allowed = [
    'segmentId', 'recorder', 'source', 'opportunityRegistry', 'events',
    'analysisCadenceTicks', 'anchorTick', 'chunkTargetBytes', 'maxChunks',
    'maxBytes', 'completeness', 'continuity', 'skipEventIds',
  ];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw makeConfigError(`unknown compactor option "${key}"`, CODES.UNKNOWN_FIELD);
  }
  if (!isBoundedId(options.segmentId)) {
    throw makeConfigError('compactor requires a bounded segmentId', CODES.INVALID_FIELD);
  }
  let source;
  if (options.source !== undefined && options.source !== null) {
    source = options.source;
    if (typeof source.getSegment !== 'function' || typeof source.readRows !== 'function') {
      throw makeConfigError('source requires getSegment() and readRows()', CODES.INVALID_FIELD);
    }
  } else if (options.recorder !== undefined && options.recorder !== null) {
    source = createRecorderCompactionSource(options.recorder);
  } else {
    throw makeConfigError('compactor requires recorder or source', CODES.INVALID_FIELD);
  }
  const config = {
    segmentId: options.segmentId,
    source,
    analysisCadenceTicks: ANALYSIS_CADENCE_TICKS,
    anchorTick: 0,
    chunkTargetBytes: LIMITS.chunkTargetBytes,
    maxChunks: LIMITS.maxChunksPerSegment,
    maxBytes: LIMITS.maxSegmentBytes,
    completeness: { degree: SEGMENT_COMPLETENESS.COMPLETE, reason: null },
    continuity: { previousSegmentId: null, nextSegmentId: null, rolloverIndex: 0 },
    skipEventIds: new Set(),
  };
  if (options.analysisCadenceTicks !== undefined) {
    const value = options.analysisCadenceTicks;
    if (!Number.isSafeInteger(value) || value < 1 || value > SEGMENT_STORAGE_TICK_HZ) {
      throw makeConfigError('analysisCadenceTicks must be 1..120', CODES.INVALID_OPTIONS, RangeError);
    }
    config.analysisCadenceTicks = value;
  }
  if (options.anchorTick !== undefined) {
    if (!isNonNegativeSafeInteger(options.anchorTick)) {
      throw makeConfigError('anchorTick must be a non-negative integer', CODES.INVALID_OPTIONS, RangeError);
    }
    config.anchorTick = options.anchorTick;
  }
  if (options.chunkTargetBytes !== undefined) {
    const value = options.chunkTargetBytes;
    if (!Number.isSafeInteger(value) || value < LIMITS.minChunkTargetBytes || value > LIMITS.maxChunkTargetBytes) {
      throw makeConfigError('chunkTargetBytes is out of range', CODES.INVALID_OPTIONS, RangeError);
    }
    config.chunkTargetBytes = value;
  }
  if (options.maxChunks !== undefined) {
    const value = options.maxChunks;
    if (!Number.isSafeInteger(value) || value < 1 || value > LIMITS.maxChunksPerSegment) {
      throw makeConfigError('maxChunks must be 1..64', CODES.INVALID_OPTIONS, RangeError);
    }
    config.maxChunks = value;
  }
  if (options.maxBytes !== undefined) {
    const value = options.maxBytes;
    if (!Number.isSafeInteger(value) || value < LIMITS.minTestSegmentBytes || value > LIMITS.maxSegmentBytes) {
      throw makeConfigError('maxBytes is out of range', CODES.INVALID_OPTIONS, RangeError);
    }
    config.maxBytes = value;
  }
  if (options.completeness !== undefined) {
    const normalized = normalizeCompleteness(options.completeness);
    if (!normalized.ok) throw makeConfigError(normalized.message, normalized.code, TypeError);
    if (normalized.degree !== SEGMENT_COMPLETENESS.COMPLETE
      && !ARTIFACT_COMPLETENESS_REASONS.has(normalized.reason)) {
      throw makeConfigError('PARTIAL/TRUNCATED completeness requires a closed artifact reason', CODES.INVALID_FIELD);
    }
    config.completeness = { degree: normalized.degree, reason: normalized.reason };
  }
  if (options.continuity !== undefined) {
    const normalized = normalizeContinuity(options.continuity);
    if (!normalized.ok) throw makeConfigError(normalized.message, normalized.code, TypeError);
    config.continuity = normalized.continuity;
  }
  if (options.skipEventIds !== undefined) {
    if (!Array.isArray(options.skipEventIds) || options.skipEventIds.length > LIMITS.maxSkipEventIds) {
      throw makeConfigError('skipEventIds must be a bounded array', CODES.INVALID_OPTIONS, RangeError);
    }
    for (const id of options.skipEventIds) {
      if (!isBoundedId(id)) throw makeConfigError('skipEventIds contains an invalid id', CODES.INVALID_FIELD);
      config.skipEventIds.add(id);
    }
  }
  const pending = [];
  const seen = new Set(config.skipEventIds);
  let duplicateEventsSkipped = 0;
  const pushDiscrete = (normalized, registryDuplicate = false) => {
    if (seen.has(normalized.eventId)) {
      duplicateEventsSkipped += 1;
      return;
    }
    seen.add(normalized.eventId);
    pending.push(deepFreeze(normalized));
  };
  if (options.events !== undefined) {
    if (!Array.isArray(options.events)) throw makeConfigError('events must be an array', CODES.INVALID_FIELD);
    for (let index = 0; index < options.events.length; index += 1) {
      const normalized = normalizeDiscreteInput(options.events[index], index);
      if (!normalized.ok) throw makeConfigError(normalized.message, normalized.code, TypeError);
      pushDiscrete(normalized.event);
    }
  }
  if (options.opportunityRegistry !== undefined && options.opportunityRegistry !== null) {
    const registry = options.opportunityRegistry;
    if (typeof registry.listRetained !== 'function') {
      throw makeConfigError('opportunityRegistry requires listRetained()', CODES.INVALID_FIELD);
    }
    const records = registry.listRetained();
    if (!Array.isArray(records)) throw makeConfigError('opportunityRegistry.listRetained() must return an array');
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!isPlainObject(record) || record.segmentId !== config.segmentId) continue;
      if (seen.has(`${record.opportunityId}#${record.occurrence}`)) {
        duplicateEventsSkipped += 1;
        continue;
      }
      const normalized = normalizeDiscreteInput({
        tick: record.outcomeTick ?? record.truncatedTick ?? record.lastSeenTick ?? undefined,
        kind: SEGMENT_EVENT_KINDS.OPPORTUNITY,
        opportunity: record,
      }, index);
      if (!normalized.ok) throw makeConfigError(normalized.message, normalized.code, TypeError);
      pushDiscrete(normalized.event, true);
    }
  }
  pending.sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    const rank = (event) => (event.kind === SEGMENT_EVENT_KINDS.OPPORTUNITY ? 0 : 1);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return compareCodeUnits(a.eventId, b.eventId);
  });
  config.pending = Object.freeze(pending);
  config.initialDuplicateEventsSkipped = duplicateEventsSkipped;
  return Object.freeze(config);
}

/**
 * Create an incremental segment compactor bound to one segment of a recorder
 * (or a compatible source port). See Docs/TELEMETRY.md "Segment compaction and
 * storage": `compactAvailable(maxItems)` reads bounded batches and retains
 * analysis-cadence samples plus exact-tick discrete/opportunity events;
 * `beginFinalize()` accepts only a fully read, closed, complete source;
 * `finalizeStep(maxItems)` transfers frozen owned copies in bounded slices.
 */
export function createSegmentCompactor(options = {}) {
  const config = normalizeCompactorOptions(options);
  const { segmentId, source } = config;
  const pending = config.pending;
  const state = {
    phase: 'COMPACTING',
    cursor: 0,
    sourceDone: false,
    sourceError: null,
    failureCode: null,
    lastRefusal: null,
    previousRowTick: null,
    rowsRead: 0,
    rowsRetained: 0,
    rowsSkipped: 0,
    duplicateEventsSkipped: config.initialDuplicateEventsSkipped,
    emittedEvents: [],
    rawChunks: [],
    openChunkEvents: [],
    openChunkBytes: 0,
    totalClosedBytes: 0,
    pendingIndex: 0,
    lastEmittedTick: null,
    lastSampleTick: null,
    finalizingSegment: null,
    finalizeCursor: 0,
    result: null,
    disposed: false,
  };

  function refuseCompactor(code, message, extras = {}) {
    const out = refuse(code, message, extras);
    state.lastRefusal = out;
    return out;
  }

  function emitDiscreteEvent(discrete) {
    return emitEvent(discrete.tick, discrete.kind, discrete);
  }

  function flushOpenChunk() {
    if (state.openChunkEvents.length === 0) return { ok: true };
    if (state.rawChunks.length >= config.maxChunks) {
      return { ok: false, code: CODES.CHUNK_LIMIT };
    }
    if (state.totalClosedBytes + state.openChunkBytes > config.maxBytes) {
      return { ok: false, code: CODES.SEGMENT_TOO_LARGE };
    }
    const events = Object.freeze(state.openChunkEvents.slice());
    const chunk = deepFreeze({
      sequence: state.rawChunks.length,
      eventCount: events.length,
      byteLength: state.openChunkBytes,
      digest: fnv1a64Hex(canonicalize(events)),
      events,
    });
    state.rawChunks.push(chunk);
    state.totalClosedBytes += state.openChunkBytes;
    state.openChunkEvents = [];
    state.openChunkBytes = 0;
    return { ok: true };
  }

  function emitEvent(tick, kind, payloadSource) {
    if (state.lastEmittedTick !== null && tick < state.lastEmittedTick) {
      return { ok: false, code: CODES.ORDER_VIOLATION };
    }
    if (kind === SEGMENT_EVENT_KINDS.SAMPLE) {
      if (state.lastSampleTick !== null && tick <= state.lastSampleTick) {
        return { ok: false, code: CODES.ORDER_VIOLATION };
      }
    }
    let event;
    if (kind === SEGMENT_EVENT_KINDS.SAMPLE) {
      const copied = cloneJson(payloadSource.sample);
      if (!copied.ok) return { ok: false, code: copied.code };
      if (hasOwn(copied.value, 'tick') && copied.value.tick !== tick) {
        return { ok: false, code: CODES.INVALID_FIELD };
      }
      event = deepFreeze({
        eventSeq: state.emittedEvents.length,
        tick,
        kind,
        sample: copied.value,
      });
    } else if (kind === SEGMENT_EVENT_KINDS.OPPORTUNITY) {
      const copied = cloneJson(payloadSource.opportunity);
      if (!copied.ok) return { ok: false, code: copied.code };
      event = deepFreeze({
        eventSeq: state.emittedEvents.length,
        tick,
        kind,
        eventId: payloadSource.eventId,
        opportunity: copied.value,
      });
    } else {
      const copied = cloneJson(payloadSource.event);
      if (!copied.ok) return { ok: false, code: copied.code };
      event = deepFreeze({
        eventSeq: state.emittedEvents.length,
        tick,
        kind: SEGMENT_EVENT_KINDS.DISCRETE,
        eventId: payloadSource.eventId,
        event: copied.value,
      });
    }
    const candidate = state.openChunkEvents.length === 0
      ? [event]
      : [...state.openChunkEvents, event];
    const measured = chunkEventBytes(candidate);
    if (!measured.ok) return { ok: false, code: CODES.INVALID_FIELD };
    if (measured.bytes > config.chunkTargetBytes) {
      if (state.openChunkEvents.length === 0) {
        return { ok: false, code: CODES.CHUNK_TOO_LARGE };
      }
      const flushed = flushOpenChunk();
      if (!flushed.ok) return flushed;
      const single = chunkEventBytes([event]);
      if (!single.ok) return { ok: false, code: CODES.INVALID_FIELD };
      if (single.bytes > config.chunkTargetBytes) {
        return { ok: false, code: CODES.CHUNK_TOO_LARGE };
      }
      state.openChunkEvents = [event];
      state.openChunkBytes = single.bytes;
    } else {
      state.openChunkEvents = candidate;
      state.openChunkBytes = measured.bytes;
    }
    state.emittedEvents.push(event);
    state.lastEmittedTick = tick;
    if (kind === SEGMENT_EVENT_KINDS.SAMPLE) state.lastSampleTick = tick;
    return { ok: true };
  }

  function emitPendingBefore(tick) {
    while (state.pendingIndex < pending.length && pending[state.pendingIndex].tick < tick) {
      const discrete = pending[state.pendingIndex];
      const emitted = emitDiscreteEvent(discrete);
      if (!emitted.ok) return emitted;
      state.pendingIndex += 1;
    }
    return { ok: true };
  }

  function emitPendingAt(tick) {
    while (state.pendingIndex < pending.length && pending[state.pendingIndex].tick === tick) {
      const discrete = pending[state.pendingIndex];
      const emitted = emitDiscreteEvent(discrete);
      if (!emitted.ok) return emitted;
      state.pendingIndex += 1;
    }
    return { ok: true };
  }

  function fail(code) {
    state.failureCode = code;
    state.sourceError = state.sourceError ?? code;
    return refuseCompactor(code, code);
  }

  function compactAvailable(maxItems = 64) {
    if (state.disposed) return refuseCompactor(CODES.DISPOSED, 'compactor disposed');
    if (state.phase !== 'COMPACTING') return refuseCompactor(CODES.INVALID_STATE, 'compaction already finalized');
    if (state.sourceError) return refuseCompactor(state.sourceError, 'source cannot be compacted');
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 65536) {
      return refuseCompactor(CODES.INVALID_FIELD, 'maxItems must be a positive integer');
    }
    if (state.sourceDone) {
      return accept({
        read: 0, retained: 0, skipped: 0, emitted: 0,
        cursor: state.cursor, sourceDone: true,
        rowsRead: state.rowsRead, rowsRetained: state.rowsRetained, rowsSkipped: state.rowsSkipped,
        chunksBuilt: state.rawChunks.length,
      });
    }
    let batch;
    try {
      batch = source.readRows(segmentId, state.cursor, maxItems);
    } catch (error) {
      return fail(CODES.INVALID_SOURCE);
    }
    let rows;
    let nextCursor;
    let done;
    if (Array.isArray(batch)) {
      rows = batch;
      nextCursor = state.cursor + batch.length;
      done = batch.length < maxItems;
    } else if (isPlainObject(batch) && Array.isArray(batch.rows)) {
      rows = batch.rows;
      nextCursor = isNonNegativeSafeInteger(batch.nextCursor) ? batch.nextCursor : state.cursor + rows.length;
      done = batch.done === true || rows.length === 0;
    } else {
      return fail(CODES.INVALID_SOURCE);
    }
    if (rows.length > maxItems || nextCursor < state.cursor) {
      return fail(CODES.INVALID_SOURCE);
    }
    // Validate the batch tick order atomically before any emission.
    let previousTick = state.previousRowTick;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!isPlainObject(row) || !isNonNegativeSafeInteger(row.tick)) {
        return fail(CODES.INVALID_SOURCE);
      }
      if (previousTick !== null && row.tick <= previousTick) {
        return fail(CODES.TICK_ORDER);
      }
      previousTick = row.tick;
    }
    let retained = 0;
    let skipped = 0;
    let emitted = 0;
    const beforeCount = state.emittedEvents.length;
    for (const row of rows) {
      state.rowsRead += 1;
      state.previousRowTick = row.tick;
      if (!isSampleTick(row.tick, {
        cadenceTicks: config.analysisCadenceTicks,
        anchorTick: config.anchorTick,
      })) {
        state.rowsSkipped += 1;
        skipped += 1;
        continue;
      }
      state.rowsRetained += 1;
      retained += 1;
      const before = emitPendingBefore(row.tick);
      if (!before.ok) return fail(before.code);
      const emittedSample = emitEvent(row.tick, SEGMENT_EVENT_KINDS.SAMPLE, { sample: row });
      if (!emittedSample.ok) return fail(emittedSample.code);
      const after = emitPendingAt(row.tick);
      if (!after.ok) return fail(after.code);
    }
    state.cursor = nextCursor;
    if (done || rows.length === 0) state.sourceDone = true;
    emitted = state.emittedEvents.length - beforeCount;
    return accept({
      read: rows.length,
      retained,
      skipped,
      emitted,
      cursor: state.cursor,
      sourceDone: state.sourceDone,
      rowsRead: state.rowsRead,
      rowsRetained: state.rowsRetained,
      rowsSkipped: state.rowsSkipped,
      chunksBuilt: state.rawChunks.length,
      pendingEvents: pending.length - state.pendingIndex,
    });
  }

  function beginFinalize() {
    if (state.disposed) return refuseCompactor(CODES.DISPOSED, 'compactor disposed');
    if (state.phase === 'FINALIZING' || state.phase === 'FINALIZED') {
      return accept({
        phase: state.phase,
        alreadyFinalized: state.phase === 'FINALIZED',
        pendingEvents: pending.length - state.finalizeCursor,
      });
    }
    if (state.failureCode || state.sourceError) {
      return refuseCompactor(state.failureCode || state.sourceError, 'source failed closed');
    }
    if (!state.sourceDone) {
      return refuseCompactor(CODES.SOURCE_INCOMPLETE, 'source is not fully read', { reasonDetail: 'NOT_FULLY_READ' });
    }
    let segment;
    try {
      segment = source.getSegment(segmentId);
    } catch {
      return refuseCompactor(CODES.SEGMENT_NOT_FOUND, 'segment metadata unavailable');
    }
    if (!isPlainObject(segment)) {
      return refuseCompactor(CODES.SEGMENT_NOT_FOUND, 'segment metadata unavailable');
    }
    if (segment.state === 'OPEN') {
      return refuseCompactor(CODES.SEGMENT_NOT_CLOSED, 'segment is still open');
    }
    if (segment.state === 'INCOMPLETE') {
      return refuseCompactor(CODES.SOURCE_INCOMPLETE, 'segment closed as INCOMPLETE', {
        reasonDetail: 'SEGMENT_INCOMPLETE',
      });
    }
    if (segment.state !== 'CLOSED') {
      return refuseCompactor(CODES.INVALID_SOURCE, 'segment state is invalid');
    }
    if (segment.closeTick === null || segment.closeTick === undefined
      || !isNonNegativeSafeInteger(segment.closeTick)) {
      return refuseCompactor(CODES.SOURCE_INCOMPLETE, 'segment has no valid close tick', {
        reasonDetail: 'MISSING_CLOSE_TICK',
      });
    }
    if (segment.samplesTruncated === true
      || (isNonNegativeSafeInteger(segment.sampleCount)
        && isNonNegativeSafeInteger(segment.retainedSampleCount)
        && segment.retainedSampleCount < segment.sampleCount)) {
      return refuseCompactor(CODES.SOURCE_INCOMPLETE, 'recorder samples were truncated', {
        reasonDetail: 'SAMPLES_TRUNCATED',
      });
    }
    const openTick = segment.openTick;
    const closeTick = segment.closeTick;
    if (!isNonNegativeSafeInteger(openTick) || closeTick < openTick) {
      return refuseCompactor(CODES.INVALID_SOURCE, 'segment tick bounds are invalid');
    }
    for (const event of state.emittedEvents) {
      if (event.tick < openTick || event.tick > closeTick) {
        return refuseCompactor(CODES.TICK_ORDER, 'emitted event tick lies outside the segment');
      }
    }
    for (let index = state.pendingIndex; index < pending.length; index += 1) {
      const event = pending[index];
      if (event.tick < openTick || event.tick > closeTick) {
        return refuseCompactor(CODES.TICK_ORDER, 'discrete event tick lies outside the segment');
      }
    }
    const copiedSegment = cloneJson(segment);
    if (!copiedSegment.ok) return refuseCompactor(copiedSegment.code, copiedSegment.message);
    state.finalizingSegment = deepFreeze(copiedSegment.value);
    state.finalizeCursor = state.pendingIndex;
    state.phase = 'FINALIZING';
    return accept({
      phase: 'FINALIZING',
      pendingEvents: pending.length - state.finalizeCursor,
    });
  }

  function buildFinalResult() {
    const chunkCount = state.rawChunks.length;
    const completeness = {
      degree: config.completeness.degree,
      reason: config.completeness.reason,
    };
    const chunks = state.rawChunks.map((rawChunk) => {
      const base = buildChunkDescriptorFields(
        rawChunk.sequence,
        chunkCount,
        rawChunk.events,
        rawChunk.byteLength,
        config.analysisCadenceTicks,
        config.anchorTick,
        config.continuity,
      );
      return deepFreeze({
        ...base,
        chunkCount,
        completeness,
        digest: rawChunk.digest,
        events: rawChunk.events,
      });
    });
    const events = Object.freeze(state.emittedEvents.slice());
    const digest = fnv1a64Hex(canonicalize(events));
    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    return deepFreeze({
      ok: true,
      status: completeness.degree,
      degree: completeness.degree,
      reason: completeness.reason,
      segmentId,
      sessionId: typeof state.finalizingSegment.sessionId === 'string' ? state.finalizingSegment.sessionId : null,
      segment: state.finalizingSegment,
      sourceCompleteness: completeness.degree,
      sourceCompletenessReason: completeness.reason,
      analysisCadenceTicks: config.analysisCadenceTicks,
      cadenceTicks: config.analysisCadenceTicks,
      alignmentTick: config.anchorTick,
      continuity: config.continuity,
      events,
      chunks: Object.freeze(chunks),
      digest,
      chunkCount,
      eventCount: events.length,
      totalBytes,
      done: true,
      stats: Object.freeze({
        rowsRead: state.rowsRead,
        rowsRetained: state.rowsRetained,
        rowsSkipped: state.rowsSkipped,
        duplicateEventsSkipped: state.duplicateEventsSkipped,
        chunksBuilt: chunkCount,
      }),
    });
  }

  function finalizeStep(maxItems = 64) {
    if (state.disposed) return refuseCompactor(CODES.DISPOSED, 'compactor disposed');
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 65536) {
      return refuseCompactor(CODES.INVALID_FIELD, 'maxItems must be a positive integer');
    }
    if (state.phase === 'FINALIZED') {
      return deepFreeze({ ...state.result, alreadyFinalized: true });
    }
    if (state.phase !== 'FINALIZING') {
      return refuseCompactor(CODES.INVALID_STATE, 'beginFinalize() must be called first');
    }
    if (state.failureCode) return refuseCompactor(state.failureCode, 'compaction failed closed');
    let processed = 0;
    while (state.finalizeCursor < pending.length && processed < maxItems) {
      const discrete = pending[state.finalizeCursor];
      const emitted = emitDiscreteEvent(discrete);
      if (!emitted.ok) return fail(emitted.code);
      state.finalizeCursor += 1;
      processed += 1;
    }
    if (state.finalizeCursor < pending.length) {
      return accept({
        done: false,
        emittedThisStep: processed,
        remaining: pending.length - state.finalizeCursor,
        eventsEmitted: state.emittedEvents.length,
        chunksBuilt: state.rawChunks.length,
      });
    }
    const flushed = flushOpenChunk();
    if (!flushed.ok) return fail(flushed.code);
    if (state.rawChunks.length > config.maxChunks) return fail(CODES.CHUNK_LIMIT);
    if (state.totalClosedBytes > config.maxBytes) return fail(CODES.SEGMENT_TOO_LARGE);
    state.result = buildFinalResult();
    state.phase = 'FINALIZED';
    return state.result;
  }

  function getResult() {
    return state.result;
  }

  function stats() {
    return deepFreeze({
      version: SEGMENT_STORAGE_VERSION,
      schemaVersion: SEGMENT_STORAGE_SCHEMA_VERSION,
      segmentId,
      phase: state.phase,
      disposed: state.disposed,
      cursor: state.cursor,
      sourceDone: state.sourceDone,
      sourceError: state.sourceError,
      failureCode: state.failureCode,
      rowsRead: state.rowsRead,
      rowsRetained: state.rowsRetained,
      rowsSkipped: state.rowsSkipped,
      duplicateEventsSkipped: state.duplicateEventsSkipped,
      eventsEmitted: state.emittedEvents.length,
      chunksBuilt: state.rawChunks.length,
      bufferedEvents: state.openChunkEvents.length,
      bufferedBytes: state.openChunkBytes,
      pendingEvents: pending.length - (
        state.phase === 'FINALIZING' || state.phase === 'FINALIZED'
          ? state.finalizeCursor
          : state.pendingIndex
      ),
      analysisCadenceTicks: config.analysisCadenceTicks,
      anchorTick: config.anchorTick,
      chunkTargetBytes: config.chunkTargetBytes,
      maxChunks: config.maxChunks,
      maxBytes: config.maxBytes,
      completeness: config.completeness,
      digest: state.result ? state.result.digest : null,
      lastRefusal: state.lastRefusal,
    });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    }
    state.disposed = true;
    state.emittedEvents = [];
    state.rawChunks = [];
    state.openChunkEvents = [];
    state.finalizingSegment = null;
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    get segmentId() { return segmentId; },
    get phase() { return state.phase; },
    get disposed() { return state.disposed; },
    compactAvailable,
    beginFinalize,
    finalizeStep,
    getResult,
    stats,
    getStats: stats,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Bounded FIFO segment write queue                                           */
/* -------------------------------------------------------------------------- */

function normalizeQueueOptions(options) {
  if (!isPlainObject(options)) throw makeConfigError('queue options must be a plain object');
  const allowed = [
    'repository', 'maxPending', 'duplicatePolicy', 'chunkTargetBytes',
    'maxChunksPerSegment', 'maxSegmentBytes', 'domain', 'maxTicketHistory',
  ];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw makeConfigError(`unknown queue option "${key}"`, CODES.UNKNOWN_FIELD);
  }
  if (!options.repository || typeof options.repository.runTransaction !== 'function') {
    throw makeConfigError('queue requires a repository with runTransaction()', CODES.INVALID_INPUT);
  }
  const config = {
    repository: options.repository,
    maxPending: LIMITS.defaultMaxPending,
    duplicatePolicy: SEGMENT_DUPLICATE_POLICIES.COALESCE,
    payloadOptions: {},
    maxTicketHistory: LIMITS.maxTicketHistory,
  };
  if (options.maxPending !== undefined) {
    const value = options.maxPending;
    if (!Number.isSafeInteger(value) || value < 1 || value > LIMITS.maxPendingUpperBound) {
      throw makeConfigError('maxPending is out of range', CODES.INVALID_OPTIONS, RangeError);
    }
    config.maxPending = value;
  }
  if (options.duplicatePolicy !== undefined) {
    if (!DUPLICATE_POLICY_VALUES.includes(options.duplicatePolicy)) {
      throw makeConfigError('duplicatePolicy must be COALESCE or REJECT', CODES.INVALID_OPTIONS);
    }
    config.duplicatePolicy = options.duplicatePolicy;
  }
  const payloadOptionInput = {};
  for (const key of ['chunkTargetBytes', 'maxChunksPerSegment', 'maxSegmentBytes', 'domain']) {
    if (options[key] !== undefined) payloadOptionInput[key] = options[key];
  }
  const payloadConfig = normalizePayloadConfig(payloadOptionInput);
  if (!payloadConfig.ok) throw makeConfigError(payloadConfig.message, payloadConfig.code, RangeError);
  config.payloadOptions = Object.freeze({
    chunkTargetBytes: payloadConfig.config.chunkTargetBytes,
    maxChunksPerSegment: payloadConfig.config.maxChunksPerSegment,
    maxSegmentBytes: payloadConfig.config.maxSegmentBytes,
    domain: payloadConfig.config.domain,
  });
  if (options.maxTicketHistory !== undefined) {
    const value = options.maxTicketHistory;
    if (!Number.isSafeInteger(value) || value < 1 || value > 1024) {
      throw makeConfigError('maxTicketHistory is out of range', CODES.INVALID_OPTIONS, RangeError);
    }
    config.maxTicketHistory = value;
  }
  return Object.freeze(config);
}

async function writePreparedThroughSteps(repository, prepared, onStage) {
  onStage('MANIFEST');
  const manifestResult = await writeSegmentManifest(repository, prepared);
  if (!manifestResult.ok) {
    return { ...manifestResult, stage: 'MANIFEST' };
  }
  if (manifestResult.alreadySealed) {
    return {
      ok: true,
      status: SEGMENT_STORAGE_STATUSES.WRITTEN,
      code: null,
      segmentId: prepared.segmentId,
      digest: prepared.digest,
      eventCount: prepared.eventCount,
      chunkCount: prepared.chunkCount,
      alreadyStored: true,
      deduplicated: true,
      manifestWritten: false,
      chunksWritten: 0,
      sealWritten: false,
    };
  }
  onStage('CHUNKS');
  let chunksWritten = 0;
  for (let sequence = 0; sequence < prepared.chunkRows.length; sequence += 1) {
    const chunkResult = await writeSegmentChunk(repository, prepared, sequence);
    if (!chunkResult.ok) {
      return { ...chunkResult, stage: 'CHUNKS', chunkSequence: sequence };
    }
    if (chunkResult.written) chunksWritten += 1;
  }
  onStage('SEAL');
  const sealResult = await sealStoredSegment(repository, prepared.segmentId, { digest: prepared.digest });
  if (!sealResult.ok) return { ...sealResult, stage: 'SEAL' };
  return {
    ok: true,
    status: SEGMENT_STORAGE_STATUSES.WRITTEN,
    code: null,
    segmentId: prepared.segmentId,
    digest: prepared.digest,
    eventCount: prepared.eventCount,
    chunkCount: prepared.chunkCount,
    alreadyStored: false,
    deduplicated: manifestResult.deduplicated && sealResult.deduplicated,
    manifestWritten: manifestResult.written,
    chunksWritten,
    sealWritten: sealResult.written,
  };
}

/**
 * Create the bounded FIFO segment write queue. `enqueue()` validates/copies
 * the closed segment payload and returns immediately without any repository
 * I/O; the worker writes one segment at a time in three steps off the tick.
 * A full queue refuses with `STORAGE_FULL` (reported in result/stats); failed
 * writes stay at the head for explicit `retry(ticket)` or `abandon(ticket)`.
 */
export function createSegmentWriteQueue(options = {}) {
  const config = normalizeQueueOptions(options);
  const repository = config.repository;
  const items = [];
  const history = new Map();
  const writtenBySegmentId = new Map();
  const idleWaiters = [];
  let nextTicket = 1;
  let scheduled = false;
  let inFlight = false;
  let disposed = false;
  let acceptedTotal = 0;
  let writtenTotal = 0;
  let failedTotal = 0;
  let abandonedTotal = 0;
  let coalescedTotal = 0;
  let refusedDuplicateTotal = 0;
  let refusedInvalidTotal = 0;
  let refusedOverflowTotal = 0;
  let lastOverflow = null;
  let lastError = null;

  function recordHistory(entry) {
    const snapshot = deepFreeze({
      ticket: entry.ticket,
      segmentId: entry.segmentId,
      sessionId: entry.sessionId,
      status: entry.status,
      attempts: entry.attempts,
      stage: entry.stage,
      code: entry.error ? entry.error.code : null,
      message: entry.error ? entry.error.message : null,
      digest: entry.digest,
      eventCount: entry.eventCount,
      chunkCount: entry.chunkCount,
      result: entry.result ? { ...entry.result } : null,
    });
    history.set(entry.ticket, snapshot);
    while (history.size > config.maxTicketHistory) {
      const oldest = history.keys().next().value;
      history.delete(oldest);
    }
  }

  function rememberWritten(entry) {
    writtenBySegmentId.set(entry.segmentId, {
      signature: entry.signature,
      digest: entry.digest,
      ticket: entry.ticket,
    });
    while (writtenBySegmentId.size > LIMITS.maxSeenSegmentIds) {
      const oldest = writtenBySegmentId.keys().next().value;
      writtenBySegmentId.delete(oldest);
    }
  }

  function queueCounts() {
    let queued = 0;
    let writing = 0;
    let failed = 0;
    for (const item of items) {
      if (item.status === SEGMENT_STORAGE_STATUSES.QUEUED) queued += 1;
      else if (item.status === SEGMENT_STORAGE_STATUSES.WRITING) writing += 1;
      else if (item.status === SEGMENT_STORAGE_STATUSES.FAILED) failed += 1;
    }
    return { queued, writing, failed };
  }

  function stats() {
    const counts = queueCounts();
    return deepFreeze({
      version: SEGMENT_STORAGE_VERSION,
      schemaVersion: SEGMENT_STORAGE_SCHEMA_VERSION,
      maxPending: config.maxPending,
      duplicatePolicy: config.duplicatePolicy,
      pending: items.length,
      queued: counts.queued,
      writing: counts.writing,
      failed: counts.failed,
      inFlight,
      scheduled,
      disposed,
      acceptedTotal,
      writtenTotal,
      failedTotal,
      abandonedTotal,
      coalescedTotal,
      refusedDuplicateTotal,
      refusedInvalidTotal,
      refusedOverflowTotal,
      overflowCount: refusedOverflowTotal,
      lastOverflow,
      lastError,
      nextTicket,
      pendingTickets: Object.freeze(items.map((item) => deepFreeze({
        ticket: item.ticket,
        segmentId: item.segmentId,
        sessionId: item.sessionId,
        status: item.status,
        attempts: item.attempts,
        stage: item.stage,
        code: item.error ? item.error.code : null,
      }))),
      historyCount: history.size,
    });
  }

  function getStats() {
    return stats();
  }

  function historySnapshot() {
    return Object.freeze([...history.values()].sort((a, b) => a.ticket - b.ticket));
  }

  function buildFlushSummary() {
    const current = stats();
    const firstPendingFailure = items.find((item) => item.status === SEGMENT_STORAGE_STATUSES.FAILED);
    const ok = current.failed === 0 && items.length === 0;
    return deepFreeze({
      ok,
      status: ok ? SEGMENT_STORAGE_STATUSES.COMPLETE : SEGMENT_STORAGE_STATUSES.REJECTED,
      code: ok ? null : (firstPendingFailure && firstPendingFailure.error
        ? firstPendingFailure.error.code
        : (current.lastError ? current.lastError.code : CODES.INVALID_STATE)),
      pending: current.pending,
      queued: current.queued,
      writing: current.writing,
      failed: current.failed,
      acceptedTotal: current.acceptedTotal,
      writtenTotal: current.writtenTotal,
      failedTotal: current.failedTotal,
      abandonedTotal: current.abandonedTotal,
      coalescedTotal: current.coalescedTotal,
      refusedDuplicateTotal: current.refusedDuplicateTotal,
      refusedInvalidTotal: current.refusedInvalidTotal,
      refusedOverflowTotal: current.refusedOverflowTotal,
      overflowCount: current.overflowCount,
      lastOverflow: current.lastOverflow,
      lastError: current.lastError,
      results: historySnapshot(),
    });
  }

  function resolveIdleIfNeeded() {
    if (inFlight || scheduled) return;
    const head = items[0];
    if (head && head.status === SEGMENT_STORAGE_STATUSES.QUEUED && !disposed) {
      schedulePump();
      return;
    }
    if (inFlight) return;
    if (idleWaiters.length === 0) return;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    const summary = buildFlushSummary();
    for (const resolve of waiters) resolve(summary);
  }

  function schedulePump() {
    if (disposed || scheduled || inFlight) return;
    scheduled = true;
    Promise.resolve().then(() => {
      scheduled = false;
      if (!disposed) pump();
    });
  }

  async function pump() {
    if (inFlight || disposed) {
      resolveIdleIfNeeded();
      return;
    }
    const head = items[0];
    if (!head || head.status !== SEGMENT_STORAGE_STATUSES.QUEUED) {
      resolveIdleIfNeeded();
      return;
    }
    inFlight = true;
    head.status = SEGMENT_STORAGE_STATUSES.WRITING;
    head.attempts += 1;
    let outcome;
    try {
      outcome = await writePreparedThroughSteps(repository, head.payload, (stage) => {
        head.stage = stage;
      });
    } catch (error) {
      outcome = {
        ok: false,
        code: error && typeof error.code === 'string' ? error.code : CODES.TRANSACTION_FAILED,
        message: error && error.message ? error.message : 'write failed',
        stage: head.stage,
      };
    }
    if (disposed) {
      inFlight = false;
      if (outcome.ok) {
        head.status = SEGMENT_STORAGE_STATUSES.WRITTEN;
        writtenTotal += 1;
        head.result = outcome;
        recordHistory(head);
        resolveIdleIfNeeded();
      } else {
        head.status = SEGMENT_STORAGE_STATUSES.FAILED;
        head.error = { code: outcome.code, message: outcome.message || outcome.code };
        lastError = deepFreeze({ ...head.error, ticket: head.ticket, segmentId: head.segmentId });
        failedTotal += 1;
        recordHistory(head);
        resolveIdleIfNeeded();
      }
      return;
    }
    if (outcome.ok) {
      const index = items.indexOf(head);
      if (index !== -1) items.splice(index, 1);
      head.status = SEGMENT_STORAGE_STATUSES.WRITTEN;
      head.result = outcome;
      head.payload = null;
      writtenTotal += 1;
      rememberWritten(head);
      recordHistory(head);
    } else {
      head.status = SEGMENT_STORAGE_STATUSES.FAILED;
      head.error = {
        code: outcome.code || CODES.TRANSACTION_FAILED,
        message: outcome.message || outcome.code || 'write failed',
      };
      lastError = deepFreeze({
        ...head.error,
        ticket: head.ticket,
        segmentId: head.segmentId,
        stage: outcome.stage || head.stage || null,
      });
      failedTotal += 1;
      recordHistory(head);
    }
    inFlight = false;
    if (items[0] && items[0].status === SEGMENT_STORAGE_STATUSES.QUEUED) schedulePump();
    else resolveIdleIfNeeded();
  }

  function enqueue(input) {
    if (disposed) return reject(CODES.DISPOSED, 'queue disposed');
    const prepared = prepareSegmentStoragePayload(input, config.payloadOptions);
    if (!prepared.ok) {
      refusedInvalidTotal += 1;
      return deepFreeze({ ...prepared, status: SEGMENT_STORAGE_STATUSES.REJECTED });
    }
    const existing = items.find((item) => item.segmentId === prepared.segmentId);
    if (existing) {
      if (existing.signature === prepared.signature) {
        if (config.duplicatePolicy === SEGMENT_DUPLICATE_POLICIES.REJECT) {
          refusedDuplicateTotal += 1;
          return reject(CODES.DUPLICATE_SEGMENT_ID, 'segment is already queued', {
            segmentId: prepared.segmentId,
            duplicate: true,
            pending: items.length,
          });
        }
        coalescedTotal += 1;
        const failed = existing.status === SEGMENT_STORAGE_STATUSES.FAILED;
        return accept({
          status: existing.status,
          accepted: true,
          coalesced: true,
          duplicate: true,
          ticket: existing.ticket,
          segmentId: prepared.segmentId,
          pending: items.length,
          digest: prepared.digest,
          code: failed && existing.error ? existing.error.code : null,
        });
      }
      refusedDuplicateTotal += 1;
      return reject(CODES.DUPLICATE_SEGMENT_ID, 'segmentId is already queued with different content', {
        segmentId: prepared.segmentId,
        duplicate: true,
        conflict: true,
        pending: items.length,
      });
    }
    const stored = writtenBySegmentId.get(prepared.segmentId);
    if (stored) {
      if (stored.signature === prepared.signature) {
        return accept({
          status: SEGMENT_STORAGE_STATUSES.ALREADY_STORED,
          accepted: false,
          deduplicated: true,
          alreadyWritten: true,
          coalesced: false,
          ticket: stored.ticket,
          segmentId: prepared.segmentId,
          pending: items.length,
          digest: prepared.digest,
        });
      }
      refusedDuplicateTotal += 1;
      return reject(CODES.DUPLICATE_SEGMENT_ID, 'segmentId was already written with different content', {
        segmentId: prepared.segmentId,
        duplicate: true,
        conflict: true,
        pending: items.length,
      });
    }
    if (items.length >= config.maxPending) {
      refusedOverflowTotal += 1;
      lastOverflow = deepFreeze({
        code: CODES.STORAGE_FULL,
        segmentId: prepared.segmentId,
        sessionId: prepared.sessionId,
        pending: items.length,
        maxPending: config.maxPending,
        overflowCount: refusedOverflowTotal,
      });
      return reject(CODES.STORAGE_FULL, 'write queue is full', {
        status: 'REFUSED',
        retryable: true,
        segmentId: prepared.segmentId,
        pending: items.length,
        maxPending: config.maxPending,
        overflowCount: refusedOverflowTotal,
      });
    }
    const ticket = nextTicket;
    nextTicket += 1;
    acceptedTotal += 1;
    const entry = {
      ticket,
      segmentId: prepared.segmentId,
      sessionId: prepared.sessionId,
      signature: prepared.signature,
      digest: prepared.digest,
      eventCount: prepared.eventCount,
      chunkCount: prepared.chunkCount,
      payload: prepared,
      status: SEGMENT_STORAGE_STATUSES.QUEUED,
      attempts: 0,
      stage: null,
      error: null,
      result: null,
    };
    items.push(entry);
    schedulePump();
    return accept({
      status: SEGMENT_STORAGE_STATUSES.QUEUED,
      accepted: true,
      coalesced: false,
      ticket,
      segmentId: prepared.segmentId,
      sessionId: prepared.sessionId,
      pending: items.length,
      maxPending: config.maxPending,
      digest: prepared.digest,
      eventCount: prepared.eventCount,
      chunkCount: prepared.chunkCount,
    });
  }

  function flush() {
    if (disposed) {
      return Promise.resolve(deepFreeze({
        ok: false,
        status: SEGMENT_STORAGE_STATUSES.REJECTED,
        code: CODES.DISPOSED,
        pending: items.length,
        results: historySnapshot(),
      }));
    }
    if (items.length === 0 || (items[0].status === SEGMENT_STORAGE_STATUSES.FAILED && !inFlight)) {
      return Promise.resolve(buildFlushSummary());
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      schedulePump();
    });
  }

  function retry(ticket) {
    if (disposed) return reject(CODES.DISPOSED, 'queue disposed');
    if (!Number.isSafeInteger(ticket) || ticket < 1) return reject(CODES.INVALID_TICKET, 'invalid ticket');
    const item = items.find((entry) => entry.ticket === ticket);
    if (!item) return reject(CODES.INVALID_TICKET, 'ticket is not pending');
    if (item.status !== SEGMENT_STORAGE_STATUSES.FAILED) {
      return reject(CODES.INVALID_STATE, 'only a failed entry can be retried');
    }
    item.status = SEGMENT_STORAGE_STATUSES.QUEUED;
    item.error = null;
    item.stage = null;
    schedulePump();
    return accept({ ticket, segmentId: item.segmentId, status: SEGMENT_STORAGE_STATUSES.QUEUED, pending: items.length });
  }

  function abandon(ticket) {
    if (disposed) return reject(CODES.DISPOSED, 'queue disposed');
    if (!Number.isSafeInteger(ticket) || ticket < 1) return reject(CODES.INVALID_TICKET, 'invalid ticket');
    const index = items.findIndex((entry) => entry.ticket === ticket);
    if (index === -1) return reject(CODES.INVALID_TICKET, 'ticket is not pending');
    const item = items[index];
    if (item.status !== SEGMENT_STORAGE_STATUSES.FAILED) {
      return reject(CODES.INVALID_STATE, 'only a failed entry can be abandoned');
    }
    items.splice(index, 1);
    abandonedTotal += 1;
    recordHistory({ ...item, status: SEGMENT_STORAGE_STATUSES.ABANDONED, result: null });
    if (items[0] && items[0].status === SEGMENT_STORAGE_STATUSES.QUEUED) schedulePump();
    else resolveIdleIfNeeded();
    return accept({ ticket, segmentId: item.segmentId, status: SEGMENT_STORAGE_STATUSES.ABANDONED, pending: items.length });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true, discarded: 0 });
    disposed = true;
    const discarded = items.length;
    items.length = 0;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    const summary = deepFreeze({
      ok: false,
      status: SEGMENT_STORAGE_STATUSES.REJECTED,
      code: CODES.DISPOSED,
      pending: 0,
      results: historySnapshot(),
    });
    for (const resolve of waiters) resolve(summary);
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false, discarded });
  }

  return Object.freeze({
    config: Object.freeze({
      maxPending: config.maxPending,
      duplicatePolicy: config.duplicatePolicy,
      chunkTargetBytes: config.payloadOptions.chunkTargetBytes,
      maxChunksPerSegment: config.payloadOptions.maxChunksPerSegment,
      maxSegmentBytes: config.payloadOptions.maxSegmentBytes,
      domain: config.payloadOptions.domain,
    }),
    get disposed() { return disposed; },
    enqueue,
    flush,
    retry,
    abandon,
    stats,
    getStats,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Aggregate evidence linked to profiles (distinct from raw telemetry)        */
/* -------------------------------------------------------------------------- */

const AGGREGATE_KEY_FIELDS = Object.freeze([
  'key', 'state', 'status', 'unit', 'reason', 'reasons', 'contexts',
  'effectiveEpisodeCount', 'distinctEpisodes', 'distinctEpisodeCount',
  'representativeCount', 'collapsedCorrelatedEpisodes', 'exposureTicks',
  'exposureSeconds', 'observationCount', 'shortEpisodeCount', 'variedSpeedBands',
  'requiresVariedSpeeds', 'requiredEffectiveEpisodes', 'minimumEpisodeTicks',
  'sourceSegments',
]);

function cloneAggregateSummary(row, assessment) {
  const summary = {};
  for (const field of AGGREGATE_KEY_FIELDS) {
    if (!hasOwn(row, field)) continue;
    const value = row[field];
    if (value === undefined) continue;
    const copied = cloneJson(value);
    if (!copied.ok) return { ok: false, code: copied.code, message: copied.message };
    summary[field] = copied.value;
  }
  if (!isBoundedId(summary.key, 128)) {
    return { ok: false, code: CODES.EVIDENCE_INVALID, message: 'aggregate evidence key row is missing key' };
  }
  if (assessment) {
    summary.confidenceAssessed = true;
    summary.confidenceState = assessment.state ?? null;
    summary.confidence = assessment.confidence ?? null;
    summary.quality = assessment.quality ?? null;
    summary.uncertainty = assessment.uncertainty ?? null;
    summary.interval = assessment.interval ?? null;
    summary.contradiction = assessment.contradiction ? {
      detected: assessment.contradiction.detected === true,
      severity: assessment.contradiction.severity ?? null,
      reason: assessment.contradiction.reason ?? null,
      interval: assessment.contradiction.interval ?? null,
    } : null;
  } else {
    summary.confidenceAssessed = false;
    summary.confidenceState = null;
    summary.confidence = null;
    summary.quality = null;
    summary.uncertainty = null;
    summary.interval = null;
    summary.contradiction = null;
  }
  return { ok: true, summary: deepFreeze(summary) };
}

/**
 * Build a frozen profile aggregate-evidence document from a PBI 294 evidence
 * ledger/read model. Raw samples/episodes are intentionally excluded: the
 * document contains per-key summaries (effective counts, quality, uncertainty,
 * source segments) bound to a profile/version identity. Optional `candidates`
 * (key -> estimator candidate) drives real confidence assessments; without a
 * candidate, quality/uncertainty stay null rather than fabricated.
 */
export function buildAggregateEvidence(source, options = {}) {
  if (!isPlainObject(options)) return reject(CODES.INVALID_OPTIONS, 'options must be a plain object');
  const allowed = ['profileId', 'versionId', 'candidates'];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) return reject(CODES.UNKNOWN_FIELD, `unknown option "${key}"`);
  }
  if (!isBoundedId(options.profileId) || !isBoundedId(options.versionId)) {
    return reject(CODES.INVALID_INPUT, 'profileId and versionId are required');
  }
  let readModel = source;
  let ledger = null;
  if (source && typeof source.readModel === 'function') {
    ledger = source;
    try {
      readModel = source.readModel();
    } catch (error) {
      return reject(CODES.EVIDENCE_INVALID, error && error.message ? error.message : 'ledger read failed');
    }
  }
  let rows;
  if (Array.isArray(readModel)) rows = readModel;
  else if (isPlainObject(readModel) && Array.isArray(readModel.keys)) rows = readModel.keys;
  else return reject(CODES.EVIDENCE_INVALID, 'evidence source must be a ledger, read model or key list');
  const candidates = options.candidates;
  let candidateMap = null;
  if (candidates !== undefined && candidates !== null) {
    if (!isPlainObject(candidates)) {
      return reject(CODES.INVALID_OPTIONS, 'candidates must be a plain object keyed by parameter');
    }
    candidateMap = candidates;
  }

  const summaries = [];
  const sourceSegments = new Set();
  const seenKeys = new Set();
  let assessedCount = 0;
  let keysWithEpisodes = 0;
  let episodes = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!isPlainObject(row)) {
      return reject(CODES.EVIDENCE_INVALID, `key evidence row ${index} must be a plain object`);
    }
    if (seenKeys.has(row.key)) {
      return reject(CODES.EVIDENCE_INVALID, `duplicate key evidence row "${row.key}"`);
    }
    seenKeys.add(row.key);
    let assessment = null;
    if (candidateMap && hasOwn(candidateMap, row.key)) {
      const candidate = candidateMap[row.key];
      try {
        if (ledger && typeof ledger.evaluateConfidence === 'function') {
          assessment = ledger.evaluateConfidence(row.key, candidate);
        } else {
          assessment = evaluateEvidenceConfidence({ key: row.key, evidence: row, candidate });
        }
      } catch (error) {
        return reject(CODES.EVIDENCE_INVALID, error && error.message ? error.message : 'confidence assessment failed');
      }
      if (!assessment || assessment.ok !== true) {
        return reject(CODES.EVIDENCE_INVALID, 'confidence assessment refused', {
          key: row.key,
          reason: assessment && assessment.reason ? assessment.reason : null,
        });
      }
      assessedCount += 1;
    }
    const cloned = cloneAggregateSummary(row, assessment);
    if (!cloned.ok) return reject(cloned.code, cloned.message);
    summaries.push(cloned.summary);
    if (Array.isArray(cloned.summary.sourceSegments)) {
      for (const segmentId of cloned.summary.sourceSegments) {
        if (isBoundedId(segmentId)) sourceSegments.add(segmentId);
      }
    }
    if ((cloned.summary.distinctEpisodes ?? 0) > 0) keysWithEpisodes += 1;
    if (isNonNegativeSafeInteger(cloned.summary.distinctEpisodes)) episodes += cloned.summary.distinctEpisodes;
  }
  summaries.sort((a, b) => compareCodeUnits(a.key, b.key));

  const body = {
    ok: true,
    code: null,
    format: SEGMENT_AGGREGATE_EVIDENCE_FORMAT,
    formatVersion: SEGMENT_AGGREGATE_EVIDENCE_FORMAT_VERSION,
    version: SEGMENT_STORAGE_VERSION,
    schemaVersion: SEGMENT_STORAGE_SCHEMA_VERSION,
    profileId: options.profileId,
    versionId: options.versionId,
    keys: summaries,
    sourceSegmentIds: [...sourceSegments].sort(compareCodeUnits),
    totals: {
      keys: summaries.length,
      keysWithEpisodes,
      episodeCount: episodes,
      assessedKeys: assessedCount,
    },
    rawTelemetryIncluded: false,
    rawEventCount: 0,
  };
  const canonical = canonicalJsonSafe(body);
  if (!canonical.ok) return reject(CODES.EVIDENCE_INVALID, canonical.message);
  const digest = fnv1a64Hex(canonical.text);
  return deepFreeze({ ...body, digest });
}

function aggregateEvidenceBodyOf(input) {
  if (!isPlainObject(input)) return null;
  if (input.evidence && isPlainObject(input.evidence) && input.evidence.format === SEGMENT_AGGREGATE_EVIDENCE_FORMAT) {
    return input.evidence;
  }
  if (input.format === SEGMENT_AGGREGATE_EVIDENCE_FORMAT) return input;
  return null;
}

function verifyAggregateEvidenceBody(body) {
  if (!isPlainObject(body)) return { ok: false, code: CODES.EVIDENCE_INVALID };
  if (body.format !== SEGMENT_AGGREGATE_EVIDENCE_FORMAT) return { ok: false, code: CODES.EVIDENCE_INVALID };
  if (body.formatVersion !== SEGMENT_AGGREGATE_EVIDENCE_FORMAT_VERSION) {
    return { ok: false, code: CODES.EVIDENCE_INVALID };
  }
  if (!isBoundedId(body.profileId) || !isBoundedId(body.versionId)) {
    return { ok: false, code: CODES.EVIDENCE_INVALID };
  }
  if (body.rawTelemetryIncluded !== false || body.rawEventCount !== 0) {
    return { ok: false, code: CODES.EVIDENCE_INVALID };
  }
  if (!Array.isArray(body.keys) || !Array.isArray(body.sourceSegmentIds)) {
    return { ok: false, code: CODES.EVIDENCE_INVALID };
  }
  for (const row of body.keys) {
    if (!isPlainObject(row) || !isBoundedId(row.key, 128)) return { ok: false, code: CODES.EVIDENCE_INVALID };
    if (hasOwn(row, 'episodes') || hasOwn(row, 'samples') || hasOwn(row, 'events')) {
      return { ok: false, code: CODES.EVIDENCE_INVALID };
    }
  }
  if (typeof body.digest !== 'string' || !HEX16.test(body.digest)) {
    return { ok: false, code: CODES.DIGEST_MISMATCH };
  }
  const withoutDigest = {};
  for (const key of Object.keys(body)) {
    if (key === 'digest') continue;
    withoutDigest[key] = body[key];
  }
  const canonical = canonicalJsonSafe(withoutDigest);
  if (!canonical.ok) return { ok: false, code: CODES.EVIDENCE_INVALID };
  if (fnv1a64Hex(canonical.text) !== body.digest) {
    return { ok: false, code: CODES.DIGEST_MISMATCH };
  }
  return { ok: true };
}

/**
 * Bind an aggregate evidence document to a profile version identity. The
 * link refuses mismatched profile/version identities and never includes raw
 * telemetry. Returns a frozen link descriptor suitable for export/profile
 * association.
 */
export function linkAggregateEvidenceToProfile(input = {}) {
  if (!isPlainObject(input)) return reject(CODES.INVALID_INPUT, 'link input must be a plain object');
  const allowed = ['profileVersion', 'aggregateEvidence'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) return reject(CODES.UNKNOWN_FIELD, `unknown field "${key}"`);
  }
  const profile = input.profileVersion;
  if (!isPlainObject(profile) || !isBoundedId(profile.profileId) || !isBoundedId(profile.versionId)) {
    return reject(CODES.INVALID_INPUT, 'profileVersion with profileId/versionId is required');
  }
  const aggregate = aggregateEvidenceBodyOf(input.aggregateEvidence);
  if (!aggregate) return reject(CODES.EVIDENCE_INVALID, 'aggregateEvidence is required');
  const verified = verifyAggregateEvidenceBody(aggregate);
  if (!verified.ok) return reject(verified.code, 'aggregate evidence is invalid');
  if (aggregate.profileId !== profile.profileId || aggregate.versionId !== profile.versionId) {
    return reject(CODES.EVIDENCE_INVALID, 'aggregate evidence belongs to another profile version');
  }
  return accept({
    status: 'LINKED',
    profileId: profile.profileId,
    versionId: profile.versionId,
    profileChecksum: typeof profile.checksum === 'string' ? profile.checksum : null,
    digest: aggregate.digest,
    sourceSegmentIds: aggregate.sourceSegmentIds,
    rawTelemetryIncluded: false,
    rawEventCount: 0,
    evidence: aggregate,
  });
}

/**
 * Persist aggregate evidence as a protected row in `segments` keyed by
 * profile/version identity. Deletion/eviction of raw telemetry never removes
 * these rows (see deleteStoredSegment/evictStoredSegments).
 */
export async function saveAggregateEvidence(repository, input) {
  const aggregate = aggregateEvidenceBodyOf(input);
  if (!aggregate) return reject(CODES.EVIDENCE_INVALID, 'aggregate evidence document is required');
  const verified = verifyAggregateEvidenceBody(aggregate);
  if (!verified.ok) return reject(verified.code, 'aggregate evidence is invalid');
  const profileId = aggregate.profileId;
  const versionId = aggregate.versionId;
  const recordId = aggregateEvidenceRecordId(profileId, versionId);
  const copied = cloneJson(aggregate);
  if (!copied.ok) return reject(copied.code, copied.message);
  const row = {
    recordId,
    kind: SEGMENT_RECORD_KINDS.AGGREGATE_EVIDENCE,
    domain: SEGMENT_DOMAINS.PROFILE_EVIDENCE,
    sessionId: null,
    status: SEGMENT_ROW_STATUSES.PROTECTED,
    protected: true,
    profileId,
    versionId,
    digest: aggregate.digest,
    evidence: copied.value,
  };
  const validation = validateRecord('segments', row);
  if (!validation.ok) return reject(validation.code, validation.message, { details: validation.details });
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readwrite',
    execute: async (tx) => {
      const existing = await tx.get('segments', recordId);
      if (existing !== undefined) {
        if (!isPlainObject(existing) || existing.kind !== SEGMENT_RECORD_KINDS.AGGREGATE_EVIDENCE
          || !canonicalEqual(existing.evidence, row.evidence)) {
          throw persistenceError(CODES.IMMUTABLE_RECORD, 'aggregate evidence already exists with different content', {
            profileId,
            versionId,
          });
        }
        return { written: false };
      }
      await tx.put('segments', row);
      return { written: true };
    },
  });
  if (!run.ok) return mapRepoFailure(run.result, { profileId, versionId });
  return accept({
    status: SEGMENT_ROW_STATUSES.PROTECTED,
    recordId,
    profileId,
    versionId,
    digest: aggregate.digest,
    written: run.result.value.written,
    deduplicated: !run.result.value.written,
    rawTelemetryIncluded: false,
    rawEventCount: 0,
    transactionStatus: run.result.status,
  });
}

/** Read aggregate evidence for one profile version (never raw telemetry). */
export async function readAggregateEvidence(repository, profileId, versionId) {
  if (!isBoundedId(profileId) || !isBoundedId(versionId)) {
    return reject(CODES.INVALID_INPUT, 'profileId and versionId are required');
  }
  const recordId = aggregateEvidenceRecordId(profileId, versionId);
  const run = await runSegmentTransaction(repository, {
    stores: ['segments'],
    mode: 'readonly',
    execute: (tx) => tx.get('segments', recordId),
  });
  if (!run.ok) return mapRepoFailure(run.result, { profileId, versionId });
  const row = run.result.value;
  if (row === undefined) {
    return deepFreeze({
      ok: false,
      status: SEGMENT_STORAGE_STATUSES.NOT_FOUND,
      code: CODES.EVIDENCE_NOT_FOUND,
      profileId,
      versionId,
      evidence: null,
    });
  }
  if (!isPlainObject(row) || row.kind !== SEGMENT_RECORD_KINDS.AGGREGATE_EVIDENCE) {
    return reject(CODES.EVIDENCE_INVALID, 'aggregate evidence row is invalid', { profileId, versionId });
  }
  const verified = verifyAggregateEvidenceBody(row.evidence);
  if (!verified.ok) {
    return reject(verified.code, 'stored aggregate evidence failed verification', { profileId, versionId });
  }
  return accept({
    status: SEGMENT_STORAGE_STATUSES.COMPLETE,
    recordId,
    profileId,
    versionId,
    digest: row.evidence.digest,
    evidence: deepFreeze(row.evidence),
    rawTelemetryIncluded: false,
    rawEventCount: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Combined storage service                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Convenience segment storage service combining the bounded write queue with
 * explicit read/verify/write/delete/evict and aggregate-evidence operations
 * over one injected PBI 337 repository. `enqueue` is tick-safe (no sync I/O);
 * `flush()` awaits queued work; reads/deletes/evictions accept explicit calls.
 */
export function createSegmentStorage(options = {}) {
  if (!isPlainObject(options)) throw makeConfigError('storage options must be a plain object', CODES.INVALID_OPTIONS);
  const repository = options.repository;
  if (!repository || typeof repository.runTransaction !== 'function') {
    throw makeConfigError('storage requires a repository with runTransaction()', CODES.INVALID_INPUT);
  }
  const queue = createSegmentWriteQueue(options);
  const payloadOptions = {
    chunkTargetBytes: queue.config.chunkTargetBytes,
    maxChunksPerSegment: queue.config.maxChunksPerSegment,
    maxSegmentBytes: queue.config.maxSegmentBytes,
    domain: queue.config.domain,
  };

  function stats() {
    return deepFreeze({
      version: SEGMENT_STORAGE_VERSION,
      schemaVersion: SEGMENT_STORAGE_SCHEMA_VERSION,
      queue: queue.stats(),
      repositoryState: typeof repository.state === 'string' ? repository.state : null,
      repositoryRole: typeof repository.role === 'string' ? repository.role : null,
    });
  }

  return Object.freeze({
    config: Object.freeze({
      maxPending: queue.config.maxPending,
      duplicatePolicy: queue.config.duplicatePolicy,
      chunkTargetBytes: payloadOptions.chunkTargetBytes,
      maxChunksPerSegment: payloadOptions.maxChunksPerSegment,
      maxSegmentBytes: payloadOptions.maxSegmentBytes,
      domain: payloadOptions.domain,
    }),
    get disposed() { return queue.disposed; },
    enqueue: queue.enqueue,
    flush: queue.flush,
    retry: queue.retry,
    abandon: queue.abandon,
    queueStats: queue.stats,
    stats,
    getStats: stats,
    prepare: (input, prepareOptions) => prepareSegmentStoragePayload(input, { ...payloadOptions, ...(prepareOptions || {}) }),
    write: (input) => writeStoredSegment(repository, input, payloadOptions),
    read: (segmentId) => readStoredSegment(repository, segmentId),
    verify: (segmentId) => verifyStoredSegment(repository, segmentId),
    delete: (segmentId) => deleteStoredSegment(repository, segmentId),
    evict: (request) => evictStoredSegments(repository, request),
    saveAggregateEvidence: (input) => saveAggregateEvidence(repository, input),
    readAggregateEvidence: (profileId, versionId) => readAggregateEvidence(repository, profileId, versionId),
    linkAggregateEvidenceToProfile,
    buildAggregateEvidence,
    dispose: () => queue.dispose(),
  });
}
