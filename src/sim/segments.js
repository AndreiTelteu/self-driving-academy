/**
 * Segment identity, headers, lifecycle and segment-ID deduplication (PBI 291).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, wall clock, timers,
 * network or unseeded randomness. A segment header is validated and frozen at
 * open: `segmentId`, `sessionId`, `worldEpoch`, `playerId`, `profileId`,
 * `learningEpoch`, `baseVersionId`, `vehicleId`, `incarnation`, vehicle class,
 * input source, mode, frozen `learningEligible`, engine/map/catalog/control
 * preference versions and `openTick`. Identity never changes mid-segment;
 * closing creates a new frozen record with `state` CLOSED or INCOMPLETE and a
 * closed close reason, preserving the original identity. Segment IDs are never
 * reused: duplicates are refused and counted; ineligible segments stay
 * readable for history/metrics but are reported explicitly and never become
 * learning evidence.
 *
 * Contract: `createSegmentLedger(options)` owns bounded retained segments,
 * bounded segment-ID deduplication and open/close lifecycle; pure helpers
 * `createSegmentHeader`, `deriveSegmentId`, `segmentChangeReason` and
 * `isLearningEligibleSegment` expose the header contract and change rules.
 */

import { TICK_HZ } from './events.js';
import { SEGMENT_CLOSE_REASONS as MODE_CLOSE_REASONS } from './modes.js';

export const SEGMENTS_VERSION = '291-segments-v1';
export const SEGMENTS_SCHEMA_VERSION = 1;
export const SEGMENTS_UNITS = 'SI';
export const SEGMENTS_TICK_HZ = TICK_HZ;
export const SEGMENTS_FIXED_DT = 1 / SEGMENTS_TICK_HZ;

export const SEGMENT_STATES = Object.freeze({
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  INCOMPLETE: 'INCOMPLETE',
});

export const SEGMENT_MODES = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});

export const SEGMENT_INPUT_SOURCES = Object.freeze({
  PLAYER: 'PLAYER',
  AUTONOMY: 'AUTONOMY',
  RECOVERY: 'RECOVERY',
  UNKNOWN: 'UNKNOWN',
});

export const SEGMENT_ELIGIBILITY_REASONS = Object.freeze({
  ELIGIBLE: 'ELIGIBLE',
  MODE_NOT_LEARNING: 'MODE_NOT_LEARNING',
  HOST_NOT_ELIGIBLE: 'HOST_NOT_ELIGIBLE',
});

/**
 * Closed close-reason vocabulary. Mode-contract reasons stay owned by
 * `src/sim/modes.js`; telemetry adds identity-change and disposal reasons.
 */
export const SEGMENT_CLOSE_REASONS = Object.freeze({
  ...MODE_CLOSE_REASONS,
  SESSION_CHANGE: 'SESSION_CHANGE',
  WORLD_CHANGE: 'WORLD_CHANGE',
  LEARNING_EPOCH_CHANGE: 'LEARNING_EPOCH_CHANGE',
  ASSIST_CHANGE: 'ASSIST_CHANGE',
  VERSION_CHANGE: 'VERSION_CHANGE',
  DISPOSED: 'DISPOSED',
  RELOAD: 'RELOAD',
  SCENARIO_RESET: 'SCENARIO_RESET',
});

export const SEGMENT_LIMITS = Object.freeze({
  idCodeUnits: 256,
  classIdCodeUnits: 64,
  versionCodeUnits: 128,
  maxRetainedSegments: 8,
  maxSeenSegmentIds: 4096,
  maxIdentityCodeUnits: 2048,
});

export const SEGMENT_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_IDENTITY: 'INVALID_IDENTITY',
  INVALID_TICK: 'INVALID_TICK',
  TICK_ORDER: 'TICK_ORDER',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_CLASS: 'INVALID_CLASS',
  INVALID_INPUT_SOURCE: 'INVALID_INPUT_SOURCE',
  INVALID_CLOSE_REASON: 'INVALID_CLOSE_REASON',
  INVALID_BASE_VERSION: 'INVALID_BASE_VERSION',
  INVALID_LEARNING_ELIGIBILITY: 'INVALID_LEARNING_ELIGIBILITY',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  DUPLICATE_SEGMENT_ID: 'DUPLICATE_SEGMENT_ID',
  SEGMENT_NOT_FOUND: 'SEGMENT_NOT_FOUND',
  SEGMENT_NOT_CLOSED: 'SEGMENT_NOT_CLOSED',
  SEGMENT_INELIGIBLE: 'SEGMENT_INELIGIBLE',
  SEGMENT_INCOMPLETE: 'SEGMENT_INCOMPLETE',
  NO_OPEN_SEGMENT: 'NO_OPEN_SEGMENT',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  DISPOSED: 'DISPOSED',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ID_BY_KEYS = Object.freeze(Object.keys(SEGMENT_MODES));
const INPUT_SOURCE_VALUES = Object.freeze(Object.values(SEGMENT_INPUT_SOURCES));
const CLOSE_REASON_VALUES = Object.freeze(Object.values(SEGMENT_CLOSE_REASONS));
const REQUIRED_HEADER_FIELDS = Object.freeze([
  'sessionId', 'worldEpoch', 'playerId', 'profileId', 'learningEpoch',
  'vehicleId', 'incarnation', 'classId', 'inputSource', 'mode',
  'engineVersion', 'mapVersion', 'catalogVersion', 'controlPreferencesVersion',
  'openTick',
]);
const ALLOWED_HEADER_FIELDS = Object.freeze([
  ...REQUIRED_HEADER_FIELDS,
  'segmentId', 'baseVersionId', 'learningEligible',
]);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBoundedId(value, maxLength = SEGMENT_LIMITS.idCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNullableBoundedId(value, maxLength = SEGMENT_LIMITS.idCodeUnits) {
  return value === null || isBoundedId(value, maxLength);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: SEGMENT_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: SEGMENT_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: SEGMENT_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: SEGMENT_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: SEGMENT_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: SEGMENT_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: SEGMENT_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: SEGMENT_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, desc.value);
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

function refuse(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return Object.freeze(out);
}

function allow(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return Object.freeze(out);
}

function makeConfigError(message, reason, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

/* -------------------------------------------------------------------------- */
/* Deterministic segment identity                                             */
/* -------------------------------------------------------------------------- */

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

/**
 * Deterministic segment ID from the frozen identity fields plus the monotonic
 * sequence ordinal. Sequence never resets inside a ledger instance, so the ID
 * cannot be reused even when identity and tick repeat across a restart.
 */
export function deriveSegmentId(identity, sequence = 0) {
  if (!isNonNegativeSafeInteger(sequence)) {
    throw makeConfigError('sequence must be a non-negative safe integer', SEGMENT_REASONS.INVALID_FIELD, RangeError);
  }
  if (!identity || typeof identity !== 'object') {
    throw makeConfigError('identity is required', SEGMENT_REASONS.INVALID_IDENTITY, TypeError);
  }
  const canonical = [
    String(identity.sessionId ?? ''),
    String(identity.worldEpoch ?? ''),
    String(identity.learningEpoch ?? ''),
    String(identity.profileId ?? ''),
    String(identity.baseVersionId ?? ''),
    String(identity.vehicleId ?? ''),
    String(identity.incarnation ?? ''),
    String(identity.classId ?? ''),
    String(identity.inputSource ?? ''),
    String(identity.mode ?? ''),
    String(identity.engineVersion ?? ''),
    String(identity.mapVersion ?? ''),
    String(identity.catalogVersion ?? ''),
    String(identity.controlPreferencesVersion ?? ''),
    String(identity.openTick ?? ''),
  ].join('\u0000');
  return `seg291-v1:${sequence.toString(36)}:${fnv1a64Hex(canonical)}`;
}

/* -------------------------------------------------------------------------- */
/* Header validation and frozen records                                       */
/* -------------------------------------------------------------------------- */

function buildHeaderRecord(fields) {
  return deepFreeze({
    version: SEGMENTS_SCHEMA_VERSION,
    segmentId: fields.segmentId,
    sessionId: fields.sessionId,
    worldEpoch: fields.worldEpoch,
    playerId: fields.playerId,
    profileId: fields.profileId,
    learningEpoch: fields.learningEpoch,
    baseVersionId: fields.baseVersionId,
    vehicleId: fields.vehicleId,
    incarnation: fields.incarnation,
    classId: fields.classId,
    inputSource: fields.inputSource,
    mode: fields.mode,
    learningEligible: fields.learningEligible,
    eligibilityReason: fields.eligibilityReason,
    engineVersion: fields.engineVersion,
    mapVersion: fields.mapVersion,
    catalogVersion: fields.catalogVersion,
    controlPreferencesVersion: fields.controlPreferencesVersion,
    openTick: fields.openTick,
    closeTick: null,
    closeReason: null,
    state: SEGMENT_STATES.OPEN,
  });
}

/**
 * Validate a raw segment header descriptor and return a frozen open segment
 * header. `options.sequence` feeds deterministic ID derivation when
 * `segmentId` is not explicitly supplied. Validation never invokes accessors
 * and refuses unknown or malformed fields with closed codes.
 */
export function createSegmentHeader(input, options = {}) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field });
  for (const name of inspected.names) {
    if (!ALLOWED_HEADER_FIELDS.includes(name)) {
      return refuse(SEGMENT_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  for (const name of REQUIRED_HEADER_FIELDS) {
    if (!inspected.fields.has(name)) {
      return refuse(SEGMENT_REASONS.MISSING_FIELD, { field: name });
    }
  }
  const value = (name) => inspected.fields.get(name);

  const sessionId = value('sessionId');
  if (!isBoundedId(sessionId)) return refuse(SEGMENT_REASONS.INVALID_IDENTITY, { field: 'sessionId' });
  const playerId = value('playerId');
  if (!isBoundedId(playerId)) return refuse(SEGMENT_REASONS.INVALID_IDENTITY, { field: 'playerId' });
  const profileId = value('profileId');
  if (!isBoundedId(profileId)) return refuse(SEGMENT_REASONS.INVALID_IDENTITY, { field: 'profileId' });
  const vehicleId = value('vehicleId');
  if (!isBoundedId(vehicleId)) return refuse(SEGMENT_REASONS.INVALID_IDENTITY, { field: 'vehicleId' });
  const classId = value('classId');
  if (!isBoundedId(classId, SEGMENT_LIMITS.classIdCodeUnits)) {
    return refuse(SEGMENT_REASONS.INVALID_CLASS, { field: 'classId' });
  }
  const worldEpoch = value('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) return refuse(SEGMENT_REASONS.INVALID_FIELD, { field: 'worldEpoch' });
  const learningEpoch = value('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) return refuse(SEGMENT_REASONS.INVALID_FIELD, { field: 'learningEpoch' });
  const incarnation = value('incarnation');
  if (!isNonNegativeSafeInteger(incarnation)) return refuse(SEGMENT_REASONS.INVALID_FIELD, { field: 'incarnation' });
  const openTick = value('openTick');
  if (!isNonNegativeSafeInteger(openTick)) return refuse(SEGMENT_REASONS.INVALID_TICK, { field: 'openTick' });

  const mode = value('mode');
  if (typeof mode !== 'string' || !ID_BY_KEYS.includes(mode)) {
    return refuse(SEGMENT_REASONS.INVALID_MODE, { field: 'mode' });
  }
  const inputSource = value('inputSource');
  if (typeof inputSource !== 'string' || !INPUT_SOURCE_VALUES.includes(inputSource)) {
    return refuse(SEGMENT_REASONS.INVALID_INPUT_SOURCE, { field: 'inputSource' });
  }
  const baseVersionRaw = inspected.fields.has('baseVersionId') ? value('baseVersionId') : null;
  if (!isNullableBoundedId(baseVersionRaw)) {
    return refuse(SEGMENT_REASONS.INVALID_BASE_VERSION, { field: 'baseVersionId' });
  }
  if (mode === SEGMENT_MODES.LEARNING && baseVersionRaw === null) {
    return refuse(SEGMENT_REASONS.INVALID_BASE_VERSION, { field: 'baseVersionId' });
  }
  const baseVersionId = baseVersionRaw;

  let requestedEligible = false;
  if (inspected.fields.has('learningEligible')) {
    const rawEligible = value('learningEligible');
    if (typeof rawEligible !== 'boolean') {
      return refuse(SEGMENT_REASONS.INVALID_LEARNING_ELIGIBILITY, { field: 'learningEligible' });
    }
    requestedEligible = rawEligible;
  }
  const learningEligible = mode === SEGMENT_MODES.LEARNING && requestedEligible === true;
  const eligibilityReason = mode !== SEGMENT_MODES.LEARNING
    ? SEGMENT_ELIGIBILITY_REASONS.MODE_NOT_LEARNING
    : (learningEligible ? SEGMENT_ELIGIBILITY_REASONS.ELIGIBLE : SEGMENT_ELIGIBILITY_REASONS.HOST_NOT_ELIGIBLE);

  for (const name of ['engineVersion', 'mapVersion', 'catalogVersion', 'controlPreferencesVersion']) {
    if (!isBoundedId(value(name), SEGMENT_LIMITS.versionCodeUnits)) {
      return refuse(SEGMENT_REASONS.INVALID_FIELD, { field: name });
    }
  }

  let sequence = 0;
  if (options && typeof options === 'object' && options.sequence !== undefined) {
    if (!isNonNegativeSafeInteger(options.sequence)) {
      return refuse(SEGMENT_REASONS.INVALID_OPTIONS, { field: 'sequence' });
    }
    sequence = options.sequence;
  }

  let segmentId;
  if (inspected.fields.has('segmentId')) {
    segmentId = value('segmentId');
    if (!isBoundedId(segmentId)) {
      return refuse(SEGMENT_REASONS.INVALID_IDENTITY, { field: 'segmentId' });
    }
  } else {
    segmentId = deriveSegmentId({
      sessionId,
      worldEpoch,
      learningEpoch,
      profileId,
      baseVersionId,
      vehicleId,
      incarnation,
      classId,
      inputSource,
      mode,
      engineVersion: value('engineVersion'),
      mapVersion: value('mapVersion'),
      catalogVersion: value('catalogVersion'),
      controlPreferencesVersion: value('controlPreferencesVersion'),
      openTick,
    }, sequence);
  }

  const header = buildHeaderRecord({
    segmentId,
    sessionId,
    worldEpoch,
    playerId,
    profileId,
    learningEpoch,
    baseVersionId,
    vehicleId,
    incarnation,
    classId,
    inputSource,
    mode,
    learningEligible,
    eligibilityReason,
    engineVersion: value('engineVersion'),
    mapVersion: value('mapVersion'),
    catalogVersion: value('catalogVersion'),
    controlPreferencesVersion: value('controlPreferencesVersion'),
    openTick,
  });
  return allow({ header, segment: header });
}

function closeHeaderRecord(header, closeTick, closeReason, state) {
  return deepFreeze({
    version: header.version,
    segmentId: header.segmentId,
    sessionId: header.sessionId,
    worldEpoch: header.worldEpoch,
    playerId: header.playerId,
    profileId: header.profileId,
    learningEpoch: header.learningEpoch,
    baseVersionId: header.baseVersionId,
    vehicleId: header.vehicleId,
    incarnation: header.incarnation,
    classId: header.classId,
    inputSource: header.inputSource,
    mode: header.mode,
    learningEligible: header.learningEligible,
    eligibilityReason: header.eligibilityReason,
    engineVersion: header.engineVersion,
    mapVersion: header.mapVersion,
    catalogVersion: header.catalogVersion,
    controlPreferencesVersion: header.controlPreferencesVersion,
    openTick: header.openTick,
    closeTick,
    closeReason,
    state,
  });
}

/** A segment is learning-eligible only if LEARNING and host-eligible at open. */
export function isLearningEligibleSegment(segment) {
  return segment !== null
    && typeof segment === 'object'
    && segment.mode === SEGMENT_MODES.LEARNING
    && segment.learningEligible === true;
}

/** A segment may feed learning only when CLOSED (not INCOMPLETE) and eligible. */
export function isClosedLearningSegment(segment) {
  return isLearningEligibleSegment(segment) && segment.state === SEGMENT_STATES.CLOSED;
}

/**
 * Identity change classifier: compares an existing segment header/record with
 * a new descriptor and returns the closed reason that requires a new segment
 * at the accepted tick, or null when identity is unchanged. Fields are
 * compared in deterministic priority order.
 */
export function segmentChangeReason(previous, next) {
  if (!previous || typeof previous !== 'object' || !next || typeof next !== 'object') return null;
  if (previous.sessionId !== next.sessionId) return SEGMENT_CLOSE_REASONS.SESSION_CHANGE;
  if (previous.worldEpoch !== next.worldEpoch) return SEGMENT_CLOSE_REASONS.WORLD_CHANGE;
  if (previous.vehicleId !== next.vehicleId
    || previous.incarnation !== next.incarnation
    || previous.classId !== next.classId) {
    return SEGMENT_CLOSE_REASONS.VEHICLE_SWITCH;
  }
  if (previous.profileId !== next.profileId || previous.baseVersionId !== next.baseVersionId) {
    return SEGMENT_CLOSE_REASONS.PROFILE_CHANGE;
  }
  if (previous.learningEpoch !== next.learningEpoch) {
    return SEGMENT_CLOSE_REASONS.LEARNING_EPOCH_CHANGE;
  }
  if (previous.mode !== next.mode || previous.inputSource !== next.inputSource) {
    return SEGMENT_CLOSE_REASONS.MODE_CHANGE;
  }
  if (previous.controlPreferencesVersion !== next.controlPreferencesVersion) {
    return SEGMENT_CLOSE_REASONS.ASSIST_CHANGE;
  }
  if (previous.engineVersion !== next.engineVersion
    || previous.mapVersion !== next.mapVersion
    || previous.catalogVersion !== next.catalogVersion) {
    return SEGMENT_CLOSE_REASONS.VERSION_CHANGE;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Segment ledger                                                             */
/* -------------------------------------------------------------------------- */

function normalizeLedgerOptions(options) {
  let maxRetained = SEGMENT_LIMITS.maxRetainedSegments;
  let maxSeen = SEGMENT_LIMITS.maxSeenSegmentIds;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options);
    if (!inspected.ok) throw makeConfigError('segment ledger options must be a plain object', inspected.reason, TypeError);
    for (const name of inspected.names) {
      if (name !== 'maxRetained' && name !== 'maxSeen') {
        throw makeConfigError(`unknown segment ledger option "${name}"`, SEGMENT_REASONS.UNKNOWN_FIELD, TypeError);
      }
    }
    if (inspected.fields.has('maxRetained')) {
      maxRetained = inspected.fields.get('maxRetained');
      if (!Number.isSafeInteger(maxRetained) || maxRetained < 1 || maxRetained > SEGMENT_LIMITS.maxRetainedSegments) {
        throw makeConfigError(
          `maxRetained must be an integer in 1..${SEGMENT_LIMITS.maxRetainedSegments}`,
          SEGMENT_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (inspected.fields.has('maxSeen')) {
      maxSeen = inspected.fields.get('maxSeen');
      if (!Number.isSafeInteger(maxSeen) || maxSeen < 8 || maxSeen > SEGMENT_LIMITS.maxSeenSegmentIds) {
        throw makeConfigError(
          `maxSeen must be an integer in 8..${SEGMENT_LIMITS.maxSeenSegmentIds}`,
          SEGMENT_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
  }
  return Object.freeze({ maxRetained, maxSeen });
}

function emptyCounters() {
  return {
    segmentsOpened: 0,
    segmentsClosed: 0,
    segmentsIncomplete: 0,
    segmentsEvicted: 0,
    duplicateSegments: 0,
    eligibleSegments: 0,
    ineligibleSegments: 0,
    learningSegments: 0,
    manualSegments: 0,
    autoSegments: 0,
    dedupEvictions: 0,
  };
}

function copyCounters(counters) {
  return Object.freeze({ ...counters });
}

function validateRestoredRecord(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return null;
  const fields = inspected.fields;
  const state = fields.get('state');
  if (!Object.values(SEGMENT_STATES).includes(state)) return null;
  if (!isBoundedId(fields.get('segmentId'))) return null;
  const descriptor = {};
  for (const name of ALLOWED_HEADER_FIELDS) {
    if (fields.has(name)) descriptor[name] = fields.get(name);
  }
  const built = createSegmentHeader(descriptor, { sequence: 0 });
  if (!built.ok) return null;
  const header = built.header;
  const closeTick = fields.has('closeTick') ? fields.get('closeTick') : null;
  const closeReason = fields.has('closeReason') ? fields.get('closeReason') : null;
  if (state === SEGMENT_STATES.OPEN) {
    if (closeTick !== null || closeReason !== null) return null;
    return header;
  }
  if (!isNonNegativeSafeInteger(closeTick) || closeTick < header.openTick) return null;
  if (typeof closeReason !== 'string' || !CLOSE_REASON_VALUES.includes(closeReason)) return null;
  const expectedState = closeReason === SEGMENT_CLOSE_REASONS.INCOMPLETE
    || closeReason === SEGMENT_CLOSE_REASONS.RELOAD
    ? SEGMENT_STATES.INCOMPLETE
    : SEGMENT_STATES.CLOSED;
  if (state !== expectedState) return null;
  return closeHeaderRecord(header, closeTick, closeReason, state);
}

/**
 * Create a bounded segment ledger: one open segment at a time, at most
 * `maxRetained` (default 8, hard cap 8) retained segment records, bounded
 * segment-ID dedup memory (`maxSeen`, default 4096) and explicit duplicate /
 * eviction / eligibility counters. Constructor options throw on malformed
 * configuration; runtime methods return frozen outcomes with closed codes.
 */
export function createSegmentLedger(options) {
  const config = normalizeLedgerOptions(options);
  let state = {
    entries: new Map(),
    order: [],
    openSegmentId: null,
    seenIds: new Set(),
    seenOrder: [],
    sequence: 0,
    counters: emptyCounters(),
    disposed: false,
  };

  function copyRecord(record) {
    if (!record) return null;
    return deepFreeze({
      version: record.version,
      segmentId: record.segmentId,
      sessionId: record.sessionId,
      worldEpoch: record.worldEpoch,
      playerId: record.playerId,
      profileId: record.profileId,
      learningEpoch: record.learningEpoch,
      baseVersionId: record.baseVersionId,
      vehicleId: record.vehicleId,
      incarnation: record.incarnation,
      classId: record.classId,
      inputSource: record.inputSource,
      mode: record.mode,
      learningEligible: record.learningEligible,
      eligibilityReason: record.eligibilityReason,
      engineVersion: record.engineVersion,
      mapVersion: record.mapVersion,
      catalogVersion: record.catalogVersion,
      controlPreferencesVersion: record.controlPreferencesVersion,
      openTick: record.openTick,
      closeTick: record.closeTick,
      closeReason: record.closeReason,
      state: record.state,
    });
  }

  function addSeen(segmentId) {
    if (state.seenIds.has(segmentId)) return;
    state.seenIds.add(segmentId);
    state.seenOrder.push(segmentId);
    while (state.seenOrder.length > config.maxSeen) {
      const evicted = state.seenOrder.shift();
      state.seenIds.delete(evicted);
      state.counters.dedupEvictions += 1;
    }
  }

  function pruneRetained() {
    while (state.entries.size > config.maxRetained) {
      const victimIndex = state.order.findIndex((id) => id !== state.openSegmentId);
      if (victimIndex === -1) break;
      const [victimId] = state.order.splice(victimIndex, 1);
      state.entries.delete(victimId);
      state.counters.segmentsEvicted += 1;
    }
  }

  function openSegment(input, closeReason) {
    if (state.disposed) return refuse(SEGMENT_REASONS.DISPOSED);
    let resolvedReason = SEGMENT_CLOSE_REASONS.MODE_CHANGE;
    if (closeReason !== undefined) {
      if (typeof closeReason !== 'string' || !CLOSE_REASON_VALUES.includes(closeReason)) {
        return refuse(SEGMENT_REASONS.INVALID_CLOSE_REASON, { field: 'closeReason' });
      }
      resolvedReason = closeReason;
    }
    const previousOpen = state.openSegmentId ? state.entries.get(state.openSegmentId) : null;
    const built = createSegmentHeader(input, { sequence: state.sequence + 1 });
    if (!built.ok) return built;
    const candidate = built.header;
    if (previousOpen && candidate.openTick < previousOpen.openTick) {
      return refuse(SEGMENT_REASONS.TICK_ORDER, {
        field: 'openTick',
        openTick: candidate.openTick,
        previousOpenTick: previousOpen.openTick,
      });
    }
    if (state.seenIds.has(candidate.segmentId)) {
      state.counters.duplicateSegments += 1;
      return refuse(SEGMENT_REASONS.DUPLICATE_SEGMENT_ID, {
        segmentId: candidate.segmentId,
        duplicate: true,
      });
    }

    let closedSegment = null;
    if (previousOpen) {
      const closedState = resolvedReason === SEGMENT_CLOSE_REASONS.INCOMPLETE
        || resolvedReason === SEGMENT_CLOSE_REASONS.RELOAD
        ? SEGMENT_STATES.INCOMPLETE
        : SEGMENT_STATES.CLOSED;
      const closed = closeHeaderRecord(
        previousOpen,
        candidate.openTick,
        resolvedReason,
        closedState,
      );
      state.entries.set(previousOpen.segmentId, closed);
      state.counters.segmentsClosed += 1;
      if (closed.state === SEGMENT_STATES.INCOMPLETE) state.counters.segmentsIncomplete += 1;
      closedSegment = copyRecord(closed);
    }

    state.sequence += 1;
    state.entries.set(candidate.segmentId, candidate);
    state.order.push(candidate.segmentId);
    state.openSegmentId = candidate.segmentId;
    addSeen(candidate.segmentId);
    state.counters.segmentsOpened += 1;
    if (candidate.learningEligible) state.counters.eligibleSegments += 1;
    else state.counters.ineligibleSegments += 1;
    if (candidate.mode === SEGMENT_MODES.LEARNING) state.counters.learningSegments += 1;
    else if (candidate.mode === SEGMENT_MODES.MANUAL) state.counters.manualSegments += 1;
    else state.counters.autoSegments += 1;
    pruneRetained();

    return allow({
      segment: copyRecord(candidate),
      closedSegment,
    });
  }

  function closeSegmentInternal(reason, closeTick) {
    if (state.disposed) return refuse(SEGMENT_REASONS.DISPOSED);
    if (typeof reason !== 'string' || !CLOSE_REASON_VALUES.includes(reason)) {
      return refuse(SEGMENT_REASONS.INVALID_CLOSE_REASON, { field: 'closeReason' });
    }
    if (!state.openSegmentId) return refuse(SEGMENT_REASONS.NO_OPEN_SEGMENT);
    const open = state.entries.get(state.openSegmentId);
    if (!isNonNegativeSafeInteger(closeTick) || closeTick < open.openTick) {
      return refuse(SEGMENT_REASONS.INVALID_TICK, { field: 'closeTick' });
    }
    const closedState = reason === SEGMENT_CLOSE_REASONS.INCOMPLETE
      || reason === SEGMENT_CLOSE_REASONS.RELOAD
      ? SEGMENT_STATES.INCOMPLETE
      : SEGMENT_STATES.CLOSED;
    const closed = closeHeaderRecord(open, closeTick, reason, closedState);
    state.entries.set(open.segmentId, closed);
    state.openSegmentId = null;
    state.counters.segmentsClosed += 1;
    if (closedState === SEGMENT_STATES.INCOMPLETE) state.counters.segmentsIncomplete += 1;
    return allow({ segment: copyRecord(closed) });
  }

  function closeSegment(reason, closeTick) {
    return closeSegmentInternal(reason, closeTick);
  }

  function incompleteSegment(closeTick, reason) {
    const resolvedReason = reason === undefined ? SEGMENT_CLOSE_REASONS.INCOMPLETE : reason;
    return closeSegmentInternal(resolvedReason, closeTick);
  }

  function getSegment(segmentId) {
    if (state.disposed) return null;
    if (!isBoundedId(segmentId)) return null;
    const record = state.entries.get(segmentId);
    return record ? copyRecord(record) : null;
  }

  function getOpenSegment() {
    if (state.disposed || !state.openSegmentId) return null;
    return getSegment(state.openSegmentId);
  }

  function listSegments() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const id of state.order) {
      const record = state.entries.get(id);
      if (record) out.push(copyRecord(record));
    }
    return Object.freeze(out);
  }

  function summaries() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const record of listSegments()) {
      out.push(deepFreeze({
        segmentId: record.segmentId,
        state: record.state,
        mode: record.mode,
        inputSource: record.inputSource,
        learningEligible: record.learningEligible,
        eligibilityReason: record.eligibilityReason,
        sessionId: record.sessionId,
        worldEpoch: record.worldEpoch,
        learningEpoch: record.learningEpoch,
        profileId: record.profileId,
        baseVersionId: record.baseVersionId,
        vehicleId: record.vehicleId,
        incarnation: record.incarnation,
        classId: record.classId,
        openTick: record.openTick,
        closeTick: record.closeTick,
        closeReason: record.closeReason,
      }));
    }
    return Object.freeze(out);
  }

  function stats() {
    return deepFreeze({
      version: SEGMENTS_VERSION,
      schemaVersion: SEGMENTS_SCHEMA_VERSION,
      units: SEGMENTS_UNITS,
      tickHz: SEGMENTS_TICK_HZ,
      retainedSegments: state.disposed ? 0 : state.entries.size,
      openSegmentId: state.disposed ? null : state.openSegmentId,
      seenSegmentIds: state.disposed ? 0 : state.seenIds.size,
      sequence: state.sequence,
      disposed: state.disposed,
      ...copyCounters(state.counters),
    });
  }

  function snapshot() {
    const entries = [];
    if (!state.disposed) {
      for (const id of state.order) {
        const record = state.entries.get(id);
        if (record) entries.push(copyRecord(record));
      }
    }
    return deepFreeze({
      version: SEGMENTS_VERSION,
      schemaVersion: SEGMENTS_SCHEMA_VERSION,
      config: { ...config },
      entries,
      openSegmentId: state.disposed ? null : state.openSegmentId,
      seenIds: state.disposed ? [] : [...state.seenOrder],
      sequence: state.sequence,
      counters: { ...state.counters },
      disposed: state.disposed,
    });
  }

  function restore(snapshotInput) {
    if (state.disposed) return refuse(SEGMENT_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(snapshotInput);
    if (!inspected.ok) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    const snap = inspected.fields;
    const allowedSnapshotFields = new Set([
      'version', 'schemaVersion', 'config', 'entries', 'openSegmentId',
      'seenIds', 'sequence', 'counters', 'disposed',
    ]);
    for (const name of inspected.names) {
      if (!allowedSnapshotFields.has(name)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    if (snap.get('version') !== SEGMENTS_VERSION
      || snap.get('schemaVersion') !== SEGMENTS_SCHEMA_VERSION) {
      return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    if (snap.get('disposed') === true) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    const rawConfig = snap.get('config');
    if (rawConfig !== null && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
      if (rawConfig.maxRetained !== config.maxRetained || rawConfig.maxSeen !== config.maxSeen) {
        return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
      }
      if (Object.keys(rawConfig).length !== 2) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    } else {
      return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    const sequence = snap.get('sequence');
    if (!isNonNegativeSafeInteger(sequence)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    const rawEntries = snap.get('entries');
    const rawSeen = snap.get('seenIds');
    const rawCounters = snap.get('counters');
    const openSegmentId = snap.get('openSegmentId');
    if (!Array.isArray(rawEntries) || rawEntries.length > config.maxRetained) {
      return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    if (!Array.isArray(rawSeen) || rawSeen.length > config.maxSeen) {
      return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    if (rawCounters === null || typeof rawCounters !== 'object' || Array.isArray(rawCounters)) {
      return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    const nextEntries = new Map();
    const nextOrder = [];
    let openCount = 0;
    for (const raw of rawEntries) {
      const record = validateRestoredRecord(raw);
      if (!record) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
      if (nextEntries.has(record.segmentId)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
      if (record.state === SEGMENT_STATES.OPEN) openCount += 1;
      nextEntries.set(record.segmentId, record);
      nextOrder.push(record.segmentId);
    }
    if (openCount > 1) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    const actualOpen = nextOrder.find((id) => nextEntries.get(id).state === SEGMENT_STATES.OPEN) ?? null;
    if (openSegmentId !== actualOpen) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    const nextSeen = new Set();
    for (const id of rawSeen) {
      if (!isBoundedId(id) || nextSeen.has(id)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
      nextSeen.add(id);
    }
    for (const id of nextOrder) {
      if (!nextSeen.has(id)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
    }
    const nextCounters = emptyCounters();
    for (const key of Object.keys(nextCounters)) {
      const value = rawCounters[key];
      if (!isNonNegativeSafeInteger(value)) return refuse(SEGMENT_REASONS.INVALID_SNAPSHOT);
      nextCounters[key] = value;
    }
    state = {
      entries: nextEntries,
      order: nextOrder,
      openSegmentId: actualOpen,
      seenIds: nextSeen,
      seenOrder: [...rawSeen],
      sequence,
      counters: nextCounters,
      disposed: false,
    };
    return allow({ restored: true, segments: nextOrder.length });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    }
    state.disposed = true;
    state.entries.clear();
    state.order = [];
    state.openSegmentId = null;
    state.seenIds.clear();
    state.seenOrder = [];
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    get maxRetained() { return config.maxRetained; },
    get maxSeen() { return config.maxSeen; },
    get openSegment() { return getOpenSegment(); },
    get disposed() { return state.disposed; },
    openSegment,
    closeSegment,
    incompleteSegment,
    getSegment,
    getOpenSegment,
    listSegments,
    summaries,
    stats,
    snapshot,
    restore,
    dispose,
  });
}

export function compareSegmentIds(a, b) {
  return compareCodeUnits(String(a), String(b));
}
