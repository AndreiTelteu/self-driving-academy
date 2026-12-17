/**
 * Telemetry foundation (PBI 291): 20 Hz fixed-tick sample recorder, artifact
 * filtering for partial segments and vehicle-class normalization.
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network, `Math.random` or per-tick JSON. Every sample and artifact
 * carries the authoritative 120 Hz fixed tick; frames, HUD state and real time
 * never enter identity, cadence or durations (`ticks / 120`, `ceil(s × 120)`).
 * The tick recorder stores bounded columnar typed arrays (4096 samples × 114 B
 * default, at most 8 retained segments / 8 MiB budget) with explicit
 * `DROP_OLDEST` or `DROP_NEWEST` overflow policy and reported drop/refusal
 * counters. Segments delegate header/identity/dedup to `src/sim/segments.js`.
 * The artifact filter splits a window at the first authoritative artifact,
 * keeps only the pre-artifact prefix usable and fails closed on incomplete
 * sources or missing samples. Normalization divides acceleration, braking and
 * lateral demand by the vehicle's own class ceiling, produces p90 per channel,
 * one aggressiveness scalar, raw SI diagnostics and class-independent intent
 * fractions, refuses ineligible/truncated/incomplete windows and marks
 * sustained saturation `CAPABILITY_LIMITED` as a lower bound only.
 *
 * Contract: `createTickRecorder(options)` owns bounded samples/segments with
 * open/close/read/snapshot/restore; `createArtifactFilter(options)` and
 * `classifyArtifactWindow(input)` own artifact detection and prefix degrees;
 * `normalizeTelemetryWindow(input)` and `projectNormalizedDemand(result,
 * referenceClass)` own class normalization without publishing any profile.
 */

import { TICK_HZ, ANALYSIS_CADENCE_TICKS } from './events.js';
import {
  SEGMENT_CLOSE_REASONS,
  SEGMENT_INPUT_SOURCES,
  SEGMENT_LIMITS,
  SEGMENT_MODES,
  SEGMENT_REASONS,
  SEGMENT_STATES,
  createSegmentHeader,
  createSegmentLedger,
  isClosedLearningSegment,
  isLearningEligibleSegment,
} from './segments.js';

export const TELEMETRY_VERSION = '291-telemetry-v1';
export const TELEMETRY_SCHEMA_VERSION = 1;
export const TELEMETRY_UNITS = 'SI';
export const TELEMETRY_TICK_HZ = TICK_HZ;
export const TELEMETRY_FIXED_DT = 1 / TELEMETRY_TICK_HZ;
export const SAMPLE_CADENCE_TICKS = ANALYSIS_CADENCE_TICKS;
export const SAMPLE_HZ = TELEMETRY_TICK_HZ / SAMPLE_CADENCE_TICKS;
export const SAMPLE_DENSE_BYTES = 114;

export const RECORDER_LIMITS = Object.freeze({
  defaultSamples: 4096,
  maxSamples: 65536,
  defaultSegments: 8,
  maxSegments: 8,
  defaultSeenSegmentIds: 1024,
  maxSeenSegmentIds: SEGMENT_LIMITS.maxSeenSegmentIds,
  defaultBytes: 8 * 1024 * 1024,
  maxBytes: 8 * 1024 * 1024,
  sampleBytes: SAMPLE_DENSE_BYTES,
  maxIdentityEntries: 255,
  maxIdentityCodeUnits: 128,
  maxClassEntries: 7,
  maxClassIdCodeUnits: 64,
});

export const OVERFLOW_POLICIES = Object.freeze({
  DROP_OLDEST: 'DROP_OLDEST',
  DROP_NEWEST: 'DROP_NEWEST',
});

export const ROAD_KINDS = Object.freeze({
  UNKNOWN: 'UNKNOWN',
  URBAN: 'URBAN',
  RESIDENTIAL: 'RESIDENTIAL',
  OTHER: 'OTHER',
});

export const SIGNAL_PHASES = Object.freeze({
  NONE: 'NONE',
  RED: 'RED',
  YELLOW: 'YELLOW',
  GREEN: 'GREEN',
});

export const RIDE_PHASES = Object.freeze({
  NONE: 'NONE',
  FREE: 'FREE',
  TO_PICKUP: 'TO_PICKUP',
  PICKUP: 'PICKUP',
  TO_DROPOFF: 'TO_DROPOFF',
  DROPOFF: 'DROPOFF',
  BLOCKED: 'BLOCKED',
  UNKNOWN: 'UNKNOWN',
});

export const TELEMETRY_REASONS = Object.freeze({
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
  OFF_CADENCE: 'OFF_CADENCE',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_INPUT_SOURCE: 'INVALID_INPUT_SOURCE',
  INVALID_ROAD_KIND: 'INVALID_ROAD_KIND',
  INVALID_SIGNAL_PHASE: 'INVALID_SIGNAL_PHASE',
  INVALID_RIDE_PHASE: 'INVALID_RIDE_PHASE',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_CAPABILITY: 'INVALID_CAPABILITY',
  INVALID_CLASS: 'INVALID_CLASS',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  MODE_MISMATCH: 'MODE_MISMATCH',
  INPUT_SOURCE_MISMATCH: 'INPUT_SOURCE_MISMATCH',
  CLASS_MISMATCH: 'CLASS_MISMATCH',
  NO_OPEN_SEGMENT: 'NO_OPEN_SEGMENT',
  SEGMENT_NOT_FOUND: 'SEGMENT_NOT_FOUND',
  SEGMENT_NOT_CLOSED: 'SEGMENT_NOT_CLOSED',
  SEGMENT_INELIGIBLE: 'SEGMENT_INELIGIBLE',
  SEGMENT_INCOMPLETE: 'SEGMENT_INCOMPLETE',
  DUPLICATE_SEGMENT_ID: 'DUPLICATE_SEGMENT_ID',
  OVERFLOW_DROP_NEWEST: 'OVERFLOW_DROP_NEWEST',
  OVERFLOW_DROP_OLDEST: 'OVERFLOW_DROP_OLDEST',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  CLASS_LIMIT: 'CLASS_LIMIT',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  DISPOSED: 'DISPOSED',
});

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ROAD_KIND_VALUES = Object.freeze(Object.values(ROAD_KINDS));
const SIGNAL_PHASE_VALUES = Object.freeze(Object.values(SIGNAL_PHASES));
const RIDE_PHASE_VALUES = Object.freeze(Object.values(RIDE_PHASES));
const MODE_VALUES = Object.freeze(Object.values(SEGMENT_MODES));
const INPUT_SOURCE_VALUES = Object.freeze(Object.values(SEGMENT_INPUT_SOURCES));
const OVERFLOW_VALUES = Object.freeze(Object.values(OVERFLOW_POLICIES));

const MODE_CODE = Object.freeze({ AUTO: 0, MANUAL: 1, LEARNING: 2 });
const INPUT_SOURCE_CODE = Object.freeze({ PLAYER: 0, AUTONOMY: 1, RECOVERY: 2, UNKNOWN: 3 });
const ROAD_KIND_CODE = Object.freeze({ UNKNOWN: 0, URBAN: 1, RESIDENTIAL: 2, OTHER: 3 });
const SIGNAL_PHASE_CODE = Object.freeze({ NONE: 0, RED: 1, YELLOW: 2, GREEN: 3 });
const RIDE_PHASE_ORDER = Object.freeze([
  'NONE', 'FREE', 'TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF', 'BLOCKED', 'UNKNOWN',
]);
const MODE_BY_CODE = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const INPUT_SOURCE_BY_CODE = Object.freeze(['PLAYER', 'AUTONOMY', 'RECOVERY', 'UNKNOWN']);
const ROAD_KIND_BY_CODE = Object.freeze(['UNKNOWN', 'URBAN', 'RESIDENTIAL', 'OTHER']);
const SIGNAL_PHASE_BY_CODE = Object.freeze(['NONE', 'RED', 'YELLOW', 'GREEN']);

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isBoundedId(value, maxLength = RECORDER_LIMITS.maxIdentityCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isObjectRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: TELEMETRY_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: TELEMETRY_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: TELEMETRY_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: TELEMETRY_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: TELEMETRY_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: TELEMETRY_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: TELEMETRY_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: TELEMETRY_REASONS.NON_ENUMERABLE_FIELD, field: name };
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

/**
 * Deep-copy a bounded plain data value (primitives, dense arrays, plain
 * objects) without invoking accessors or retaining input references. Returns
 * null when the value is outside the supported plain-data shape.
 */
function deepCopyPlain(value, depth = 0, maxDepth = 8) {
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'string' || typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false };
    return { ok: true, value: value === 0 ? 0 : value };
  }
  if (value === undefined || typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') {
    return { ok: false };
  }
  if (depth >= maxDepth) return { ok: false };
  if (Array.isArray(value)) {
    if (value.length > 4096) return { ok: false };
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) return { ok: false };
      const child = deepCopyPlain(value[index], depth + 1, maxDepth);
      if (!child.ok) return child;
      out.push(child.value);
    }
    return { ok: true, value: out };
  }
  const inspected = inspectPlainRecord(value);
  if (!inspected.ok) return { ok: false };
  if (inspected.names.length > 128) return { ok: false };
  const out = {};
  for (const name of inspected.names) {
    const child = deepCopyPlain(inspected.fields.get(name), depth + 1, maxDepth);
    if (!child.ok) return child;
    out[name] = child.value;
  }
  return { ok: true, value: out };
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
/* Fixed-tick conversions and cadence                                         */
/* -------------------------------------------------------------------------- */

/** Convert authoritative ticks to SI seconds (`ticks / 120`). */
export function ticksToSeconds(ticks) {
  if (!isNonNegativeSafeInteger(ticks)) {
    throw makeConfigError('ticks must be a non-negative safe integer', TELEMETRY_REASONS.INVALID_TICK, RangeError);
  }
  return ticks / TELEMETRY_TICK_HZ;
}

/** Convert seconds to ticks using the documented ceiling rule (`ceil(s × 120)`). */
export function secondsToTicks(seconds) {
  if (!isFiniteNumber(seconds) || seconds < 0) {
    throw makeConfigError('seconds must be a finite non-negative number', TELEMETRY_REASONS.INVALID_FIELD, RangeError);
  }
  return Math.ceil(seconds * TELEMETRY_TICK_HZ);
}

/**
 * True when a fixed tick belongs to the 20 Hz analysis cadence (every 6 fixed
 * ticks by default). Optionally aligned to `anchorTick`.
 */
export function isSampleTick(tick, options = {}) {
  if (!isNonNegativeSafeInteger(tick)) return false;
  let cadenceTicks = SAMPLE_CADENCE_TICKS;
  let anchorTick = 0;
  if (options !== undefined) {
    if (!isObjectRecord(options)) return false;
    if (options.cadenceTicks !== undefined) {
      if (!Number.isSafeInteger(options.cadenceTicks) || options.cadenceTicks < 1 || options.cadenceTicks > TICK_HZ) {
        return false;
      }
      cadenceTicks = options.cadenceTicks;
    }
    if (options.anchorTick !== undefined) {
      if (!isNonNegativeSafeInteger(options.anchorTick)) return false;
      anchorTick = options.anchorTick;
    }
  }
  return tick >= anchorTick && (tick - anchorTick) % cadenceTicks === 0;
}

/* -------------------------------------------------------------------------- */
/* Tick sample frame contract                                                 */
/* -------------------------------------------------------------------------- */

const INPUT_CHANNELS = Object.freeze(['gas', 'brake', 'turn', 'handbrake']);
const FRAME_FIELDS = Object.freeze([
  'tick', 'x', 'z', 'yaw', 'vx', 'vz', 'speed', 'longAccel', 'latAccel',
  'rawInput', 'command',
  'classId', 'classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration',
  'wheelbaseM', 'trackM',
  'laneId', 'roadKind', 'postedSpeedLimitMps', 'curveRadiusM',
  'leaderId', 'leaderGapM', 'headwayS',
  'signalId', 'signalMovementId', 'signalPhase', 'stopLineId', 'stopLineDistanceM',
  'conflictId', 'ridePhase', 'mode', 'inputSource',
]);
const REQUIRED_FRAME_FIELDS = Object.freeze([
  'tick', 'x', 'z', 'yaw', 'vx', 'vz', 'speed', 'longAccel', 'latAccel',
  'rawInput', 'command',
  'classId', 'classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration',
  'mode', 'inputSource',
]);

function validateInputsObject(raw, label) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: label };
  for (const name of inspected.names) {
    if (!INPUT_CHANNELS.includes(name)) {
      return { ok: false, reason: TELEMETRY_REASONS.UNKNOWN_FIELD, field: `${label}.${name}` };
    }
  }
  const out = {};
  for (const name of INPUT_CHANNELS) {
    if (!inspected.fields.has(name)) {
      return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: `${label}.${name}` };
    }
    const value = inspected.fields.get(name);
    if (!isFiniteNumber(value)) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_INPUT, field: `${label}.${name}` };
    }
    out[name] = value;
  }
  return { ok: true, value: Object.freeze(out) };
}

function optionalFiniteNumber(inspected, name, { minimum = null, positive = false } = {}) {
  if (!inspected.fields.has(name)) return { ok: true, value: null };
  const value = inspected.fields.get(name);
  if (value === null) return { ok: true, value: null };
  if (!isFiniteNumber(value)) {
    return { ok: false, reason: TELEMETRY_REASONS.INVALID_FIELD, field: name };
  }
  if (positive && value <= 0) return { ok: false, reason: TELEMETRY_REASONS.INVALID_FIELD, field: name };
  if (minimum !== null && value < minimum) return { ok: false, reason: TELEMETRY_REASONS.INVALID_FIELD, field: name };
  return { ok: true, value };
}

function optionalIdentity(inspected, name) {
  if (!inspected.fields.has(name)) return { ok: true, value: null };
  const value = inspected.fields.get(name);
  if (value === null) return { ok: true, value: null };
  if (!isBoundedId(value)) return { ok: false, reason: TELEMETRY_REASONS.INVALID_IDENTITY, field: name };
  return { ok: true, value };
}

function validateTickFrame(frame) {
  const inspected = inspectPlainRecord(frame);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: inspected.field ?? null };
  for (const name of inspected.names) {
    if (!FRAME_FIELDS.includes(name)) {
      return { ok: false, reason: TELEMETRY_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  for (const name of REQUIRED_FRAME_FIELDS) {
    if (!inspected.fields.has(name)) {
      return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: name };
    }
  }
  const tick = inspected.fields.get('tick');
  if (!isNonNegativeSafeInteger(tick) || tick > 0xffffffff) {
    return { ok: false, reason: TELEMETRY_REASONS.INVALID_TICK, field: 'tick' };
  }
  const numeric = {};
  for (const name of ['x', 'z', 'yaw', 'vx', 'vz', 'speed', 'longAccel', 'latAccel']) {
    const value = inspected.fields.get(name);
    if (!isFiniteNumber(value)) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_FIELD, field: name };
    }
    numeric[name] = value;
  }
  const rawInput = validateInputsObject(inspected.fields.get('rawInput'), 'rawInput');
  if (!rawInput.ok) return rawInput;
  const command = validateInputsObject(inspected.fields.get('command'), 'command');
  if (!command.ok) return command;

  const classId = inspected.fields.get('classId');
  if (!isBoundedId(classId, RECORDER_LIMITS.maxClassIdCodeUnits)) {
    return { ok: false, reason: TELEMETRY_REASONS.INVALID_CLASS, field: 'classId' };
  }
  const capabilities = {};
  for (const name of ['classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration']) {
    const value = inspected.fields.get(name);
    if (!isFiniteNumber(value) || value <= 0) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_CAPABILITY, field: name };
    }
    capabilities[name] = value;
  }
  const wheelbase = optionalFiniteNumber(inspected, 'wheelbaseM', { positive: true });
  if (!wheelbase.ok) return wheelbase;
  const track = optionalFiniteNumber(inspected, 'trackM', { positive: true });
  if (!track.ok) return track;

  const mode = inspected.fields.get('mode');
  if (typeof mode !== 'string' || !MODE_VALUES.includes(mode)) {
    return { ok: false, reason: TELEMETRY_REASONS.INVALID_MODE, field: 'mode' };
  }
  const inputSource = inspected.fields.get('inputSource');
  if (typeof inputSource !== 'string' || !INPUT_SOURCE_VALUES.includes(inputSource)) {
    return { ok: false, reason: TELEMETRY_REASONS.INVALID_INPUT_SOURCE, field: 'inputSource' };
  }

  const laneId = optionalIdentity(inspected, 'laneId');
  if (!laneId.ok) return laneId;
  const leaderId = optionalIdentity(inspected, 'leaderId');
  if (!leaderId.ok) return leaderId;
  const signalId = optionalIdentity(inspected, 'signalId');
  if (!signalId.ok) return signalId;
  const signalMovementId = optionalIdentity(inspected, 'signalMovementId');
  if (!signalMovementId.ok) return signalMovementId;
  const stopLineId = optionalIdentity(inspected, 'stopLineId');
  if (!stopLineId.ok) return stopLineId;
  const conflictId = optionalIdentity(inspected, 'conflictId');
  if (!conflictId.ok) return conflictId;

  let roadKind = ROAD_KINDS.UNKNOWN;
  if (inspected.fields.has('roadKind')) {
    roadKind = inspected.fields.get('roadKind');
    if (typeof roadKind !== 'string' || !ROAD_KIND_VALUES.includes(roadKind)) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_ROAD_KIND, field: 'roadKind' };
    }
  }
  let signalPhase = SIGNAL_PHASES.NONE;
  if (inspected.fields.has('signalPhase')) {
    signalPhase = inspected.fields.get('signalPhase');
    if (typeof signalPhase !== 'string' || !SIGNAL_PHASE_VALUES.includes(signalPhase)) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_SIGNAL_PHASE, field: 'signalPhase' };
    }
  }
  let ridePhase = RIDE_PHASES.UNKNOWN;
  if (inspected.fields.has('ridePhase')) {
    ridePhase = inspected.fields.get('ridePhase');
    if (typeof ridePhase !== 'string' || !RIDE_PHASE_VALUES.includes(ridePhase)) {
      return { ok: false, reason: TELEMETRY_REASONS.INVALID_RIDE_PHASE, field: 'ridePhase' };
    }
  }
  if (signalPhase !== SIGNAL_PHASES.NONE && signalId.value === null) {
    return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: 'signalId' };
  }
  if (signalMovementId.value !== null && signalId.value === null) {
    return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: 'signalId' };
  }

  const postedSpeedLimitMps = optionalFiniteNumber(inspected, 'postedSpeedLimitMps', { positive: true });
  if (!postedSpeedLimitMps.ok) return postedSpeedLimitMps;
  const curveRadiusM = optionalFiniteNumber(inspected, 'curveRadiusM', { positive: true });
  if (!curveRadiusM.ok) return curveRadiusM;
  const leaderGapM = optionalFiniteNumber(inspected, 'leaderGapM', { minimum: 0 });
  if (!leaderGapM.ok) return leaderGapM;
  const headwayS = optionalFiniteNumber(inspected, 'headwayS', { minimum: 0 });
  if (!headwayS.ok) return headwayS;
  const stopLineDistanceM = optionalFiniteNumber(inspected, 'stopLineDistanceM');
  if (!stopLineDistanceM.ok) return stopLineDistanceM;
  if ((leaderGapM.value !== null || headwayS.value !== null) && leaderId.value === null) {
    return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: 'leaderId' };
  }
  if (stopLineDistanceM.value !== null && stopLineId.value === null) {
    return { ok: false, reason: TELEMETRY_REASONS.MISSING_FIELD, field: 'stopLineId' };
  }

  return {
    ok: true,
    sample: {
      tick,
      x: numeric.x,
      z: numeric.z,
      yaw: numeric.yaw,
      vx: numeric.vx,
      vz: numeric.vz,
      speed: numeric.speed,
      longAccel: numeric.longAccel,
      latAccel: numeric.latAccel,
      rawInput: rawInput.value,
      command: command.value,
      classId,
      ...capabilities,
      wheelbaseM: wheelbase.value,
      trackM: track.value,
      laneId: laneId.value,
      roadKind,
      postedSpeedLimitMps: postedSpeedLimitMps.value,
      curveRadiusM: curveRadiusM.value,
      leaderId: leaderId.value,
      leaderGapM: leaderGapM.value,
      headwayS: headwayS.value,
      signalId: signalId.value,
      signalMovementId: signalMovementId.value,
      signalPhase,
      stopLineId: stopLineId.value,
      stopLineDistanceM: stopLineDistanceM.value,
      conflictId: conflictId.value,
      ridePhase,
      mode,
      inputSource,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Columnar tick recorder                                                     */
/* -------------------------------------------------------------------------- */

const COLUMN_DEFINITIONS = Object.freeze([
  ['tick', 'Uint32', 4],
  ['x', 'Float32', 4],
  ['z', 'Float32', 4],
  ['yaw', 'Float32', 4],
  ['vx', 'Float32', 4],
  ['vz', 'Float32', 4],
  ['speed', 'Float32', 4],
  ['longAccel', 'Float32', 4],
  ['latAccel', 'Float32', 4],
  ['rawGas', 'Float32', 4],
  ['rawBrake', 'Float32', 4],
  ['rawTurn', 'Float32', 4],
  ['rawHandbrake', 'Float32', 4],
  ['cmdGas', 'Float32', 4],
  ['cmdBrake', 'Float32', 4],
  ['cmdTurn', 'Float32', 4],
  ['cmdHandbrake', 'Float32', 4],
  ['classMaxAcceleration', 'Float32', 4],
  ['classMaxBraking', 'Float32', 4],
  ['classMaxLateralAcceleration', 'Float32', 4],
  ['wheelbaseM', 'Float32', 4],
  ['trackM', 'Float32', 4],
  ['postedSpeedLimitMps', 'Float32', 4],
  ['curveRadiusM', 'Float32', 4],
  ['leaderGapM', 'Float32', 4],
  ['headwayS', 'Float32', 4],
  ['stopLineDistanceM', 'Float32', 4],
  ['codes', 'Uint16', 2],
  ['laneRef', 'Uint8', 1],
  ['leaderRef', 'Uint8', 1],
  ['signalRef', 'Uint8', 1],
  ['conflictRef', 'Uint8', 1],
]);

const NULLABLE_FLOAT_COLUMNS = Object.freeze([
  'wheelbaseM', 'trackM', 'postedSpeedLimitMps', 'curveRadiusM',
  'leaderGapM', 'headwayS', 'stopLineDistanceM',
]);

const TYPED_ARRAY_CTORS = Object.freeze({
  Uint32: Uint32Array,
  Float32: Float32Array,
  Uint16: Uint16Array,
  Uint8: Uint8Array,
});

function allocateColumns(capacity) {
  const columns = {};
  let bytes = 0;
  for (const [name, kind, width] of COLUMN_DEFINITIONS) {
    const Ctor = TYPED_ARRAY_CTORS[kind];
    columns[name] = new Ctor(capacity);
    bytes += width * capacity;
  }
  return { columns, bytes };
}

function normalizeRecorderOptions(options) {
  const config = {
    maxSamples: RECORDER_LIMITS.defaultSamples,
    maxBytes: RECORDER_LIMITS.defaultBytes,
    maxSegments: RECORDER_LIMITS.defaultSegments,
    maxSeenSegmentIds: RECORDER_LIMITS.defaultSeenSegmentIds,
    overflowPolicy: OVERFLOW_POLICIES.DROP_OLDEST,
    sampleCadenceTicks: SAMPLE_CADENCE_TICKS,
    anchorTick: 0,
  };
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options);
    if (!inspected.ok) throw makeConfigError('recorder options must be a plain object', inspected.reason, TypeError);
    const allowed = [
      'maxSamples', 'maxBytes', 'maxSegments', 'maxSeenSegmentIds',
      'overflowPolicy', 'sampleCadenceTicks', 'anchorTick',
    ];
    for (const name of inspected.names) {
      if (!allowed.includes(name)) {
        throw makeConfigError(`unknown recorder option "${name}"`, TELEMETRY_REASONS.UNKNOWN_FIELD, TypeError);
      }
    }
    const fields = inspected.fields;
    if (fields.has('maxSamples')) {
      config.maxSamples = fields.get('maxSamples');
      if (!Number.isSafeInteger(config.maxSamples)
        || config.maxSamples < 1
        || config.maxSamples > RECORDER_LIMITS.maxSamples) {
        throw makeConfigError(
          `maxSamples must be an integer in 1..${RECORDER_LIMITS.maxSamples}`,
          TELEMETRY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (fields.has('maxBytes')) {
      config.maxBytes = fields.get('maxBytes');
      if (!Number.isSafeInteger(config.maxBytes)
        || config.maxBytes < 1
        || config.maxBytes > RECORDER_LIMITS.maxBytes) {
        throw makeConfigError(
          `maxBytes must be an integer in 1..${RECORDER_LIMITS.maxBytes}`,
          TELEMETRY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (config.maxSamples * SAMPLE_DENSE_BYTES > config.maxBytes) {
      throw makeConfigError(
        `maxSamples × ${SAMPLE_DENSE_BYTES} B exceeds maxBytes`,
        TELEMETRY_REASONS.INVALID_OPTIONS,
        RangeError,
      );
    }
    if (fields.has('maxSegments')) {
      config.maxSegments = fields.get('maxSegments');
      if (!Number.isSafeInteger(config.maxSegments)
        || config.maxSegments < 1
        || config.maxSegments > RECORDER_LIMITS.maxSegments) {
        throw makeConfigError(
          `maxSegments must be an integer in 1..${RECORDER_LIMITS.maxSegments}`,
          TELEMETRY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (fields.has('maxSeenSegmentIds')) {
      config.maxSeenSegmentIds = fields.get('maxSeenSegmentIds');
      if (!Number.isSafeInteger(config.maxSeenSegmentIds)
        || config.maxSeenSegmentIds < 8
        || config.maxSeenSegmentIds > RECORDER_LIMITS.maxSeenSegmentIds) {
        throw makeConfigError(
          `maxSeenSegmentIds must be an integer in 8..${RECORDER_LIMITS.maxSeenSegmentIds}`,
          TELEMETRY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (fields.has('overflowPolicy')) {
      config.overflowPolicy = fields.get('overflowPolicy');
      if (typeof config.overflowPolicy !== 'string' || !OVERFLOW_VALUES.includes(config.overflowPolicy)) {
        throw makeConfigError('overflowPolicy must be DROP_OLDEST or DROP_NEWEST', TELEMETRY_REASONS.INVALID_OPTIONS, TypeError);
      }
    }
    if (fields.has('sampleCadenceTicks')) {
      config.sampleCadenceTicks = fields.get('sampleCadenceTicks');
      if (!Number.isSafeInteger(config.sampleCadenceTicks)
        || config.sampleCadenceTicks < 1
        || config.sampleCadenceTicks > TICK_HZ) {
        throw makeConfigError(
          `sampleCadenceTicks must be an integer in 1..${TICK_HZ}`,
          TELEMETRY_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
    if (fields.has('anchorTick')) {
      config.anchorTick = fields.get('anchorTick');
      if (!isNonNegativeSafeInteger(config.anchorTick)) {
        throw makeConfigError('anchorTick must be a non-negative safe integer', TELEMETRY_REASONS.INVALID_OPTIONS, RangeError);
      }
    }
  }
  return Object.freeze(config);
}

function createInternTable(maxEntries) {
  return { list: [], map: new Map(), max: maxEntries };
}

function createTables() {
  return {
    classes: createInternTable(RECORDER_LIMITS.maxClassEntries),
    lanes: createInternTable(RECORDER_LIMITS.maxIdentityEntries),
    leaders: createInternTable(RECORDER_LIMITS.maxIdentityEntries),
    signals: createInternTable(RECORDER_LIMITS.maxIdentityEntries),
    conflicts: createInternTable(RECORDER_LIMITS.maxIdentityEntries),
  };
}

function signalKey(signalId, signalMovementId, stopLineId) {
  return `${signalId ?? ''}\u0000${signalMovementId ?? ''}\u0000${stopLineId ?? ''}`;
}

function tableSize(tables) {
  return tables.classes.list.length
    + tables.lanes.list.length
    + tables.leaders.list.length
    + tables.signals.list.length
    + tables.conflicts.list.length;
}

function tableCodeUnits(tables) {
  let units = 0;
  for (const name of ['classes', 'lanes', 'leaders', 'conflicts']) {
    for (const value of tables[name].list) units += value.length;
  }
  for (const entry of tables.signals.list) {
    units += (entry.signalId ? entry.signalId.length : 0)
      + (entry.signalMovementId ? entry.signalMovementId.length : 0)
      + (entry.stopLineId ? entry.stopLineId.length : 0);
  }
  return units;
}

function planIntern(tables, sample, mode) {
  const plan = {};
  const checkString = (name, table, value, label) => {
    if (value === null) {
      plan[name] = 0;
      return null;
    }
    const existing = table.map.get(value);
    if (existing !== undefined) {
      plan[name] = existing;
      return null;
    }
    if (table.list.length >= table.max) {
      return { ok: false, reason: label };
    }
    plan[name] = table.list.length + 1;
    if (mode === 'commit') {
      table.list.push(value);
      table.map.set(value, plan[name]);
    }
    return null;
  };
  const classError = checkString('classRef', tables.classes, sample.classId, TELEMETRY_REASONS.CLASS_LIMIT);
  if (classError) return classError;
  const laneError = checkString('laneRef', tables.lanes, sample.laneId, TELEMETRY_REASONS.IDENTITY_LIMIT);
  if (laneError) return laneError;
  const leaderError = checkString('leaderRef', tables.leaders, sample.leaderId, TELEMETRY_REASONS.IDENTITY_LIMIT);
  if (leaderError) return leaderError;
  const conflictError = checkString('conflictRef', tables.conflicts, sample.conflictId, TELEMETRY_REASONS.IDENTITY_LIMIT);
  if (conflictError) return conflictError;

  const hasSignal = sample.signalId !== null || sample.signalMovementId !== null || sample.stopLineId !== null;
  if (!hasSignal) {
    plan.signalRef = 0;
  } else {
    const key = signalKey(sample.signalId, sample.signalMovementId, sample.stopLineId);
    const existing = tables.signals.map.get(key);
    if (existing !== undefined) {
      plan.signalRef = existing;
    } else {
      if (tables.signals.list.length >= tables.signals.max) {
        return { ok: false, reason: TELEMETRY_REASONS.IDENTITY_LIMIT };
      }
      plan.signalRef = tables.signals.list.length + 1;
      if (mode === 'commit') {
        const entry = deepFreeze({
          signalId: sample.signalId,
          signalMovementId: sample.signalMovementId,
          stopLineId: sample.stopLineId,
        });
        tables.signals.list.push(entry);
        tables.signals.map.set(key, plan.signalRef);
      }
    }
  }
  return { ok: true, plan };
}

function packCodes(sample, plan) {
  let codes = MODE_CODE[sample.mode];
  codes |= INPUT_SOURCE_CODE[sample.inputSource] << 2;
  codes |= ROAD_KIND_CODE[sample.roadKind] << 4;
  codes |= SIGNAL_PHASE_CODE[sample.signalPhase] << 6;
  codes |= RIDE_PHASE_ORDER.indexOf(sample.ridePhase) << 8;
  codes |= (plan.classRef & 0x7) << 11;
  if (sample.leaderId !== null) codes |= 1 << 14;
  if (sample.stopLineId !== null) codes |= 1 << 15;
  return codes;
}

function writeSampleColumns(columns, physicalIndex, sample, plan) {
  const floatOrNaN = (value) => (value === null ? Number.NaN : value);
  columns.tick[physicalIndex] = sample.tick;
  columns.x[physicalIndex] = sample.x;
  columns.z[physicalIndex] = sample.z;
  columns.yaw[physicalIndex] = sample.yaw;
  columns.vx[physicalIndex] = sample.vx;
  columns.vz[physicalIndex] = sample.vz;
  columns.speed[physicalIndex] = sample.speed;
  columns.longAccel[physicalIndex] = sample.longAccel;
  columns.latAccel[physicalIndex] = sample.latAccel;
  columns.rawGas[physicalIndex] = sample.rawInput.gas;
  columns.rawBrake[physicalIndex] = sample.rawInput.brake;
  columns.rawTurn[physicalIndex] = sample.rawInput.turn;
  columns.rawHandbrake[physicalIndex] = sample.rawInput.handbrake;
  columns.cmdGas[physicalIndex] = sample.command.gas;
  columns.cmdBrake[physicalIndex] = sample.command.brake;
  columns.cmdTurn[physicalIndex] = sample.command.turn;
  columns.cmdHandbrake[physicalIndex] = sample.command.handbrake;
  columns.classMaxAcceleration[physicalIndex] = sample.classMaxAcceleration;
  columns.classMaxBraking[physicalIndex] = sample.classMaxBraking;
  columns.classMaxLateralAcceleration[physicalIndex] = sample.classMaxLateralAcceleration;
  columns.wheelbaseM[physicalIndex] = floatOrNaN(sample.wheelbaseM);
  columns.trackM[physicalIndex] = floatOrNaN(sample.trackM);
  columns.postedSpeedLimitMps[physicalIndex] = floatOrNaN(sample.postedSpeedLimitMps);
  columns.curveRadiusM[physicalIndex] = floatOrNaN(sample.curveRadiusM);
  columns.leaderGapM[physicalIndex] = floatOrNaN(sample.leaderGapM);
  columns.headwayS[physicalIndex] = floatOrNaN(sample.headwayS);
  columns.stopLineDistanceM[physicalIndex] = floatOrNaN(sample.stopLineDistanceM);
  columns.codes[physicalIndex] = packCodes(sample, plan);
  columns.laneRef[physicalIndex] = plan.laneRef;
  columns.leaderRef[physicalIndex] = plan.leaderRef;
  columns.signalRef[physicalIndex] = plan.signalRef;
  columns.conflictRef[physicalIndex] = plan.conflictRef;
}

function decodeSample(columns, tables, physicalIndex) {
  const nullable = (name) => {
    const value = columns[name][physicalIndex];
    return Number.isNaN(value) ? null : value;
  };
  const codes = columns.codes[physicalIndex];
  const mode = MODE_BY_CODE[codes & 3];
  const inputSource = INPUT_SOURCE_BY_CODE[(codes >> 2) & 3];
  const roadKind = ROAD_KIND_BY_CODE[(codes >> 4) & 3];
  const signalPhase = SIGNAL_PHASE_BY_CODE[(codes >> 6) & 3];
  const ridePhase = RIDE_PHASE_ORDER[(codes >> 8) & 7];
  const classRef = (codes >> 11) & 7;
  const laneRef = columns.laneRef[physicalIndex];
  const leaderRef = columns.leaderRef[physicalIndex];
  const signalRef = columns.signalRef[physicalIndex];
  const conflictRef = columns.conflictRef[physicalIndex];
  const signal = signalRef > 0 ? tables.signals.list[signalRef - 1] : null;
  const classId = classRef > 0 ? tables.classes.list[classRef - 1] : null;
  const laneId = laneRef > 0 ? tables.lanes.list[laneRef - 1] : null;
  const leaderId = leaderRef > 0 ? tables.leaders.list[leaderRef - 1] : null;
  const conflictId = conflictRef > 0 ? tables.conflicts.list[conflictRef - 1] : null;
  return Object.freeze({
    tick: columns.tick[physicalIndex],
    x: columns.x[physicalIndex],
    z: columns.z[physicalIndex],
    yaw: columns.yaw[physicalIndex],
    vx: columns.vx[physicalIndex],
    vz: columns.vz[physicalIndex],
    speed: columns.speed[physicalIndex],
    longAccel: columns.longAccel[physicalIndex],
    latAccel: columns.latAccel[physicalIndex],
    rawInput: Object.freeze({
      gas: columns.rawGas[physicalIndex],
      brake: columns.rawBrake[physicalIndex],
      turn: columns.rawTurn[physicalIndex],
      handbrake: columns.rawHandbrake[physicalIndex],
    }),
    command: Object.freeze({
      gas: columns.cmdGas[physicalIndex],
      brake: columns.cmdBrake[physicalIndex],
      turn: columns.cmdTurn[physicalIndex],
      handbrake: columns.cmdHandbrake[physicalIndex],
    }),
    classId,
    classMaxAcceleration: columns.classMaxAcceleration[physicalIndex],
    classMaxBraking: columns.classMaxBraking[physicalIndex],
    classMaxLateralAcceleration: columns.classMaxLateralAcceleration[physicalIndex],
    wheelbaseM: nullable('wheelbaseM'),
    trackM: nullable('trackM'),
    laneId,
    roadKind,
    postedSpeedLimitMps: nullable('postedSpeedLimitMps'),
    curveRadiusM: nullable('curveRadiusM'),
    leaderId,
    leaderGapM: nullable('leaderGapM'),
    headwayS: nullable('headwayS'),
    signalId: signal ? signal.signalId : null,
    signalMovementId: signal ? signal.signalMovementId : null,
    signalPhase,
    stopLineId: signal ? signal.stopLineId : null,
    stopLineDistanceM: nullable('stopLineDistanceM'),
    conflictId,
    ridePhase,
    mode,
    inputSource,
  });
}

function validateDiagnosticSnapshot(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  const copied = deepCopyPlain(value, 0, 4);
  if (!copied.ok) return { ok: false };
  return { ok: true, value: deepFreeze(copied.value) };
}

function emptyRecorderCounters() {
  return {
    samplesRecorded: 0,
    samplesRefused: 0,
    droppedOldest: 0,
    droppedNewest: 0,
    overflowEvents: 0,
    segmentsOpenedFailed: 0,
  };
}

/**
 * Create a bounded columnar tick sample recorder. Options are validated;
 * malformed configuration throws TypeError/RangeError. Runtime operations
 * return frozen outcomes or documented row indexes and never throw on memory
 * pressure or malformed frames.
 */
export function createTickRecorder(options) {
  const config = normalizeRecorderOptions(options);
  const ledger = createSegmentLedger({
    maxRetained: config.maxSegments,
    maxSeen: config.maxSeenSegmentIds,
  });

  function freshState() {
    const { columns, bytes } = allocateColumns(config.maxSamples);
    return {
      columns,
      bytes,
      tables: createTables(),
      meta: new Map(),
      nextRow: 0,
      baseRow: 0,
      rowCount: 0,
      lastSegmentTick: null,
      lastRefusal: null,
      lastDrop: null,
      counters: emptyRecorderCounters(),
      disposed: false,
    };
  }

  let state = freshState();

  function openSegmentMeta(segment, startRow) {
    state.meta.set(segment.segmentId, {
      segmentId: segment.segmentId,
      startRow,
      endRow: null,
      sampleCount: 0,
      firstSampleTick: null,
      lastSampleTick: null,
    });
  }

  function pruneMeta() {
    const retained = new Set();
    for (const segment of ledger.listSegments()) retained.add(segment.segmentId);
    for (const id of [...state.meta.keys()]) {
      if (!retained.has(id)) state.meta.delete(id);
    }
  }

  function metaRetainedRange(meta) {
    const start = Math.max(meta.startRow, state.baseRow);
    const endRow = meta.endRow === null ? state.nextRow : meta.endRow;
    const end = Math.min(endRow, state.nextRow);
    return end > start ? { start, end, count: end - start } : { start: 0, end: 0, count: 0 };
  }

  function decorateSegment(record) {
    if (!record) return null;
    const meta = state.meta.get(record.segmentId);
    const range = meta ? metaRetainedRange(meta) : { count: 0 };
    const sampleCount = meta ? meta.sampleCount : 0;
    return deepFreeze({
      ...record,
      sampleCount,
      firstSampleTick: meta ? meta.firstSampleTick : null,
      lastSampleTick: meta ? meta.lastSampleTick : null,
      retainedSampleCount: range.count,
      samplesTruncated: sampleCount > range.count,
      closedLearningEligible: isClosedLearningSegment(record),
    });
  }

  function openSegment(input, closeReason) {
    if (state.disposed) return refuse(TELEMETRY_REASONS.DISPOSED);
    if (closeReason !== undefined
      && (typeof closeReason !== 'string'
        || !Object.prototype.hasOwnProperty.call(SEGMENT_CLOSE_REASONS, closeReason)
        || SEGMENT_CLOSE_REASONS[closeReason] !== closeReason)) {
      state.counters.segmentsOpenedFailed += 1;
      return refuse(SEGMENT_REASONS.INVALID_CLOSE_REASON, { field: 'closeReason' });
    }
    const candidate = createSegmentHeader(input, { sequence: 0 });
    if (!candidate.ok) {
      state.counters.segmentsOpenedFailed += 1;
      return candidate;
    }
    if (state.lastSegmentTick !== null && candidate.header.openTick < state.lastSegmentTick) {
      state.counters.segmentsOpenedFailed += 1;
      return refuse(TELEMETRY_REASONS.TICK_ORDER, {
        field: 'openTick',
        openTick: candidate.header.openTick,
        lastSampleTick: state.lastSegmentTick,
      });
    }
    const result = ledger.openSegment(input, closeReason);
    if (!result.ok) {
      state.counters.segmentsOpenedFailed += 1;
      return result;
    }
    if (result.closedSegment) {
      const previousMeta = state.meta.get(result.closedSegment.segmentId);
      if (previousMeta) previousMeta.endRow = state.nextRow;
    }
    pruneMeta();
    openSegmentMeta(result.segment, state.nextRow);
    const segment = decorateSegment(result.segment);
    const closedSegment = result.closedSegment ? decorateSegment(result.closedSegment) : null;
    return deepFreeze({
      ok: true,
      reason: null,
      segment,
      closedSegment,
    });
  }

  function closeInternal(reason, closeTick, incompleteReason) {
    if (state.disposed) return refuse(TELEMETRY_REASONS.DISPOSED);
    if (typeof reason !== 'string'
      || !Object.prototype.hasOwnProperty.call(SEGMENT_CLOSE_REASONS, reason)
      || SEGMENT_CLOSE_REASONS[reason] !== reason) {
      return refuse(SEGMENT_REASONS.INVALID_CLOSE_REASON, { field: 'closeReason' });
    }
    const open = ledger.getOpenSegment();
    if (!open) return refuse(TELEMETRY_REASONS.NO_OPEN_SEGMENT);
    const meta = state.meta.get(open.segmentId);
    let resolvedTick = closeTick;
    if (resolvedTick === undefined) {
      resolvedTick = meta && meta.lastSampleTick !== null ? meta.lastSampleTick : open.openTick;
    }
    if (!isNonNegativeSafeInteger(resolvedTick)) {
      return refuse(TELEMETRY_REASONS.INVALID_TICK, { field: 'closeTick' });
    }
    if (resolvedTick < open.openTick) {
      return refuse(SEGMENT_REASONS.INVALID_TICK, { field: 'closeTick' });
    }
    if (meta && meta.lastSampleTick !== null && resolvedTick < meta.lastSampleTick) {
      return refuse(TELEMETRY_REASONS.TICK_ORDER, {
        field: 'closeTick',
        closeTick: resolvedTick,
        lastSampleTick: meta.lastSampleTick,
      });
    }
    const result = incompleteReason === true
      ? ledger.incompleteSegment(resolvedTick, reason)
      : ledger.closeSegment(reason, resolvedTick);
    if (!result.ok) return result;
    if (meta) meta.endRow = state.nextRow;
    pruneMeta();
    return deepFreeze({
      ok: true,
      reason: null,
      segment: decorateSegment(result.segment),
    });
  }

  function closeSegment(reason, closeTick) {
    return closeInternal(reason, closeTick, false);
  }

  function incompleteSegment(reason, closeTick) {
    if (state.disposed) return refuse(TELEMETRY_REASONS.DISPOSED);
    const resolvedReason = reason === undefined ? SEGMENT_CLOSE_REASONS.INCOMPLETE : reason;
    return closeInternal(resolvedReason, closeTick, true);
  }

  function recordInternal(frame) {
    if (state.disposed) {
      return refuse(TELEMETRY_REASONS.DISPOSED, { row: -1 });
    }
    const open = ledger.getOpenSegment();
    if (!open) {
      const refusal = { reason: TELEMETRY_REASONS.NO_OPEN_SEGMENT, field: null, tick: null };
      state.lastRefusal = deepFreeze(refusal);
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.NO_OPEN_SEGMENT, { row: -1, field: null });
    }
    const validated = validateTickFrame(frame);
    if (!validated.ok) {
      state.lastRefusal = deepFreeze({ reason: validated.reason, field: validated.field ?? null, tick: null });
      state.counters.samplesRefused += 1;
      return refuse(validated.reason, { row: -1, field: validated.field ?? null });
    }
    const sample = validated.sample;
    const tick = sample.tick;

    const cadence = config.sampleCadenceTicks;
    if (tick < config.anchorTick || (tick - config.anchorTick) % cadence !== 0) {
      state.lastRefusal = deepFreeze({ reason: TELEMETRY_REASONS.OFF_CADENCE, field: 'tick', tick });
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.OFF_CADENCE, { row: -1, field: 'tick', tick });
    }
    if (state.lastSegmentTick !== null && tick <= state.lastSegmentTick) {
      state.lastRefusal = deepFreeze({ reason: TELEMETRY_REASONS.TICK_ORDER, field: 'tick', tick });
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.TICK_ORDER, { row: -1, field: 'tick', tick });
    }
    if (sample.mode !== open.mode) {
      state.lastRefusal = deepFreeze({ reason: TELEMETRY_REASONS.MODE_MISMATCH, field: 'mode', tick });
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.MODE_MISMATCH, { row: -1, field: 'mode', tick });
    }
    if (sample.inputSource !== open.inputSource) {
      state.lastRefusal = deepFreeze({ reason: TELEMETRY_REASONS.INPUT_SOURCE_MISMATCH, field: 'inputSource', tick });
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.INPUT_SOURCE_MISMATCH, { row: -1, field: 'inputSource', tick });
    }
    if (sample.classId !== open.classId) {
      state.lastRefusal = deepFreeze({ reason: TELEMETRY_REASONS.CLASS_MISMATCH, field: 'classId', tick });
      state.counters.samplesRefused += 1;
      return refuse(TELEMETRY_REASONS.CLASS_MISMATCH, { row: -1, field: 'classId', tick });
    }

    const planned = planIntern(state.tables, sample, 'check');
    if (!planned.ok) {
      state.lastRefusal = deepFreeze({ reason: planned.reason, field: null, tick });
      state.counters.samplesRefused += 1;
      return refuse(planned.reason, { row: -1, field: null, tick });
    }

    const full = state.rowCount >= config.maxSamples;
    if (full && config.overflowPolicy === OVERFLOW_POLICIES.DROP_NEWEST) {
      state.counters.droppedNewest += 1;
      state.counters.overflowEvents += 1;
      state.lastDrop = deepFreeze({
        reason: TELEMETRY_REASONS.OVERFLOW_DROP_NEWEST,
        policy: config.overflowPolicy,
        tick,
        droppedOldest: false,
      });
      return refuse(TELEMETRY_REASONS.OVERFLOW_DROP_NEWEST, {
        row: -1,
        policy: config.overflowPolicy,
        dropped: true,
        tick,
      });
    }

    const committed = planIntern(state.tables, sample, 'commit');
    if (!committed.ok) {
      state.lastRefusal = deepFreeze({ reason: committed.reason, field: null, tick });
      state.counters.samplesRefused += 1;
      return refuse(committed.reason, { row: -1, field: null, tick });
    }

    let logicalRow;
    let droppedOldest = false;
    let evictedRow = null;
    if (full) {
      logicalRow = state.nextRow;
      evictedRow = state.baseRow;
      const physical = state.baseRow % config.maxSamples;
      writeSampleColumns(state.columns, physical, sample, committed.plan);
      state.baseRow += 1;
      state.nextRow += 1;
      state.counters.droppedOldest += 1;
      state.counters.overflowEvents += 1;
      droppedOldest = true;
      state.lastDrop = deepFreeze({
        reason: TELEMETRY_REASONS.OVERFLOW_DROP_OLDEST,
        policy: config.overflowPolicy,
        tick,
        droppedOldest: true,
        evictedRow,
      });
    } else {
      logicalRow = state.nextRow;
      const physical = state.nextRow % config.maxSamples;
      writeSampleColumns(state.columns, physical, sample, committed.plan);
      state.nextRow += 1;
      state.rowCount += 1;
    }
    const meta = state.meta.get(open.segmentId);
    if (meta) {
      meta.sampleCount += 1;
      if (meta.firstSampleTick === null) meta.firstSampleTick = tick;
      meta.lastSampleTick = tick;
    }
    state.lastSegmentTick = tick;
    state.counters.samplesRecorded += 1;
    return deepFreeze({
      ok: true,
      reason: null,
      row: logicalRow,
      droppedOldest,
      evictedRow,
      policy: config.overflowPolicy,
    });
  }

  /**
   * Store one authoritative tick frame. Returns the retained logical row
   * index, or -1 when refused or rejected by `DROP_NEWEST` overflow. Use
   * `recordChecked(frame)` for the frozen reason outcome.
   */
  function record(frame) {
    const result = recordInternal(frame);
    return result.ok ? result.row : -1;
  }

  function recordChecked(frame) {
    return recordInternal(frame);
  }

  function readRow(rowIndex) {
    if (state.disposed) return null;
    if (!isNonNegativeSafeInteger(rowIndex)) return null;
    if (rowIndex < state.baseRow || rowIndex >= state.nextRow) return null;
    const physical = rowIndex % config.maxSamples;
    return decodeSample(state.columns, state.tables, physical);
  }

  function readRetainedSamples() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (let row = state.baseRow; row < state.nextRow; row += 1) {
      out.push(readRow(row));
    }
    return Object.freeze(out);
  }

  function readSegmentSamples(segmentId) {
    if (state.disposed) return null;
    if (!isBoundedId(segmentId)) return null;
    const record = ledger.getSegment(segmentId);
    if (!record) return null;
    const meta = state.meta.get(segmentId);
    if (!meta) return Object.freeze([]);
    const range = metaRetainedRange(meta);
    const out = [];
    for (let row = range.start; row < range.end; row += 1) {
      const sample = readRow(row);
      if (sample) out.push(sample);
    }
    return Object.freeze(out);
  }

  function readClosedSegment(segmentId, readOptions) {
    if (state.disposed) return refuse(TELEMETRY_REASONS.DISPOSED);
    let includeSamples = false;
    let requireLearningEligible = false;
    if (readOptions !== undefined) {
      const inspected = inspectPlainRecord(readOptions);
      if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field ?? null });
      for (const name of inspected.names) {
        if (name !== 'includeSamples' && name !== 'requireLearningEligible') {
          return refuse(TELEMETRY_REASONS.UNKNOWN_FIELD, { field: name });
        }
      }
      if (inspected.fields.has('includeSamples')) {
        includeSamples = inspected.fields.get('includeSamples');
        if (typeof includeSamples !== 'boolean') {
          return refuse(TELEMETRY_REASONS.INVALID_FIELD, { field: 'includeSamples' });
        }
      }
      if (inspected.fields.has('requireLearningEligible')) {
        requireLearningEligible = inspected.fields.get('requireLearningEligible');
        if (typeof requireLearningEligible !== 'boolean') {
          return refuse(TELEMETRY_REASONS.INVALID_FIELD, { field: 'requireLearningEligible' });
        }
      }
    }
    if (!isBoundedId(segmentId)) return refuse(TELEMETRY_REASONS.INVALID_IDENTITY, { field: 'segmentId' });
    const record = ledger.getSegment(segmentId);
    if (!record) return refuse(TELEMETRY_REASONS.SEGMENT_NOT_FOUND, { segmentId });
    if (record.state === SEGMENT_STATES.OPEN) {
      return refuse(TELEMETRY_REASONS.SEGMENT_NOT_CLOSED, { segmentId });
    }
    if (requireLearningEligible && !isLearningEligibleSegment(record)) {
      return refuse(TELEMETRY_REASONS.SEGMENT_INELIGIBLE, {
        segmentId,
        mode: record.mode,
        learningEligible: record.learningEligible,
        eligibilityReason: record.eligibilityReason,
      });
    }
    if (requireLearningEligible && record.state !== SEGMENT_STATES.CLOSED) {
      return refuse(TELEMETRY_REASONS.SEGMENT_INCOMPLETE, {
        segmentId,
        state: record.state,
        closeReason: record.closeReason,
      });
    }
    const decorated = decorateSegment(record);
    const samples = includeSamples ? readSegmentSamples(segmentId) : null;
    return deepFreeze({
      ok: true,
      reason: null,
      segment: decorated,
      samples,
      learningEligible: decorated.learningEligible,
      eligibleForLearning: decorated.closedLearningEligible === true,
      samplesTruncated: decorated.samplesTruncated,
    });
  }

  function listSegments() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const record of ledger.listSegments()) out.push(decorateSegment(record));
    return Object.freeze(out);
  }

  function segmentSummaries() {
    if (state.disposed) return Object.freeze([]);
    const out = [];
    for (const segment of listSegments()) {
      out.push(deepFreeze({
        segmentId: segment.segmentId,
        state: segment.state,
        mode: segment.mode,
        inputSource: segment.inputSource,
        learningEligible: segment.learningEligible,
        eligibilityReason: segment.eligibilityReason,
        closedLearningEligible: segment.closedLearningEligible,
        sessionId: segment.sessionId,
        worldEpoch: segment.worldEpoch,
        learningEpoch: segment.learningEpoch,
        profileId: segment.profileId,
        baseVersionId: segment.baseVersionId,
        vehicleId: segment.vehicleId,
        incarnation: segment.incarnation,
        classId: segment.classId,
        openTick: segment.openTick,
        closeTick: segment.closeTick,
        closeReason: segment.closeReason,
        sampleCount: segment.sampleCount,
        firstSampleTick: segment.firstSampleTick,
        lastSampleTick: segment.lastSampleTick,
        retainedSampleCount: segment.retainedSampleCount,
        samplesTruncated: segment.samplesTruncated,
      }));
    }
    return Object.freeze(out);
  }

  function memorySnapshot() {
    const live = !state.disposed;
    const identityEntries = {
      classes: live ? state.tables.classes.list.length : 0,
      lanes: live ? state.tables.lanes.list.length : 0,
      leaders: live ? state.tables.leaders.list.length : 0,
      signals: live ? state.tables.signals.list.length : 0,
      conflicts: live ? state.tables.conflicts.list.length : 0,
    };
    const identityCodeUnits = live ? tableCodeUnits(state.tables) : 0;
    return deepFreeze({
      capacity: config.maxSamples,
      sampleBytes: SAMPLE_DENSE_BYTES,
      denseBytes: config.maxSamples * SAMPLE_DENSE_BYTES,
      typedArrayBytes: live ? state.bytes : 0,
      retainedSampleBytes: live ? state.rowCount * SAMPLE_DENSE_BYTES : 0,
      identityEntries,
      identityEntryCount: live ? tableSize(state.tables) : 0,
      identityCodeUnits,
      identityBytes: identityCodeUnits * 2,
      segmentMetadataEntries: live ? state.meta.size : 0,
      budgetBytes: config.maxBytes,
      withinBudget: config.maxSamples * SAMPLE_DENSE_BYTES <= config.maxBytes,
    });
  }

  function stats() {
    const segStats = ledger.stats();
    const counters = { ...state.counters };
    return deepFreeze({
      version: TELEMETRY_VERSION,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      units: TELEMETRY_UNITS,
      tickHz: TELEMETRY_TICK_HZ,
      fixedDt: TELEMETRY_FIXED_DT,
      sampleCadenceTicks: config.sampleCadenceTicks,
      sampleHz: TELEMETRY_TICK_HZ / config.sampleCadenceTicks,
      overflowPolicy: config.overflowPolicy,
      capacity: config.maxSamples,
      maxSegments: config.maxSegments,
      maxSeenSegmentIds: config.maxSeenSegmentIds,
      maxBytes: config.maxBytes,
      rowCount: state.disposed ? 0 : state.rowCount,
      retainedRows: state.disposed ? 0 : state.rowCount,
      baseRow: state.disposed ? 0 : state.baseRow,
      nextRow: state.disposed ? 0 : state.nextRow,
      openSegmentId: segStats.openSegmentId,
      retainedSegments: segStats.retainedSegments,
      segments: segStats,
      samplesRecorded: counters.samplesRecorded,
      samplesRefused: counters.samplesRefused,
      droppedOldest: counters.droppedOldest,
      droppedNewest: counters.droppedNewest,
      overflowEvents: counters.overflowEvents,
      segmentsOpenedFailed: counters.segmentsOpenedFailed,
      segmentsOpened: segStats.segmentsOpened,
      segmentsClosed: segStats.segmentsClosed,
      segmentsIncomplete: segStats.segmentsIncomplete,
      segmentsEvicted: segStats.segmentsEvicted,
      duplicateSegments: segStats.duplicateSegments,
      ineligibleSegments: segStats.ineligibleSegments,
      eligibleSegments: segStats.eligibleSegments,
      learningSegments: segStats.learningSegments,
      lastRefusal: state.lastRefusal,
      lastDrop: state.lastDrop,
      disposed: state.disposed,
      memory: memorySnapshot(),
    });
  }

  function getStats() {
    return stats();
  }

  function snapshot() {
    const tables = state.tables;
    const rows = [];
    if (!state.disposed) {
      for (let row = state.baseRow; row < state.nextRow; row += 1) rows.push(readRow(row));
    }
    const segmentMetas = [];
    for (const meta of state.meta.values()) {
      segmentMetas.push(deepFreeze({
        segmentId: meta.segmentId,
        startRow: meta.startRow,
        endRow: meta.endRow,
        firstSampleTick: meta.firstSampleTick,
        lastSampleTick: meta.lastSampleTick,
      }));
    }
    segmentMetas.sort((a, b) => a.startRow - b.startRow);
    return deepFreeze({
      version: TELEMETRY_VERSION,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      units: TELEMETRY_UNITS,
      config: { ...config },
      rows: {
        baseRow: state.disposed ? 0 : state.baseRow,
        nextRow: state.disposed ? 0 : state.nextRow,
        rowCount: state.disposed ? 0 : state.rowCount,
      },
      samples: rows,
      segmentMetas,
      ledger: ledger.snapshot(),
      identities: {
        classes: [...tables.classes.list],
        lanes: [...tables.lanes.list],
        leaders: [...tables.leaders.list],
        signals: tables.signals.list.map((entry) => ({ ...entry })),
        conflicts: [...tables.conflicts.list],
      },
      counters: { ...state.counters },
      lastRefusal: state.lastRefusal,
      lastDrop: state.lastDrop,
      disposed: state.disposed,
    });
  }

  function validateIdentitySnapshot(identities) {
    const inspected = inspectPlainRecord(identities);
    if (!inspected.ok) return null;
    const allowed = ['classes', 'lanes', 'leaders', 'signals', 'conflicts'];
    for (const name of inspected.names) {
      if (!allowed.includes(name)) return null;
    }
    const tables = createTables();
    const limits = {
      classes: RECORDER_LIMITS.maxClassEntries,
      lanes: RECORDER_LIMITS.maxIdentityEntries,
      leaders: RECORDER_LIMITS.maxIdentityEntries,
      conflicts: RECORDER_LIMITS.maxIdentityEntries,
    };
    for (const name of ['classes', 'lanes', 'leaders', 'conflicts']) {
      const list = inspected.fields.get(name);
      if (!Array.isArray(list) || list.length > limits[name]) return null;
      for (const item of list) {
        const maxLength = name === 'classes' ? RECORDER_LIMITS.maxClassIdCodeUnits : RECORDER_LIMITS.maxIdentityCodeUnits;
        if (!isBoundedId(item, maxLength)) return null;
        if (tables[name].map.has(item)) return null;
        tables[name].list.push(item);
        tables[name].map.set(item, tables[name].list.length);
      }
    }
    const signals = inspected.fields.get('signals');
    if (!Array.isArray(signals) || signals.length > RECORDER_LIMITS.maxIdentityEntries) return null;
    for (const raw of signals) {
      const entry = inspectPlainRecord(raw);
      if (!entry.ok) return null;
      for (const name of entry.names) {
        if (name !== 'signalId' && name !== 'signalMovementId' && name !== 'stopLineId') return null;
      }
      const signalId = entry.fields.has('signalId') ? entry.fields.get('signalId') : null;
      const signalMovementId = entry.fields.has('signalMovementId') ? entry.fields.get('signalMovementId') : null;
      const stopLineId = entry.fields.has('stopLineId') ? entry.fields.get('stopLineId') : null;
      for (const value of [signalId, signalMovementId, stopLineId]) {
        if (value !== null && !isBoundedId(value)) return null;
      }
      if (signalId === null && signalMovementId === null && stopLineId === null) return null;
      const key = signalKey(signalId, signalMovementId, stopLineId);
      if (tables.signals.map.has(key)) return null;
      const frozen = deepFreeze({ signalId, signalMovementId, stopLineId });
      tables.signals.list.push(frozen);
      tables.signals.map.set(key, tables.signals.list.length);
    }
    return tables;
  }

  function encodeRestoredSample(columns, tables, physical, rowMeta, sample) {
    const validated = validateTickFrame(sample);
    if (!validated.ok) return validated;
    const normalized = validated.sample;
    const refs = {};
    const lookup = (name, table, value) => {
      if (value === null) {
        refs[name] = 0;
        return true;
      }
      const ref = table.map.get(value);
      if (ref === undefined) return false;
      refs[name] = ref;
      return true;
    };
    if (!lookup('classRef', tables.classes, normalized.classId)) return { ok: false };
    if (!lookup('laneRef', tables.lanes, normalized.laneId)) return { ok: false };
    if (!lookup('leaderRef', tables.leaders, normalized.leaderId)) return { ok: false };
    if (!lookup('conflictRef', tables.conflicts, normalized.conflictId)) return { ok: false };
    const hasSignal = normalized.signalId !== null || normalized.signalMovementId !== null || normalized.stopLineId !== null;
    if (!hasSignal) {
      refs.signalRef = 0;
    } else {
      const key = signalKey(normalized.signalId, normalized.signalMovementId, normalized.stopLineId);
      const ref = tables.signals.map.get(key);
      if (ref === undefined) return { ok: false };
      refs.signalRef = ref;
    }
    const plan = { ...refs };
    writeSampleColumns(columns, physical, normalized, plan);
    return { ok: true, sample: normalized, plan, tick: normalized.tick };
  }

  function restore(snapshotInput) {
    if (state.disposed) return refuse(TELEMETRY_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(snapshotInput);
    if (!inspected.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    const snap = inspected.fields;
    const allowedSnapshotFields = new Set([
      'version', 'schemaVersion', 'units', 'config', 'rows', 'samples',
      'segmentMetas', 'ledger', 'identities', 'counters', 'lastRefusal',
      'lastDrop', 'disposed',
    ]);
    for (const name of inspected.names) {
      if (!allowedSnapshotFields.has(name)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    if (snap.get('version') !== TELEMETRY_VERSION
      || snap.get('schemaVersion') !== TELEMETRY_SCHEMA_VERSION
      || snap.get('units') !== TELEMETRY_UNITS) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    const snapConfig = snap.get('config');
    if (!isObjectRecord(snapConfig)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    for (const key of Object.keys(config)) {
      if (snapConfig[key] !== config[key]) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    if (Object.keys(snapConfig).length !== Object.keys(config).length) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    const rows = snap.get('rows');
    if (!isObjectRecord(rows)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    const baseRow = rows.baseRow;
    const nextRow = rows.nextRow;
    const rowCount = rows.rowCount;
    if (!isNonNegativeSafeInteger(baseRow) || !isNonNegativeSafeInteger(nextRow) || !isNonNegativeSafeInteger(rowCount)) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    if (nextRow !== baseRow + rowCount || rowCount > config.maxSamples) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    const rawSamples = snap.get('samples');
    if (!Array.isArray(rawSamples) || rawSamples.length !== rowCount) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    const tables = validateIdentitySnapshot(snap.get('identities'));
    if (!tables) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);

    const restorableLedger = createSegmentLedger({
      maxRetained: config.maxSegments,
      maxSeen: config.maxSeenSegmentIds,
    });
    const ledgerRestored = restorableLedger.restore(snap.get('ledger'));
    if (!ledgerRestored.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);

    const rawMetas = snap.get('segmentMetas');
    if (!Array.isArray(rawMetas) || rawMetas.length > config.maxSegments) {
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    const ledgerSegments = restorableLedger.listSegments();
    const ledgerMap = new Map(ledgerSegments.map((segment) => [segment.segmentId, segment]));
    const metas = new Map();
    const ranges = [];
    for (const raw of rawMetas) {
      const metaInspected = inspectPlainRecord(raw);
      if (!metaInspected.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      const fields = metaInspected.fields;
      const allowedMeta = ['segmentId', 'startRow', 'endRow', 'firstSampleTick', 'lastSampleTick'];
      for (const name of metaInspected.names) {
        if (!allowedMeta.includes(name)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      const segmentId = fields.get('segmentId');
      if (typeof segmentId !== 'string' || !ledgerMap.has(segmentId) || metas.has(segmentId)) {
        return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      const startRow = fields.get('startRow');
      const endRow = fields.get('endRow');
      if (!isNonNegativeSafeInteger(startRow) || startRow > nextRow) {
        return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      const segment = ledgerMap.get(segmentId);
      if (endRow === null) {
        if (segment.state !== SEGMENT_STATES.OPEN) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      } else {
        if (!isNonNegativeSafeInteger(endRow) || endRow < startRow || endRow > nextRow) {
          return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
        }
        if (segment.state === SEGMENT_STATES.OPEN) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      const firstSampleTick = fields.has('firstSampleTick') ? fields.get('firstSampleTick') : null;
      const lastSampleTick = fields.has('lastSampleTick') ? fields.get('lastSampleTick') : null;
      for (const value of [firstSampleTick, lastSampleTick]) {
        if (value !== null && !isNonNegativeSafeInteger(value)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      if (firstSampleTick !== null && lastSampleTick !== null && firstSampleTick > lastSampleTick) {
        return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      for (const [otherStart, otherEnd] of ranges) {
        if (startRow < otherEnd && otherStart < (endRow ?? nextRow)) {
          return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
        }
      }
      ranges.push([startRow, endRow ?? nextRow]);
      metas.set(segmentId, {
        segmentId,
        startRow,
        endRow,
        sampleCount: (endRow ?? nextRow) - startRow,
        firstSampleTick,
        lastSampleTick,
      });
    }
    for (const segment of ledgerSegments) {
      if (segment.state === SEGMENT_STATES.OPEN && !metas.has(segment.segmentId)) {
        return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
    }
    const rawCounters = snap.get('counters');
    if (!isObjectRecord(rawCounters)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    const counters = emptyRecorderCounters();
    for (const key of Object.keys(counters)) {
      const value = rawCounters[key];
      if (!isNonNegativeSafeInteger(value)) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      counters[key] = value;
    }
    const lastRefusal = validateDiagnosticSnapshot(snap.get('lastRefusal'));
    if (!lastRefusal.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    const lastDrop = validateDiagnosticSnapshot(snap.get('lastDrop'));
    if (!lastDrop.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    if (snap.get('disposed') === true) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);

    const columns = allocateColumns(config.maxSamples).columns;
    let previousTick = null;
    let lastSegmentTick = null;
    for (let index = 0; index < rawSamples.length; index += 1) {
      const logicalRow = baseRow + index;
      const sample = rawSamples[index];
      const encoded = encodeRestoredSample(columns, tables, logicalRow % config.maxSamples, { row: logicalRow }, sample);
      if (!encoded.ok) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      const tick = encoded.tick;
      if (tick < config.anchorTick || (tick - config.anchorTick) % config.sampleCadenceTicks !== 0) {
        return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      }
      if (previousTick !== null && tick <= previousTick) return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
      previousTick = tick;
      lastSegmentTick = tick;
      for (const meta of metas.values()) {
        const end = meta.endRow === null ? nextRow : meta.endRow;
        if (logicalRow >= meta.startRow && logicalRow < end) {
          const segment = ledgerMap.get(meta.segmentId);
          if (sample.mode !== segment.mode
            || sample.inputSource !== segment.inputSource
            || sample.classId !== segment.classId) {
            return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
          }
          if (meta.firstSampleTick === null) meta.firstSampleTick = tick;
          if (meta.lastSampleTick === null) meta.lastSampleTick = tick;
          break;
        }
      }
    }
    const nextState = {
      columns,
      bytes: config.maxSamples * SAMPLE_DENSE_BYTES,
      tables,
      meta: metas,
      nextRow,
      baseRow,
      rowCount,
      lastSegmentTick,
      lastRefusal: lastRefusal.value,
      lastDrop: lastDrop.value,
      counters,
      disposed: false,
    };
    // Commit the restored ledger and state atomically.
    const backup = state;
    state = nextState;
    const ledgerBackup = ledger.snapshot();
    const ledgerApplied = ledger.restore(snap.get('ledger'));
    if (!ledgerApplied.ok) {
      state = backup;
      ledger.restore(ledgerBackup);
      return refuse(TELEMETRY_REASONS.INVALID_SNAPSHOT);
    }
    return deepFreeze({
      ok: true,
      reason: null,
      restored: true,
      rowCount: nextState.rowCount,
      baseRow: nextState.baseRow,
      nextRow: nextState.nextRow,
      segments: ledgerSegments.length,
    });
  }

  function dispose() {
    if (state.disposed) {
      return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    }
    state.disposed = true;
    state.columns = null;
    state.bytes = 0;
    state.meta.clear();
    ledger.dispose();
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    get config() { return config; },
    get capacity() { return config.maxSamples; },
    get overflowPolicy() { return config.overflowPolicy; },
    get disposed() { return state.disposed; },
    openSegment,
    closeSegment,
    incompleteSegment,
    record,
    recordChecked,
    readRow,
    readRetainedSamples,
    readSegmentSamples,
    readClosedSegment,
    getSegment(segmentId) {
      if (state.disposed) return null;
      const record = ledger.getSegment(segmentId);
      return record ? decorateSegment(record) : null;
    },
    getOpenSegment() {
      if (state.disposed) return null;
      const record = ledger.getOpenSegment();
      return record ? decorateSegment(record) : null;
    },
    listSegments,
    segmentSummaries,
    stats,
    getStats,
    snapshot,
    restore,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Artifact filter and partial segments                                       */
/* -------------------------------------------------------------------------- */

export const ARTIFACT_KINDS = Object.freeze({
  COLLISION: 'COLLISION',
  TELEPORT: 'TELEPORT',
  PAUSE: 'PAUSE',
  INCOMPLETE_SAMPLE: 'INCOMPLETE_SAMPLE',
});

export const COMPLETENESS_DEGREES = Object.freeze({
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
  TRUNCATED: 'TRUNCATED',
});

export const ARTIFACT_LIMITS = Object.freeze({
  defaultMaxArtifacts: 1024,
  maxArtifacts: 4096,
  minArtifacts: 16,
  artifactIdCodeUnits: 256,
  identityCodeUnits: 128,
  maxWindowSamples: 65536,
  maxWindowTicks: 0xffffffff,
});

export const ARTIFACT_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_ARTIFACT_ID: 'INVALID_ARTIFACT_ID',
  INVALID_KIND: 'INVALID_KIND',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_END_TICK: 'INVALID_END_TICK',
  INVALID_WINDOW: 'INVALID_WINDOW',
  INVALID_SAMPLES: 'INVALID_SAMPLES',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  DUPLICATE_ARTIFACT_ID: 'DUPLICATE_ARTIFACT_ID',
  ARTIFACT_LIMIT: 'ARTIFACT_LIMIT',
  DISPOSED: 'DISPOSED',
});

export const ARTIFACT_WINDOW_REASONS = Object.freeze({
  NO_ARTIFACT: 'NO_ARTIFACT',
  ARTIFACT_PREFIX_USABLE: 'ARTIFACT_PREFIX_USABLE',
  SUPPRESSED_AT_START: 'SUPPRESSED_AT_START',
  NO_USABLE_PREFIX: 'NO_USABLE_PREFIX',
  INCOMPLETE_SOURCE: 'INCOMPLETE_SOURCE',
  MISSING_SAMPLES: 'MISSING_SAMPLES',
  EMPTY_WINDOW: 'EMPTY_WINDOW',
});

const ARTIFACT_KIND_VALUES = Object.freeze(Object.values(ARTIFACT_KINDS));
const ARTIFACT_FIELDS = Object.freeze([
  'kind', 'artifactId', 'tick', 'endTick',
  'source', 'reason', 'incidentId', 'impulseNs', 'otherEntityId',
  'operationId', 'mapId', 'laneId', 'validatedTick', 'pointX', 'pointZ', 'mode',
]);
const ARTIFACT_STRING_FIELDS = Object.freeze([
  'source', 'reason', 'incidentId', 'otherEntityId', 'operationId', 'mapId', 'laneId', 'mode',
]);
const ARTIFACT_NUMBER_FIELDS = Object.freeze(['impulseNs', 'pointX', 'pointZ']);

function normalizeArtifact(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: inspected.field ?? null };
  for (const name of inspected.names) {
    if (!ARTIFACT_FIELDS.includes(name)) {
      return { ok: false, reason: ARTIFACT_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  for (const name of ['kind', 'artifactId', 'tick']) {
    if (!inspected.fields.has(name)) {
      return { ok: false, reason: ARTIFACT_REASONS.MISSING_FIELD, field: name };
    }
  }
  const kind = inspected.fields.get('kind');
  if (typeof kind !== 'string' || !ARTIFACT_KIND_VALUES.includes(kind)) {
    return { ok: false, reason: ARTIFACT_REASONS.INVALID_KIND, field: 'kind' };
  }
  const artifactId = inspected.fields.get('artifactId');
  if (!isBoundedId(artifactId, ARTIFACT_LIMITS.artifactIdCodeUnits)) {
    return { ok: false, reason: ARTIFACT_REASONS.INVALID_ARTIFACT_ID, field: 'artifactId' };
  }
  const tick = inspected.fields.get('tick');
  if (!isNonNegativeSafeInteger(tick) || tick > ARTIFACT_LIMITS.maxWindowTicks) {
    return { ok: false, reason: ARTIFACT_REASONS.INVALID_TICK, field: 'tick' };
  }
  let endTick = tick;
  if (inspected.fields.has('endTick') && inspected.fields.get('endTick') !== null) {
    endTick = inspected.fields.get('endTick');
    if (!isNonNegativeSafeInteger(endTick) || endTick < tick || endTick > ARTIFACT_LIMITS.maxWindowTicks) {
      return { ok: false, reason: ARTIFACT_REASONS.INVALID_END_TICK, field: 'endTick' };
    }
  }
  const record = { kind, artifactId, tick, endTick };
  for (const name of ARTIFACT_STRING_FIELDS) {
    if (!inspected.fields.has(name)) continue;
    const value = inspected.fields.get(name);
    if (value === null) {
      record[name] = null;
      continue;
    }
    if (!isBoundedId(value)) {
      return { ok: false, reason: ARTIFACT_REASONS.INVALID_FIELD, field: name };
    }
    record[name] = value;
  }
  for (const name of ARTIFACT_NUMBER_FIELDS) {
    if (!inspected.fields.has(name)) continue;
    const value = inspected.fields.get(name);
    if (value === null) {
      record[name] = null;
      continue;
    }
    if (!isFiniteNumber(value) || (name === 'impulseNs' && value < 0)) {
      return { ok: false, reason: ARTIFACT_REASONS.INVALID_FIELD, field: name };
    }
    record[name] = value;
  }
  if (inspected.fields.has('validatedTick')) {
    const value = inspected.fields.get('validatedTick');
    if (value === null) {
      record.validatedTick = null;
    } else if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, reason: ARTIFACT_REASONS.INVALID_FIELD, field: 'validatedTick' };
    } else {
      record.validatedTick = value;
    }
  }
  return { ok: true, artifact: deepFreeze(record) };
}

/** Validate and normalize one authoritative artifact record. */
export function validateArtifact(raw) {
  const normalized = normalizeArtifact(raw);
  if (!normalized.ok) return refuse(normalized.reason, { field: normalized.field });
  return allow({ artifact: normalized.artifact });
}

function compareArtifactOrder(a, b) {
  if (a.tick !== b.tick) return a.tick - b.tick;
  return a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0;
}

function validateWindowSample(sample) {
  const copied = deepCopyPlain(sample, 0, 8);
  if (!copied.ok || !isObjectRecord(copied.value)) {
    return { ok: false };
  }
  const tick = copied.value.tick;
  if (!isNonNegativeSafeInteger(tick) || tick > ARTIFACT_LIMITS.maxWindowTicks) {
    return { ok: false };
  }
  return { ok: true, sample: deepFreeze(copied.value), tick };
}

function classifyWindowInternal(rawInput, validatedArtifacts) {
  const inspected = inspectPlainRecord(rawInput);
  if (!inspected.ok) return refuse(ARTIFACT_REASONS.INVALID_WINDOW, { field: inspected.field ?? null });
  const allowed = [
    'startTick', 'endTick', 'samples', 'eligible', 'incompleteSource',
    'expectedSampleCount', 'cadenceTicks', 'segmentId',
  ];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) return refuse(ARTIFACT_REASONS.UNKNOWN_FIELD, { field: name });
  }
  const fields = inspected.fields;
  for (const name of ['startTick', 'endTick']) {
    if (!fields.has(name)) return refuse(ARTIFACT_REASONS.MISSING_FIELD, { field: name });
  }
  const startTick = fields.get('startTick');
  const endTick = fields.get('endTick');
  if (!isNonNegativeSafeInteger(startTick) || !isNonNegativeSafeInteger(endTick) || endTick < startTick) {
    return refuse(ARTIFACT_REASONS.INVALID_WINDOW, { field: 'endTick' });
  }
  let eligible = true;
  if (fields.has('eligible')) {
    eligible = fields.get('eligible');
    if (typeof eligible !== 'boolean') return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'eligible' });
  }
  let incompleteSource = false;
  if (fields.has('incompleteSource')) {
    incompleteSource = fields.get('incompleteSource');
    if (typeof incompleteSource !== 'boolean') {
      return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'incompleteSource' });
    }
  }
  let expectedSampleCount = null;
  if (fields.has('expectedSampleCount') && fields.get('expectedSampleCount') !== null) {
    expectedSampleCount = fields.get('expectedSampleCount');
    if (!isNonNegativeSafeInteger(expectedSampleCount)) {
      return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'expectedSampleCount' });
    }
  }
  let cadenceTicks = SAMPLE_CADENCE_TICKS;
  if (fields.has('cadenceTicks')) {
    cadenceTicks = fields.get('cadenceTicks');
    if (!Number.isSafeInteger(cadenceTicks) || cadenceTicks < 1 || cadenceTicks > TICK_HZ) {
      return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'cadenceTicks' });
    }
  }
  let segmentId = null;
  if (fields.has('segmentId') && fields.get('segmentId') !== null) {
    segmentId = fields.get('segmentId');
    if (!isBoundedId(segmentId)) return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'segmentId' });
  }
  let rawSamples = [];
  if (fields.has('samples')) {
    rawSamples = fields.get('samples');
    if (!Array.isArray(rawSamples) || rawSamples.length > ARTIFACT_LIMITS.maxWindowSamples) {
      return refuse(ARTIFACT_REASONS.INVALID_SAMPLES);
    }
  }
  const windowSamples = [];
  let previousTick = null;
  for (const rawSample of rawSamples) {
    const checked = validateWindowSample(rawSample);
    if (!checked.ok) return refuse(ARTIFACT_REASONS.INVALID_SAMPLES);
    if (checked.tick < startTick || checked.tick > endTick) {
      return refuse(ARTIFACT_REASONS.INVALID_SAMPLES);
    }
    if (previousTick !== null && checked.tick <= previousTick) {
      return refuse(ARTIFACT_REASONS.INVALID_SAMPLES);
    }
    previousTick = checked.tick;
    windowSamples.push(checked.sample);
  }

  const overlapping = validatedArtifacts
    .filter((artifact) => artifact.tick <= endTick && artifact.endTick >= startTick)
    .sort(compareArtifactOrder);
  const firstArtifact = overlapping.length > 0 ? overlapping[0] : null;
  const boundaryTick = firstArtifact
    ? (firstArtifact.tick <= startTick ? startTick : firstArtifact.tick)
    : null;
  const prefixSamples = boundaryTick === null
    ? windowSamples
    : windowSamples.filter((sample) => sample.tick < boundaryTick);

  const causes = [];
  const pushCause = (code) => {
    if (!causes.includes(code)) causes.push(code);
  };
  for (const artifact of overlapping) pushCause(artifact.kind);
  if (incompleteSource) pushCause(ARTIFACT_WINDOW_REASONS.INCOMPLETE_SOURCE);
  let missingSamples = false;
  if (expectedSampleCount !== null && prefixSamples.length < expectedSampleCount) {
    missingSamples = true;
    pushCause(ARTIFACT_WINDOW_REASONS.MISSING_SAMPLES);
  }

  let degree;
  let reason;
  if (overlapping.length > 0) {
    if (prefixSamples.length > 0) {
      degree = COMPLETENESS_DEGREES.PARTIAL;
      reason = ARTIFACT_WINDOW_REASONS.ARTIFACT_PREFIX_USABLE;
    } else {
      degree = COMPLETENESS_DEGREES.TRUNCATED;
      reason = boundaryTick === startTick
        ? ARTIFACT_WINDOW_REASONS.SUPPRESSED_AT_START
        : ARTIFACT_WINDOW_REASONS.NO_USABLE_PREFIX;
    }
  } else if (windowSamples.length === 0) {
    degree = COMPLETENESS_DEGREES.TRUNCATED;
    reason = ARTIFACT_WINDOW_REASONS.EMPTY_WINDOW;
  } else if (incompleteSource) {
    degree = COMPLETENESS_DEGREES.PARTIAL;
    reason = ARTIFACT_WINDOW_REASONS.INCOMPLETE_SOURCE;
  } else if (missingSamples) {
    degree = COMPLETENESS_DEGREES.PARTIAL;
    reason = ARTIFACT_WINDOW_REASONS.MISSING_SAMPLES;
  } else {
    degree = COMPLETENESS_DEGREES.COMPLETE;
    reason = ARTIFACT_WINDOW_REASONS.NO_ARTIFACT;
  }

  const prefixUsable = prefixSamples.length > 0;
  const prefixFromTick = prefixUsable ? prefixSamples[0].tick : null;
  const prefixToTick = prefixUsable ? prefixSamples[prefixSamples.length - 1].tick : null;
  const prefixDurationTicks = prefixUsable && prefixSamples.length >= 2
    ? prefixToTick - prefixFromTick
    : 0;
  const artifactPrefix = overlapping.length > 0 && prefixUsable;
  const evidenceUsable = eligible === true
    && prefixUsable
    && (degree === COMPLETENESS_DEGREES.COMPLETE || artifactPrefix);
  const spanTicks = endTick - startTick;
  return deepFreeze({
    ok: true,
    version: TELEMETRY_VERSION,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    degree,
    reason,
    causes,
    eligible,
    segmentId,
    incompleteSource,
    missingSamples,
    firstArtifact: firstArtifact ? { ...firstArtifact } : null,
    window: {
      startTick,
      endTick,
      spanTicks,
      spanSeconds: spanTicks / TELEMETRY_TICK_HZ,
      eligible,
    },
    sampleCount: windowSamples.length,
    prefix: {
      usable: prefixUsable,
      artifactFree: true,
      evidenceUsable,
      sampleCount: prefixSamples.length,
      samples: prefixSamples,
      fromTick: prefixFromTick,
      toTick: prefixToTick,
      durationTicks: prefixDurationTicks,
      durationSeconds: prefixDurationTicks / TELEMETRY_TICK_HZ,
      denominator: {
        sampleCount: prefixSamples.length,
        observedTicks: prefixDurationTicks,
        windowTicks: spanTicks,
        fullWindow: degree === COMPLETENESS_DEGREES.COMPLETE,
      },
    },
    suppressed: overlapping.length > 0
      ? {
          fromTick: boundaryTick,
          toTick: endTick,
          artifacts: overlapping,
          artifactIds: overlapping.map((artifact) => artifact.artifactId),
          artifactKinds: [...new Set(overlapping.map((artifact) => artifact.kind))],
        }
      : null,
    evidenceUsable,
    cadenceTicks,
  });
}

/**
 * Pure artifact-window classification. Consumes authoritative artifacts and
 * tick-stamped samples, splits at the first artifact and returns the usable
 * pre-artifact prefix with explicit COMPLETE / PARTIAL / TRUNCATED degree and
 * closed reason. Never invents samples or interpolates missing ticks.
 */
export function classifyArtifactWindow(input) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) return refuse(ARTIFACT_REASONS.INVALID_WINDOW, { field: inspected.field ?? null });
  if (!inspected.fields.has('artifacts')) {
    return refuse(ARTIFACT_REASONS.MISSING_FIELD, { field: 'artifacts' });
  }
  const rawArtifacts = inspected.fields.get('artifacts');
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length > ARTIFACT_LIMITS.maxArtifacts) {
    return refuse(ARTIFACT_REASONS.INVALID_FIELD, { field: 'artifacts' });
  }
  const artifacts = [];
  const seenIds = new Set();
  for (const raw of rawArtifacts) {
    const normalized = normalizeArtifact(raw);
    if (!normalized.ok) return refuse(normalized.reason, { field: normalized.field ?? null });
    if (seenIds.has(normalized.artifact.artifactId)) {
      return refuse(ARTIFACT_REASONS.DUPLICATE_ARTIFACT_ID, { artifactId: normalized.artifact.artifactId });
    }
    seenIds.add(normalized.artifact.artifactId);
    artifacts.push(normalized.artifact);
  }
  const windowInput = {};
  for (const name of inspected.names) {
    if (name !== 'artifacts') windowInput[name] = inspected.fields.get(name);
  }
  return classifyWindowInternal(windowInput, artifacts);
}

function normalizeArtifactOptions(options) {
  let maxArtifacts = ARTIFACT_LIMITS.defaultMaxArtifacts;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options);
    if (!inspected.ok) throw makeConfigError('artifact filter options must be a plain object', inspected.reason, TypeError);
    for (const name of inspected.names) {
      if (name !== 'maxArtifacts') {
        throw makeConfigError(`unknown artifact filter option "${name}"`, ARTIFACT_REASONS.UNKNOWN_FIELD, TypeError);
      }
    }
    if (inspected.fields.has('maxArtifacts')) {
      maxArtifacts = inspected.fields.get('maxArtifacts');
      if (!Number.isSafeInteger(maxArtifacts)
        || maxArtifacts < ARTIFACT_LIMITS.minArtifacts
        || maxArtifacts > ARTIFACT_LIMITS.maxArtifacts) {
        throw makeConfigError(
          `maxArtifacts must be an integer in ${ARTIFACT_LIMITS.minArtifacts}..${ARTIFACT_LIMITS.maxArtifacts}`,
          ARTIFACT_REASONS.INVALID_OPTIONS,
          RangeError,
        );
      }
    }
  }
  return Object.freeze({ maxArtifacts });
}

/**
 * Create a bounded artifact filter. Authoritative owners attach collision,
 * teleport/recovery, pause/focus spans and incomplete-sample facts; the filter
 * splits windows at the first artifact, keeps only the pre-artifact prefix and
 * reports completeness explicitly. Duplicate artifact IDs and over-capacity
 * admissions are refused and counted rather than silently dropped.
 */
export function createArtifactFilter(options) {
  const config = normalizeArtifactOptions(options);
  let state = {
    artifacts: [],
    byId: new Map(),
    counters: {
      accepted: 0,
      duplicates: 0,
      refused: 0,
      limitRejections: 0,
    },
    lastRefusal: null,
    disposed: false,
  };

  function addArtifact(raw) {
    if (state.disposed) return refuse(ARTIFACT_REASONS.DISPOSED);
    const normalized = normalizeArtifact(raw);
    if (!normalized.ok) {
      state.counters.refused += 1;
      state.lastRefusal = deepFreeze({ reason: normalized.reason, field: normalized.field ?? null });
      return refuse(normalized.reason, { field: normalized.field ?? null });
    }
    const artifact = normalized.artifact;
    if (state.byId.has(artifact.artifactId)) {
      state.counters.duplicates += 1;
      state.lastRefusal = deepFreeze({ reason: ARTIFACT_REASONS.DUPLICATE_ARTIFACT_ID, artifactId: artifact.artifactId });
      return refuse(ARTIFACT_REASONS.DUPLICATE_ARTIFACT_ID, {
        artifactId: artifact.artifactId,
        duplicate: true,
      });
    }
    if (state.artifacts.length >= config.maxArtifacts) {
      state.counters.limitRejections += 1;
      state.lastRefusal = deepFreeze({ reason: ARTIFACT_REASONS.ARTIFACT_LIMIT, artifactId: artifact.artifactId });
      return refuse(ARTIFACT_REASONS.ARTIFACT_LIMIT, {
        artifactId: artifact.artifactId,
        maxArtifacts: config.maxArtifacts,
      });
    }
    state.artifacts.push(artifact);
    state.byId.set(artifact.artifactId, artifact);
    state.counters.accepted += 1;
    return allow({ artifact: deepFreeze({ ...artifact }) });
  }

  function evaluate(windowInput) {
    if (state.disposed) return refuse(ARTIFACT_REASONS.DISPOSED);
    return classifyWindowInternal(windowInput, state.artifacts);
  }

  function listArtifacts() {
    if (state.disposed) return Object.freeze([]);
    return Object.freeze(state.artifacts.map((artifact) => deepFreeze({ ...artifact })));
  }

  function stats() {
    return deepFreeze({
      version: TELEMETRY_VERSION,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      maxArtifacts: config.maxArtifacts,
      retainedArtifacts: state.disposed ? 0 : state.artifacts.length,
      ...state.counters,
      lastRefusal: state.lastRefusal,
      disposed: state.disposed,
      memory: {
        artifactEntries: state.disposed ? 0 : state.artifacts.length,
        artifactIdCodeUnits: state.disposed
          ? 0
          : state.artifacts.reduce((sum, artifact) => sum + artifact.artifactId.length, 0),
        budgetEntries: config.maxArtifacts,
      },
    });
  }

  function snapshot() {
    const artifacts = state.disposed ? [] : state.artifacts.map((artifact) => ({ ...artifact }));
    return deepFreeze({
      version: TELEMETRY_VERSION,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      config: { ...config },
      artifacts,
      counters: { ...state.counters },
      lastRefusal: state.lastRefusal,
      disposed: state.disposed,
    });
  }

  function restore(snapshotInput) {
    if (state.disposed) return refuse(ARTIFACT_REASONS.DISPOSED);
    const inspected = inspectPlainRecord(snapshotInput);
    if (!inspected.ok) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    const snap = inspected.fields;
    const allowedSnapshotFields = new Set([
      'version', 'schemaVersion', 'config', 'artifacts', 'counters',
      'lastRefusal', 'disposed',
    ]);
    for (const name of inspected.names) {
      if (!allowedSnapshotFields.has(name)) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    }
    if (snap.get('version') !== TELEMETRY_VERSION
      || snap.get('schemaVersion') !== TELEMETRY_SCHEMA_VERSION) {
      return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    }
    const snapConfig = snap.get('config');
    if (!isObjectRecord(snapConfig) || snapConfig.maxArtifacts !== config.maxArtifacts) {
      return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    }
    const rawArtifacts = snap.get('artifacts');
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length > config.maxArtifacts) {
      return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    }
    const artifacts = [];
    const byId = new Map();
    for (const raw of rawArtifacts) {
      const normalized = normalizeArtifact(raw);
      if (!normalized.ok) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
      if (byId.has(normalized.artifact.artifactId)) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
      artifacts.push(normalized.artifact);
      byId.set(normalized.artifact.artifactId, normalized.artifact);
    }
    const rawCounters = snap.get('counters');
    if (!isObjectRecord(rawCounters)) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    const counters = { accepted: 0, duplicates: 0, refused: 0, limitRejections: 0 };
    for (const key of Object.keys(counters)) {
      const value = rawCounters[key];
      if (!isNonNegativeSafeInteger(value)) return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
      counters[key] = value;
    }
    const lastRefusal = validateDiagnosticSnapshot(snap.get('lastRefusal'));
    if (!lastRefusal.ok) {
      return refuse(ARTIFACT_REASONS.INVALID_SNAPSHOT);
    }
    state = {
      artifacts,
      byId,
      counters,
      lastRefusal: lastRefusal.value,
      disposed: false,
    };
    return allow({ restored: true, artifacts: artifacts.length });
  }

  function dispose() {
    if (state.disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    state.disposed = true;
    state.artifacts = [];
    state.byId.clear();
    return deepFreeze({ ok: true, disposed: true, alreadyDisposed: false });
  }

  return Object.freeze({
    get config() { return config; },
    get disposed() { return state.disposed; },
    addArtifact,
    evaluate,
    listArtifacts,
    stats,
    getStats: stats,
    snapshot,
    restore,
    dispose,
  });
}

/* -------------------------------------------------------------------------- */
/* Vehicle-class normalization                                                */
/* -------------------------------------------------------------------------- */

export const ELIGIBILITY_CLASSES = Object.freeze({
  ELIGIBLE: 'ELIGIBLE',
  EXTERNAL_CONSTRAINT: 'EXTERNAL_CONSTRAINT',
  EXCLUDED: 'EXCLUDED',
});

const ELIGIBLE_LABEL = Object.freeze({ label: 'FREE_TRAFFIC', class: 'ELIGIBLE' });
const EXTERNAL_LABEL = (label) => Object.freeze({ label, class: 'EXTERNAL_CONSTRAINT' });
const EXCLUDED_LABEL = (label) => Object.freeze({ label, class: 'EXCLUDED' });

export const ELIGIBILITY_LABELS = Object.freeze({
  FREE_TRAFFIC: ELIGIBLE_LABEL,
  LEADER: EXTERNAL_LABEL('LEADER'),
  BLOCKED_GREEN: EXTERNAL_LABEL('BLOCKED_GREEN'),
  MECHANICAL_LIMIT: EXTERNAL_LABEL('MECHANICAL_LIMIT'),
  IMPACT: EXTERNAL_LABEL('IMPACT'),
  PAUSE: EXCLUDED_LABEL('PAUSE'),
  FOCUS_LOST: EXCLUDED_LABEL('FOCUS_LOST'),
  MANUAL_SEGMENT: EXCLUDED_LABEL('MANUAL_SEGMENT'),
  AUTO_SEGMENT: EXCLUDED_LABEL('AUTO_SEGMENT'),
  NOT_OBSERVABLE: EXCLUDED_LABEL('NOT_OBSERVABLE'),
});

export const NORMALIZATION_CHANNELS = Object.freeze([
  'acceleration', 'deceleration', 'lateral',
]);

export const NORMALIZATION_STATUS = Object.freeze({
  NORMALIZED: 'NORMALIZED',
  CAPABILITY_LIMITED: 'CAPABILITY_LIMITED',
  REFUSED: 'REFUSED',
});

export const NORMALIZATION_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_ELIGIBILITY: 'INVALID_ELIGIBILITY',
  WINDOW_INELIGIBLE: 'WINDOW_INELIGIBLE',
  WINDOW_TRUNCATED: 'WINDOW_TRUNCATED',
  WINDOW_PARTIAL: 'WINDOW_PARTIAL',
  EMPTY_SAMPLES: 'EMPTY_SAMPLES',
  SAMPLE_INVALID: 'SAMPLE_INVALID',
  SAMPLE_TICK_ORDER: 'SAMPLE_TICK_ORDER',
  NON_FINITE_REQUEST: 'NON_FINITE_REQUEST',
  CLASS_UNKNOWN: 'CLASS_UNKNOWN',
  CAPABILITY_UNKNOWN: 'CAPABILITY_UNKNOWN',
  ZERO_CAPABILITY: 'ZERO_CAPABILITY',
  NO_CHANNEL_DATA: 'NO_CHANNEL_DATA',
  NORMALIZED_FEATURE_REQUIRED: 'NORMALIZED_FEATURE_REQUIRED',
  INVALID_REFERENCE_CLASS: 'INVALID_REFERENCE_CLASS',
});

export const NORMALIZATION_DEFAULTS = Object.freeze({
  sustainedSaturationTicks: 12,
  saturationEpsilon: 1e-6,
  sampleCadenceTicks: SAMPLE_CADENCE_TICKS,
});

const NORMALIZED_SAMPLE_FIELDS = Object.freeze([
  'tick', 'requestedAcceleration', 'requestedDeceleration', 'lateralAcceleration', 'request',
]);

function parseEligibility(raw) {
  let label;
  let expectedClass = null;
  if (typeof raw === 'string') {
    label = raw;
  } else if (isObjectRecord(raw)) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return { ok: false };
    for (const name of inspected.names) {
      if (name !== 'label' && name !== 'class') return { ok: false };
    }
    if (!inspected.fields.has('label')) return { ok: false };
    label = inspected.fields.get('label');
    if (inspected.fields.has('class')) {
      expectedClass = inspected.fields.get('class');
      if (typeof expectedClass !== 'string') return { ok: false };
    }
  } else {
    return { ok: false };
  }
  if (typeof label !== 'string' || !Object.prototype.hasOwnProperty.call(ELIGIBILITY_LABELS, label)) {
    return { ok: false };
  }
  const entry = ELIGIBILITY_LABELS[label];
  if (expectedClass !== null && expectedClass !== entry.class) return { ok: false };
  return { ok: true, label, class: entry.class };
}

function parseNormalizationSamples(rawSamples) {
  if (!Array.isArray(rawSamples) || rawSamples.length > ARTIFACT_LIMITS.maxWindowSamples) {
    return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
  }
  if (rawSamples.length === 0) {
    return { ok: false, reason: NORMALIZATION_REASONS.EMPTY_SAMPLES };
  }
  const out = [];
  let previousTick = null;
  for (const raw of rawSamples) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
    for (const name of inspected.names) {
      if (!NORMALIZED_SAMPLE_FIELDS.includes(name)) {
        return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
      }
    }
    const tick = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
    }
    if (previousTick !== null && tick <= previousTick) {
      return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_TICK_ORDER };
    }
    previousTick = tick;
    let requestFields = null;
    if (inspected.fields.has('request')) {
      const requestInspected = inspectPlainRecord(inspected.fields.get('request'));
      if (!requestInspected.ok) return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
      for (const name of requestInspected.names) {
        if (name !== 'requestedAcceleration' && name !== 'requestedDeceleration' && name !== 'lateralAcceleration') {
          return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
        }
      }
      requestFields = requestInspected.fields;
    }
    const channels = {};
    for (const name of ['requestedAcceleration', 'requestedDeceleration', 'lateralAcceleration']) {
      const hasFlat = inspected.fields.has(name);
      const hasNested = requestFields !== null && requestFields.has(name);
      if (hasFlat && hasNested) {
        return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
      }
      let value = null;
      if (hasFlat) value = inspected.fields.get(name);
      else if (hasNested) value = requestFields.get(name);
      if (value !== null) {
        if (typeof value !== 'number') {
          return { ok: false, reason: NORMALIZATION_REASONS.SAMPLE_INVALID };
        }
        if (!Number.isFinite(value)) {
          return { ok: false, reason: NORMALIZATION_REASONS.NON_FINITE_REQUEST };
        }
      }
      channels[name] = value;
    }
    out.push({
      tick,
      requestedAcceleration: channels.requestedAcceleration,
      requestedDeceleration: channels.requestedDeceleration,
      lateralAcceleration: channels.lateralAcceleration,
    });
  }
  return { ok: true, samples: out };
}

function parseClassCapabilities(raw) {
  if (!isObjectRecord(raw)) return { ok: false, reason: NORMALIZATION_REASONS.CLASS_UNKNOWN };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: NORMALIZATION_REASONS.CLASS_UNKNOWN };
  const allowed = [
    'classId', 'classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration',
    'wheelbaseM', 'trackM',
  ];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) return { ok: false, reason: NORMALIZATION_REASONS.CLASS_UNKNOWN };
  }
  const classId = inspected.fields.get('classId');
  if (!isBoundedId(classId, RECORDER_LIMITS.maxClassIdCodeUnits)) {
    return { ok: false, reason: NORMALIZATION_REASONS.CLASS_UNKNOWN };
  }
  const caps = {};
  for (const name of ['classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration']) {
    if (!inspected.fields.has(name)) return { ok: false, reason: NORMALIZATION_REASONS.CAPABILITY_UNKNOWN };
    const value = inspected.fields.get(name);
    if (!isFiniteNumber(value)) return { ok: false, reason: NORMALIZATION_REASONS.CAPABILITY_UNKNOWN };
    if (value <= 0) return { ok: false, reason: NORMALIZATION_REASONS.ZERO_CAPABILITY };
    caps[name] = value;
  }
  for (const name of ['wheelbaseM', 'trackM']) {
    if (!inspected.fields.has(name)) continue;
    const value = inspected.fields.get(name);
    if (value === null || value === undefined) continue;
    if (!isFiniteNumber(value) || value <= 0) {
      return { ok: false, reason: NORMALIZATION_REASONS.CAPABILITY_UNKNOWN };
    }
  }
  return { ok: true, classId, caps };
}

function percentileNearestRank(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

function parseNormalizationOptions(options) {
  const resolved = { ...NORMALIZATION_DEFAULTS };
  if (options === undefined) return { ok: true, options: resolved };
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) return { ok: false };
  const allowed = ['sustainedSaturationTicks', 'saturationEpsilon', 'sampleCadenceTicks'];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) return { ok: false };
  }
  if (inspected.fields.has('sustainedSaturationTicks')) {
    const value = inspected.fields.get('sustainedSaturationTicks');
    if (!Number.isSafeInteger(value) || value < 1 || value > 7200) return { ok: false };
    resolved.sustainedSaturationTicks = value;
  }
  if (inspected.fields.has('saturationEpsilon')) {
    const value = inspected.fields.get('saturationEpsilon');
    if (!isFiniteNumber(value) || value < 0 || value > 1) return { ok: false };
    resolved.saturationEpsilon = value;
  }
  if (inspected.fields.has('sampleCadenceTicks')) {
    const value = inspected.fields.get('sampleCadenceTicks');
    if (!Number.isSafeInteger(value) || value < 1 || value > TICK_HZ) return { ok: false };
    resolved.sampleCadenceTicks = value;
  }
  return { ok: true, options: resolved };
}

function refuseNormalization(reason, extras) {
  return deepFreeze({
    ok: false,
    version: TELEMETRY_VERSION,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    status: NORMALIZATION_STATUS.REFUSED,
    reason,
    feature: null,
    ...extras,
  });
}

/**
 * Normalize one eligible, artifact-free telemetry window against the vehicle's
 * own class mechanical ceilings. Refuses ineligible, truncated, incomplete or
 * partially certified windows and non-finite/missing capability inputs; never
 * invents zero for an unavailable channel. Sustained saturation marks the
 * result `CAPABILITY_LIMITED` with `preferenceUsable: false` and
 * `evidenceUse: 'LOWER_BOUND_ONLY'`.
 */
export function normalizeTelemetryWindow(input) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
  const allowed = [
    'filteredWindow', 'completeness', 'prefixUsable', 'samples',
    'eligibility', 'classCapabilities', 'options',
  ];
  for (const name of inspected.names) {
    if (!allowed.includes(name)) return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
  }
  const fields = inspected.fields;
  const optionsParsed = parseNormalizationOptions(fields.get('options'));
  if (!optionsParsed.ok) return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
  const normOptions = optionsParsed.options;

  let completeness;
  let prefixUsable;
  let rawSamples;
  if (fields.has('filteredWindow')) {
    if (fields.has('samples')) return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
    const windowFiltered = fields.get('filteredWindow');
    if (!isObjectRecord(windowFiltered) || windowFiltered.ok !== true) {
      return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
    }
    if (!isObjectRecord(windowFiltered.prefix)) {
      return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
    }
    completeness = windowFiltered.degree;
    prefixUsable = windowFiltered.prefix.evidenceUsable === true;
    rawSamples = windowFiltered.prefix.samples;
  } else {
    completeness = fields.get('completeness');
    prefixUsable = fields.has('prefixUsable') ? fields.get('prefixUsable') : completeness === COMPLETENESS_DEGREES.COMPLETE;
    rawSamples = fields.get('samples');
    if (typeof prefixUsable !== 'boolean') {
      return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
    }
  }
  if (typeof completeness !== 'string'
    || !Object.values(COMPLETENESS_DEGREES).includes(completeness)) {
    return refuseNormalization(NORMALIZATION_REASONS.INVALID_INPUT);
  }

  const eligibility = parseEligibility(fields.has('eligibility') ? fields.get('eligibility') : null);
  if (!eligibility.ok) return refuseNormalization(NORMALIZATION_REASONS.INVALID_ELIGIBILITY);
  if (eligibility.class !== ELIGIBILITY_CLASSES.ELIGIBLE) {
    return refuseNormalization(NORMALIZATION_REASONS.WINDOW_INELIGIBLE, {
      eligibility: { label: eligibility.label, class: eligibility.class },
    });
  }
  if (completeness === COMPLETENESS_DEGREES.TRUNCATED) {
    return refuseNormalization(NORMALIZATION_REASONS.WINDOW_TRUNCATED, {
      eligibility: { label: eligibility.label, class: eligibility.class },
    });
  }
  if (prefixUsable !== true) {
    return refuseNormalization(NORMALIZATION_REASONS.WINDOW_PARTIAL, {
      eligibility: { label: eligibility.label, class: eligibility.class },
    });
  }

  const classCaps = parseClassCapabilities(fields.get('classCapabilities'));
  if (!classCaps.ok) return refuseNormalization(classCaps.reason);

  const samplesParsed = parseNormalizationSamples(rawSamples);
  if (!samplesParsed.ok) return refuseNormalization(samplesParsed.reason);
  const samples = samplesParsed.samples;

  const channels = {
    acceleration: {
      fraction: (value) => value / classCaps.caps.classMaxAcceleration,
      raw: (value) => value,
    },
    deceleration: {
      fraction: (value) => Math.abs(value) / classCaps.caps.classMaxBraking,
      raw: (value) => Math.abs(value),
    },
    lateral: {
      fraction: (value) => Math.abs(value) / classCaps.caps.classMaxLateralAcceleration,
      raw: (value) => Math.abs(value),
    },
  };
  const fieldByChannel = {
    acceleration: 'requestedAcceleration',
    deceleration: 'requestedDeceleration',
    lateral: 'lateralAcceleration',
  };

  let availableChannels = 0;
  const channelResults = {};
  const intentFractions = {};
  const rawSi = {};
  for (const channel of NORMALIZATION_CHANNELS) {
    const fieldName = fieldByChannel[channel];
    const entries = [];
    for (const sample of samples) {
      const value = sample[fieldName];
      if (value === null) continue;
      const fraction = channels[channel].fraction(value);
      if (!Number.isFinite(fraction)) {
        return refuseNormalization(NORMALIZATION_REASONS.NON_FINITE_REQUEST);
      }
      entries.push({
        tick: sample.tick,
        fraction,
        raw: channels[channel].raw(value),
      });
    }
    if (entries.length === 0) {
      channelResults[channel] = deepFreeze({
        available: false,
        sampleCount: 0,
        p90Fraction: null,
        p90RawSiMps2: null,
        capabilityLimited: false,
        saturatedSampleCount: 0,
        longestSaturationTicks: 0,
      });
      intentFractions[`${channel}Fraction`] = null;
      rawSi[channel === 'lateral' ? 'lateralAccelerationMps2' : `${channel}Mps2`] = null;
      continue;
    }
    availableChannels += 1;
    const fractionP90 = percentileNearestRank(entries.map((entry) => entry.fraction), 0.9);
    const rawP90 = percentileNearestRank(entries.map((entry) => entry.raw), 0.9);
    let saturatedSampleCount = 0;
    let longestSaturationTicks = 0;
    let runStartTick = null;
    let runLastTick = null;
    for (const entry of entries) {
      const saturated = entry.fraction >= 1 - normOptions.saturationEpsilon;
      if (!saturated) {
        runStartTick = null;
        runLastTick = null;
        continue;
      }
      saturatedSampleCount += 1;
      if (runStartTick === null) {
        runStartTick = entry.tick;
        runLastTick = entry.tick;
      } else if (entry.tick - runLastTick <= normOptions.sampleCadenceTicks) {
        runLastTick = entry.tick;
      } else {
        runStartTick = entry.tick;
        runLastTick = entry.tick;
      }
      const runTicks = (runLastTick - runStartTick) + normOptions.sampleCadenceTicks;
      if (runTicks > longestSaturationTicks) longestSaturationTicks = runTicks;
    }
    const capabilityLimited = longestSaturationTicks >= normOptions.sustainedSaturationTicks;
    channelResults[channel] = deepFreeze({
      available: true,
      sampleCount: entries.length,
      p90Fraction: fractionP90,
      p90RawSiMps2: rawP90,
      capabilityLimited,
      saturatedSampleCount,
      longestSaturationTicks,
    });
    intentFractions[`${channel}Fraction`] = fractionP90;
    rawSi[channel === 'lateral' ? 'lateralAccelerationMps2' : `${channel}Mps2`] = rawP90;
  }

  if (availableChannels === 0) {
    return refuseNormalization(NORMALIZATION_REASONS.NO_CHANNEL_DATA);
  }
  const limitingChannels = NORMALIZATION_CHANNELS.filter(
    (channel) => channelResults[channel].capabilityLimited,
  );
  const availableFractionValues = NORMALIZATION_CHANNELS
    .map((channel) => channelResults[channel].p90Fraction)
    .filter((value) => value !== null);
  const aggressiveness = Math.max(...availableFractionValues);
  const capabilityLimited = limitingChannels.length > 0;
  const fromTick = samples[0].tick;
  const toTick = samples[samples.length - 1].tick;
  const durationTicks = toTick - fromTick;
  const eligibilityOut = Object.freeze({ label: eligibility.label, class: eligibility.class });

  return deepFreeze({
    ok: true,
    version: TELEMETRY_VERSION,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    status: capabilityLimited
      ? NORMALIZATION_STATUS.CAPABILITY_LIMITED
      : NORMALIZATION_STATUS.NORMALIZED,
    reason: null,
    eligibility: eligibilityOut,
    completeness,
    prefixUsable: true,
    classId: classCaps.classId,
    sampleCount: samples.length,
    fromTick,
    toTick,
    durationTicks,
    durationSeconds: durationTicks / TELEMETRY_TICK_HZ,
    feature: {
      p90: Object.freeze({
        accelerationFraction: intentFractions.accelerationFraction,
        decelerationFraction: intentFractions.decelerationFraction,
        lateralFraction: intentFractions.lateralFraction,
      }),
      intentFractions: Object.freeze({ ...intentFractions }),
      rawSi: Object.freeze({ ...rawSi }),
      aggressiveness,
      capabilityLimited,
      limitingChannels: Object.freeze(limitingChannels),
      preferenceUsable: !capabilityLimited,
      evidenceUse: capabilityLimited ? 'LOWER_BOUND_ONLY' : 'PREFERENCE',
      channels: Object.freeze({
        acceleration: channelResults.acceleration,
        deceleration: channelResults.deceleration,
        lateral: channelResults.lateral,
      }),
    },
  });
}

/**
 * Project a normalized feature onto a declared reference class by multiplying
 * its class-independent intent fractions by the reference class ceilings.
 * Equal normalized demand across classes therefore yields equal candidate SI
 * values; class ceilings are never copied into a profile.
 */
export function projectNormalizedDemand(normalizedResult, referenceClass) {
  if (!isObjectRecord(normalizedResult)
    || normalizedResult.ok !== true
    || !isObjectRecord(normalizedResult.feature)
    || !isObjectRecord(normalizedResult.feature.intentFractions)) {
    return refuse(NORMALIZATION_REASONS.NORMALIZED_FEATURE_REQUIRED);
  }
  const caps = parseClassCapabilities(referenceClass);
  if (!caps.ok) return refuse(NORMALIZATION_REASONS.INVALID_REFERENCE_CLASS);
  const fractions = normalizedResult.feature.intentFractions;
  const channels = {
    acceleration: ['accelerationFraction', 'classMaxAcceleration', 'accelerationMps2'],
    deceleration: ['decelerationFraction', 'classMaxBraking', 'decelerationMps2'],
    lateral: ['lateralFraction', 'classMaxLateralAcceleration', 'lateralAccelerationMps2'],
  };
  const values = {};
  for (const channel of NORMALIZATION_CHANNELS) {
    const [fractionField, capField, outField] = channels[channel];
    const fraction = fractions[fractionField];
    if (fraction === null) {
      values[outField] = null;
      continue;
    }
    if (!isFiniteNumber(fraction)) {
      return refuse(NORMALIZATION_REASONS.INVALID_REFERENCE_CLASS);
    }
    values[outField] = fraction * caps.caps[capField];
  }
  return deepFreeze({
    ok: true,
    reason: null,
    referenceClassId: caps.classId,
    values,
  });
}
