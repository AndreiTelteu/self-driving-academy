/**
 * Telemetry metrics (PBI 299): deterministic read models for service, behavior,
 * compliance and passenger comfort plus additive KPI and mission adapters.
 *
 * Invariants: pure CPU ES module with no DOM, renderer, audio, wall clock,
 * timer, network, `Math.random`, XP or profile dependency. Every fact is
 * stamped with the authoritative fixed 120 Hz tick (`ticks / 120`); the
 * simulation tick cadence and consumer cadence are frozen here
 * (`METRICS_MAX_CONSUMER_HZ = 10`, `METRICS_CONSUMER_CADENCE_TICKS = 12`).
 * Service, behavior and comfort meters are independent accumulators with closed
 * vocabularies; none recomputes another meter from raw history and none keeps
 * an event history (only bounded FIFO idempotency keys of 8192 entries,
 * bounded histograms and up to 512 comfort read-model rides). Snapshots read
 * accumulators only and structurally report `historyScans: 0`; repeated
 * snapshot calls increment `snapshotCalls`. Out-of-order ticks are accepted
 * because sums, counts and histograms are order-independent (fixed-point
 * integer accumulation). A metric with no real denominator is `UNAVAILABLE`
 * with `value: null` and a closed reason (`NO_RIDES`, `NO_FLEET`,
 * `NO_DISTANCE`, `NO_EXPOSURE`, `NO_OPPORTUNITIES`, `NO_REACTION_SAMPLES`,
 * `NO_STOP_DWELL`, `NO_SPEED_SAMPLES`, `NO_LIMIT`, `NO_ELIGIBLE_SPEED`,
 * `NO_HEADWAY_SAMPLES`, `NOT_CERTIFIED`, ...); a real zero over a real
 * denominator is `AVAILABLE` with `value: 0`. A fixed-tick window with no
 * facts reports every metric `UNAVAILABLE`/`NO_DATA`, never zero. Metric values
 * carry `{ id, unit, state, value, sampleSize, reason }` in frozen snapshots
 * and every snapshot/read model structurally reports `sideEffects: { xpWrites:
 * 0, profileWrites: 0, learningJobs: 0 }`: there is no path from metrics to XP,
 * player progress or driving profiles.
 *
 * Window/tick aggregates: every meter keeps cumulative accumulators plus a
 * bounded FIFO map of fixed tick windows (`windowTicks` default 1200 ticks =
 * 10 s, `maxWindows` default 512) updated as facts arrive; `getWindow(index)`
 * returns that window's own accumulators or an explicit `NO_DATA` snapshot.
 * Service exposure/fleet context and opportunity denominator are supplied by
 * the caller: without a `tick` they seed the cumulative snapshot, with a
 * `tick` they seed that tick's window snapshot. Comfort derivation is shared
 * with reviews/missions through pure `deriveComfortIntervals(samples,
 * options)`, which uses consecutive real passenger speed samples,
 * inclusive suppression windows (a sample inside a window is excluded and an
 * interval crossing one is removed), the parameter catalog defaults
 * `comfort_deceleration = 2 m/s²` and `acceleration_jerk = 2 m/s³`, optional
 * real class lateral capability `grip × g`, and the versioned comfort score
 * coefficients 2/2/1. Longitudinal acceleration is `(v2 - v1) / Δt`, jerk is
 * the consecutive-acceleration difference divided by the following interval
 * duration, and lateral demand is the velocity-change component perpendicular
 * to the mean travel direction `û` of the two samples (null when either
 * velocity vector is unavailable or the mean direction has zero magnitude).
 * Passenger presence comes only from the ride lifecycle
 * (`DROPOFF`/`TO_DROPOFF` carry a passenger; `PICKUP`/`TO_PICKUP` do not and
 * are skipped). Impacts are accumulated separately and never mixed into
 * comfort. KPI adapters project only their documented values (service:
 * completedRides, averageRideSeconds, totalDistanceM, collisions, blockages;
 * behavior: violations with eligible denominator sample size; comfort:
 * comfortScore with passenger intervals) and preserve unavailable values as
 * `value: null`.
 *
 * Contract: `createServiceMetrics(options)`, `createBehaviorMetrics(options)`
 * and `createComfortMetrics(options)` return frozen meter objects with
 * `record(event)` plus their specific fact/context methods, `snapshot()`,
 * `getWindow(windowIndex)`, `stats()` and (comfort) `recordRide`,
 * `recordImpact`, `getRide`, `listRides`, `readModel`. Pure exports:
 * `deriveComfortIntervals`, `getComfortThresholds`,
 * `validateComfortThresholdSource`, `isMetricReadTick`, `adaptServiceKpi`,
 * `adaptBehaviorKpi`, `adaptComfortKpi`, `buildKpiAdapters`,
 * `buildMissionMetricsAdapter`, `buildMetricsReadModel`, closed vocabularies,
 * constants and bounds.
 */

import {
  TICK_HZ,
  FIXED_DT,
  DECISION_CADENCE_TICKS,
  ANALYSIS_CADENCE_TICKS,
} from './events.js';
import {
  OPPORTUNITY_KINDS,
  OUTCOME_CLASSIFICATION,
} from './opportunities.js';
import { getParameter } from './parameters.js';

export const METRICS_VERSION = '299-metrics-v1';
export const METRICS_SCHEMA_VERSION = 1;
export const METRICS_UNITS = 'SI';
export const METRICS_TICK_HZ = TICK_HZ;
export const METRICS_FIXED_DT = FIXED_DT;
export const METRICS_MAX_CONSUMER_HZ = 10;
export const METRICS_CONSUMER_CADENCE_TICKS = DECISION_CADENCE_TICKS;
export const METRICS_ANALYSIS_CADENCE_TICKS = ANALYSIS_CADENCE_TICKS;
export const METRICS_DEFAULT_SPEED_SAMPLE_TICKS = DECISION_CADENCE_TICKS;
export const METRICS_DEFAULT_WINDOW_TICKS = 1200;
export const METRICS_SCORE_MODEL_VERSION = 'comfort-score-v1';
export const COMFORT_THRESHOLD_SOURCE = 'PARAMETER_CATALOG_DEFAULT';

export const METRICS_CADENCE = Object.freeze({
  tickHz: METRICS_TICK_HZ,
  maxConsumerHz: METRICS_MAX_CONSUMER_HZ,
  consumerTicks: METRICS_CONSUMER_CADENCE_TICKS,
  analysisTicks: METRICS_ANALYSIS_CADENCE_TICKS,
  defaultSpeedSampleTicks: METRICS_DEFAULT_SPEED_SAMPLE_TICKS,
  defaultWindowTicks: METRICS_DEFAULT_WINDOW_TICKS,
});

export const METRICS_LIMITS = Object.freeze({
  defaultMaxIdempotencyKeys: 8192,
  maxMaxIdempotencyKeys: 65536,
  defaultMaxRides: 512,
  maxMaxRides: 512,
  maxSuppressionWindows: 64,
  maxIntervalTicks: 60 * TICK_HZ,
  maxIntervalSeconds: 60,
  maxAccelerationMps2: 1000,
  maxJerkMps3: 100000,
  maxImpulseNs: 1e12,
  identityCodeUnits: 1024,
  defaultWindowTicks: METRICS_DEFAULT_WINDOW_TICKS,
  defaultMaxWindows: 512,
  maxMaxWindows: 4096,
  histogramBucketCount: 256,
  reactionHistogramBucketSeconds: 0.25,
  speedHistogramBucketMps: 0.5,
  headwayHistogramBucketSeconds: 0.25,
  headwayStandstillMps: 0.1,
  floatScale: 1e9,
  impulseScale: 1e3,
});

export const METRIC_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const METRIC_UNAVAILABLE_REASONS = Object.freeze({
  NO_RIDES: 'NO_RIDES',
  NO_FLEET: 'NO_FLEET',
  NO_DISTANCE: 'NO_DISTANCE',
  NO_EXPOSURE: 'NO_EXPOSURE',
  NO_OPPORTUNITIES: 'NO_OPPORTUNITIES',
  NO_REACTION_SAMPLES: 'NO_REACTION_SAMPLES',
  NO_STOP_DWELL: 'NO_STOP_DWELL',
  NO_SPEED_SAMPLES: 'NO_SPEED_SAMPLES',
  NO_LIMIT: 'NO_LIMIT',
  NO_ELIGIBLE_SPEED: 'NO_ELIGIBLE_SPEED',
  NO_HEADWAY_SAMPLES: 'NO_HEADWAY_SAMPLES',
  NO_LATERAL_SAMPLES: 'NO_LATERAL_SAMPLES',
  NO_JERK_SAMPLES: 'NO_JERK_SAMPLES',
  NO_IMPACTS: 'NO_IMPACTS',
  NO_DATA: 'NO_DATA',
  NOT_CERTIFIED: 'NOT_CERTIFIED',
});

export const METRIC_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_EVENT_KIND: 'INVALID_EVENT_KIND',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_NUMBER: 'INVALID_NUMBER',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  INVALID_OUTCOME: 'INVALID_OUTCOME',
  OUTCOME_KIND_MISMATCH: 'OUTCOME_KIND_MISMATCH',
  OUTCOME_CLASSIFICATION_MISMATCH: 'OUTCOME_CLASSIFICATION_MISMATCH',
  INVALID_OPPORTUNITY_KIND: 'INVALID_OPPORTUNITY_KIND',
  INVALID_OCCURRENCE: 'INVALID_OCCURRENCE',
  INVALID_ELIGIBLE: 'INVALID_ELIGIBLE',
  NOT_ELIGIBLE: 'NOT_ELIGIBLE',
  INVALID_VIOLATION_KIND: 'INVALID_VIOLATION_KIND',
  INVALID_BLOCKED_REASON: 'INVALID_BLOCKED_REASON',
  INVALID_RIDE_PHASE: 'INVALID_RIDE_PHASE',
  INVALID_CONTROL_MODE: 'INVALID_CONTROL_MODE',
  INVALID_LEARNING_ELIGIBLE: 'INVALID_LEARNING_ELIGIBLE',
  INVALID_SAMPLE: 'INVALID_SAMPLE',
  INVALID_SAMPLE_ORDER: 'INVALID_SAMPLE_ORDER',
  INVALID_SUPPRESSION_WINDOW: 'INVALID_SUPPRESSION_WINDOW',
  ARTIFACT_LIMIT: 'ARTIFACT_LIMIT',
  INVALID_DWELL: 'INVALID_DWELL',
  INVALID_REACTION: 'INVALID_REACTION',
  INVALID_IMPULSE: 'INVALID_IMPULSE',
  ACCELERATION_LIMIT: 'ACCELERATION_LIMIT',
  JERK_LIMIT: 'JERK_LIMIT',
  IMPULSE_LIMIT: 'IMPULSE_LIMIT',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  DUPLICATE: 'DUPLICATE',
  DUPLICATE_RIDE: 'DUPLICATE_RIDE',
  NO_PASSENGER: 'NO_PASSENGER',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  THRESHOLD_SOURCE_REFUSED: 'THRESHOLD_SOURCE_REFUSED',
});

const REASON_VALUES = Object.freeze(
  Array.from(new Set([...Object.values(METRIC_REASONS), ...Object.values(METRIC_UNAVAILABLE_REASONS)])),
);

export const SIDE_EFFECTS = Object.freeze({
  xpWrites: 0,
  profileWrites: 0,
  learningJobs: 0,
});

export const SERVICE_METRICS = Object.freeze({
  completedRides: 'count',
  failedRides: 'count',
  cancelledRides: 'count',
  terminalRides: 'count',
  completionRate: 'percentage',
  averagePickupSeconds: 'seconds',
  averageTripSeconds: 'seconds',
  totalDistanceM: 'metres',
  vehicleKilometres: 'km',
  rideDistanceM: 'metres',
  blockedIntervals: 'count',
  blockedSeconds: 'seconds',
  blockedFraction: 'ratio',
  collisions: 'count',
  collisionsPer100VehicleKm: 'per 100 km',
  violations: 'count',
  violationsPerOpportunity: 'ratio',
});
export const SERVICE_METRIC_IDS = Object.freeze(Object.keys(SERVICE_METRICS));

export const BEHAVIOR_METRICS = Object.freeze({
  eligibleOpportunities: 'count',
  successes: 'count',
  violations: 'count',
  complianceRate: 'percentage',
  violationRate: 'percentage',
  completeStops: 'count',
  stopDwellSeconds: 'seconds',
  meanStopDwellSeconds: 'seconds',
  reactionSamples: 'count',
  meanReactionSeconds: 'seconds',
  medianReactionSeconds: 'seconds',
  speedSamples: 'count',
  meanSpeedMps: 'm/s',
  medianSpeedMps: 'm/s',
  p90SpeedMps: 'm/s',
  limitedSpeedSamples: 'count',
  limitedSeconds: 'seconds',
  meanLimitMps: 'm/s',
  overLimitSamples: 'count',
  overLimitSeconds: 'seconds',
  overLimitFraction: 'ratio',
  headwaySamples: 'count',
  ineligibleHeadwaySamples: 'count',
  meanHeadwaySeconds: 'seconds',
  medianHeadwaySeconds: 'seconds',
  p90HeadwaySeconds: 'seconds',
});
export const BEHAVIOR_METRIC_IDS = Object.freeze(Object.keys(BEHAVIOR_METRICS));

export const COMFORT_METRICS = Object.freeze({
  intervals: 'count',
  passengerSeconds: 'seconds',
  jerkSamples: 'count',
  lateralSamples: 'count',
  peakLongitudinalAcceleration: 'm/s²',
  meanLongitudinalAcceleration: 'm/s²',
  peakLateralAcceleration: 'm/s²',
  meanLateralAcceleration: 'm/s²',
  peakJerk: 'm/s³',
  accelerationViolations: 'count',
  jerkViolations: 'count',
  lateralViolations: 'count',
  comfortPenalty: 'points',
  comfortScore: 'points',
  impacts: 'count',
  impulseSumNs: 'N·s',
  peakImpulseNs: 'N·s',
  affectedRides: 'count',
});
export const COMFORT_METRIC_IDS = Object.freeze(Object.keys(COMFORT_METRICS));

export const COMFORT_PENALTY_COEFFICIENTS = Object.freeze({
  acceleration: 2,
  jerk: 2,
  lateral: 1,
  cap: 5,
});

export const SERVICE_EVENT_KINDS = Object.freeze({
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  VEHICLE_DISTANCE: 'VEHICLE_DISTANCE',
  BLOCKED_INTERVAL: 'BLOCKED_INTERVAL',
  COLLISION: 'COLLISION',
  VIOLATION: 'VIOLATION',
});
const SERVICE_EVENT_KIND_VALUES = Object.freeze(Object.values(SERVICE_EVENT_KINDS));

export const RIDE_OUTCOMES = Object.freeze({
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});
const RIDE_OUTCOME_VALUES = Object.freeze(Object.values(RIDE_OUTCOMES));

export const BLOCKED_INTERVAL_REASONS = Object.freeze({
  TRAFFIC_BLOCK: 'TRAFFIC_BLOCK',
  IMMOBILIZATION: 'IMMOBILIZATION',
});
const BLOCKED_REASON_VALUES = Object.freeze(Object.values(BLOCKED_INTERVAL_REASONS));

export const VIOLATION_KINDS = Object.freeze({
  RED: 'RED',
  STOP: 'STOP',
  YIELD: 'YIELD',
});
const VIOLATION_KIND_VALUES = Object.freeze(Object.values(VIOLATION_KINDS));

export const BEHAVIOR_EVENT_KINDS = Object.freeze({
  OPPORTUNITY_OUTCOME: 'OPPORTUNITY_OUTCOME',
  SPEED_SAMPLE: 'SPEED_SAMPLE',
  HEADWAY_SAMPLE: 'HEADWAY_SAMPLE',
});
const BEHAVIOR_EVENT_KIND_VALUES = Object.freeze(Object.values(BEHAVIOR_EVENT_KINDS));

export const BEHAVIOR_KINDS = Object.freeze(Object.values(OPPORTUNITY_KINDS));
export const BEHAVIOR_ROWS = Object.freeze([...BEHAVIOR_KINDS, 'ALL']);
export const BEHAVIOR_ROW_FIELDS = Object.freeze([
  'eligibleOpportunities',
  'successes',
  'violations',
  'complianceRate',
  'violationRate',
]);

export const COMFORT_EVENT_KINDS = Object.freeze({
  PASSENGER_RIDE: 'PASSENGER_RIDE',
  PASSENGER_IMPACT: 'PASSENGER_IMPACT',
});

export const RIDE_PHASES = Object.freeze({
  TO_PICKUP: 'TO_PICKUP',
  PICKUP: 'PICKUP',
  TO_DROPOFF: 'TO_DROPOFF',
  DROPOFF: 'DROPOFF',
});
const RIDE_PHASE_VALUES = Object.freeze(Object.values(RIDE_PHASES));
export const PASSENGER_RIDE_PHASES = Object.freeze(['TO_DROPOFF', 'DROPOFF']);

export const CONTROL_MODES = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});
const CONTROL_MODE_VALUES = Object.freeze(Object.values(CONTROL_MODES));

const OUTCOME_VALUES = Object.freeze(Object.keys(OUTCOME_CLASSIFICATION));
const OUTCOME_SET = new Set(OUTCOME_VALUES);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FLOAT_SCALE_NUM = 1_000_000_000;
const IMPULSE_SCALE_NUM = 1_000;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isBoundedId(value, maxLength = METRICS_LIMITS.identityCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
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

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: METRIC_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: METRIC_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: METRIC_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: METRIC_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: METRIC_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: METRIC_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: METRIC_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: METRIC_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkFields(inspected, allowed, required = []) {
  for (const name of inspected.names) {
    if (!allowed.includes(name)) {
      return { ok: false, reason: METRIC_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  for (const name of required) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: METRIC_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true };
}

function makeConfigError(message, reason, Type = TypeError) {
  const error = new Type(`${message} (${reason})`);
  error.reason = reason;
  return error;
}

function refuseResult(reason, extras) {
  const out = { ok: false, accepted: false, duplicate: false, skipped: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function acceptResult(extras) {
  const out = { ok: true, accepted: true, duplicate: false, skipped: false, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function duplicateResult(extras) {
  const out = {
    ok: true,
    accepted: false,
    duplicate: true,
    skipped: false,
    reason: METRIC_REASONS.DUPLICATE,
  };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function skippedResult(extras) {
  const out = {
    ok: true,
    accepted: false,
    duplicate: false,
    skipped: true,
    reason: null,
    skipReason: METRIC_REASONS.NO_PASSENGER,
  };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) out[key] = extras[key];
    }
  }
  return deepFreeze(out);
}

function createCounters() {
  const rejections = {};
  for (const reason of REASON_VALUES) rejections[reason] = 0;
  return {
    acceptedTotal: 0,
    duplicateTotal: 0,
    rejectedTotal: 0,
    skippedTotal: 0,
    droppedKeys: 0,
    droppedWindows: 0,
    snapshotCalls: 0,
    windowReads: 0,
    rejections,
  };
}

function copyCounters(counters) {
  const out = {};
  for (const key of Object.keys(counters)) {
    if (key === 'rejections') out.rejections = { ...counters.rejections };
    else out[key] = counters[key];
  }
  return out;
}

function rejectionState(counters) {
  const state = {
    lastRefusal: null,
    note(reason, field) {
      counters.rejectedTotal += 1;
      if (counters.rejections[reason] === undefined) counters.rejections[reason] = 0;
      counters.rejections[reason] += 1;
      state.lastRefusal = deepFreeze({ reason, field: field ?? null });
    },
  };
  return state;
}

function toScaledUnits(value, scaleNum = FLOAT_SCALE_NUM) {
  if (!isFiniteNumber(value)) return null;
  const scaled = Math.round(value * scaleNum);
  if (!Number.isSafeInteger(scaled)) return null;
  return BigInt(scaled);
}

function fromScaledUnits(units, scaleNum = FLOAT_SCALE_NUM) {
  return Number(units) / scaleNum;
}

function metricAvailable(id, unit, value, sampleSize) {
  return deepFreeze({
    id,
    unit,
    state: METRIC_STATES.AVAILABLE,
    value,
    sampleSize,
    reason: null,
  });
}

function metricUnavailable(id, unit, reason, sampleSize = 0) {
  return deepFreeze({
    id,
    unit,
    state: METRIC_STATES.UNAVAILABLE,
    value: null,
    sampleSize,
    reason,
  });
}

function emptyNoDataMetrics(metricDefs) {
  const metrics = {};
  for (const id of Object.keys(metricDefs)) {
    metrics[id] = metricUnavailable(id, metricDefs[id], METRIC_UNAVAILABLE_REASONS.NO_DATA, 0);
  }
  return deepFreeze(metrics);
}

function normalizeCommonOptions(options, allowedKeys, defaults) {
  if (options === undefined) options = {};
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw makeConfigError('metrics options must be a plain object', METRIC_REASONS.INVALID_OPTIONS, TypeError);
  }
  for (const name of inspected.names) {
    if (!allowedKeys.includes(name)) {
      throw makeConfigError(`unknown metrics option "${name}"`, METRIC_REASONS.INVALID_OPTIONS, TypeError);
    }
  }
  const out = { ...defaults };
  if (inspected.fields.has('windowTicks')) {
    const value = inspected.fields.get('windowTicks');
    if (!isPositiveSafeInteger(value)) {
      throw makeConfigError('windowTicks must be a positive safe integer', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
    out.windowTicks = value;
  }
  if (inspected.fields.has('maxWindows')) {
    const value = inspected.fields.get('maxWindows');
    if (!isPositiveSafeInteger(value) || value > METRICS_LIMITS.maxMaxWindows) {
      throw makeConfigError(
        `maxWindows must be an integer in 1..${METRICS_LIMITS.maxMaxWindows}`,
        METRIC_REASONS.INVALID_OPTIONS,
        RangeError,
      );
    }
    out.maxWindows = value;
  }
  if (inspected.fields.has('maxIdempotencyKeys')) {
    const value = inspected.fields.get('maxIdempotencyKeys');
    if (!isPositiveSafeInteger(value) || value > METRICS_LIMITS.maxMaxIdempotencyKeys) {
      throw makeConfigError(
        `maxIdempotencyKeys must be an integer in 1..${METRICS_LIMITS.maxMaxIdempotencyKeys}`,
        METRIC_REASONS.INVALID_OPTIONS,
        RangeError,
      );
    }
    out.maxIdempotencyKeys = value;
  }
  return out;
}

function createKeyMemory(limit, onDrop) {
  const keys = new Set();
  return {
    has(key) {
      return keys.has(key);
    },
    remember(key) {
      if (keys.has(key)) return false;
      if (keys.size >= limit) {
        const oldest = keys.values().next().value;
        keys.delete(oldest);
        onDrop();
      }
      keys.add(key);
      return true;
    },
    get size() {
      return keys.size;
    },
  };
}

function createWindowStore({ windowTicks, maxWindows, createAccumulator, onDrop }) {
  const entries = new Map();
  function ensureByIndex(index) {
    let entry = entries.get(index);
    if (entry) return entry;
    if (entries.size >= maxWindows) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
      onDrop();
    }
    entry = {
      windowIndex: index,
      accumulator: createAccumulator(),
      hasData: false,
      exposure: null,
      opportunities: null,
    };
    entries.set(index, entry);
    return entry;
  }
  function ensureByTick(tick) {
    return ensureByIndex(Math.floor(tick / windowTicks));
  }
  return {
    windowTicks,
    maxWindows,
    ensureByTick,
    ensureByIndex,
    getByIndex(index) {
      return entries.get(index) ?? null;
    },
    get size() {
      return entries.size;
    },
  };
}

function createHistogram(bucketWidth, bucketCount) {
  const buckets = new Uint32Array(bucketCount);
  let count = 0;
  let overflow = 0;
  function percentile(rank) {
    let cumulative = 0;
    for (let i = 0; i < bucketCount; i += 1) {
      cumulative += buckets[i];
      if (cumulative >= rank) return (i + 0.5) * bucketWidth;
    }
    return (bucketCount - 0.5) * bucketWidth;
  }
  return {
    add(value) {
      let index = Math.floor(value / bucketWidth);
      if (!Number.isFinite(index) || index < 0) index = 0;
      if (index >= bucketCount) {
        index = bucketCount - 1;
        overflow += 1;
      }
      buckets[index] += 1;
      count += 1;
    },
    get count() {
      return count;
    },
    get overflow() {
      return overflow;
    },
    percentile,
    median() {
      if (count === 0) return null;
      if (count % 2 === 1) return percentile((count + 1) / 2);
      return (percentile(count / 2) + percentile(count / 2 + 1)) / 2;
    },
    p90() {
      if (count === 0) return null;
      return percentile(Math.ceil(count * 0.9));
    },
  };
}

function readCatalogDefault(key) {
  const entry = getParameter(key);
  if (!entry || !isFiniteNumber(entry.default)) {
    throw new Error(`parameter catalog default missing for ${key}`);
  }
  return entry.default;
}

export const COMFORT_THRESHOLDS = Object.freeze({
  comfortDecelerationMps2: readCatalogDefault('comfort_deceleration'),
  accelerationJerkMps3: readCatalogDefault('acceleration_jerk'),
  source: COMFORT_THRESHOLD_SOURCE,
});

export function getComfortThresholds() {
  return COMFORT_THRESHOLDS;
}

export function validateComfortThresholdSource(source) {
  if (source === COMFORT_THRESHOLD_SOURCE) {
    return deepFreeze({ ok: true, reason: null, source });
  }
  return deepFreeze({
    ok: false,
    reason: METRIC_REASONS.THRESHOLD_SOURCE_REFUSED,
    source: typeof source === 'string' ? source : null,
  });
}

function readOptionalNullableNumber(fields, name) {
  if (!fields.has(name)) return { ok: true, present: false, value: null };
  const value = fields.get(name);
  if (value === null) return { ok: true, present: false, value: null };
  if (!isFiniteNumber(value)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_NUMBER, field: name };
  }
  return { ok: true, present: true, value };
}

function validateEventBase(inspected, kindValues) {
  const kind = inspected.fields.get('kind');
  if (typeof kind !== 'string' || !kindValues.includes(kind)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_EVENT_KIND, field: 'kind' };
  }
  const tick = inspected.fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_TICK, field: 'tick' };
  }
  return { ok: true, kind, tick };
}

/* -------------------------------------------------------------------------- */
/* Service metrics                                                            */
/* -------------------------------------------------------------------------- */

function createServiceAccumulator() {
  return {
    factCount: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    terminalRides: 0,
    pickupSamples: 0,
    pickupSecondsUnits: 0n,
    tripSamples: 0,
    tripSecondsUnits: 0n,
    rideDistanceSamples: 0,
    rideDistanceUnits: 0n,
    distanceSamples: 0,
    totalDistanceUnits: 0n,
    blockedIntervals: 0,
    blockedVehicleTicks: 0n,
    collisions: 0,
    violations: 0,
    violationsByKind: { RED: 0, STOP: 0, YIELD: 0 },
  };
}

const SERVICE_EVENT_ALLOWED = Object.freeze({
  RIDE_TERMINAL: Object.freeze([
    'kind', 'eventId', 'tick', 'rideId', 'outcome',
    'pickupSeconds', 'tripSeconds', 'distanceM',
  ]),
  VEHICLE_DISTANCE: Object.freeze(['kind', 'eventId', 'tick', 'distanceM']),
  BLOCKED_INTERVAL: Object.freeze(['kind', 'eventId', 'tick', 'reason', 'durationTicks', 'vehicles']),
  COLLISION: Object.freeze(['kind', 'eventId', 'tick']),
  VIOLATION: Object.freeze(['kind', 'eventId', 'tick', 'violationKind']),
});

function parseServiceEvent(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const base = validateEventBase(inspected, SERVICE_EVENT_KIND_VALUES);
  if (!base.ok) return base;
  const kind = base.kind;
  const allowed = SERVICE_EVENT_ALLOWED[kind];
  const fieldsCheck = checkFields(inspected, allowed, ['kind', 'tick', 'eventId']);
  if (!fieldsCheck.ok) return fieldsCheck;
  const eventId = inspected.fields.get('eventId');
  if (!isBoundedId(eventId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const tick = base.tick;
  const fields = inspected.fields;
  if (kind === SERVICE_EVENT_KINDS.RIDE_TERMINAL) {
    const rideId = fields.get('rideId');
    if (!isBoundedId(rideId)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'rideId' };
    }
    const outcome = fields.get('outcome');
    if (!RIDE_OUTCOME_VALUES.includes(outcome)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_OUTCOME, field: 'outcome' };
    }
    const pickup = readOptionalNullableNumber(fields, 'pickupSeconds');
    if (!pickup.ok) return pickup;
    if (pickup.present && pickup.value < 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'pickupSeconds' };
    }
    const trip = readOptionalNullableNumber(fields, 'tripSeconds');
    if (!trip.ok) return trip;
    if (trip.present && trip.value < 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'tripSeconds' };
    }
    const distance = readOptionalNullableNumber(fields, 'distanceM');
    if (!distance.ok) return distance;
    if (distance.present && distance.value < 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'distanceM' };
    }
    const pickupUnits = pickup.present ? toScaledUnits(pickup.value) : null;
    if (pickup.present && pickupUnits === null) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'pickupSeconds' };
    }
    const tripUnits = trip.present ? toScaledUnits(trip.value) : null;
    if (trip.present && tripUnits === null) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'tripSeconds' };
    }
    const distanceUnits = distance.present ? toScaledUnits(distance.value) : null;
    if (distance.present && distanceUnits === null) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'distanceM' };
    }
    return {
      ok: true,
      kind,
      tick,
      eventId,
      rideId,
      outcome,
      pickupUnits,
      tripUnits,
      distanceUnits,
    };
  }
  if (kind === SERVICE_EVENT_KINDS.VEHICLE_DISTANCE) {
    const distance = readOptionalNullableNumber(fields, 'distanceM');
    if (!distance.ok) return distance;
    if (!distance.present) {
      return { ok: false, reason: METRIC_REASONS.MISSING_FIELD, field: 'distanceM' };
    }
    if (distance.value < 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'distanceM' };
    }
    const units = toScaledUnits(distance.value);
    if (units === null) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'distanceM' };
    }
    return { ok: true, kind, tick, eventId, distanceUnits: units };
  }
  if (kind === SERVICE_EVENT_KINDS.BLOCKED_INTERVAL) {
    const reason = fields.get('reason');
    if (!BLOCKED_REASON_VALUES.includes(reason)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_BLOCKED_REASON, field: 'reason' };
    }
    const durationTicks = fields.get('durationTicks');
    if (!isNonNegativeSafeInteger(durationTicks)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_NUMBER, field: 'durationTicks' };
    }
    let vehicles = 1;
    if (fields.has('vehicles')) {
      vehicles = fields.get('vehicles');
      if (!isPositiveSafeInteger(vehicles)) {
        return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'vehicles' };
      }
    }
    return {
      ok: true,
      kind,
      tick,
      eventId,
      reason,
      durationTicks,
      vehicles,
      vehicleTicks: BigInt(durationTicks) * BigInt(vehicles),
    };
  }
  if (kind === SERVICE_EVENT_KINDS.COLLISION) {
    return { ok: true, kind, tick, eventId };
  }
  const violationKind = fields.get('violationKind');
  if (!VIOLATION_KIND_VALUES.includes(violationKind)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_VIOLATION_KIND, field: 'violationKind' };
  }
  return { ok: true, kind, tick, eventId, violationKind };
}

function applyServiceEvent(acc, event) {
  acc.factCount += 1;
  if (event.kind === SERVICE_EVENT_KINDS.RIDE_TERMINAL) {
    acc.terminalRides += 1;
    if (event.outcome === RIDE_OUTCOMES.COMPLETED) acc.completedRides += 1;
    else if (event.outcome === RIDE_OUTCOMES.FAILED) acc.failedRides += 1;
    else acc.cancelledRides += 1;
    if (event.pickupUnits !== null) {
      acc.pickupSamples += 1;
      acc.pickupSecondsUnits += event.pickupUnits;
    }
    if (event.tripUnits !== null) {
      acc.tripSamples += 1;
      acc.tripSecondsUnits += event.tripUnits;
    }
    if (event.distanceUnits !== null) {
      acc.rideDistanceSamples += 1;
      acc.rideDistanceUnits += event.distanceUnits;
    }
  } else if (event.kind === SERVICE_EVENT_KINDS.VEHICLE_DISTANCE) {
    acc.distanceSamples += 1;
    acc.totalDistanceUnits += event.distanceUnits;
  } else if (event.kind === SERVICE_EVENT_KINDS.BLOCKED_INTERVAL) {
    acc.blockedIntervals += 1;
    acc.blockedVehicleTicks += event.vehicleTicks;
  } else if (event.kind === SERVICE_EVENT_KINDS.COLLISION) {
    acc.collisions += 1;
  } else {
    acc.violations += 1;
    acc.violationsByKind[event.violationKind] += 1;
  }
}

function checkFleetExposure(exposure) {
  if (!exposure) {
    return { ok: false, reason: METRIC_UNAVAILABLE_REASONS.NO_FLEET };
  }
  if (exposure.vehicles <= 0) {
    return { ok: false, reason: METRIC_UNAVAILABLE_REASONS.NO_FLEET };
  }
  if (exposure.certified === false) {
    return { ok: false, reason: METRIC_UNAVAILABLE_REASONS.NOT_CERTIFIED };
  }
  if (exposure.simulatedSeconds <= 0) {
    return { ok: false, reason: METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE };
  }
  return {
    ok: true,
    fleetVehicleSeconds: exposure.vehicles * exposure.simulatedSeconds,
  };
}

function buildServiceMetrics(acc, exposure, opportunities) {
  const exposureCheck = checkFleetExposure(exposure);
  const metrics = {};
  const addAvailable = (id, value, sampleSize) => {
    metrics[id] = metricAvailable(id, SERVICE_METRICS[id], value, sampleSize);
  };
  const addUnavailable = (id, reason, sampleSize = 0) => {
    metrics[id] = metricUnavailable(id, SERVICE_METRICS[id], reason, sampleSize);
  };

  addAvailable('completedRides', acc.completedRides, acc.completedRides);
  addAvailable('failedRides', acc.failedRides, acc.failedRides);
  addAvailable('cancelledRides', acc.cancelledRides, acc.cancelledRides);
  addAvailable('terminalRides', acc.terminalRides, acc.terminalRides);

  if (acc.terminalRides === 0) {
    addUnavailable('completionRate', METRIC_UNAVAILABLE_REASONS.NO_RIDES);
  } else {
    addAvailable('completionRate', (acc.completedRides / acc.terminalRides) * 100, acc.terminalRides);
  }

  if (acc.pickupSamples === 0) {
    addUnavailable('averagePickupSeconds', METRIC_UNAVAILABLE_REASONS.NO_RIDES);
  } else {
    addAvailable(
      'averagePickupSeconds',
      fromScaledUnits(acc.pickupSecondsUnits) / acc.pickupSamples,
      acc.pickupSamples,
    );
  }

  if (acc.tripSamples === 0) {
    addUnavailable('averageTripSeconds', METRIC_UNAVAILABLE_REASONS.NO_RIDES);
  } else {
    addAvailable(
      'averageTripSeconds',
      fromScaledUnits(acc.tripSecondsUnits) / acc.tripSamples,
      acc.tripSamples,
    );
  }

  let totalDistanceM = null;
  if (!exposureCheck.ok) {
    addUnavailable('totalDistanceM', exposureCheck.reason, acc.distanceSamples);
  } else if (acc.distanceSamples === 0) {
    addUnavailable('totalDistanceM', METRIC_UNAVAILABLE_REASONS.NO_DISTANCE, 0);
  } else {
    totalDistanceM = fromScaledUnits(acc.totalDistanceUnits);
    addAvailable('totalDistanceM', totalDistanceM, acc.distanceSamples);
  }

  if (metrics.totalDistanceM.state !== METRIC_STATES.AVAILABLE) {
    addUnavailable('vehicleKilometres', metrics.totalDistanceM.reason, metrics.totalDistanceM.sampleSize);
  } else {
    addAvailable('vehicleKilometres', totalDistanceM / 1000, acc.distanceSamples);
  }

  if (acc.terminalRides === 0) {
    addUnavailable('rideDistanceM', METRIC_UNAVAILABLE_REASONS.NO_RIDES, 0);
  } else if (acc.rideDistanceSamples === 0) {
    addUnavailable('rideDistanceM', METRIC_UNAVAILABLE_REASONS.NO_DISTANCE, 0);
  } else {
    addAvailable('rideDistanceM', fromScaledUnits(acc.rideDistanceUnits), acc.rideDistanceSamples);
  }

  addAvailable('blockedIntervals', acc.blockedIntervals, acc.blockedIntervals);
  const blockedSeconds = Number(acc.blockedVehicleTicks) / TICK_HZ;
  addAvailable('blockedSeconds', blockedSeconds, acc.blockedIntervals);

  if (!exposureCheck.ok) {
    addUnavailable('blockedFraction', exposureCheck.reason, 0);
  } else {
    addAvailable('blockedFraction', blockedSeconds / exposureCheck.fleetVehicleSeconds, exposureCheck.fleetVehicleSeconds);
  }

  addAvailable('collisions', acc.collisions, acc.collisions);

  if (metrics.totalDistanceM.state !== METRIC_STATES.AVAILABLE) {
    addUnavailable(
      'collisionsPer100VehicleKm',
      metrics.totalDistanceM.reason,
      metrics.totalDistanceM.sampleSize,
    );
  } else {
    const km = totalDistanceM / 1000;
    if (km <= 0) {
      addUnavailable('collisionsPer100VehicleKm', METRIC_UNAVAILABLE_REASONS.NO_DISTANCE, 0);
    } else {
      addAvailable('collisionsPer100VehicleKm', (acc.collisions / km) * 100, km);
    }
  }

  addAvailable('violations', acc.violations, acc.violations);
  if (opportunities <= 0) {
    addUnavailable('violationsPerOpportunity', METRIC_UNAVAILABLE_REASONS.NO_OPPORTUNITIES, 0);
  } else {
    addAvailable('violationsPerOpportunity', acc.violations / opportunities, opportunities);
  }

  const ordered = {};
  for (const id of SERVICE_METRIC_IDS) ordered[id] = metrics[id];

  const totals = {
    completedRides: acc.completedRides,
    failedRides: acc.failedRides,
    cancelledRides: acc.cancelledRides,
    terminalRides: acc.terminalRides,
    pickupSamples: acc.pickupSamples,
    pickupSeconds: fromScaledUnits(acc.pickupSecondsUnits),
    tripSamples: acc.tripSamples,
    tripSeconds: fromScaledUnits(acc.tripSecondsUnits),
    rideDistanceSamples: acc.rideDistanceSamples,
    rideDistanceM: fromScaledUnits(acc.rideDistanceUnits),
    distanceSamples: acc.distanceSamples,
    totalDistanceM: fromScaledUnits(acc.totalDistanceUnits),
    blockedIntervals: acc.blockedIntervals,
    blockedSeconds,
    collisions: acc.collisions,
    violations: acc.violations,
    violationsByKind: { ...acc.violationsByKind },
    opportunities: isNonNegativeSafeInteger(opportunities) ? opportunities : 0,
    fleetExposure: exposure ? { ...exposure } : null,
  };
  return { metrics: deepFreeze(ordered), totals: deepFreeze(totals) };
}

function normalizeServiceOptions(options) {
  return normalizeCommonOptions(
    options,
    ['windowTicks', 'maxWindows', 'maxIdempotencyKeys'],
    {
      windowTicks: METRICS_LIMITS.defaultWindowTicks,
      maxWindows: METRICS_LIMITS.defaultMaxWindows,
      maxIdempotencyKeys: METRICS_LIMITS.defaultMaxIdempotencyKeys,
    },
  );
}

/**
 * Create the independent service metrics meter. Service events are closed:
 * `RIDE_TERMINAL` (outcome COMPLETED/FAILED/CANCELLED, optional
 * pickupSeconds/tripSeconds/distanceM), `VEHICLE_DISTANCE` (distanceM),
 * `BLOCKED_INTERVAL` (reason TRAFFIC_BLOCK/IMMOBILIZATION, durationTicks,
 * optional vehicles default 1), `COLLISION` and `VIOLATION`
 * (violationKind RED/STOP/YIELD). Every event carries `eventId` and tick; an
 * invalid payload is rejected before deduplication and changes no metric
 * accumulator. Fleet exposure (`setFleetExposure`) and the opportunity
 * denominator (`setOpportunities`) are explicit caller facts.
 */
export function createServiceMetrics(options) {
  const config = normalizeServiceOptions(options);
  const counters = createCounters();
  const rejections = rejectionState(counters);
  const keys = createKeyMemory(config.maxIdempotencyKeys, () => { counters.droppedKeys += 1; });
  const cumulative = createServiceAccumulator();
  let cumulativeExposure = null;
  let cumulativeOpportunities = 0;
  const windows = createWindowStore({
    windowTicks: config.windowTicks,
    maxWindows: config.maxWindows,
    createAccumulator: createServiceAccumulator,
    onDrop: () => { counters.droppedWindows += 1; },
  });

  function reject(reason, field) {
    rejections.note(reason, field);
    return refuseResult(reason, field ? { field } : undefined);
  }

  function setFleetExposure(input) {
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) {
      return reject(inspected.reason, inspected.field);
    }
    const fieldsCheck = checkFields(
      inspected,
      ['vehicles', 'simulatedSeconds', 'certified', 'tick'],
      ['vehicles', 'simulatedSeconds'],
    );
    if (!fieldsCheck.ok) return reject(fieldsCheck.reason, fieldsCheck.field);
    const vehicles = inspected.fields.get('vehicles');
    if (!isNonNegativeSafeInteger(vehicles)) {
      return reject(METRIC_REASONS.VALUE_OUT_OF_RANGE, 'vehicles');
    }
    const simulatedSeconds = inspected.fields.get('simulatedSeconds');
    if (!isFiniteNumber(simulatedSeconds) || simulatedSeconds < 0) {
      return reject(METRIC_REASONS.VALUE_OUT_OF_RANGE, 'simulatedSeconds');
    }
    let certified = true;
    if (inspected.fields.has('certified')) {
      certified = inspected.fields.get('certified');
      if (typeof certified !== 'boolean') {
        return reject(METRIC_REASONS.INVALID_FIELD, 'certified');
      }
    }
    let tick = null;
    if (inspected.fields.has('tick')) {
      tick = inspected.fields.get('tick');
      if (!isNonNegativeSafeInteger(tick)) {
        return reject(METRIC_REASONS.INVALID_TICK, 'tick');
      }
    }
    const exposure = deepFreeze({ vehicles, simulatedSeconds, certified });
    let scope;
    if (tick === null) {
      cumulativeExposure = exposure;
      scope = 'cumulative';
    } else {
      windows.ensureByTick(tick).exposure = exposure;
      scope = 'window';
    }
    return deepFreeze({ ok: true, reason: null, scope, exposure });
  }

  function setOpportunities(count, optionsArg) {
    if (!isNonNegativeSafeInteger(count)) {
      return reject(METRIC_REASONS.VALUE_OUT_OF_RANGE, 'opportunities');
    }
    let tick = null;
    if (optionsArg !== undefined) {
      const inspected = inspectPlainRecord(optionsArg);
      if (!inspected.ok) return reject(inspected.reason, inspected.field);
      const fieldsCheck = checkFields(inspected, ['tick']);
      if (!fieldsCheck.ok) return reject(fieldsCheck.reason, fieldsCheck.field);
      if (inspected.fields.has('tick')) {
        tick = inspected.fields.get('tick');
        if (!isNonNegativeSafeInteger(tick)) {
          return reject(METRIC_REASONS.INVALID_TICK, 'tick');
        }
      }
    }
    let scope;
    if (tick === null) {
      cumulativeOpportunities = count;
      scope = 'cumulative';
    } else {
      windows.ensureByTick(tick).opportunities = count;
      scope = 'window';
    }
    return deepFreeze({ ok: true, reason: null, scope, opportunities: count });
  }

  function record(raw) {
    const parsed = parseServiceEvent(raw);
    if (!parsed.ok) return reject(parsed.reason, parsed.field);
    if (keys.has(parsed.eventId)) {
      counters.duplicateTotal += 1;
      return duplicateResult({ kind: parsed.kind, eventId: parsed.eventId });
    }
    keys.remember(parsed.eventId);
    counters.acceptedTotal += 1;
    applyServiceEvent(cumulative, parsed);
    const entry = windows.ensureByTick(parsed.tick);
    applyServiceEvent(entry.accumulator, parsed);
    entry.hasData = true;
    return acceptResult({ kind: parsed.kind, eventId: parsed.eventId, tick: parsed.tick });
  }

  function buildSnapshot(scopeData) {
    const { metrics, totals } = buildServiceMetrics(scopeData.acc, scopeData.exposure, scopeData.opportunities);
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'service',
      scope: scopeData.scope,
      metrics,
      totals,
      historyScans: 0,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
    });
  }

  function snapshot() {
    counters.snapshotCalls += 1;
    const base = buildSnapshot({
      scope: 'cumulative',
      acc: cumulative,
      exposure: cumulativeExposure,
      opportunities: cumulativeOpportunities,
    });
    return deepFreeze({
      ...base,
      snapshotCalls: counters.snapshotCalls,
      windows: {
        windowTicks: config.windowTicks,
        maxWindows: config.maxWindows,
        retained: windows.size,
        droppedWindows: counters.droppedWindows,
      },
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
    });
  }

  function getWindow(windowIndex) {
    if (!isNonNegativeSafeInteger(windowIndex)) return null;
    counters.windowReads += 1;
    const startTick = windowIndex * config.windowTicks;
    const endTick = startTick + config.windowTicks;
    const entry = windows.getByIndex(windowIndex);
    const hasData = !!(entry && entry.hasData);
    let metrics;
    let totals;
    if (hasData) {
      const built = buildServiceMetrics(entry.accumulator, entry.exposure, entry.opportunities ?? 0);
      metrics = built.metrics;
      totals = built.totals;
    } else {
      metrics = emptyNoDataMetrics(SERVICE_METRICS);
      totals = buildServiceMetrics(createServiceAccumulator(), null, 0).totals;
    }
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'service',
      scope: 'window',
      windowIndex,
      windowTicks: config.windowTicks,
      startTick,
      endTick,
      hasData,
      reason: hasData ? null : METRIC_UNAVAILABLE_REASONS.NO_DATA,
      metrics,
      totals,
      historyScans: 0,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
    });
  }

  function stats() {
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      kind: 'service',
      config: { ...config },
      windowTicks: config.windowTicks,
      maxWindows: config.maxWindows,
      maxIdempotencyKeys: config.maxIdempotencyKeys,
      retainedWindows: windows.size,
      retainedKeys: keys.size,
      metrics: SERVICE_METRIC_IDS.length,
      historyScans: 0,
      snapshotCalls: counters.snapshotCalls,
      windowReads: counters.windowReads,
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
      sideEffects: SIDE_EFFECTS,
    });
  }

  return Object.freeze({
    kind: 'service',
    get config() { return config; },
    setFleetExposure,
    setOpportunities,
    record,
    snapshot,
    getWindow,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Behavior and compliance metrics                                            */
/* -------------------------------------------------------------------------- */

function createBehaviorAccumulator() {
  const byKind = {};
  for (const kind of BEHAVIOR_KINDS) {
    byKind[kind] = { eligible: 0, successes: 0, violations: 0 };
  }
  return {
    factCount: 0,
    byKind,
    dwellSamples: 0,
    dwellTicks: 0,
    reactionSamples: 0,
    reactionTicks: 0,
    reactionHist: createHistogram(
      METRICS_LIMITS.reactionHistogramBucketSeconds,
      METRICS_LIMITS.histogramBucketCount,
    ),
    speedSamples: 0,
    speedSumUnits: 0n,
    speedHist: createHistogram(
      METRICS_LIMITS.speedHistogramBucketMps,
      METRICS_LIMITS.histogramBucketCount,
    ),
    limitedSpeedSamples: 0,
    limitSumUnits: 0n,
    overLimitSamples: 0,
    headwayEligible: 0,
    headwayIneligible: 0,
    headwaySumUnits: 0n,
    headwayHist: createHistogram(
      METRICS_LIMITS.headwayHistogramBucketSeconds,
      METRICS_LIMITS.histogramBucketCount,
    ),
  };
}

function parseOpportunityOutcome(inspected) {
  const base = validateEventBase(inspected, BEHAVIOR_EVENT_KIND_VALUES);
  if (!base.ok) return base;
  const kind = base.kind;
  const fields = inspected.fields;
  const allowed = [
    'kind', 'tick', 'eventId', 'opportunityId', 'occurrence', 'opportunityKind',
    'outcome', 'eligible', 'success', 'violation', 'dwellTicks', 'reactionTicks',
  ];
  const fieldsCheck = checkFields(inspected, allowed, ['kind', 'tick', 'opportunityId', 'occurrence', 'opportunityKind', 'outcome', 'eligible']);
  if (!fieldsCheck.ok) return fieldsCheck;
  if (fields.has('eventId') && !isBoundedId(fields.get('eventId'))) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const opportunityId = fields.get('opportunityId');
  if (!isBoundedId(opportunityId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'opportunityId' };
  }
  const occurrence = fields.get('occurrence');
  if (!isNonNegativeSafeInteger(occurrence)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_OCCURRENCE, field: 'occurrence' };
  }
  const opportunityKind = fields.get('opportunityKind');
  if (!BEHAVIOR_KINDS.includes(opportunityKind)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_OPPORTUNITY_KIND, field: 'opportunityKind' };
  }
  const outcome = fields.get('outcome');
  if (!OUTCOME_SET.has(outcome)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_OUTCOME, field: 'outcome' };
  }
  const classification = OUTCOME_CLASSIFICATION[outcome];
  if (classification.kind !== opportunityKind) {
    return { ok: false, reason: METRIC_REASONS.OUTCOME_KIND_MISMATCH, field: 'outcome' };
  }
  const eligible = fields.get('eligible');
  if (typeof eligible !== 'boolean') {
    return { ok: false, reason: METRIC_REASONS.INVALID_ELIGIBLE, field: 'eligible' };
  }
  if (eligible !== true) {
    return { ok: false, reason: METRIC_REASONS.NOT_ELIGIBLE, field: 'eligible' };
  }
  if (fields.has('success')) {
    if (typeof fields.get('success') !== 'boolean') {
      return { ok: false, reason: METRIC_REASONS.INVALID_FIELD, field: 'success' };
    }
    if (fields.get('success') !== classification.success) {
      return { ok: false, reason: METRIC_REASONS.OUTCOME_CLASSIFICATION_MISMATCH, field: 'success' };
    }
  }
  if (fields.has('violation')) {
    if (typeof fields.get('violation') !== 'boolean') {
      return { ok: false, reason: METRIC_REASONS.INVALID_FIELD, field: 'violation' };
    }
    if (fields.get('violation') !== classification.violation) {
      return { ok: false, reason: METRIC_REASONS.OUTCOME_CLASSIFICATION_MISMATCH, field: 'violation' };
    }
  }
  let dwellTicks = null;
  if (fields.has('dwellTicks')) {
    dwellTicks = fields.get('dwellTicks');
    if (!isNonNegativeSafeInteger(dwellTicks)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_DWELL, field: 'dwellTicks' };
    }
    if (opportunityKind !== 'STOP' || outcome !== 'STOPPED') {
      return { ok: false, reason: METRIC_REASONS.INVALID_DWELL, field: 'dwellTicks' };
    }
  }
  let reactionTicks = null;
  if (fields.has('reactionTicks')) {
    reactionTicks = fields.get('reactionTicks');
    if (!isNonNegativeSafeInteger(reactionTicks)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_REACTION, field: 'reactionTicks' };
    }
    if (opportunityKind !== 'GREEN' || outcome !== 'RELEASED') {
      return { ok: false, reason: METRIC_REASONS.INVALID_REACTION, field: 'reactionTicks' };
    }
  }
  return {
    ok: true,
    kind,
    tick: base.tick,
    eventId: fields.has('eventId') ? fields.get('eventId') : null,
    opportunityId,
    occurrence,
    opportunityKind,
    outcome,
    success: classification.success,
    violation: classification.violation,
    dwellTicks,
    reactionTicks,
  };
}

function parseSpeedSample(inspected) {
  const base = validateEventBase(inspected, BEHAVIOR_EVENT_KIND_VALUES);
  if (!base.ok) return base;
  if (base.kind !== BEHAVIOR_EVENT_KINDS.SPEED_SAMPLE) {
    return { ok: false, reason: METRIC_REASONS.INVALID_EVENT_KIND, field: 'kind' };
  }
  const fields = inspected.fields;
  const fieldsCheck = checkFields(
    inspected,
    ['kind', 'eventId', 'tick', 'speedMps', 'limitMps'],
    ['kind', 'eventId', 'tick', 'speedMps'],
  );
  if (!fieldsCheck.ok) return fieldsCheck;
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const speedMps = fields.get('speedMps');
  if (!isFiniteNumber(speedMps) || speedMps < 0) {
    return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'speedMps' };
  }
  const speedUnits = toScaledUnits(speedMps);
  if (speedUnits === null) {
    return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'speedMps' };
  }
  let limitMps = null;
  let limitUnits = null;
  if (fields.has('limitMps') && fields.get('limitMps') !== null) {
    limitMps = fields.get('limitMps');
    if (!isFiniteNumber(limitMps) || limitMps <= 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'limitMps' };
    }
    limitUnits = toScaledUnits(limitMps);
    if (limitUnits === null) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'limitMps' };
    }
  }
  return {
    ok: true,
    kind: base.kind,
    tick: base.tick,
    eventId,
    speedMps,
    speedUnits,
    limitMps,
    limitUnits,
  };
}

function parseHeadwaySample(inspected) {
  const base = validateEventBase(inspected, BEHAVIOR_EVENT_KIND_VALUES);
  if (!base.ok) return base;
  if (base.kind !== BEHAVIOR_EVENT_KINDS.HEADWAY_SAMPLE) {
    return { ok: false, reason: METRIC_REASONS.INVALID_EVENT_KIND, field: 'kind' };
  }
  const fields = inspected.fields;
  const fieldsCheck = checkFields(
    inspected,
    ['kind', 'eventId', 'tick', 'headwaySeconds', 'egoSpeedMps'],
    ['kind', 'eventId', 'tick', 'headwaySeconds', 'egoSpeedMps'],
  );
  if (!fieldsCheck.ok) return fieldsCheck;
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const headwaySeconds = fields.get('headwaySeconds');
  if (!isFiniteNumber(headwaySeconds) || headwaySeconds < 0) {
    return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'headwaySeconds' };
  }
  const headwayUnits = toScaledUnits(headwaySeconds);
  if (headwayUnits === null) {
    return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'headwaySeconds' };
  }
  const egoSpeedMps = fields.get('egoSpeedMps');
  if (!isFiniteNumber(egoSpeedMps) || egoSpeedMps < 0) {
    return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'egoSpeedMps' };
  }
  return {
    ok: true,
    kind: base.kind,
    tick: base.tick,
    eventId,
    headwaySeconds,
    headwayUnits,
    egoSpeedMps,
  };
}

function applyOpportunityOutcome(acc, event) {
  acc.factCount += 1;
  const row = acc.byKind[event.opportunityKind];
  row.eligible += 1;
  if (event.success) row.successes += 1;
  if (event.violation) row.violations += 1;
  if (event.dwellTicks !== null) {
    acc.dwellSamples += 1;
    acc.dwellTicks += event.dwellTicks;
  }
  if (event.reactionTicks !== null) {
    acc.reactionSamples += 1;
    acc.reactionTicks += event.reactionTicks;
    acc.reactionHist.add(event.reactionTicks / TICK_HZ);
  }
}

function applySpeedSample(acc, event) {
  acc.factCount += 1;
  acc.speedSamples += 1;
  acc.speedSumUnits += event.speedUnits;
  acc.speedHist.add(event.speedMps);
  if (event.limitMps !== null) {
    acc.limitedSpeedSamples += 1;
    acc.limitSumUnits += event.limitUnits;
    if (event.speedMps > event.limitMps) acc.overLimitSamples += 1;
  }
}

function applyHeadwaySample(acc, event) {
  acc.factCount += 1;
  if (event.egoSpeedMps < METRICS_LIMITS.headwayStandstillMps) {
    acc.headwayIneligible += 1;
  } else {
    acc.headwayEligible += 1;
    acc.headwaySumUnits += event.headwayUnits;
    acc.headwayHist.add(event.headwaySeconds);
  }
}

function buildBehaviorRows(acc, noData = false) {
  const rows = {};
  for (const kind of BEHAVIOR_ROWS) {
    let eligible = 0;
    let successes = 0;
    let violations = 0;
    if (!noData) {
      if (kind === 'ALL') {
        for (const entryKind of BEHAVIOR_KINDS) {
          eligible += acc.byKind[entryKind].eligible;
          successes += acc.byKind[entryKind].successes;
          violations += acc.byKind[entryKind].violations;
        }
      } else {
        eligible = acc.byKind[kind].eligible;
        successes = acc.byKind[kind].successes;
        violations = acc.byKind[kind].violations;
      }
    }
    const id = (field) => `${kind}.${field}`;
    if (noData) {
      rows[kind] = deepFreeze({
        eligibleOpportunities: metricUnavailable(id('eligibleOpportunities'), 'count', METRIC_UNAVAILABLE_REASONS.NO_DATA, 0),
        successes: metricUnavailable(id('successes'), 'count', METRIC_UNAVAILABLE_REASONS.NO_DATA, 0),
        violations: metricUnavailable(id('violations'), 'count', METRIC_UNAVAILABLE_REASONS.NO_DATA, 0),
        complianceRate: metricUnavailable(id('complianceRate'), 'percentage', METRIC_UNAVAILABLE_REASONS.NO_DATA, 0),
        violationRate: metricUnavailable(id('violationRate'), 'percentage', METRIC_UNAVAILABLE_REASONS.NO_DATA, 0),
      });
    } else {
      rows[kind] = deepFreeze({
        eligibleOpportunities: metricAvailable(id('eligibleOpportunities'), 'count', eligible, eligible),
        successes: metricAvailable(id('successes'), 'count', successes, eligible),
        violations: metricAvailable(id('violations'), 'count', violations, eligible),
        complianceRate: eligible === 0
          ? metricUnavailable(id('complianceRate'), 'percentage', METRIC_UNAVAILABLE_REASONS.NO_OPPORTUNITIES, 0)
          : metricAvailable(id('complianceRate'), 'percentage', (successes / eligible) * 100, eligible),
        violationRate: eligible === 0
          ? metricUnavailable(id('violationRate'), 'percentage', METRIC_UNAVAILABLE_REASONS.NO_OPPORTUNITIES, 0)
          : metricAvailable(id('violationRate'), 'percentage', (violations / eligible) * 100, eligible),
      });
    }
  }
  return deepFreeze(rows);
}

function buildBehaviorSnapshotData(acc, sampleSeconds, noData = false) {
  const rows = buildBehaviorRows(acc, noData);
  const metrics = {};
  if (noData) {
    for (const id of BEHAVIOR_METRIC_IDS) {
      metrics[id] = metricUnavailable(id, BEHAVIOR_METRICS[id], METRIC_UNAVAILABLE_REASONS.NO_DATA, 0);
    }
    return {
      metrics: deepFreeze(metrics),
      rows,
      totals: deepFreeze({
        facts: 0,
        byKind: Object.fromEntries(BEHAVIOR_KINDS.map((kind) => [
          kind, { eligible: 0, successes: 0, violations: 0 },
        ])),
        eligibleOpportunities: 0,
        successes: 0,
        violations: 0,
        completeStops: 0,
        dwellSamples: 0,
        dwellTicks: 0,
        reactionSamples: 0,
        reactionTicks: 0,
        speedSamples: 0,
        speedSumMps: 0,
        limitedSpeedSamples: 0,
        limitSumMps: 0,
        overLimitSamples: 0,
        headwaySamples: 0,
        ineligibleHeadwaySamples: 0,
        headwaySumSeconds: 0,
        histogramOverflow: { reaction: 0, speed: 0, headway: 0 },
      }),
    };
  }

  const all = rows.ALL;
  const topFromRow = (field) => {
    const source = all[field];
    return {
      id: field,
      unit: source.unit,
      state: source.state,
      value: source.value,
      sampleSize: source.sampleSize,
      reason: source.reason,
    };
  };
  for (const field of BEHAVIOR_ROW_FIELDS) {
    const copy = topFromRow(field);
    metrics[field] = copy.state === METRIC_STATES.AVAILABLE
      ? metricAvailable(copy.id, copy.unit, copy.value, copy.sampleSize)
      : metricUnavailable(copy.id, copy.unit, copy.reason, copy.sampleSize);
  }

  const stopRow = rows.STOP;
  metrics.completeStops = metricAvailable(
    'completeStops',
    BEHAVIOR_METRICS.completeStops,
    stopRow.successes.value,
    stopRow.eligibleOpportunities.value,
  );

  if (acc.dwellSamples === 0) {
    metrics.stopDwellSeconds = metricUnavailable(
      'stopDwellSeconds',
      BEHAVIOR_METRICS.stopDwellSeconds,
      METRIC_UNAVAILABLE_REASONS.NO_STOP_DWELL,
      0,
    );
    metrics.meanStopDwellSeconds = metricUnavailable(
      'meanStopDwellSeconds',
      BEHAVIOR_METRICS.meanStopDwellSeconds,
      METRIC_UNAVAILABLE_REASONS.NO_STOP_DWELL,
      0,
    );
  } else {
    const dwellSeconds = acc.dwellTicks / TICK_HZ;
    metrics.stopDwellSeconds = metricAvailable(
      'stopDwellSeconds',
      BEHAVIOR_METRICS.stopDwellSeconds,
      dwellSeconds,
      acc.dwellSamples,
    );
    metrics.meanStopDwellSeconds = metricAvailable(
      'meanStopDwellSeconds',
      BEHAVIOR_METRICS.meanStopDwellSeconds,
      dwellSeconds / acc.dwellSamples,
      acc.dwellSamples,
    );
  }

  metrics.reactionSamples = metricAvailable(
    'reactionSamples',
    BEHAVIOR_METRICS.reactionSamples,
    acc.reactionSamples,
    acc.reactionSamples,
  );
  if (acc.reactionSamples === 0) {
    metrics.meanReactionSeconds = metricUnavailable(
      'meanReactionSeconds',
      BEHAVIOR_METRICS.meanReactionSeconds,
      METRIC_UNAVAILABLE_REASONS.NO_REACTION_SAMPLES,
      0,
    );
    metrics.medianReactionSeconds = metricUnavailable(
      'medianReactionSeconds',
      BEHAVIOR_METRICS.medianReactionSeconds,
      METRIC_UNAVAILABLE_REASONS.NO_REACTION_SAMPLES,
      0,
    );
  } else {
    metrics.meanReactionSeconds = metricAvailable(
      'meanReactionSeconds',
      BEHAVIOR_METRICS.meanReactionSeconds,
      (acc.reactionTicks / TICK_HZ) / acc.reactionSamples,
      acc.reactionSamples,
    );
    metrics.medianReactionSeconds = metricAvailable(
      'medianReactionSeconds',
      BEHAVIOR_METRICS.medianReactionSeconds,
      acc.reactionHist.median(),
      acc.reactionSamples,
    );
  }

  metrics.speedSamples = metricAvailable(
    'speedSamples',
    BEHAVIOR_METRICS.speedSamples,
    acc.speedSamples,
    acc.speedSamples,
  );
  if (acc.speedSamples === 0) {
    metrics.meanSpeedMps = metricUnavailable(
      'meanSpeedMps',
      BEHAVIOR_METRICS.meanSpeedMps,
      METRIC_UNAVAILABLE_REASONS.NO_SPEED_SAMPLES,
      0,
    );
    metrics.medianSpeedMps = metricUnavailable(
      'medianSpeedMps',
      BEHAVIOR_METRICS.medianSpeedMps,
      METRIC_UNAVAILABLE_REASONS.NO_SPEED_SAMPLES,
      0,
    );
    metrics.p90SpeedMps = metricUnavailable(
      'p90SpeedMps',
      BEHAVIOR_METRICS.p90SpeedMps,
      METRIC_UNAVAILABLE_REASONS.NO_SPEED_SAMPLES,
      0,
    );
  } else {
    metrics.meanSpeedMps = metricAvailable(
      'meanSpeedMps',
      BEHAVIOR_METRICS.meanSpeedMps,
      fromScaledUnits(acc.speedSumUnits) / acc.speedSamples,
      acc.speedSamples,
    );
    metrics.medianSpeedMps = metricAvailable(
      'medianSpeedMps',
      BEHAVIOR_METRICS.medianSpeedMps,
      acc.speedHist.median(),
      acc.speedSamples,
    );
    metrics.p90SpeedMps = metricAvailable(
      'p90SpeedMps',
      BEHAVIOR_METRICS.p90SpeedMps,
      acc.speedHist.p90(),
      acc.speedSamples,
    );
  }

  metrics.limitedSpeedSamples = metricAvailable(
    'limitedSpeedSamples',
    BEHAVIOR_METRICS.limitedSpeedSamples,
    acc.limitedSpeedSamples,
    acc.limitedSpeedSamples,
  );
  metrics.limitedSeconds = metricAvailable(
    'limitedSeconds',
    BEHAVIOR_METRICS.limitedSeconds,
    acc.limitedSpeedSamples * sampleSeconds,
    acc.limitedSpeedSamples,
  );
  if (acc.limitedSpeedSamples === 0) {
    metrics.meanLimitMps = metricUnavailable(
      'meanLimitMps',
      BEHAVIOR_METRICS.meanLimitMps,
      METRIC_UNAVAILABLE_REASONS.NO_LIMIT,
      0,
    );
  } else {
    metrics.meanLimitMps = metricAvailable(
      'meanLimitMps',
      BEHAVIOR_METRICS.meanLimitMps,
      fromScaledUnits(acc.limitSumUnits) / acc.limitedSpeedSamples,
      acc.limitedSpeedSamples,
    );
  }
  metrics.overLimitSamples = metricAvailable(
    'overLimitSamples',
    BEHAVIOR_METRICS.overLimitSamples,
    acc.overLimitSamples,
    acc.overLimitSamples,
  );
  metrics.overLimitSeconds = metricAvailable(
    'overLimitSeconds',
    BEHAVIOR_METRICS.overLimitSeconds,
    acc.overLimitSamples * sampleSeconds,
    acc.overLimitSamples,
  );
  if (acc.limitedSpeedSamples === 0) {
    metrics.overLimitFraction = metricUnavailable(
      'overLimitFraction',
      BEHAVIOR_METRICS.overLimitFraction,
      METRIC_UNAVAILABLE_REASONS.NO_LIMIT,
      0,
    );
  } else {
    metrics.overLimitFraction = metricAvailable(
      'overLimitFraction',
      BEHAVIOR_METRICS.overLimitFraction,
      acc.overLimitSamples / acc.limitedSpeedSamples,
      acc.limitedSpeedSamples,
    );
  }

  metrics.headwaySamples = metricAvailable(
    'headwaySamples',
    BEHAVIOR_METRICS.headwaySamples,
    acc.headwayEligible,
    acc.headwayEligible,
  );
  metrics.ineligibleHeadwaySamples = metricAvailable(
    'ineligibleHeadwaySamples',
    BEHAVIOR_METRICS.ineligibleHeadwaySamples,
    acc.headwayIneligible,
    acc.headwayIneligible,
  );
  const totalHeadway = acc.headwayEligible + acc.headwayIneligible;
  let headwayReason = null;
  if (totalHeadway === 0) headwayReason = METRIC_UNAVAILABLE_REASONS.NO_HEADWAY_SAMPLES;
  else if (acc.headwayEligible === 0) headwayReason = METRIC_UNAVAILABLE_REASONS.NO_ELIGIBLE_SPEED;
  if (headwayReason !== null) {
    metrics.meanHeadwaySeconds = metricUnavailable(
      'meanHeadwaySeconds',
      BEHAVIOR_METRICS.meanHeadwaySeconds,
      headwayReason,
      0,
    );
    metrics.medianHeadwaySeconds = metricUnavailable(
      'medianHeadwaySeconds',
      BEHAVIOR_METRICS.medianHeadwaySeconds,
      headwayReason,
      0,
    );
    metrics.p90HeadwaySeconds = metricUnavailable(
      'p90HeadwaySeconds',
      BEHAVIOR_METRICS.p90HeadwaySeconds,
      headwayReason,
      0,
    );
  } else {
    metrics.meanHeadwaySeconds = metricAvailable(
      'meanHeadwaySeconds',
      BEHAVIOR_METRICS.meanHeadwaySeconds,
      fromScaledUnits(acc.headwaySumUnits) / acc.headwayEligible,
      acc.headwayEligible,
    );
    metrics.medianHeadwaySeconds = metricAvailable(
      'medianHeadwaySeconds',
      BEHAVIOR_METRICS.medianHeadwaySeconds,
      acc.headwayHist.median(),
      acc.headwayEligible,
    );
    metrics.p90HeadwaySeconds = metricAvailable(
      'p90HeadwaySeconds',
      BEHAVIOR_METRICS.p90HeadwaySeconds,
      acc.headwayHist.p90(),
      acc.headwayEligible,
    );
  }

  const ordered = {};
  for (const id of BEHAVIOR_METRIC_IDS) ordered[id] = metrics[id];

  const byKind = {};
  let eligibleTotal = 0;
  let successesTotal = 0;
  let violationsTotal = 0;
  for (const kind of BEHAVIOR_KINDS) {
    byKind[kind] = { ...acc.byKind[kind] };
    eligibleTotal += acc.byKind[kind].eligible;
    successesTotal += acc.byKind[kind].successes;
    violationsTotal += acc.byKind[kind].violations;
  }
  const totals = {
    facts: acc.factCount,
    byKind,
    eligibleOpportunities: eligibleTotal,
    successes: successesTotal,
    violations: violationsTotal,
    completeStops: acc.byKind.STOP.successes,
    dwellSamples: acc.dwellSamples,
    dwellTicks: acc.dwellTicks,
    reactionSamples: acc.reactionSamples,
    reactionTicks: acc.reactionTicks,
    speedSamples: acc.speedSamples,
    speedSumMps: fromScaledUnits(acc.speedSumUnits),
    limitedSpeedSamples: acc.limitedSpeedSamples,
    limitSumMps: fromScaledUnits(acc.limitSumUnits),
    overLimitSamples: acc.overLimitSamples,
    headwaySamples: acc.headwayEligible,
    ineligibleHeadwaySamples: acc.headwayIneligible,
    headwaySumSeconds: fromScaledUnits(acc.headwaySumUnits),
    histogramOverflow: {
      reaction: acc.reactionHist.overflow,
      speed: acc.speedHist.overflow,
      headway: acc.headwayHist.overflow,
    },
  };
  return {
    metrics: deepFreeze(ordered),
    rows,
    totals: deepFreeze(totals),
  };
}

function normalizeBehaviorConfig(options) {
  if (options === undefined) options = {};
  const base = normalizeCommonOptions(
    options,
    ['sampleTicks', 'sampleSeconds', 'windowTicks', 'maxWindows', 'maxIdempotencyKeys'],
    {
      windowTicks: METRICS_LIMITS.defaultWindowTicks,
      maxWindows: METRICS_LIMITS.defaultMaxWindows,
      maxIdempotencyKeys: METRICS_LIMITS.defaultMaxIdempotencyKeys,
    },
  );
  const inspected = inspectPlainRecord(options);
  let sampleTicks = METRICS_DEFAULT_SPEED_SAMPLE_TICKS;
  const hasTicks = inspected.fields.has('sampleTicks');
  const hasSeconds = inspected.fields.has('sampleSeconds');
  if (hasTicks) {
    sampleTicks = inspected.fields.get('sampleTicks');
    if (!isPositiveSafeInteger(sampleTicks)) {
      throw makeConfigError('sampleTicks must be a positive safe integer', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
  }
  if (hasSeconds) {
    const sampleSeconds = inspected.fields.get('sampleSeconds');
    if (!isFiniteNumber(sampleSeconds) || sampleSeconds <= 0) {
      throw makeConfigError('sampleSeconds must be a positive finite number', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
    const ticksFromSeconds = sampleSeconds * METRICS_TICK_HZ;
    if (!Number.isSafeInteger(Math.round(ticksFromSeconds * 1e9)) || Math.abs(ticksFromSeconds - Math.round(ticksFromSeconds)) > 1e-9) {
      throw makeConfigError('sampleSeconds must be an integer number of fixed ticks', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
    const resolvedTicks = Math.round(ticksFromSeconds);
    if (!isPositiveSafeInteger(resolvedTicks)) {
      throw makeConfigError('sampleSeconds must resolve to positive ticks', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
    if (hasTicks && resolvedTicks !== sampleTicks) {
      throw makeConfigError('sampleTicks and sampleSeconds must agree', METRIC_REASONS.INVALID_OPTIONS, RangeError);
    }
    sampleTicks = resolvedTicks;
  }
  return {
    ...base,
    sampleTicks,
    sampleSeconds: sampleTicks / METRICS_TICK_HZ,
  };
}

/**
 * Create the independent behavior/compliance metrics meter. Closed fact kinds
 * are `OPPORTUNITY_OUTCOME`, `SPEED_SAMPLE` and `HEADWAY_SAMPLE`.
 * `OPPORTUNITY_OUTCOME` uses `(opportunityId, occurrence)` as its unique
 * denominator identity (repeated frames are `DUPLICATE`), requires
 * `eligible: true`, closed `opportunityKind`/`outcome` matching the outcome
 * classification, optional consistent `success`/`violation` flags, optional
 * `dwellTicks` on STOP/STOPPED and optional `reactionTicks` on GREEN/RELEASED.
 * `SPEED_SAMPLE` (`speedMps`, optional positive `limitMps`) and
 * `HEADWAY_SAMPLE` (`headwaySeconds`, `egoSpeedMps`) are deduplicated by
 * `eventId`. The declared sample interval is `sampleTicks` (default 12 ticks =
 * 0.1 s at 120 Hz) and drives `limitedSeconds`/`overLimitSeconds`.
 */
export function createBehaviorMetrics(options) {
  const config = normalizeBehaviorConfig(options);
  const sampleSeconds = config.sampleSeconds;
  const counters = createCounters();
  const rejections = rejectionState(counters);
  const keys = createKeyMemory(config.maxIdempotencyKeys, () => { counters.droppedKeys += 1; });
  const cumulative = createBehaviorAccumulator();
  const windows = createWindowStore({
    windowTicks: config.windowTicks,
    maxWindows: config.maxWindows,
    createAccumulator: createBehaviorAccumulator,
    onDrop: () => { counters.droppedWindows += 1; },
  });

  function reject(reason, field) {
    rejections.note(reason, field);
    return refuseResult(reason, field ? { field } : undefined);
  }

  function record(raw) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return reject(inspected.reason, inspected.field);
    const base = validateEventBase(inspected, BEHAVIOR_EVENT_KIND_VALUES);
    if (!base.ok) return reject(base.reason, base.field);
    if (base.kind === BEHAVIOR_EVENT_KINDS.OPPORTUNITY_OUTCOME) {
      const parsed = parseOpportunityOutcome(inspected);
      if (!parsed.ok) return reject(parsed.reason, parsed.field);
      const key = `${parsed.opportunityId}\u0000${parsed.occurrence}`;
      if (keys.has(key)) {
        counters.duplicateTotal += 1;
        return duplicateResult({
          kind: parsed.kind,
          opportunityId: parsed.opportunityId,
          occurrence: parsed.occurrence,
        });
      }
      keys.remember(key);
      counters.acceptedTotal += 1;
      applyOpportunityOutcome(cumulative, parsed);
      const entry = windows.ensureByTick(parsed.tick);
      applyOpportunityOutcome(entry.accumulator, parsed);
      entry.hasData = true;
      return acceptResult({
        kind: parsed.kind,
        opportunityId: parsed.opportunityId,
        occurrence: parsed.occurrence,
        tick: parsed.tick,
      });
    }
    if (base.kind === BEHAVIOR_EVENT_KINDS.SPEED_SAMPLE) {
      const parsed = parseSpeedSample(inspected);
      if (!parsed.ok) return reject(parsed.reason, parsed.field);
      const key = `speed\u0000${parsed.eventId}`;
      if (keys.has(key)) {
        counters.duplicateTotal += 1;
        return duplicateResult({ kind: parsed.kind, eventId: parsed.eventId });
      }
      keys.remember(key);
      counters.acceptedTotal += 1;
      applySpeedSample(cumulative, parsed);
      const entry = windows.ensureByTick(parsed.tick);
      applySpeedSample(entry.accumulator, parsed);
      entry.hasData = true;
      return acceptResult({ kind: parsed.kind, eventId: parsed.eventId, tick: parsed.tick });
    }
    const parsed = parseHeadwaySample(inspected);
    if (!parsed.ok) return reject(parsed.reason, parsed.field);
    const key = `headway\u0000${parsed.eventId}`;
    if (keys.has(key)) {
      counters.duplicateTotal += 1;
      return duplicateResult({ kind: parsed.kind, eventId: parsed.eventId });
    }
    keys.remember(key);
    counters.acceptedTotal += 1;
    applyHeadwaySample(cumulative, parsed);
    const entry = windows.ensureByTick(parsed.tick);
    applyHeadwaySample(entry.accumulator, parsed);
    entry.hasData = true;
    return acceptResult({ kind: parsed.kind, eventId: parsed.eventId, tick: parsed.tick });
  }

  const histogramMeta = deepFreeze({
    bucketCount: METRICS_LIMITS.histogramBucketCount,
    reactionBucketSeconds: METRICS_LIMITS.reactionHistogramBucketSeconds,
    speedBucketMps: METRICS_LIMITS.speedHistogramBucketMps,
    headwayBucketSeconds: METRICS_LIMITS.headwayHistogramBucketSeconds,
    headwayStandstillMps: METRICS_LIMITS.headwayStandstillMps,
    overflowPolicy: 'CLAMP_LAST_BUCKET',
  });

  function snapshot() {
    counters.snapshotCalls += 1;
    const data = buildBehaviorSnapshotData(cumulative, sampleSeconds, false);
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'behavior',
      scope: 'cumulative',
      sampleTicks: config.sampleTicks,
      sampleSeconds,
      metrics: data.metrics,
      rows: data.rows,
      totals: data.totals,
      histograms: histogramMeta,
      historyScans: 0,
      snapshotCalls: counters.snapshotCalls,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
      windows: {
        windowTicks: config.windowTicks,
        maxWindows: config.maxWindows,
        retained: windows.size,
        droppedWindows: counters.droppedWindows,
      },
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
    });
  }

  function getWindow(windowIndex) {
    if (!isNonNegativeSafeInteger(windowIndex)) return null;
    counters.windowReads += 1;
    const startTick = windowIndex * config.windowTicks;
    const endTick = startTick + config.windowTicks;
    const entry = windows.getByIndex(windowIndex);
    const hasData = !!(entry && entry.hasData);
    const data = hasData
      ? buildBehaviorSnapshotData(entry.accumulator, sampleSeconds, false)
      : buildBehaviorSnapshotData(createBehaviorAccumulator(), sampleSeconds, true);
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'behavior',
      scope: 'window',
      windowIndex,
      windowTicks: config.windowTicks,
      startTick,
      endTick,
      hasData,
      reason: hasData ? null : METRIC_UNAVAILABLE_REASONS.NO_DATA,
      sampleTicks: config.sampleTicks,
      sampleSeconds,
      metrics: data.metrics,
      rows: data.rows,
      totals: data.totals,
      histograms: histogramMeta,
      historyScans: 0,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
    });
  }

  function stats() {
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      kind: 'behavior',
      config: { ...config },
      windowTicks: config.windowTicks,
      maxWindows: config.maxWindows,
      maxIdempotencyKeys: config.maxIdempotencyKeys,
      sampleTicks: config.sampleTicks,
      sampleSeconds,
      retainedWindows: windows.size,
      retainedKeys: keys.size,
      metrics: BEHAVIOR_METRIC_IDS.length,
      rows: BEHAVIOR_ROWS,
      historyScans: 0,
      snapshotCalls: counters.snapshotCalls,
      windowReads: counters.windowReads,
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
      sideEffects: SIDE_EFFECTS,
    });
  }

  return Object.freeze({
    kind: 'behavior',
    get config() { return config; },
    record,
    snapshot,
    getWindow,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Comfort derivation and metrics                                             */
/* -------------------------------------------------------------------------- */

function validateSuppressionWindows(rawList, limit) {
  if (rawList === undefined) return { ok: true, windows: [] };
  if (!Array.isArray(rawList)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: 'suppressionWindows' };
  }
  if (rawList.length > limit) {
    return { ok: false, reason: METRIC_REASONS.ARTIFACT_LIMIT, field: 'suppressionWindows' };
  }
  const windows = [];
  for (let i = 0; i < rawList.length; i += 1) {
    if (!(i in rawList)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: 'suppressionWindows' };
    }
    const inspected = inspectPlainRecord(rawList[i]);
    if (!inspected.ok) return inspected;
    const fieldsCheck = checkFields(inspected, ['startTick', 'endTick', 'tick'], []);
    if (!fieldsCheck.ok) return fieldsCheck;
    const hasStart = inspected.fields.has('startTick');
    const hasTick = inspected.fields.has('tick');
    if (!hasStart && !hasTick) {
      return { ok: false, reason: METRIC_REASONS.MISSING_FIELD, field: 'startTick' };
    }
    if (hasStart && hasTick) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: 'startTick' };
    }
    const startTick = hasStart ? inspected.fields.get('startTick') : inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(startTick)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: 'startTick' };
    }
    let endTick = startTick;
    if (inspected.fields.has('endTick')) {
      endTick = inspected.fields.get('endTick');
      if (!isNonNegativeSafeInteger(endTick) || endTick < startTick) {
        return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: 'endTick' };
      }
    }
    windows.push({ startTick, endTick });
  }
  return { ok: true, windows };
}

function collectSuppressionWindows(fields, limit) {
  const hasA = fields.has('suppressionWindows');
  const hasB = fields.has('exclusionWindows');
  if (!hasA && !hasB) return { ok: true, windows: [] };
  const combined = [];
  for (const [flag, name] of [[hasA, 'suppressionWindows'], [hasB, 'exclusionWindows']]) {
    if (!flag) continue;
    const value = fields.get(name);
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SUPPRESSION_WINDOW, field: name };
    }
    if (combined.length + value.length > limit) {
      return { ok: false, reason: METRIC_REASONS.ARTIFACT_LIMIT, field: name };
    }
    for (const item of value) combined.push(item);
  }
  return validateSuppressionWindows(combined, limit);
}

function normalizeSampleList(rawSamples) {
  if (!Array.isArray(rawSamples)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_SAMPLE, field: 'samples' };
  }
  const samples = [];
  let previousTick = -1;
  for (let i = 0; i < rawSamples.length; i += 1) {
    if (!(i in rawSamples)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SAMPLE, field: 'samples' };
    }
    const inspected = inspectPlainRecord(rawSamples[i]);
    if (!inspected.ok) return inspected;
    const fieldsCheck = checkFields(inspected, ['tick', 'speedMps', 'vx', 'vz'], ['tick', 'speedMps']);
    if (!fieldsCheck.ok) return fieldsCheck;
    const tick = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_TICK, field: 'tick' };
    }
    if (tick <= previousTick) {
      return { ok: false, reason: METRIC_REASONS.OUT_OF_ORDER, field: 'samples' };
    }
    previousTick = tick;
    const speedMps = inspected.fields.get('speedMps');
    if (!isFiniteNumber(speedMps) || speedMps < 0) {
      return { ok: false, reason: METRIC_REASONS.INVALID_NUMBER, field: 'speedMps' };
    }
    let vx = null;
    let vz = null;
    const hasVx = inspected.fields.has('vx') && inspected.fields.get('vx') !== null;
    const hasVz = inspected.fields.has('vz') && inspected.fields.get('vz') !== null;
    if (hasVx !== hasVz) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SAMPLE, field: 'vx' };
    }
    if (hasVx && hasVz) {
      vx = inspected.fields.get('vx');
      vz = inspected.fields.get('vz');
      if (!isFiniteNumber(vx) || !isFiniteNumber(vz)) {
        return { ok: false, reason: METRIC_REASONS.INVALID_NUMBER, field: 'vx' };
      }
    }
    samples.push({ tick, speedMps, vx, vz });
  }
  return { ok: true, samples };
}

function deriveComfortInternal(samples, windows, lateralCapabilityMps2) {
  const thresholds = COMFORT_THRESHOLDS;
  const lateralCertified = isFiniteNumber(lateralCapabilityMps2) && lateralCapabilityMps2 > 0;
  const filtered = [];
  let excludedSamples = 0;
  for (const sample of samples) {
    let suppressed = false;
    for (const window of windows) {
      if (window.startTick <= sample.tick && sample.tick <= window.endTick) {
        suppressed = true;
        break;
      }
    }
    if (suppressed) excludedSamples += 1;
    else filtered.push(sample);
  }

  let excludedIntervals = 0;
  let omittedIntervals = 0;
  let intervals = 0;
  let passengerTicks = 0;
  let jerkSamples = 0;
  let lateralSamples = 0;
  let absLongitudinalSumUnits = 0n;
  let absLateralSumUnits = 0n;
  let peakLongitudinalAcceleration = null;
  let peakLateralAcceleration = null;
  let peakJerk = null;
  let accelerationViolations = 0;
  let jerkViolations = 0;
  let lateralViolations = 0;
  let previousA = null;
  let previousT2 = null;

  for (let i = 1; i < filtered.length; i += 1) {
    const first = filtered[i - 1];
    const second = filtered[i];
    let crosses = false;
    for (const window of windows) {
      if (window.startTick <= second.tick && window.endTick >= first.tick) {
        crosses = true;
        break;
      }
    }
    if (crosses) {
      excludedIntervals += 1;
      previousA = null;
      previousT2 = null;
      continue;
    }
    const deltaTicks = second.tick - first.tick;
    if (deltaTicks > METRICS_LIMITS.maxIntervalTicks) {
      omittedIntervals += 1;
      previousA = null;
      previousT2 = null;
      continue;
    }
    const deltaT = deltaTicks / TICK_HZ;
    const acceleration = (second.speedMps - first.speedMps) / deltaT;
    const absAcceleration = Math.abs(acceleration);
    if (!isFiniteNumber(acceleration) || absAcceleration > METRICS_LIMITS.maxAccelerationMps2) {
      return { ok: false, reason: METRIC_REASONS.ACCELERATION_LIMIT, field: 'samples' };
    }
    intervals += 1;
    passengerTicks += deltaTicks;
    const accelUnits = toScaledUnits(absAcceleration);
    if (accelUnits === null) {
      return { ok: false, reason: METRIC_REASONS.ACCELERATION_LIMIT, field: 'samples' };
    }
    absLongitudinalSumUnits += accelUnits;
    if (peakLongitudinalAcceleration === null || absAcceleration > peakLongitudinalAcceleration) {
      peakLongitudinalAcceleration = absAcceleration;
    }
    if (absAcceleration > thresholds.comfortDecelerationMps2) accelerationViolations += 1;

    if (second.vx !== null && second.vz !== null && first.vx !== null && first.vz !== null) {
      const dvx = second.vx - first.vx;
      const dvz = second.vz - first.vz;
      const avgVx = (first.vx + second.vx) / 2;
      const avgVz = (first.vz + second.vz) / 2;
      const speedMagnitude = Math.sqrt(avgVx * avgVx + avgVz * avgVz);
      if (speedMagnitude > 1e-9) {
        const ux = avgVx / speedMagnitude;
        const uz = avgVz / speedMagnitude;
        const projection = dvx * ux + dvz * uz;
        const lateralX = dvx - projection * ux;
        const lateralZ = dvz - projection * uz;
        const lateral = Math.sqrt(lateralX * lateralX + lateralZ * lateralZ) / deltaT;
        if (!isFiniteNumber(lateral) || lateral > METRICS_LIMITS.maxAccelerationMps2) {
          return { ok: false, reason: METRIC_REASONS.ACCELERATION_LIMIT, field: 'samples' };
        }
        lateralSamples += 1;
        const lateralUnits = toScaledUnits(lateral);
        if (lateralUnits === null) {
          return { ok: false, reason: METRIC_REASONS.ACCELERATION_LIMIT, field: 'samples' };
        }
        absLateralSumUnits += lateralUnits;
        if (peakLateralAcceleration === null || lateral > peakLateralAcceleration) {
          peakLateralAcceleration = lateral;
        }
        if (lateralCertified && lateral > lateralCapabilityMps2) lateralViolations += 1;
      }
    }

    if (previousA !== null && previousT2 === first.tick) {
      const jerk = (acceleration - previousA) / deltaT;
      const absJerk = Math.abs(jerk);
      if (!isFiniteNumber(jerk) || absJerk > METRICS_LIMITS.maxJerkMps3) {
        return { ok: false, reason: METRIC_REASONS.JERK_LIMIT, field: 'samples' };
      }
      jerkSamples += 1;
      if (peakJerk === null || absJerk > peakJerk) peakJerk = absJerk;
      if (absJerk > thresholds.accelerationJerkMps3) jerkViolations += 1;
    }
    previousA = acceleration;
    previousT2 = second.tick;
  }

  let comfortPenalty = null;
  let comfortScore = null;
  let scoreReason = METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE;
  if (intervals > 0) {
    const accelFraction = accelerationViolations / intervals;
    const jerkFraction = jerkSamples > 0 ? jerkViolations / jerkSamples : 0;
    const lateralFraction = lateralSamples > 0 ? lateralViolations / lateralSamples : 0;
    comfortPenalty = Math.min(
      COMFORT_PENALTY_COEFFICIENTS.cap,
      COMFORT_PENALTY_COEFFICIENTS.acceleration * accelFraction
        + COMFORT_PENALTY_COEFFICIENTS.jerk * jerkFraction
        + COMFORT_PENALTY_COEFFICIENTS.lateral * lateralFraction,
    );
    comfortScore = COMFORT_PENALTY_COEFFICIENTS.cap - comfortPenalty;
    scoreReason = null;
  }

  const meanLongitudinalAcceleration = intervals > 0
    ? fromScaledUnits(absLongitudinalSumUnits) / intervals
    : null;
  const meanLateralAcceleration = lateralSamples > 0
    ? fromScaledUnits(absLateralSumUnits) / lateralSamples
    : null;

  const aggregate = {
    intervals,
    passengerTicks,
    jerkSamples,
    lateralSamples,
    absLongitudinalSumUnits,
    absLateralSumUnits,
    peakLongitudinalAcceleration,
    peakLateralAcceleration,
    peakJerk,
    accelerationViolations,
    jerkViolations,
    lateralViolations,
  };

  const result = deepFreeze({
    ok: true,
    reason: null,
    thresholds: COMFORT_THRESHOLDS,
    totalSamples: samples.length,
    usedSamples: filtered.length,
    suppressionWindowCount: windows.length,
    excludedSamples,
    excludedIntervals,
    omittedIntervals,
    intervals,
    passengerTicks,
    passengerSeconds: passengerTicks / TICK_HZ,
    jerkSamples,
    lateralSamples,
    peakLongitudinalAcceleration,
    meanLongitudinalAcceleration,
    peakLateralAcceleration,
    meanLateralAcceleration,
    peakJerk,
    accelerationViolations,
    jerkViolations,
    lateralViolations,
    lateralCapabilityMps2: lateralCertified ? lateralCapabilityMps2 : null,
    lateralCapabilityCertified: lateralCertified,
    comfortPenalty,
    comfortScore,
    scoreState: intervals > 0 ? METRIC_STATES.AVAILABLE : METRIC_STATES.UNAVAILABLE,
    scoreReason,
  });
  return { ok: true, result, aggregate };
}

/**
 * Pure passenger comfort derivation. `samples` are real speed samples while a
 * passenger is aboard: `{ tick, speedMps, vx?, vz? }` with strictly increasing
 * non-negative integer ticks. Options accept `suppressionWindows` (alias
 * `exclusionWindows`) of inclusive `{ startTick, endTick }` (or `{ tick,
 * endTick? }`) spans and optional real class `lateralCapabilityMps2`
 * (`grip × g`); threshold overrides are not accepted. Returns a frozen derived
 * result with intervals, passenger seconds, jerk/lateral samples, peaks/means,
 * violation counts and the versioned comfort score, or `{ ok: false, reason }`
 * with a closed reason.
 */
export function deriveComfortIntervals(samples, options) {
  const normalizedSamples = normalizeSampleList(samples);
  if (!normalizedSamples.ok) {
    return refuseResult(normalizedSamples.reason, normalizedSamples.field ? { field: normalizedSamples.field } : undefined);
  }
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options);
    if (!inspected.ok) return refuseResult(inspected.reason, inspected.field ? { field: inspected.field } : undefined);
    const fieldsCheck = checkFields(
      inspected,
      ['suppressionWindows', 'exclusionWindows', 'lateralCapabilityMps2'],
      [],
    );
    if (!fieldsCheck.ok) return refuseResult(fieldsCheck.reason, fieldsCheck.field ? { field: fieldsCheck.field } : undefined);
    let lateralCapabilityMps2 = null;
    if (inspected.fields.has('lateralCapabilityMps2') && inspected.fields.get('lateralCapabilityMps2') !== null) {
      lateralCapabilityMps2 = inspected.fields.get('lateralCapabilityMps2');
      if (!isFiniteNumber(lateralCapabilityMps2) || lateralCapabilityMps2 <= 0) {
        return refuseResult(METRIC_REASONS.VALUE_OUT_OF_RANGE, { field: 'lateralCapabilityMps2' });
      }
    }
    const windowsResult = collectSuppressionWindows(inspected.fields, METRICS_LIMITS.maxSuppressionWindows);
    if (!windowsResult.ok) {
      return refuseResult(windowsResult.reason, windowsResult.field ? { field: windowsResult.field } : undefined);
    }
    const derived = deriveComfortInternal(normalizedSamples.samples, windowsResult.windows, lateralCapabilityMps2);
    if (!derived.ok) return refuseResult(derived.reason, derived.field ? { field: derived.field } : undefined);
    return derived.result;
  }
  const derived = deriveComfortInternal(normalizedSamples.samples, [], null);
  if (!derived.ok) return refuseResult(derived.reason);
  return derived.result;
}

function createComfortAccumulator(maxAffectedRideKeys) {
  return {
    factCount: 0,
    intervals: 0,
    passengerTicks: 0,
    jerkSamples: 0,
    lateralSamples: 0,
    absLongitudinalSumUnits: 0n,
    absLateralSumUnits: 0n,
    peakLongitudinalAcceleration: null,
    peakLateralAcceleration: null,
    peakJerk: null,
    accelerationViolations: 0,
    jerkViolations: 0,
    lateralViolations: 0,
    impacts: 0,
    impulseSumUnits: 0n,
    peakImpulseNs: null,
    affectedRides: 0,
    impactedRideIds: new Set(),
    maxAffectedRideKeys,
  };
}

function applyComfortAggregate(acc, aggregate) {
  acc.factCount += 1;
  acc.intervals += aggregate.intervals;
  acc.passengerTicks += aggregate.passengerTicks;
  acc.jerkSamples += aggregate.jerkSamples;
  acc.lateralSamples += aggregate.lateralSamples;
  acc.absLongitudinalSumUnits += aggregate.absLongitudinalSumUnits;
  acc.absLateralSumUnits += aggregate.absLateralSumUnits;
  if (aggregate.peakLongitudinalAcceleration !== null
    && (acc.peakLongitudinalAcceleration === null
      || aggregate.peakLongitudinalAcceleration > acc.peakLongitudinalAcceleration)) {
    acc.peakLongitudinalAcceleration = aggregate.peakLongitudinalAcceleration;
  }
  if (aggregate.peakLateralAcceleration !== null
    && (acc.peakLateralAcceleration === null
      || aggregate.peakLateralAcceleration > acc.peakLateralAcceleration)) {
    acc.peakLateralAcceleration = aggregate.peakLateralAcceleration;
  }
  if (aggregate.peakJerk !== null
    && (acc.peakJerk === null || aggregate.peakJerk > acc.peakJerk)) {
    acc.peakJerk = aggregate.peakJerk;
  }
  acc.accelerationViolations += aggregate.accelerationViolations;
  acc.jerkViolations += aggregate.jerkViolations;
  acc.lateralViolations += aggregate.lateralViolations;
}

function applyComfortImpact(acc, event) {
  acc.factCount += 1;
  acc.impacts += 1;
  acc.impulseSumUnits += event.impulseUnits;
  if (acc.peakImpulseNs === null || event.impulseNs > acc.peakImpulseNs) {
    acc.peakImpulseNs = event.impulseNs;
  }
  if (!acc.impactedRideIds.has(event.rideId)) {
    if (acc.impactedRideIds.size >= acc.maxAffectedRideKeys) {
      const oldest = acc.impactedRideIds.values().next().value;
      acc.impactedRideIds.delete(oldest);
    }
    acc.impactedRideIds.add(event.rideId);
    acc.affectedRides += 1;
  }
}

function comfortPenaltyScore(acc) {
  if (acc.intervals === 0) return { penalty: null, score: null };
  const accelFraction = acc.accelerationViolations / acc.intervals;
  const jerkFraction = acc.jerkSamples > 0 ? acc.jerkViolations / acc.jerkSamples : 0;
  const lateralFraction = acc.lateralSamples > 0 ? acc.lateralViolations / acc.lateralSamples : 0;
  const penalty = Math.min(
    COMFORT_PENALTY_COEFFICIENTS.cap,
    COMFORT_PENALTY_COEFFICIENTS.acceleration * accelFraction
      + COMFORT_PENALTY_COEFFICIENTS.jerk * jerkFraction
      + COMFORT_PENALTY_COEFFICIENTS.lateral * lateralFraction,
  );
  return { penalty, score: COMFORT_PENALTY_COEFFICIENTS.cap - penalty };
}

function buildComfortSnapshotData(acc, noData = false) {
  const metrics = {};
  if (noData) {
    for (const id of COMFORT_METRIC_IDS) {
      metrics[id] = metricUnavailable(id, COMFORT_METRICS[id], METRIC_UNAVAILABLE_REASONS.NO_DATA, 0);
    }
    return {
      metrics: deepFreeze(metrics),
      totals: deepFreeze({
        facts: 0,
        intervals: 0,
        passengerTicks: 0,
        passengerSeconds: 0,
        jerkSamples: 0,
        lateralSamples: 0,
        sumAbsLongitudinalAcceleration: 0,
        sumAbsLateralAcceleration: 0,
        accelerationViolations: 0,
        jerkViolations: 0,
        lateralViolations: 0,
        impacts: 0,
        impulseSumNs: 0,
        peakImpulseNs: null,
        affectedRides: 0,
      }),
    };
  }

  metrics.intervals = metricAvailable('intervals', COMFORT_METRICS.intervals, acc.intervals, acc.intervals);
  if (acc.intervals === 0) {
    metrics.passengerSeconds = metricUnavailable(
      'passengerSeconds',
      COMFORT_METRICS.passengerSeconds,
      METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE,
      0,
    );
  } else {
    metrics.passengerSeconds = metricAvailable(
      'passengerSeconds',
      COMFORT_METRICS.passengerSeconds,
      acc.passengerTicks / TICK_HZ,
      acc.intervals,
    );
  }
  metrics.jerkSamples = metricAvailable('jerkSamples', COMFORT_METRICS.jerkSamples, acc.jerkSamples, acc.jerkSamples);
  metrics.lateralSamples = metricAvailable(
    'lateralSamples',
    COMFORT_METRICS.lateralSamples,
    acc.lateralSamples,
    acc.lateralSamples,
  );

  if (acc.intervals === 0) {
    metrics.peakLongitudinalAcceleration = metricUnavailable(
      'peakLongitudinalAcceleration',
      COMFORT_METRICS.peakLongitudinalAcceleration,
      METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE,
      0,
    );
    metrics.meanLongitudinalAcceleration = metricUnavailable(
      'meanLongitudinalAcceleration',
      COMFORT_METRICS.meanLongitudinalAcceleration,
      METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE,
      0,
    );
  } else {
    metrics.peakLongitudinalAcceleration = metricAvailable(
      'peakLongitudinalAcceleration',
      COMFORT_METRICS.peakLongitudinalAcceleration,
      acc.peakLongitudinalAcceleration,
      acc.intervals,
    );
    metrics.meanLongitudinalAcceleration = metricAvailable(
      'meanLongitudinalAcceleration',
      COMFORT_METRICS.meanLongitudinalAcceleration,
      fromScaledUnits(acc.absLongitudinalSumUnits) / acc.intervals,
      acc.intervals,
    );
  }

  if (acc.lateralSamples === 0) {
    metrics.peakLateralAcceleration = metricUnavailable(
      'peakLateralAcceleration',
      COMFORT_METRICS.peakLateralAcceleration,
      METRIC_UNAVAILABLE_REASONS.NO_LATERAL_SAMPLES,
      0,
    );
    metrics.meanLateralAcceleration = metricUnavailable(
      'meanLateralAcceleration',
      COMFORT_METRICS.meanLateralAcceleration,
      METRIC_UNAVAILABLE_REASONS.NO_LATERAL_SAMPLES,
      0,
    );
  } else {
    metrics.peakLateralAcceleration = metricAvailable(
      'peakLateralAcceleration',
      COMFORT_METRICS.peakLateralAcceleration,
      acc.peakLateralAcceleration,
      acc.lateralSamples,
    );
    metrics.meanLateralAcceleration = metricAvailable(
      'meanLateralAcceleration',
      COMFORT_METRICS.meanLateralAcceleration,
      fromScaledUnits(acc.absLateralSumUnits) / acc.lateralSamples,
      acc.lateralSamples,
    );
  }

  if (acc.jerkSamples === 0) {
    metrics.peakJerk = metricUnavailable(
      'peakJerk',
      COMFORT_METRICS.peakJerk,
      METRIC_UNAVAILABLE_REASONS.NO_JERK_SAMPLES,
      0,
    );
  } else {
    metrics.peakJerk = metricAvailable('peakJerk', COMFORT_METRICS.peakJerk, acc.peakJerk, acc.jerkSamples);
  }

  metrics.accelerationViolations = metricAvailable(
    'accelerationViolations',
    COMFORT_METRICS.accelerationViolations,
    acc.accelerationViolations,
    acc.intervals,
  );
  metrics.jerkViolations = metricAvailable(
    'jerkViolations',
    COMFORT_METRICS.jerkViolations,
    acc.jerkViolations,
    acc.jerkSamples,
  );
  metrics.lateralViolations = metricAvailable(
    'lateralViolations',
    COMFORT_METRICS.lateralViolations,
    acc.lateralViolations,
    acc.lateralSamples,
  );

  const scoreData = comfortPenaltyScore(acc);
  if (acc.intervals === 0) {
    metrics.comfortPenalty = metricUnavailable(
      'comfortPenalty',
      COMFORT_METRICS.comfortPenalty,
      METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE,
      0,
    );
    metrics.comfortScore = metricUnavailable(
      'comfortScore',
      COMFORT_METRICS.comfortScore,
      METRIC_UNAVAILABLE_REASONS.NO_EXPOSURE,
      0,
    );
  } else {
    metrics.comfortPenalty = metricAvailable(
      'comfortPenalty',
      COMFORT_METRICS.comfortPenalty,
      scoreData.penalty,
      acc.intervals,
    );
    metrics.comfortScore = metricAvailable(
      'comfortScore',
      COMFORT_METRICS.comfortScore,
      scoreData.score,
      acc.intervals,
    );
  }

  metrics.impacts = metricAvailable('impacts', COMFORT_METRICS.impacts, acc.impacts, acc.impacts);
  metrics.impulseSumNs = metricAvailable(
    'impulseSumNs',
    COMFORT_METRICS.impulseSumNs,
    fromScaledUnits(acc.impulseSumUnits, IMPULSE_SCALE_NUM),
    acc.impacts,
  );
  if (acc.impacts === 0) {
    metrics.peakImpulseNs = metricUnavailable(
      'peakImpulseNs',
      COMFORT_METRICS.peakImpulseNs,
      METRIC_UNAVAILABLE_REASONS.NO_IMPACTS,
      0,
    );
  } else {
    metrics.peakImpulseNs = metricAvailable(
      'peakImpulseNs',
      COMFORT_METRICS.peakImpulseNs,
      acc.peakImpulseNs,
      acc.impacts,
    );
  }
  metrics.affectedRides = metricAvailable(
    'affectedRides',
    COMFORT_METRICS.affectedRides,
    acc.affectedRides,
    acc.affectedRides,
  );

  const ordered = {};
  for (const id of COMFORT_METRIC_IDS) ordered[id] = metrics[id];

  const totals = {
    facts: acc.factCount,
    intervals: acc.intervals,
    passengerTicks: acc.passengerTicks,
    passengerSeconds: acc.passengerTicks / TICK_HZ,
    jerkSamples: acc.jerkSamples,
    lateralSamples: acc.lateralSamples,
    sumAbsLongitudinalAcceleration: fromScaledUnits(acc.absLongitudinalSumUnits),
    sumAbsLateralAcceleration: fromScaledUnits(acc.absLateralSumUnits),
    accelerationViolations: acc.accelerationViolations,
    jerkViolations: acc.jerkViolations,
    lateralViolations: acc.lateralViolations,
    impacts: acc.impacts,
    impulseSumNs: fromScaledUnits(acc.impulseSumUnits, IMPULSE_SCALE_NUM),
    peakImpulseNs: acc.peakImpulseNs,
    affectedRides: acc.affectedRides,
  };
  return { metrics: deepFreeze(ordered), totals: deepFreeze(totals) };
}

function normalizeComfortConfig(options) {
  const base = normalizeCommonOptions(
    options,
    ['windowTicks', 'maxWindows', 'maxIdempotencyKeys', 'maxRides', 'maxSuppressionWindows'],
    {
      windowTicks: METRICS_LIMITS.defaultWindowTicks,
      maxWindows: METRICS_LIMITS.defaultMaxWindows,
      maxIdempotencyKeys: METRICS_LIMITS.defaultMaxIdempotencyKeys,
      maxRides: METRICS_LIMITS.defaultMaxRides,
      maxSuppressionWindows: METRICS_LIMITS.maxSuppressionWindows,
    },
  );
  const inspected = inspectPlainRecord(options ?? {});
  if (inspected.fields.has('maxRides')) {
    const value = inspected.fields.get('maxRides');
    if (!isPositiveSafeInteger(value) || value > METRICS_LIMITS.maxMaxRides) {
      throw makeConfigError(
        `maxRides must be an integer in 1..${METRICS_LIMITS.maxMaxRides}`,
        METRIC_REASONS.INVALID_OPTIONS,
        RangeError,
      );
    }
    base.maxRides = value;
  }
  if (inspected.fields.has('maxSuppressionWindows')) {
    const value = inspected.fields.get('maxSuppressionWindows');
    if (!isPositiveSafeInteger(value) || value > METRICS_LIMITS.maxSuppressionWindows) {
      throw makeConfigError(
        `maxSuppressionWindows must be an integer in 1..${METRICS_LIMITS.maxSuppressionWindows}`,
        METRIC_REASONS.INVALID_OPTIONS,
        RangeError,
      );
    }
    base.maxSuppressionWindows = value;
  }
  return base;
}

function parseComfortRide(raw, config) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const fieldsCheck = checkFields(
    inspected,
    [
      'kind', 'eventId', 'rideId', 'taxiId', 'startTick', 'endTick', 'ridePhase',
      'passengerAboard', 'controlMode', 'learningEligible', 'samples',
      'suppressionWindows', 'exclusionWindows', 'lateralCapabilityMps2',
      'exposureCertified',
    ],
    ['eventId', 'rideId', 'startTick', 'endTick', 'controlMode', 'learningEligible', 'samples'],
  );
  if (!fieldsCheck.ok) return fieldsCheck;
  if (fields.has('kind') && fields.get('kind') !== COMFORT_EVENT_KINDS.PASSENGER_RIDE) {
    return { ok: false, reason: METRIC_REASONS.INVALID_EVENT_KIND, field: 'kind' };
  }
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const rideId = fields.get('rideId');
  if (!isBoundedId(rideId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'rideId' };
  }
  let taxiId = null;
  if (fields.has('taxiId') && fields.get('taxiId') !== null) {
    taxiId = fields.get('taxiId');
    if (!isBoundedId(taxiId)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'taxiId' };
    }
  }
  const startTick = fields.get('startTick');
  const endTick = fields.get('endTick');
  if (!isNonNegativeSafeInteger(startTick) || !isNonNegativeSafeInteger(endTick)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_TICK, field: 'startTick' };
  }
  if (endTick < startTick) {
    return { ok: false, reason: METRIC_REASONS.OUT_OF_ORDER, field: 'endTick' };
  }
  const controlMode = fields.get('controlMode');
  if (!CONTROL_MODE_VALUES.includes(controlMode)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_CONTROL_MODE, field: 'controlMode' };
  }
  const learningEligible = fields.get('learningEligible');
  if (typeof learningEligible !== 'boolean') {
    return { ok: false, reason: METRIC_REASONS.INVALID_LEARNING_ELIGIBLE, field: 'learningEligible' };
  }
  let ridePhase = null;
  let phaseAboard = null;
  if (fields.has('ridePhase') && fields.get('ridePhase') !== null) {
    ridePhase = fields.get('ridePhase');
    if (!RIDE_PHASE_VALUES.includes(ridePhase)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_RIDE_PHASE, field: 'ridePhase' };
    }
    phaseAboard = PASSENGER_RIDE_PHASES.includes(ridePhase);
  }
  let declaredAboard = null;
  if (fields.has('passengerAboard')) {
    declaredAboard = fields.get('passengerAboard');
    if (typeof declaredAboard !== 'boolean') {
      return { ok: false, reason: METRIC_REASONS.INVALID_FIELD, field: 'passengerAboard' };
    }
  }
  if (phaseAboard === null && declaredAboard === null) {
    return { ok: false, reason: METRIC_REASONS.MISSING_FIELD, field: 'ridePhase' };
  }
  if (phaseAboard !== null && declaredAboard !== null && phaseAboard !== declaredAboard) {
    return { ok: false, reason: METRIC_REASONS.INVALID_FIELD, field: 'passengerAboard' };
  }
  const passengerAboard = phaseAboard ?? declaredAboard;
  let exposureCertified = true;
  if (fields.has('exposureCertified')) {
    exposureCertified = fields.get('exposureCertified');
    if (typeof exposureCertified !== 'boolean') {
      return { ok: false, reason: METRIC_REASONS.INVALID_FIELD, field: 'exposureCertified' };
    }
  }
  let lateralCapabilityMps2 = null;
  if (fields.has('lateralCapabilityMps2') && fields.get('lateralCapabilityMps2') !== null) {
    lateralCapabilityMps2 = fields.get('lateralCapabilityMps2');
    if (!isFiniteNumber(lateralCapabilityMps2) || lateralCapabilityMps2 <= 0) {
      return { ok: false, reason: METRIC_REASONS.VALUE_OUT_OF_RANGE, field: 'lateralCapabilityMps2' };
    }
  }
  const normalizedSamples = normalizeSampleList(fields.get('samples'));
  if (!normalizedSamples.ok) return normalizedSamples;
  for (const sample of normalizedSamples.samples) {
    if (sample.tick < startTick || sample.tick > endTick) {
      return { ok: false, reason: METRIC_REASONS.INVALID_SAMPLE, field: 'samples' };
    }
  }
  const windowsResult = collectSuppressionWindows(fields, config.maxSuppressionWindows);
  if (!windowsResult.ok) return windowsResult;
  return {
    ok: true,
    eventId,
    rideId,
    taxiId,
    startTick,
    endTick,
    ridePhase,
    passengerAboard,
    controlMode,
    learningEligible,
    exposureCertified,
    lateralCapabilityMps2,
    samples: normalizedSamples.samples,
    windows: windowsResult.windows,
  };
}

function parseComfortImpact(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return inspected;
  const fields = inspected.fields;
  const fieldsCheck = checkFields(
    inspected,
    ['kind', 'eventId', 'rideId', 'incidentId', 'taxiId', 'tick', 'impulseNs'],
    ['eventId', 'rideId', 'incidentId', 'tick', 'impulseNs'],
  );
  if (!fieldsCheck.ok) return fieldsCheck;
  if (fields.has('kind') && fields.get('kind') !== COMFORT_EVENT_KINDS.PASSENGER_IMPACT) {
    return { ok: false, reason: METRIC_REASONS.INVALID_EVENT_KIND, field: 'kind' };
  }
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'eventId' };
  }
  const rideId = fields.get('rideId');
  if (!isBoundedId(rideId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'rideId' };
  }
  const incidentId = fields.get('incidentId');
  if (!isBoundedId(incidentId)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'incidentId' };
  }
  let taxiId = null;
  if (fields.has('taxiId') && fields.get('taxiId') !== null) {
    taxiId = fields.get('taxiId');
    if (!isBoundedId(taxiId)) {
      return { ok: false, reason: METRIC_REASONS.INVALID_ID, field: 'taxiId' };
    }
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, reason: METRIC_REASONS.INVALID_TICK, field: 'tick' };
  }
  const impulseNs = fields.get('impulseNs');
  if (!isFiniteNumber(impulseNs) || impulseNs < 0) {
    return { ok: false, reason: METRIC_REASONS.INVALID_IMPULSE, field: 'impulseNs' };
  }
  if (impulseNs > METRICS_LIMITS.maxImpulseNs) {
    return { ok: false, reason: METRIC_REASONS.IMPULSE_LIMIT, field: 'impulseNs' };
  }
  const impulseUnits = toScaledUnits(impulseNs, IMPULSE_SCALE_NUM);
  if (impulseUnits === null) {
    return { ok: false, reason: METRIC_REASONS.IMPULSE_LIMIT, field: 'impulseNs' };
  }
  return { ok: true, eventId, rideId, incidentId, taxiId, tick, impulseNs, impulseUnits };
}

function buildComfortRideRecord(parsed, derived) {
  const record = {
    rideId: parsed.rideId,
    taxiId: parsed.taxiId,
    startTick: parsed.startTick,
    endTick: parsed.endTick,
    ridePhase: parsed.ridePhase,
    passengerAboard: true,
    controlMode: parsed.controlMode,
    learningEligible: parsed.learningEligible,
    exposureCertified: parsed.exposureCertified,
    suppressionWindowCount: derived.suppressionWindowCount,
    excludedSamples: derived.excludedSamples,
    excludedIntervals: derived.excludedIntervals,
    omittedIntervals: derived.omittedIntervals,
    intervals: derived.intervals,
    passengerTicks: derived.passengerTicks,
    passengerSeconds: derived.passengerSeconds,
    jerkSamples: derived.jerkSamples,
    lateralSamples: derived.lateralSamples,
    peakLongitudinalAcceleration: derived.peakLongitudinalAcceleration,
    meanLongitudinalAcceleration: derived.meanLongitudinalAcceleration,
    peakLateralAcceleration: derived.peakLateralAcceleration,
    meanLateralAcceleration: derived.meanLateralAcceleration,
    peakJerk: derived.peakJerk,
    accelerationViolations: derived.accelerationViolations,
    jerkViolations: derived.jerkViolations,
    lateralViolations: derived.lateralViolations,
    lateralCapabilityMps2: derived.lateralCapabilityMps2,
    lateralCapabilityCertified: derived.lateralCapabilityCertified,
    comfortPenalty: derived.comfortPenalty,
    comfortScore: derived.comfortScore,
    scoreState: derived.scoreState,
    scoreReason: derived.scoreReason,
    thresholds: COMFORT_THRESHOLDS,
    scoreModelVersion: METRICS_SCORE_MODEL_VERSION,
  };
  return deepFreeze(record);
}

/**
 * Create the independent passenger comfort metrics meter. Comfort is defined
 * only while a passenger is aboard (`TO_DROPOFF`/`DROPOFF`); rides without a
 * passenger are skipped (`skipped: true`, `skipReason: NO_PASSENGER`) and never
 * aggregated as zero. All control modes and all taxis aggregate identically;
 * `learningEligible` is only recorded as a fact. Passenger rides are
 * deduplicated by `eventId`, rejected on overlapping/out-of-order ride
 * intervals per taxi (`OUT_OF_ORDER`), derived once through
 * `deriveComfortIntervals` with inclusive suppression windows and stored in a
 * bounded FIFO read model (default 512, `droppedRides` reports eviction without
 * losing fleet aggregates). `PASSENGER_IMPACT` facts accumulate
 * `impacts`/`impulseSumNs`/`peakImpulseNs`/`affectedRides` separately and are
 * never mixed into comfort intervals or score.
 */
export function createComfortMetrics(options) {
  const config = normalizeComfortConfig(options);
  const counters = createCounters();
  counters.droppedRides = 0;
  counters.skippedNoPassenger = 0;
  const rejections = rejectionState(counters);
  const keys = createKeyMemory(config.maxIdempotencyKeys, () => { counters.droppedKeys += 1; });
  const cumulative = createComfortAccumulator(config.maxIdempotencyKeys);
  const windows = createWindowStore({
    windowTicks: config.windowTicks,
    maxWindows: config.maxWindows,
    createAccumulator: () => createComfortAccumulator(config.maxIdempotencyKeys),
    onDrop: () => { counters.droppedWindows += 1; },
  });
  const rideRecords = new Map();
  const lastRideIntervalByVehicle = new Map();

  function reject(reason, field) {
    rejections.note(reason, field);
    return refuseResult(reason, field ? { field } : undefined);
  }

  function recordRide(raw) {
    const parsed = parseComfortRide(raw, config);
    if (!parsed.ok) return reject(parsed.reason, parsed.field);
    if (keys.has(parsed.eventId)) {
      counters.duplicateTotal += 1;
      return duplicateResult({ kind: COMFORT_EVENT_KINDS.PASSENGER_RIDE, rideId: parsed.rideId });
    }
    if (rideRecords.has(parsed.rideId)) {
      return reject(METRIC_REASONS.DUPLICATE_RIDE, 'rideId');
    }
    if (!parsed.passengerAboard) {
      keys.remember(parsed.eventId);
      counters.skippedTotal += 1;
      counters.skippedNoPassenger += 1;
      return skippedResult({
        kind: COMFORT_EVENT_KINDS.PASSENGER_RIDE,
        rideId: parsed.rideId,
      });
    }
    const orderKey = parsed.taxiId ?? parsed.rideId;
    const lastInterval = lastRideIntervalByVehicle.get(orderKey);
    if (lastInterval && parsed.startTick < lastInterval.endTick) {
      return reject(METRIC_REASONS.OUT_OF_ORDER, 'startTick');
    }
    const derived = deriveComfortInternal(parsed.samples, parsed.windows, parsed.lateralCapabilityMps2);
    if (!derived.ok) return reject(derived.reason, derived.field);
    keys.remember(parsed.eventId);
    counters.acceptedTotal += 1;
    lastRideIntervalByVehicle.set(orderKey, { startTick: parsed.startTick, endTick: parsed.endTick });
    applyComfortAggregate(cumulative, derived.aggregate);
    const entry = windows.ensureByTick(parsed.endTick);
    applyComfortAggregate(entry.accumulator, derived.aggregate);
    entry.hasData = true;
    const rideRecord = buildComfortRideRecord(parsed, derived.result);
    if (rideRecords.size >= config.maxRides) {
      const oldest = rideRecords.keys().next().value;
      rideRecords.delete(oldest);
      counters.droppedRides += 1;
    }
    rideRecords.set(parsed.rideId, rideRecord);
    return acceptResult({
      kind: COMFORT_EVENT_KINDS.PASSENGER_RIDE,
      rideId: parsed.rideId,
      ride: rideRecord,
    });
  }

  function recordImpact(raw) {
    const parsed = parseComfortImpact(raw);
    if (!parsed.ok) return reject(parsed.reason, parsed.field);
    if (keys.has(parsed.eventId)) {
      counters.duplicateTotal += 1;
      return duplicateResult({ kind: COMFORT_EVENT_KINDS.PASSENGER_IMPACT, incidentId: parsed.incidentId });
    }
    keys.remember(parsed.eventId);
    counters.acceptedTotal += 1;
    applyComfortImpact(cumulative, parsed);
    const entry = windows.ensureByTick(parsed.tick);
    applyComfortImpact(entry.accumulator, parsed);
    entry.hasData = true;
    return acceptResult({
      kind: COMFORT_EVENT_KINDS.PASSENGER_IMPACT,
      incidentId: parsed.incidentId,
      rideId: parsed.rideId,
      tick: parsed.tick,
    });
  }

  function record(raw) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return reject(inspected.reason, inspected.field);
    const kind = inspected.fields.get('kind');
    if (kind === COMFORT_EVENT_KINDS.PASSENGER_RIDE) return recordRide(raw);
    if (kind === COMFORT_EVENT_KINDS.PASSENGER_IMPACT) return recordImpact(raw);
    return reject(METRIC_REASONS.INVALID_EVENT_KIND, 'kind');
  }

  function buildRideList() {
    return deepFreeze(Array.from(rideRecords.values()));
  }

  function getRide(rideId) {
    if (!isBoundedId(rideId)) return null;
    return rideRecords.get(rideId) ?? null;
  }

  function snapshot() {
    counters.snapshotCalls += 1;
    const data = buildComfortSnapshotData(cumulative, false);
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'comfort',
      scope: 'cumulative',
      thresholds: COMFORT_THRESHOLDS,
      scoreModelVersion: METRICS_SCORE_MODEL_VERSION,
      scoreCoefficients: COMFORT_PENALTY_COEFFICIENTS,
      metrics: data.metrics,
      totals: data.totals,
      rides: {
        retained: rideRecords.size,
        maxRides: config.maxRides,
        droppedRides: counters.droppedRides,
      },
      historyScans: 0,
      snapshotCalls: counters.snapshotCalls,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
      windows: {
        windowTicks: config.windowTicks,
        maxWindows: config.maxWindows,
        retained: windows.size,
        droppedWindows: counters.droppedWindows,
      },
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
    });
  }

  function readModel(optionsArg) {
    let includeRides = true;
    if (optionsArg !== undefined) {
      const inspected = inspectPlainRecord(optionsArg);
      if (!inspected.ok) {
        throw makeConfigError('readModel options must be a plain object', METRIC_REASONS.INVALID_OPTIONS, TypeError);
      }
      for (const name of inspected.names) {
        if (name !== 'includeRides') {
          throw makeConfigError(`unknown readModel option "${name}"`, METRIC_REASONS.INVALID_OPTIONS, TypeError);
        }
      }
      if (inspected.fields.has('includeRides')) {
        includeRides = inspected.fields.get('includeRides');
        if (typeof includeRides !== 'boolean') {
          throw makeConfigError('includeRides must be boolean', METRIC_REASONS.INVALID_OPTIONS, TypeError);
        }
      }
    }
    const base = snapshot();
    if (!includeRides) return base;
    return deepFreeze({ ...base, rides: buildRideList() });
  }

  function getWindow(windowIndex) {
    if (!isNonNegativeSafeInteger(windowIndex)) return null;
    counters.windowReads += 1;
    const startTick = windowIndex * config.windowTicks;
    const endTick = startTick + config.windowTicks;
    const entry = windows.getByIndex(windowIndex);
    const hasData = !!(entry && entry.hasData);
    const data = hasData
      ? buildComfortSnapshotData(entry.accumulator, false)
      : buildComfortSnapshotData(createComfortAccumulator(config.maxIdempotencyKeys), true);
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      units: METRICS_UNITS,
      tickHz: METRICS_TICK_HZ,
      fixedDt: METRICS_FIXED_DT,
      kind: 'comfort',
      scope: 'window',
      windowIndex,
      windowTicks: config.windowTicks,
      startTick,
      endTick,
      hasData,
      reason: hasData ? null : METRIC_UNAVAILABLE_REASONS.NO_DATA,
      thresholds: COMFORT_THRESHOLDS,
      scoreModelVersion: METRICS_SCORE_MODEL_VERSION,
      scoreCoefficients: COMFORT_PENALTY_COEFFICIENTS,
      metrics: data.metrics,
      totals: data.totals,
      historyScans: 0,
      cadence: METRICS_CADENCE,
      sideEffects: SIDE_EFFECTS,
    });
  }

  function stats() {
    return deepFreeze({
      version: METRICS_VERSION,
      schemaVersion: METRICS_SCHEMA_VERSION,
      kind: 'comfort',
      config: { ...config },
      windowTicks: config.windowTicks,
      maxWindows: config.maxWindows,
      maxIdempotencyKeys: config.maxIdempotencyKeys,
      maxRides: config.maxRides,
      maxSuppressionWindows: config.maxSuppressionWindows,
      retainedWindows: windows.size,
      retainedKeys: keys.size,
      retainedRides: rideRecords.size,
      metrics: COMFORT_METRIC_IDS.length,
      historyScans: 0,
      snapshotCalls: counters.snapshotCalls,
      windowReads: counters.windowReads,
      counters: copyCounters(counters),
      lastRefusal: rejections.lastRefusal,
      sideEffects: SIDE_EFFECTS,
    });
  }

  return Object.freeze({
    kind: 'comfort',
    get config() { return config; },
    record,
    recordRide,
    recordImpact,
    getRide,
    listRides: buildRideList,
    readModel,
    snapshot,
    getWindow,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Cadence and pure KPI / mission adapters                                    */
/* -------------------------------------------------------------------------- */

/**
 * True when `tick` is due for a consumer read at `cadenceTicks` (default 12
 * ticks = 10 Hz at 120 Hz) relative to `anchorTick`. Pure fixed-tick helper;
 * invalid inputs return false.
 */
export function isMetricReadTick(tick, options) {
  let anchorTick = 0;
  let cadenceTicks = METRICS_CONSUMER_CADENCE_TICKS;
  if (options !== undefined) {
    const inspected = inspectPlainRecord(options);
    if (!inspected.ok) return false;
    for (const name of inspected.names) {
      if (name !== 'anchorTick' && name !== 'cadenceTicks') return false;
    }
    if (inspected.fields.has('anchorTick')) {
      anchorTick = inspected.fields.get('anchorTick');
      if (!isNonNegativeSafeInteger(anchorTick)) return false;
    }
    if (inspected.fields.has('cadenceTicks')) {
      cadenceTicks = inspected.fields.get('cadenceTicks');
      if (!isPositiveSafeInteger(cadenceTicks)) return false;
    }
  }
  if (!isNonNegativeSafeInteger(tick)) return false;
  return tick >= anchorTick && (tick - anchorTick) % cadenceTicks === 0;
}

function resolveSnapshot(source, expectedKind) {
  if (source !== null && typeof source === 'object' && typeof source.snapshot === 'function') {
    const snap = source.snapshot();
    validateSnapshotShape(snap, expectedKind);
    return snap;
  }
  validateSnapshotShape(source, expectedKind);
  return source;
}

function validateSnapshotShape(snapshot, expectedKind) {
  const inspected = inspectPlainRecord(snapshot);
  if (!inspected.ok) {
    throw makeConfigError('metric snapshot must be a plain object', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  if (snapshot.kind !== expectedKind) {
    throw makeConfigError(`expected ${expectedKind} snapshot`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  if (snapshot.historyScans !== 0) {
    throw makeConfigError('metric snapshot must report historyScans 0', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  const metrics = inspectPlainRecord(snapshot.metrics);
  if (!metrics.ok) {
    throw makeConfigError('metric snapshot metrics must be a plain object', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  for (const [key, metric] of metrics.fields) {
    const metricInspect = inspectPlainRecord(metric);
    if (!metricInspect.ok || typeof metric.id !== 'string' || metric.id !== key) {
      throw makeConfigError(`malformed metric "${key}"`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
    }
    if (metric.state !== METRIC_STATES.AVAILABLE && metric.state !== METRIC_STATES.UNAVAILABLE) {
      throw makeConfigError(`malformed metric state "${key}"`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
    }
    if (metric.state === METRIC_STATES.AVAILABLE) {
      if (!isFiniteNumber(metric.value) || !isFiniteNumber(metric.sampleSize) || metric.reason !== null) {
        throw makeConfigError(`malformed available metric "${key}"`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
      }
    } else if (metric.value !== null || typeof metric.reason !== 'string' || !isFiniteNumber(metric.sampleSize)) {
      throw makeConfigError(`malformed unavailable metric "${key}"`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
    }
  }
}

function projectMetric(metric, targetId) {
  if (!metric) {
    throw makeConfigError(`missing metric "${targetId}"`, METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  if (metric.state === METRIC_STATES.AVAILABLE) {
    return metricAvailable(targetId, metric.unit, metric.value, metric.sampleSize);
  }
  return metricUnavailable(targetId, metric.unit, metric.reason, metric.sampleSize);
}

/**
 * Pure service KPI adapter: projects only `completedRides`,
 * `averageRideSeconds` (from `averageTripSeconds`), `totalDistanceM`,
 * `collisions` and `blockages` (from `blockedIntervals`) from a validated
 * service snapshot or meter. Unavailable values stay `UNAVAILABLE` with
 * `value: null` and their closed reason; they are never converted to zero.
 */
export function adaptServiceKpi(source) {
  const snapshot = resolveSnapshot(source, 'service');
  const values = {
    completedRides: projectMetric(snapshot.metrics.completedRides, 'completedRides'),
    averageRideSeconds: projectMetric(snapshot.metrics.averageTripSeconds, 'averageRideSeconds'),
    totalDistanceM: projectMetric(snapshot.metrics.totalDistanceM, 'totalDistanceM'),
    collisions: projectMetric(snapshot.metrics.collisions, 'collisions'),
    blockages: projectMetric(snapshot.metrics.blockedIntervals, 'blockages'),
  };
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    kind: 'service-kpi-adapter',
    meter: 'service',
    values,
    historyScans: 0,
    sideEffects: SIDE_EFFECTS,
  });
}

/**
 * Pure behavior KPI adapter: owns only `violations` from the `ALL` row with
 * `sampleSize` equal to the eligible opportunity denominator. Unavailable
 * values stay `UNAVAILABLE` with `value: null`.
 */
export function adaptBehaviorKpi(source) {
  const snapshot = resolveSnapshot(source, 'behavior');
  const rows = snapshot.rows;
  if (!rows || typeof rows !== 'object' || !rows.ALL) {
    throw makeConfigError('behavior snapshot rows.ALL is required', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  const violationMetric = rows.ALL.violations;
  const eligibleMetric = rows.ALL.eligibleOpportunities;
  if (!violationMetric || !eligibleMetric) {
    throw makeConfigError('behavior snapshot rows.ALL metrics are required', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  let sampleSize = 0;
  if (eligibleMetric.state === METRIC_STATES.AVAILABLE && isFiniteNumber(eligibleMetric.value)) {
    sampleSize = eligibleMetric.value;
  }
  let violations;
  if (violationMetric.state === METRIC_STATES.AVAILABLE) {
    violations = metricAvailable('violations', violationMetric.unit, violationMetric.value, sampleSize);
  } else {
    violations = metricUnavailable('violations', violationMetric.unit, violationMetric.reason, sampleSize);
  }
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    kind: 'behavior-kpi-adapter',
    meter: 'behavior',
    values: { violations },
    historyScans: 0,
    sideEffects: SIDE_EFFECTS,
  });
}

/**
 * Pure comfort KPI adapter: owns only `comfortScore` with `sampleSize` equal
 * to passenger intervals; no exposure stays `UNAVAILABLE`/`NO_EXPOSURE`.
 */
export function adaptComfortKpi(source) {
  const snapshot = resolveSnapshot(source, 'comfort');
  const intervalMetric = snapshot.metrics.intervals;
  const scoreMetric = snapshot.metrics.comfortScore;
  if (!intervalMetric || !scoreMetric) {
    throw makeConfigError('comfort snapshot metrics are required', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  let sampleSize = 0;
  if (intervalMetric.state === METRIC_STATES.AVAILABLE && isFiniteNumber(intervalMetric.value)) {
    sampleSize = intervalMetric.value;
  }
  let comfortScore;
  if (scoreMetric.state === METRIC_STATES.AVAILABLE) {
    comfortScore = metricAvailable('comfortScore', scoreMetric.unit, scoreMetric.value, sampleSize);
  } else {
    comfortScore = metricUnavailable('comfortScore', scoreMetric.unit, scoreMetric.reason, sampleSize);
  }
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    kind: 'comfort-kpi-adapter',
    meter: 'comfort',
    values: { comfortScore },
    historyScans: 0,
    sideEffects: SIDE_EFFECTS,
  });
}

function requireSourceObject(sources) {
  const inspected = inspectPlainRecord(sources);
  if (!inspected.ok) {
    throw makeConfigError('sources must be a plain object', METRIC_REASONS.INVALID_OPTIONS, TypeError);
  }
  for (const name of inspected.names) {
    if (!['service', 'behavior', 'comfort'].includes(name)) {
      throw makeConfigError(`unknown source "${name}"`, METRIC_REASONS.INVALID_OPTIONS, TypeError);
    }
  }
  for (const name of ['service', 'behavior', 'comfort']) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined || inspected.fields.get(name) === null) {
      throw makeConfigError(`missing source "${name}"`, METRIC_REASONS.INVALID_OPTIONS, TypeError);
    }
  }
  return {
    service: inspected.fields.get('service'),
    behavior: inspected.fields.get('behavior'),
    comfort: inspected.fields.get('comfort'),
  };
}

/**
 * Build the three independent KPI adapters. Sources may be meter instances or
 * frozen snapshots; each adapter projects only its own meter values and no
 * accumulator is merged.
 */
export function buildKpiAdapters(sources) {
  const resolved = requireSourceObject(sources);
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    service: adaptServiceKpi(resolved.service),
    behavior: adaptBehaviorKpi(resolved.behavior),
    comfort: adaptComfortKpi(resolved.comfort),
    historyScans: 0,
    sideEffects: SIDE_EFFECTS,
  });
}

function copyMetricMap(snapshot) {
  const out = {};
  for (const id of Object.keys(snapshot.metrics)) {
    const metric = snapshot.metrics[id];
    if (metric.state === METRIC_STATES.AVAILABLE) {
      out[id] = metricAvailable(id, metric.unit, metric.value, metric.sampleSize);
    } else {
      out[id] = metricUnavailable(id, metric.unit, metric.reason, metric.sampleSize);
    }
  }
  return out;
}

/**
 * Pure read-only projection consumed by mission evaluators. Composes the
 * frozen service/behavior/comfort snapshots with the catalog comfort
 * thresholds, the separate KPI projections and structural read-only counters
 * (`profileWrites: 0`, `learningJobs: 0`, `xpWrites: 0`); comfort is never
 * mixed with style and no evaluator receives a write path.
 */
export function buildMissionMetricsAdapter(sources) {
  const resolved = requireSourceObject(sources);
  const serviceSnapshot = resolveSnapshot(resolved.service, 'service');
  const behaviorSnapshot = resolveSnapshot(resolved.behavior, 'behavior');
  const comfortSnapshot = resolveSnapshot(resolved.comfort, 'comfort');
  if (!behaviorSnapshot.rows || !behaviorSnapshot.rows.ALL) {
    throw makeConfigError('behavior snapshot rows.ALL is required', METRIC_REASONS.INVALID_SNAPSHOT, TypeError);
  }
  const behaviorRows = {};
  for (const kind of BEHAVIOR_ROWS) {
    behaviorRows[kind] = copyMetricMap({ metrics: behaviorSnapshot.rows[kind] });
  }
  const kpi = {
    service: adaptServiceKpi(serviceSnapshot),
    behavior: adaptBehaviorKpi(behaviorSnapshot),
    comfort: adaptComfortKpi(comfortSnapshot),
  };
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    kind: 'mission-metrics-adapter',
    thresholds: COMFORT_THRESHOLDS,
    thresholdSource: COMFORT_THRESHOLD_SOURCE,
    comfortSeparateFromStyle: true,
    styleScoreUsed: false,
    service: {
      metrics: copyMetricMap(serviceSnapshot),
      totals: serviceSnapshot.totals,
      kpi: kpi.service.values,
    },
    behavior: {
      metrics: copyMetricMap(behaviorSnapshot),
      rows: behaviorRows,
      totals: behaviorSnapshot.totals,
      kpi: kpi.behavior.values,
    },
    comfort: {
      metrics: copyMetricMap(comfortSnapshot),
      totals: comfortSnapshot.totals,
      thresholds: COMFORT_THRESHOLDS,
      scoreModelVersion: METRICS_SCORE_MODEL_VERSION,
      scoreCoefficients: COMFORT_PENALTY_COEFFICIENTS,
      kpi: kpi.comfort.values,
    },
    kpi,
    readOnly: true,
    profileWrites: 0,
    learningJobs: 0,
    xpWrites: 0,
    historyScans: 0,
    cadence: METRICS_CADENCE,
    sideEffects: SIDE_EFFECTS,
  });
}

/**
 * Combined frozen metrics read model. Resolves each source once (meter or
 * snapshot) and exposes the three independent snapshots, the KPI adapters and
 * the mission adapter with structural `historyScans: 0` and zero side-effect
 * counters for XP, profiles and learning jobs.
 */
export function buildMetricsReadModel(sources) {
  const resolved = requireSourceObject(sources);
  const serviceSnapshot = resolveSnapshot(resolved.service, 'service');
  const behaviorSnapshot = resolveSnapshot(resolved.behavior, 'behavior');
  const comfortSnapshot = resolveSnapshot(resolved.comfort, 'comfort');
  return deepFreeze({
    version: METRICS_VERSION,
    schemaVersion: METRICS_SCHEMA_VERSION,
    units: METRICS_UNITS,
    tickHz: METRICS_TICK_HZ,
    fixedDt: METRICS_FIXED_DT,
    service: serviceSnapshot,
    behavior: behaviorSnapshot,
    comfort: comfortSnapshot,
    kpi: buildKpiAdapters({
      service: serviceSnapshot,
      behavior: behaviorSnapshot,
      comfort: comfortSnapshot,
    }),
    mission: buildMissionMetricsAdapter({
      service: serviceSnapshot,
      behavior: behaviorSnapshot,
      comfort: comfortSnapshot,
    }),
    historyScans: 0,
    cadence: METRICS_CADENCE,
    sideEffects: SIDE_EFFECTS,
  });
}
