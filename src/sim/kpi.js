/**
 * Deterministic incremental KPI buckets, history selectors and monthly projections (PBI 325).
 *
 * Invariants: pure CPU ES module; no renderer, DOM, wall clock, timers, network,
 * `Math.random`, XP or profile-store writes. Day and month `FleetKpiBucket`
 * read models are updated incrementally in the same settlement/review path from
 * explicit integer ticks on the simulated economy calendar (1,200 s / 144,000
 * tick day, 30-day / 4,320,000-tick month, fixed 120 Hz). Every event is keyed
 * idempotently (`ride-settled:<rideId>`, `ride-review:<rideId>`,
 * `adjustment:<id>`, `cost:<id>`, `exposure:<id>`); duplicate delivery changes
 * nothing and never double-aggregates. Events are bucketed by their terminal or
 * adjustment tick; review reissue deltas update the original terminal bucket
 * and keep `reviewCount` while applying only the rating/histogram delta.
 *
 * Read models separate missing data from real zero: an absent day/month is
 * `NO_DATA` with null values, while an existing bucket (for example a month
 * with fixed costs and zero rides) is a real zero/negative result. Mean rating
 * is always `ratingSum / reviewCount` computed once from exact integer sums;
 * multi-period aggregation sums `ratingSum`/`reviewCount` and the six 0-5
 * histogram buckets, never averaging averages. Zero reviews in a period with
 * events are `UNAVAILABLE` / `NO_REVIEWS`, never 0 or a perfect score. Exposure
 * is counted from certified authoritative intervals; uncertified/truncated
 * exposure is marked `NOT_CERTIFIED` rather than fabricated. Profile activation
 * markers and control-mode intervals are retained for inspection without
 * rewriting prior buckets.
 *
 * Projection: `realizedRevenue / observedTicks * monthTicks` (HALF_UP integer
 * minor units) only when the current month has at least 10 terminal rides and
 * 300 simulated seconds / 36,000 certified exposure ticks; otherwise
 * `INSUFFICIENT_DATA` with closed reasons `FEW_RIDES`, `SHORT_EXPOSURE` or
 * `NO_MONTH` and the missing minimum reported. Projection is displayed in a
 * separate field and never replaces realized revenue. A partial current month
 * is marked `PARTIAL` with `comparableAsFullMonth: false`.
 *
 * Capacity: 512 day buckets and 24 month buckets (configurable below the hard
 * caps), bounded idempotency keys, bounded per-bucket markers/control intervals
 * and explicit bucket deletion. FIFO eviction/deletion keeps cumulative totals
 * and refuses late updates to non-retained periods with closed result reasons.
 * Reads are bounded and structural `historyScans: 0` is reported everywhere;
 * cumulative totals are maintained incrementally without replaying any ledger,
 * review store or history.
 *
 * Contract: `createKpiStore({ clockConfig?, epochStartTick?, epochIndex?,
 * tick?, maxDays?, maxMonths?, maxIdempotencyKeys?, maxMarkersPerBucket?,
 * maxControlIntervalsPerBucket?, overflowPolicy? })` returns
 * `applySettlement`, `ingestSettlementResult`, `applyAdjustment`,
 * `ingestAdjustmentResult`, `applyCost`, `applyReview`, `ingestReviewResult`,
 * `applyProfileActivation`, `applyControlInterval`, `recordExposure`,
 * `recordExposureStep`, `setTick`, `advanceTo`, `reconfigure`, `getDay`,
 * `readDay`, `getMonth`, `readMonth`, `getBucket`, `dayHistory`,
 * `monthHistory`, `totals`, `windowTotals`, `projection`, `readModel`,
 * `deleteBucket`, `snapshot`, `restore`, `reset`, `stats`, `tick`, `dispose`.
 * Pure exports: `aggregateBuckets`, closed vocabularies, limits and constants.
 */
import { TICK_HZ } from './events.js';
import {
  DEFAULT_ECONOMY_CLOCK_CONFIG,
  ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS,
  ECONOMY_PROJECTION_MIN_EXPOSURE_TICKS,
  createEconomyClockConfig,
  economyDateAtTick,
  economyDayPeriodAtTick,
  economyMonthPeriodAtTick,
} from './economy-clock.js';
import {
  ECONOMY_CURRENCY,
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
} from './economy-tariff.js';
import { RIDE_STATES } from './ride-fsm.js';
import { CONTROL_MODES } from './metrics.js';

export const KPI_VERSION = '325-kpi-v1';
export const KPI_SCHEMA_VERSION = 1;
export const KPI_UNITS = 'SI';
export const KPI_TICK_HZ = TICK_HZ;
export const KPI_CURRENCY = ECONOMY_CURRENCY;
export const KPI_CURRENCY_MINOR_UNITS_PER_MAJOR = ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR;

export const KPI_PERIOD_KINDS = Object.freeze({ DAY: 'DAY', MONTH: 'MONTH' });
export const KPI_BUCKET_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  NO_DATA: 'NO_DATA',
});
export const KPI_RATING_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
});
export const KPI_RATING_UNAVAILABLE_REASONS = Object.freeze({
  NO_REVIEWS: 'NO_REVIEWS',
  NO_DATA: 'NO_DATA',
});
export const KPI_COMPLETENESS = Object.freeze({
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
});
export const KPI_EXPOSURE_STATES = Object.freeze({
  CERTIFIED: 'CERTIFIED',
  NOT_CERTIFIED: 'NOT_CERTIFIED',
  NO_EXPOSURE: 'NO_EXPOSURE',
  NO_DATA: 'NO_DATA',
});
export const KPI_EXPOSURE_REASONS = Object.freeze({
  NOT_CERTIFIED: 'NOT_CERTIFIED',
  NO_EXPOSURE: 'NO_EXPOSURE',
  NO_DATA: 'NO_DATA',
});
export const KPI_EXPOSURE_SOURCES = Object.freeze({
  AUTHORITATIVE_STEP: 'AUTHORITATIVE_STEP',
  CERTIFIED_RIDE: 'CERTIFIED_RIDE',
});
export const KPI_COST_KINDS = Object.freeze({
  FIXED: 'FIXED',
  VARIABLE: 'VARIABLE',
  ADJUSTMENT: 'ADJUSTMENT',
});
export const KPI_OVERFLOW_POLICIES = Object.freeze({
  EVICT: 'EVICT',
  REFUSE: 'REFUSE',
});
export const KPI_OUTCOME_STATUSES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DUPLICATE: 'DUPLICATE',
  SKIPPED: 'SKIPPED',
  REJECTED: 'REJECTED',
});
export const KPI_RESULT_REASONS = Object.freeze({
  DUPLICATE: 'DUPLICATE',
  CIVILIAN_REJECTED: 'CIVILIAN_REJECTED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  NO_PASSENGER: 'NO_PASSENGER',
  QUOTE_MISSING: 'QUOTE_MISSING',
  SETTLEMENT_NOT_FOUND: 'SETTLEMENT_NOT_FOUND',
  ADJUSTMENT_EXCEEDS_COLLECTED: 'ADJUSTMENT_EXCEEDS_COLLECTED',
  ACKNOWLEDGEMENT_REQUIRED: 'ACKNOWLEDGEMENT_REQUIRED',
  REVIEW_NOT_FOUND: 'REVIEW_NOT_FOUND',
  REVISION_LIMIT: 'REVISION_LIMIT',
  STALE_REVIEW_REVISION: 'STALE_REVIEW_REVISION',
  REVIEW_CONFLICT: 'REVIEW_CONFLICT',
  REVIEW_STATE_MISSING: 'REVIEW_STATE_MISSING',
  AUTOMATIC_REFUND_EMBEDDED: 'AUTOMATIC_REFUND_EMBEDDED',
  DAY_HISTORY_LIMIT: 'DAY_HISTORY_LIMIT',
  MONTH_HISTORY_LIMIT: 'MONTH_HISTORY_LIMIT',
  PERIOD_EVICTED: 'PERIOD_EVICTED',
  PERIOD_DELETED: 'PERIOD_DELETED',
  PERIOD_NOT_RETAINED: 'PERIOD_NOT_RETAINED',
  SOURCE_REJECTED: 'SOURCE_REJECTED',
  SOURCE_SKIPPED: 'SOURCE_SKIPPED',
});
export const KPI_PROJECTION_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  INSUFFICIENT_DATA: 'INSUFFICIENT_DATA',
});
export const KPI_PROJECTION_REASONS = Object.freeze({
  FEW_RIDES: 'FEW_RIDES',
  SHORT_EXPOSURE: 'SHORT_EXPOSURE',
  NO_MONTH: 'NO_MONTH',
});
export const KPI_PROJECTION_MIN_TERMINAL_RIDES = 10;
export const KPI_PROJECTION_MIN_EXPOSURE_SECONDS = ECONOMY_PROJECTION_MIN_EXPOSURE_SECONDS;
export const KPI_PROJECTION_MIN_EXPOSURE_TICKS = ECONOMY_PROJECTION_MIN_EXPOSURE_TICKS;
export const KPI_PROJECTION_ROUNDING_MODE = 'HALF_UP';
export const KPI_DELETE_REASONS = Object.freeze({
  MANUAL: 'MANUAL',
  RETENTION: 'RETENTION',
});
export const KPI_SIDE_EFFECTS = Object.freeze({
  xpWrites: 0,
  xpDebits: 0,
  profileWrites: 0,
  learningJobs: 0,
  demandWrites: 0,
  ratingToDemandFeedback: false,
});

export const KPI_LIMITS = Object.freeze({
  defaultMaxDays: 512,
  hardMaxDays: 512,
  defaultMaxMonths: 24,
  hardMaxMonths: 24,
  defaultMaxIdempotencyKeys: 8192,
  hardMaxIdempotencyKeys: 8192,
  defaultMaxMarkersPerBucket: 64,
  hardMaxMarkersPerBucket: 256,
  defaultMaxControlIntervalsPerBucket: 64,
  hardMaxControlIntervalsPerBucket: 256,
  defaultMonthHistoryWindow: 12,
  defaultDayHistoryWindow: 30,
  maxMonthHistoryWindow: 24,
  maxDayHistoryWindow: 512,
  maxTrackedDeletedPeriods: 1024,
  maxIdCodeUnits: 512,
  maxMarkerIdCodeUnits: 2048,
  maxReasonCodeUnits: 128,
  maxCauseCodeUnits: 128,
  maxDistanceM: 1_000_000,
  maxDurationSeconds: 1_000_000,
  maxBlockedSeconds: 1_000_000_000,
  maxMinorUnits: 1_000_000_000_000_000,
});

export const KPI_DEFAULTS = Object.freeze({
  currency: KPI_CURRENCY,
  maxDays: KPI_LIMITS.defaultMaxDays,
  maxMonths: KPI_LIMITS.defaultMaxMonths,
  maxIdempotencyKeys: KPI_LIMITS.defaultMaxIdempotencyKeys,
  maxMarkersPerBucket: KPI_LIMITS.defaultMaxMarkersPerBucket,
  maxControlIntervalsPerBucket: KPI_LIMITS.defaultMaxControlIntervalsPerBucket,
  overflowPolicy: KPI_OVERFLOW_POLICIES.EVICT,
  tick: 0,
  epochStartTick: 0,
  epochIndex: 0,
});

export const KPI_ERROR_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_INPUT: 'INVALID_INPUT',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  INVALID_STATE: 'INVALID_STATE',
  INVALID_REASON: 'INVALID_REASON',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  AMOUNT_OVERFLOW: 'AMOUNT_OVERFLOW',
  INVALID_CURRENCY: 'INVALID_CURRENCY',
  INVALID_CLOCK_CONFIG: 'INVALID_CLOCK_CONFIG',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_OVERFLOW_POLICY: 'INVALID_OVERFLOW_POLICY',
  INVALID_BUCKET_KIND: 'INVALID_BUCKET_KIND',
  INVALID_PERIOD: 'INVALID_PERIOD',
  INVALID_HISTORY_WINDOW: 'INVALID_HISTORY_WINDOW',
  BUCKET_NOT_FOUND: 'BUCKET_NOT_FOUND',
  INVALID_DELETE_REASON: 'INVALID_DELETE_REASON',
  ADJUSTMENT_ID_CONFLICT: 'ADJUSTMENT_ID_CONFLICT',
  COST_ID_CONFLICT: 'COST_ID_CONFLICT',
  EXPOSURE_ID_CONFLICT: 'EXPOSURE_ID_CONFLICT',
  EXPOSURE_OVERLAP: 'EXPOSURE_OVERLAP',
  INVALID_EXPOSURE: 'INVALID_EXPOSURE',
  EXPOSURE_INTERVAL_TOO_LARGE: 'EXPOSURE_INTERVAL_TOO_LARGE',
  INVALID_REVIEW: 'INVALID_REVIEW',
  INVALID_REVIEW_DELTA: 'INVALID_REVIEW_DELTA',
  INVALID_SETTLEMENT: 'INVALID_SETTLEMENT',
  INVALID_ADJUSTMENT: 'INVALID_ADJUSTMENT',
  INVALID_COST: 'INVALID_COST',
  INVALID_PROFILE_MARKER: 'INVALID_PROFILE_MARKER',
  MARKER_ID_CONFLICT: 'MARKER_ID_CONFLICT',
  INVALID_CONTROL_INTERVAL: 'INVALID_CONTROL_INTERVAL',
  INVALID_SETTLEMENT_RESULT: 'INVALID_SETTLEMENT_RESULT',
  INVALID_ADJUSTMENT_RESULT: 'INVALID_ADJUSTMENT_RESULT',
  INVALID_REVIEW_RESULT: 'INVALID_REVIEW_RESULT',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  CONFIG_UNCHANGED: 'CONFIG_UNCHANGED',
  DISPOSED: 'DISPOSED',
});

export class KpiError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'KpiError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = KPI_ERROR_REASONS;
const ERROR_REASON_SET = new Set(Object.values(KPI_ERROR_REASONS));
const RESULT_REASON_SET = new Set(Object.values(KPI_RESULT_REASONS));
const LIMITS = KPI_LIMITS;
const MAX_MINOR = LIMITS.maxMinorUnits;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMPTY = Object.freeze([]);

const MONEY_FIELDS = Object.freeze([
  'revenueMinorUnits',
  'costMinorUnits',
  'fixedCostMinorUnits',
  'variableCostMinorUnits',
  'costAdjustmentMinorUnits',
]);
const NON_NEGATIVE_INT_FIELDS = Object.freeze([
  'completedRides',
  'failedRides',
  'cancelledRides',
  'reviewCount',
  'ratingSum',
  'exposureTicks',
  'exposureUncertifiedTicks',
  'exposureUncertifiedCount',
  'plannedDistanceMm',
  'referenceDurationMs',
  'routeKnownRides',
  'collisionCount',
  'collisionEvidenceReviews',
  'blockedEvidenceReviews',
  'eventCount',
]);
const ACCUMULATOR_FIELDS = Object.freeze([
  ...MONEY_FIELDS,
  ...NON_NEGATIVE_INT_FIELDS,
  'blockedSeconds',
]);

const COUNTER_KEYS = Object.freeze([
  'settlementsAccepted',
  'settlementDuplicates',
  'settlementsSkipped',
  'settlementsRejected',
  'adjustmentsAccepted',
  'adjustmentDuplicates',
  'adjustmentsSkipped',
  'adjustmentsRejected',
  'costsAccepted',
  'costDuplicates',
  'costsRejected',
  'reviewsAccepted',
  'reviewReissuesApplied',
  'reviewDuplicates',
  'reviewsSkipped',
  'reviewsRejected',
  'exposuresAccepted',
  'duplicateExposures',
  'exposuresRejected',
  'uncertifiedExposures',
  'profileMarkersAccepted',
  'profileMarkerDuplicates',
  'profileMarkersRejected',
  'controlIntervalsAccepted',
  'controlIntervalDuplicates',
  'controlIntervalsRejected',
  'dayBucketsCreated',
  'monthBucketsCreated',
  'dayBucketsEvicted',
  'monthBucketsEvicted',
  'dayCapacityRefusals',
  'monthCapacityRefusals',
  'bucketsDeleted',
  'daysDeleted',
  'monthsDeleted',
  'markersEvicted',
  'controlIntervalsEvicted',
  'idempotencyKeysEvicted',
  'dayUpdatesSkippedRetention',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);

const RIDE_TERMINAL_STATES = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.FAILED,
  RIDE_STATES.CANCELLED,
]);
const CONTROL_MODE_SET = new Set(Object.values(CONTROL_MODES));
const EXPOSURE_SOURCE_SET = new Set(Object.values(KPI_EXPOSURE_SOURCES));
const COST_KIND_SET = new Set(Object.values(KPI_COST_KINDS));
const OVERFLOW_POLICY_SET = new Set(Object.values(KPI_OVERFLOW_POLICIES));

const MARKER_KEYS = Object.freeze([
  'markerId',
  'profileId',
  'versionId',
  'checksum',
  'activatedTick',
  'recordedTick',
  'source',
]);
const MARKER_KEY_SET = new Set(MARKER_KEYS);
const CONTROL_INTERVAL_KEYS = Object.freeze(['mode', 'startTick', 'endTick', 'recordedTick']);
const CONTROL_INTERVAL_KEY_SET = new Set(CONTROL_INTERVAL_KEYS);
const MARKER_SOURCE_SET = new Set(['PROFILE_ACTIVATION', 'REVIEW']);

const BUCKET_SNAPSHOT_KEYS = Object.freeze([
  'periodId',
  'kind',
  'configId',
  'economyClockVersion',
  'epochIndex',
  'periodIndex',
  'startTick',
  'endTick',
  'durationTicks',
  'dayTicks',
  'monthTicks',
  'daysPerMonth',
  'dayIndex',
  'monthIndex',
  'day',
  'month',
  'dayOfMonth',
  'dayNumber',
  'monthNumber',
  'currency',
  'currencyMinorUnitsPerMajor',
  'revenueMinorUnits',
  'completedRides',
  'failedRides',
  'cancelledRides',
  'reviewCount',
  'ratingSum',
  'ratingHistogram',
  'exposureTicks',
  'exposureUncertifiedTicks',
  'exposureUncertifiedCount',
  'costMinorUnits',
  'fixedCostMinorUnits',
  'variableCostMinorUnits',
  'costAdjustmentMinorUnits',
  'plannedDistanceMm',
  'referenceDurationMs',
  'routeKnownRides',
  'collisionCount',
  'collisionEvidenceReviews',
  'blockedSeconds',
  'blockedEvidenceReviews',
  'profileActivationMarkers',
  'controlIntervals',
  'eventCount',
]);
const BUCKET_SNAPSHOT_KEY_SET = new Set(BUCKET_SNAPSHOT_KEYS);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  if (!ERROR_REASON_SET.has(reason)) {
    throw new Error(`unknown KpiError reason ${reason}`);
  }
  throw new KpiError(message, reason, details);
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

function inspectPlainRecord(value, path, shapeReason = ERROR_REASON.INVALID_INPUT) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (!isPlainObject(value)) {
    fail(ERROR_REASON.NON_PLAIN_OBJECT, `${path}: expected a plain object`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (symbols.length > 0) fail(ERROR_REASON.SYMBOL_FIELD, `${path}: symbol keys are not allowed`);
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  for (const key of names) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail(shapeReason, `${path}.${key}: cannot inspect property`);
    }
    if (!descriptor) fail(shapeReason, `${path}.${key}: missing property descriptor`);
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
      fail(ERROR_REASON.ACCESSOR_FIELD, `${path}.${key}: accessor fields are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(ERROR_REASON.NON_ENUMERABLE_FIELD, `${path}.${key}: non-enumerable fields are not allowed`);
    }
  }
}

function checkAllowedKeys(record, allowedSet, path, reason = ERROR_REASON.UNKNOWN_FIELD) {
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) fail(reason, `${path}.${key}: unknown field`);
  }
}

function requireFields(record, keys, path, reason = ERROR_REASON.MISSING_FIELD) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      fail(reason, `${path}.${key}: is required`);
    }
  }
}

function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
}

function readNonNegativeSafeInteger(value, path, reason = ERROR_REASON.INVALID_TICK) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative safe integer`);
  }
  return value;
}

function readPositiveSafeInteger(value, path, reason = ERROR_REASON.INVALID_TICK) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(reason, `${path}: expected a positive safe integer`);
  }
  return value;
}

function readSignedSafeInteger(value, path, reason = ERROR_REASON.INVALID_AMOUNT, max = MAX_MINOR) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > max) {
    fail(reason, `${path}: expected a signed safe integer within ±${max}`);
  }
  return value;
}

function readFiniteNonNegative(value, path, reason = ERROR_REASON.INVALID_INPUT, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    fail(reason, `${path}: expected a finite non-negative number`);
  }
  return value;
}

function readBoolean(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (typeof value !== 'boolean') fail(reason, `${path}: expected a boolean`);
  return value;
}

function isBoundedString(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function readBoundedString(value, path, maxLength = LIMITS.maxIdCodeUnits, reason = ERROR_REASON.INVALID_ID) {
  if (!isBoundedString(value, maxLength)) {
    fail(reason, `${path}: expected a bounded non-empty string`);
  }
  return value;
}

function readOptionalBoundedString(value, path, maxLength = LIMITS.maxIdCodeUnits, reason = ERROR_REASON.INVALID_ID) {
  if (value === undefined || value === null) return null;
  return readBoundedString(value, path, maxLength, reason);
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  Object.freeze(value);
  return value;
}

function freezeArray(items) {
  return Object.freeze(items.slice());
}

function plainEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!plainEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const aKeys = Object.keys(left);
    const bKeys = Object.keys(right);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      if (!plainEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function snapshotValidation(run, path) {
  try {
    return run();
  } catch (error) {
    if (error instanceof KpiError) {
      if (error.reason === ERROR_REASON.INVALID_SNAPSHOT
        || error.reason === ERROR_REASON.SNAPSHOT_VERSION) {
        throw error;
      }
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: ${error.message}`);
    }
    throw error;
  }
}

function periodIdForDescriptor(period) {
  const prefix = period.kind === KPI_PERIOD_KINDS.DAY ? 'day' : 'month';
  const marker = period.kind === KPI_PERIOD_KINDS.DAY ? 'd' : 'm';
  return `${prefix}:${period.configId}:e${period.epochIndex}:${marker}${period.periodIndex}`;
}

function seriesKeyFor(configId, epochIndex) {
  return `${configId}:e${epochIndex}`;
}

/* -------------------------------------------------------------------------- */
/* Incremental numeric accumulator helpers                                    */
/* -------------------------------------------------------------------------- */

function createAccumulator() {
  return {
    revenueMinorUnits: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    reviewCount: 0,
    ratingSum: 0,
    ratingHistogram: [0, 0, 0, 0, 0, 0],
    exposureTicks: 0,
    exposureUncertifiedTicks: 0,
    exposureUncertifiedCount: 0,
    costMinorUnits: 0,
    fixedCostMinorUnits: 0,
    variableCostMinorUnits: 0,
    costAdjustmentMinorUnits: 0,
    plannedDistanceMm: 0,
    referenceDurationMs: 0,
    routeKnownRides: 0,
    collisionCount: 0,
    collisionEvidenceReviews: 0,
    blockedSeconds: 0,
    blockedEvidenceReviews: 0,
    eventCount: 0,
  };
}

function cloneAccumulator(source) {
  return {
    revenueMinorUnits: source.revenueMinorUnits,
    completedRides: source.completedRides,
    failedRides: source.failedRides,
    cancelledRides: source.cancelledRides,
    reviewCount: source.reviewCount,
    ratingSum: source.ratingSum,
    ratingHistogram: source.ratingHistogram.slice(),
    exposureTicks: source.exposureTicks,
    exposureUncertifiedTicks: source.exposureUncertifiedTicks,
    exposureUncertifiedCount: source.exposureUncertifiedCount,
    costMinorUnits: source.costMinorUnits,
    fixedCostMinorUnits: source.fixedCostMinorUnits,
    variableCostMinorUnits: source.variableCostMinorUnits,
    costAdjustmentMinorUnits: source.costAdjustmentMinorUnits,
    plannedDistanceMm: source.plannedDistanceMm,
    referenceDurationMs: source.referenceDurationMs,
    routeKnownRides: source.routeKnownRides,
    collisionCount: source.collisionCount,
    collisionEvidenceReviews: source.collisionEvidenceReviews,
    blockedSeconds: source.blockedSeconds,
    blockedEvidenceReviews: source.blockedEvidenceReviews,
    eventCount: source.eventCount,
  };
}

function assertRatingInvariant(acc, path) {
  const { reviewCount, ratingSum, ratingHistogram } = acc;
  if (!Number.isSafeInteger(reviewCount) || reviewCount < 0) {
    fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.reviewCount: invalid`);
  }
  if (!Number.isSafeInteger(ratingSum) || ratingSum < 0) {
    fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingSum: invalid`);
  }
  let histogramCount = 0;
  let histogramSum = 0;
  for (let rating = 0; rating <= 5; rating += 1) {
    const value = ratingHistogram[rating];
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingHistogram[${rating}]: invalid`);
    }
    histogramCount += value;
    histogramSum += rating * value;
  }
  if (histogramCount !== reviewCount) {
    fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}: histogram sum must equal reviewCount`);
  }
  if (histogramSum !== ratingSum) {
    fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}: ratingSum must match histogram`);
  }
}

function applyAggregateDelta(target, delta, path = 'aggregate') {
  for (const key of Object.keys(delta)) {
    if (key === 'ratingHistogramDelta') continue;
    if (!ACCUMULATOR_FIELDS.includes(key)) {
      fail(ERROR_REASON.INVALID_INPUT, `${path}.${key}: unknown aggregate field`);
    }
  }
  for (const field of ACCUMULATOR_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(delta, field)) continue;
    const amount = delta[field];
    if (field === 'blockedSeconds') {
      if (typeof amount !== 'number' || !Number.isFinite(amount)) {
        fail(ERROR_REASON.INVALID_INPUT, `${path}.${field}: expected a finite number`);
      }
      const next = target[field] + amount;
      if (!Number.isFinite(next) || next < 0 || next > LIMITS.maxBlockedSeconds * 16) {
        fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}.${field}: out of bounds`);
      }
      target[field] = next;
      continue;
    }
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
      fail(ERROR_REASON.INVALID_AMOUNT, `${path}.${field}: expected an integer delta`);
    }
    const next = target[field] + amount;
    if (!Number.isSafeInteger(next)) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}.${field}: exceeds safe integer bounds`);
    }
    if (MONEY_FIELDS.includes(field)) {
      if (Math.abs(next) > MAX_MINOR) {
        fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}.${field}: exceeds minor-unit bounds`);
      }
    } else if (next < 0) {
      fail(ERROR_REASON.INVALID_AMOUNT, `${path}.${field}: must not be negative`);
    }
    target[field] = next;
  }
  if (Object.prototype.hasOwnProperty.call(delta, 'ratingHistogramDelta')) {
    const histogramDelta = delta.ratingHistogramDelta;
    if (!Array.isArray(histogramDelta) || histogramDelta.length !== 6) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingHistogramDelta: expected six buckets`);
    }
    for (let rating = 0; rating <= 5; rating += 1) {
      const amount = histogramDelta[rating];
      if (!Number.isSafeInteger(amount)) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingHistogramDelta[${rating}]: expected integer`);
      }
      const next = target.ratingHistogram[rating] + amount;
      if (!Number.isSafeInteger(next) || next < 0) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingHistogram[${rating}]: underflow`);
      }
      target.ratingHistogram[rating] = next;
    }
    assertRatingInvariant(target, path);
  }
  if (delta.reviewCount !== undefined || delta.ratingSum !== undefined) {
    assertRatingInvariant(target, path);
  }
}

/* -------------------------------------------------------------------------- */
/* Read model builders (pure)                                                 */
/* -------------------------------------------------------------------------- */

function buildRatingFields(reviewCount, ratingSum, histogram, unavailableReason) {
  if (reviewCount > 0) {
    const meanRating = ratingSum / reviewCount;
    return {
      reviewCount,
      ratingSum,
      ratingHistogram: histogram.slice(),
      meanRating,
      meanRatingMetric: {
        id: 'meanRating',
        unit: 'rating',
        state: KPI_RATING_STATES.AVAILABLE,
        value: meanRating,
        sampleSize: reviewCount,
        reason: null,
      },
      ratingState: KPI_RATING_STATES.AVAILABLE,
      ratingUnavailableReason: null,
    };
  }
  return {
    reviewCount,
    ratingSum,
    ratingHistogram: histogram.slice(),
    meanRating: null,
    meanRatingMetric: {
      id: 'meanRating',
      unit: 'rating',
      state: KPI_RATING_STATES.UNAVAILABLE,
      value: null,
      sampleSize: 0,
      reason: unavailableReason,
    },
    ratingState: KPI_RATING_STATES.UNAVAILABLE,
    ratingUnavailableReason: unavailableReason,
  };
}

function buildExposureFields(exposureTicks, uncertifiedTicks, uncertifiedCount) {
  let state;
  let reason;
  if (uncertifiedCount > 0) {
    state = KPI_EXPOSURE_STATES.NOT_CERTIFIED;
    reason = KPI_EXPOSURE_REASONS.NOT_CERTIFIED;
  } else if (exposureTicks > 0) {
    state = KPI_EXPOSURE_STATES.CERTIFIED;
    reason = null;
  } else {
    state = KPI_EXPOSURE_STATES.NO_EXPOSURE;
    reason = KPI_EXPOSURE_REASONS.NO_EXPOSURE;
  }
  return {
    exposureTicks,
    exposureSeconds: exposureTicks / TICK_HZ,
    exposureUncertifiedTicks: uncertifiedTicks,
    exposureUncertifiedSeconds: uncertifiedTicks / TICK_HZ,
    exposureUncertifiedCount: uncertifiedCount,
    exposureState: state,
    exposureReason: reason,
  };
}

function buildServiceFields(source) {
  const terminalRides = source.completedRides + source.failedRides + source.cancelledRides;
  return {
    completedRides: source.completedRides,
    failedRides: source.failedRides,
    cancelledRides: source.cancelledRides,
    terminalRides,
    plannedDistanceMm: source.plannedDistanceMm,
    plannedDistanceM: source.plannedDistanceMm / 1000,
    referenceDurationMs: source.referenceDurationMs,
    referenceDurationSeconds: source.referenceDurationMs / 1000,
    routeKnownRides: source.routeKnownRides,
    collisions: source.collisionCount,
    collisionsState: source.collisionEvidenceReviews > 0
      ? KPI_RATING_STATES.AVAILABLE
      : KPI_RATING_STATES.UNAVAILABLE,
    collisionsReason: source.collisionEvidenceReviews > 0 ? null : 'NO_INCIDENT_EVIDENCE',
    collisionEvidenceReviews: source.collisionEvidenceReviews,
    blockedSeconds: source.blockedSeconds,
    blockedState: source.blockedEvidenceReviews > 0
      ? KPI_RATING_STATES.AVAILABLE
      : KPI_RATING_STATES.UNAVAILABLE,
    blockedReason: source.blockedEvidenceReviews > 0 ? null : 'NO_INCIDENT_EVIDENCE',
    blockedEvidenceReviews: source.blockedEvidenceReviews,
  };
}

function buildCostFields(source) {
  const profitMinorUnits = source.revenueMinorUnits - source.costMinorUnits;
  return {
    costMinorUnits: source.costMinorUnits,
    fixedCostMinorUnits: source.fixedCostMinorUnits,
    variableCostMinorUnits: source.variableCostMinorUnits,
    costAdjustmentMinorUnits: source.costAdjustmentMinorUnits,
    profitMinorUnits,
    profitIsNegative: profitMinorUnits < 0,
  };
}

function buildAvailableTotalsReadModel(acc, kind, extra = {}) {
  return {
    version: KPI_VERSION,
    schemaVersion: KPI_SCHEMA_VERSION,
    units: KPI_UNITS,
    tickHz: KPI_TICK_HZ,
    currency: KPI_CURRENCY,
    currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
    kind,
    state: KPI_BUCKET_STATES.AVAILABLE,
    reason: null,
    eventCount: acc.eventCount,
    revenueMinorUnits: acc.revenueMinorUnits,
    completedRides: acc.completedRides,
    failedRides: acc.failedRides,
    cancelledRides: acc.cancelledRides,
    terminalRides: acc.completedRides + acc.failedRides + acc.cancelledRides,
    ...buildRatingFields(
      acc.reviewCount,
      acc.ratingSum,
      acc.ratingHistogram,
      KPI_RATING_UNAVAILABLE_REASONS.NO_REVIEWS,
    ),
    ...buildExposureFields(
      acc.exposureTicks,
      acc.exposureUncertifiedTicks,
      acc.exposureUncertifiedCount,
    ),
    ...buildCostFields(acc),
    service: buildServiceFields(acc),
    historyScans: 0,
    ...extra,
  };
}

function buildNoDataTotalsReadModel(kind, extra = {}) {
  return {
    version: KPI_VERSION,
    schemaVersion: KPI_SCHEMA_VERSION,
    units: KPI_UNITS,
    tickHz: KPI_TICK_HZ,
    currency: KPI_CURRENCY,
    currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
    kind,
    state: KPI_BUCKET_STATES.NO_DATA,
    reason: KPI_BUCKET_STATES.NO_DATA,
    eventCount: 0,
    revenueMinorUnits: null,
    completedRides: null,
    failedRides: null,
    cancelledRides: null,
    terminalRides: null,
    reviewCount: null,
    ratingSum: null,
    ratingHistogram: null,
    meanRating: null,
    meanRatingMetric: {
      id: 'meanRating',
      unit: 'rating',
      state: KPI_RATING_STATES.UNAVAILABLE,
      value: null,
      sampleSize: 0,
      reason: KPI_RATING_UNAVAILABLE_REASONS.NO_DATA,
    },
    ratingState: KPI_RATING_STATES.UNAVAILABLE,
    ratingUnavailableReason: KPI_RATING_UNAVAILABLE_REASONS.NO_DATA,
    exposureTicks: null,
    exposureSeconds: null,
    exposureUncertifiedTicks: null,
    exposureUncertifiedSeconds: null,
    exposureUncertifiedCount: null,
    exposureState: KPI_EXPOSURE_STATES.NO_DATA,
    exposureReason: KPI_EXPOSURE_REASONS.NO_DATA,
    costMinorUnits: null,
    fixedCostMinorUnits: null,
    variableCostMinorUnits: null,
    costAdjustmentMinorUnits: null,
    profitMinorUnits: null,
    profitIsNegative: null,
    service: null,
    historyScans: 0,
    ...extra,
  };
}

function completenessFields(period, reportTick, calendarConfig) {
  const observedTicks = Math.max(0, Math.min(reportTick, period.endTick) - period.startTick);
  const partial = reportTick < period.endTick;
  const dayTicks = calendarConfig.dayTicks;
  const monthTicks = calendarConfig.monthTicks;
  const daysPerMonth = calendarConfig.daysPerMonth;
  return {
    completeness: partial ? KPI_COMPLETENESS.PARTIAL : KPI_COMPLETENESS.COMPLETE,
    partial,
    comparableAsFullMonth: !partial,
    observedTicks,
    observedSeconds: observedTicks / TICK_HZ,
    observedDays: observedTicks / dayTicks,
    dayTicks,
    monthTicks,
    daysPerMonth,
    monthDays: daysPerMonth,
    monthSeconds: monthTicks / TICK_HZ,
  };
}

function periodMetadata(period, periodId) {
  return {
    periodId,
    kind: period.kind,
    economyClockVersion: period.economyClockVersion,
    configId: period.configId,
    epochIndex: period.epochIndex,
    periodIndex: period.periodIndex,
    startTick: period.startTick,
    endTick: period.endTick,
    durationTicks: period.durationTicks,
    dayIndex: period.dayIndex,
    monthIndex: period.monthIndex,
    day: period.day,
    month: period.month,
    dayOfMonth: period.dayOfMonth,
    dayNumber: period.dayNumber,
    monthNumber: period.monthNumber,
    currency: KPI_CURRENCY,
    currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
  };
}

function buildBucketReadModel(bucket, reportTick, calendarConfig) {
  const period = {
    kind: bucket.kind,
    economyClockVersion: bucket.economyClockVersion,
    configId: bucket.configId,
    epochIndex: bucket.epochIndex,
    periodIndex: bucket.periodIndex,
    startTick: bucket.startTick,
    endTick: bucket.endTick,
    durationTicks: bucket.durationTicks,
    dayIndex: bucket.dayIndex,
    monthIndex: bucket.monthIndex,
    day: bucket.day,
    month: bucket.month,
    dayOfMonth: bucket.dayOfMonth,
    dayNumber: bucket.dayNumber,
    monthNumber: bucket.monthNumber,
  };
  const configForCompleteness = {
    dayTicks: bucket.dayTicks,
    monthTicks: bucket.monthTicks,
    daysPerMonth: bucket.daysPerMonth,
  };
  return {
    version: KPI_VERSION,
    schemaVersion: KPI_SCHEMA_VERSION,
    units: KPI_UNITS,
    tickHz: KPI_TICK_HZ,
    kind: bucket.kind,
    bucketKind: bucket.kind,
    state: KPI_BUCKET_STATES.AVAILABLE,
    reason: null,
    ...periodMetadata(period, bucket.periodId),
    ...completenessFields(period, reportTick, configForCompleteness),
    reportTick,
    revenueMinorUnits: bucket.revenueMinorUnits,
    completedRides: bucket.completedRides,
    failedRides: bucket.failedRides,
    cancelledRides: bucket.cancelledRides,
    terminalRides: bucket.completedRides + bucket.failedRides + bucket.cancelledRides,
    ...buildRatingFields(
      bucket.reviewCount,
      bucket.ratingSum,
      bucket.ratingHistogram,
      KPI_RATING_UNAVAILABLE_REASONS.NO_REVIEWS,
    ),
    ...buildExposureFields(
      bucket.exposureTicks,
      bucket.exposureUncertifiedTicks,
      bucket.exposureUncertifiedCount,
    ),
    ...buildCostFields(bucket),
    service: buildServiceFields(bucket),
    profileActivationMarkers: bucket.profileActivationMarkers.map((marker) => ({ ...marker })),
    controlIntervals: bucket.controlIntervals.map((interval) => ({ ...interval })),
    eventCount: bucket.eventCount,
    historyScans: 0,
  };
}

function buildBucketNoDataReadModel(period, periodId, reportTick, calendarConfig) {
  const fields = {
    version: KPI_VERSION,
    schemaVersion: KPI_SCHEMA_VERSION,
    units: KPI_UNITS,
    tickHz: KPI_TICK_HZ,
    kind: period.kind,
    bucketKind: period.kind,
    state: KPI_BUCKET_STATES.NO_DATA,
    reason: KPI_BUCKET_STATES.NO_DATA,
    ...periodMetadata(period, periodId),
    ...completenessFields(period, reportTick, calendarConfig),
    reportTick,
    revenueMinorUnits: null,
    completedRides: null,
    failedRides: null,
    cancelledRides: null,
    terminalRides: null,
    reviewCount: null,
    ratingSum: null,
    ratingHistogram: null,
    meanRating: null,
    meanRatingMetric: {
      id: 'meanRating',
      unit: 'rating',
      state: KPI_RATING_STATES.UNAVAILABLE,
      value: null,
      sampleSize: 0,
      reason: KPI_RATING_UNAVAILABLE_REASONS.NO_DATA,
    },
    ratingState: KPI_RATING_STATES.UNAVAILABLE,
    ratingUnavailableReason: KPI_RATING_UNAVAILABLE_REASONS.NO_DATA,
    exposureTicks: null,
    exposureSeconds: null,
    exposureUncertifiedTicks: null,
    exposureUncertifiedSeconds: null,
    exposureUncertifiedCount: null,
    exposureState: KPI_EXPOSURE_STATES.NO_DATA,
    exposureReason: KPI_EXPOSURE_REASONS.NO_DATA,
    costMinorUnits: null,
    fixedCostMinorUnits: null,
    variableCostMinorUnits: null,
    costAdjustmentMinorUnits: null,
    profitMinorUnits: null,
    profitIsNegative: null,
    service: null,
    profileActivationMarkers: null,
    controlIntervals: null,
    eventCount: 0,
    historyScans: 0,
  };
  return fields;
}

function readAccumulatorValue(source, field) {
  if (source === null || source === undefined) return 0;
  if (field === 'plannedDistanceMm' || field === 'referenceDurationMs' || field === 'routeKnownRides') {
    if (source.service && typeof source.service === 'object') return source.service[field];
    return source[field];
  }
  if (field === 'collisionCount') {
    if (source.service && typeof source.service === 'object') return source.service.collisions;
    return source[field];
  }
  if (field === 'collisionEvidenceReviews') {
    if (source.service && typeof source.service === 'object') return source.service.collisionEvidenceReviews;
    return source[field];
  }
  if (field === 'blockedSeconds') {
    if (source.service && typeof source.service === 'object') return source.service.blockedSeconds;
    return source[field];
  }
  if (field === 'blockedEvidenceReviews') {
    if (source.service && typeof source.service === 'object') return source.service.blockedEvidenceReviews;
    return source[field];
  }
  return source[field];
}

function aggregateReadModelEntries(entries, kind, extra = {}) {
  if (!Array.isArray(entries)) fail(ERROR_REASON.INVALID_INPUT, 'buckets: expected an array');
  const acc = createAccumulator();
  let includedCount = 0;
  let noDataCount = 0;
  for (let index = 0; index < entries.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(entries, index)) {
      fail(ERROR_REASON.INVALID_INPUT, `buckets[${index}]: sparse array`);
    }
    const entry = entries[index];
    inspectPlainRecord(entry, `buckets[${index}]`);
    if (entry.state === KPI_BUCKET_STATES.NO_DATA) {
      noDataCount += 1;
      continue;
    }
    if (entry.state !== KPI_BUCKET_STATES.AVAILABLE) {
      fail(ERROR_REASON.INVALID_INPUT, `buckets[${index}].state: expected AVAILABLE or NO_DATA`);
    }
    if (entry.currency !== KPI_CURRENCY) {
      fail(ERROR_REASON.INVALID_CURRENCY, `buckets[${index}].currency: expected ${KPI_CURRENCY}`);
    }
    if (!Array.isArray(entry.ratingHistogram) || entry.ratingHistogram.length !== 6) {
      fail(ERROR_REASON.INVALID_INPUT, `buckets[${index}].ratingHistogram: expected six buckets`);
    }
    const delta = {
      eventCount: entry.eventCount,
      revenueMinorUnits: entry.revenueMinorUnits,
      completedRides: entry.completedRides,
      failedRides: entry.failedRides,
      cancelledRides: entry.cancelledRides,
      reviewCount: entry.reviewCount,
      ratingSum: entry.ratingSum,
      ratingHistogramDelta: entry.ratingHistogram.slice(),
      exposureTicks: entry.exposureTicks,
      exposureUncertifiedTicks: entry.exposureUncertifiedTicks,
      exposureUncertifiedCount: entry.exposureUncertifiedCount,
      costMinorUnits: entry.costMinorUnits,
      fixedCostMinorUnits: entry.fixedCostMinorUnits,
      variableCostMinorUnits: entry.variableCostMinorUnits,
      costAdjustmentMinorUnits: entry.costAdjustmentMinorUnits,
      plannedDistanceMm: readAccumulatorValue(entry, 'plannedDistanceMm'),
      referenceDurationMs: readAccumulatorValue(entry, 'referenceDurationMs'),
      routeKnownRides: readAccumulatorValue(entry, 'routeKnownRides'),
      collisionCount: readAccumulatorValue(entry, 'collisionCount'),
      collisionEvidenceReviews: readAccumulatorValue(entry, 'collisionEvidenceReviews'),
      blockedSeconds: readAccumulatorValue(entry, 'blockedSeconds'),
      blockedEvidenceReviews: readAccumulatorValue(entry, 'blockedEvidenceReviews'),
    };
    for (const field of ACCUMULATOR_FIELDS) {
      if (delta[field] === undefined) {
        fail(ERROR_REASON.INVALID_INPUT, `buckets[${index}].${field}: missing`);
      }
    }
    applyAggregateDelta(acc, delta, `buckets[${index}]`);
    includedCount += 1;
  }
  const stats = {
    bucketCount: entries.length,
    includedCount,
    noDataCount,
    ...extra,
  };
  if (includedCount === 0) {
    return deepFreeze(buildNoDataTotalsReadModel(kind, stats));
  }
  return deepFreeze(buildAvailableTotalsReadModel(acc, kind, stats));
}

/**
 * Pure exact aggregation over KPI bucket read models. `NO_DATA` entries are
 * ignored; `ratingSum`/`reviewCount`/histogram sums are accumulated exactly and
 * the mean is divided once (`ratingSum / reviewCount`), never averaged from
 * per-period means. An all-`NO_DATA` input is `NO_DATA`, not a real zero.
 */
export function aggregateBuckets(buckets, options = {}) {
  if (options !== undefined) {
    inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(), 'options', ERROR_REASON.UNKNOWN_FIELD);
  }
  return aggregateReadModelEntries(buckets, 'KPI_AGGREGATE', { historyScans: 0 });
}

/* -------------------------------------------------------------------------- */
/* Store factory                                                              */
/* -------------------------------------------------------------------------- */

const OPTION_KEYS = Object.freeze([
  'clockConfig',
  'epochStartTick',
  'epochIndex',
  'tick',
  'maxDays',
  'maxMonths',
  'maxIdempotencyKeys',
  'maxMarkersPerBucket',
  'maxControlIntervalsPerBucket',
  'overflowPolicy',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

function resolveClockConfig(rawInput) {
  try {
    return rawInput === undefined
      ? DEFAULT_ECONOMY_CLOCK_CONFIG
      : createEconomyClockConfig(rawInput);
  } catch (error) {
    fail(ERROR_REASON.INVALID_CLOCK_CONFIG, `clockConfig: ${error.message}`);
  }
}

/**
 * Create a pure deterministic incremental KPI store.
 */
export function createKpiStore(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => hasOwn(options, key);

  let config = resolveClockConfig(hasOption('clockConfig') ? options.clockConfig : undefined);
  let epochStartTick = hasOption('epochStartTick')
    ? readNonNegativeSafeInteger(options.epochStartTick, 'options.epochStartTick', ERROR_REASON.INVALID_TICK)
    : KPI_DEFAULTS.epochStartTick;
  let epochIndex = hasOption('epochIndex')
    ? readNonNegativeSafeInteger(options.epochIndex, 'options.epochIndex', ERROR_REASON.INVALID_TICK)
    : KPI_DEFAULTS.epochIndex;
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick', ERROR_REASON.INVALID_TICK)
    : epochStartTick;
  if (initialTick < epochStartTick) {
    fail(ERROR_REASON.INVALID_TICK, 'options.tick: precedes epochStartTick');
  }

  const maxDays = hasOption('maxDays')
    ? readPositiveSafeInteger(options.maxDays, 'options.maxDays', ERROR_REASON.INVALID_LIMIT)
    : KPI_DEFAULTS.maxDays;
  if (maxDays > LIMITS.hardMaxDays) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxDays: maximum is ${LIMITS.hardMaxDays}`);
  }
  const maxMonths = hasOption('maxMonths')
    ? readPositiveSafeInteger(options.maxMonths, 'options.maxMonths', ERROR_REASON.INVALID_LIMIT)
    : KPI_DEFAULTS.maxMonths;
  if (maxMonths > LIMITS.hardMaxMonths) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxMonths: maximum is ${LIMITS.hardMaxMonths}`);
  }
  const maxIdempotencyKeys = hasOption('maxIdempotencyKeys')
    ? readPositiveSafeInteger(
      options.maxIdempotencyKeys,
      'options.maxIdempotencyKeys',
      ERROR_REASON.INVALID_LIMIT,
    )
    : KPI_DEFAULTS.maxIdempotencyKeys;
  if (maxIdempotencyKeys > LIMITS.hardMaxIdempotencyKeys) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxIdempotencyKeys: maximum is ${LIMITS.hardMaxIdempotencyKeys}`,
    );
  }
  const maxMarkersPerBucket = hasOption('maxMarkersPerBucket')
    ? readPositiveSafeInteger(
      options.maxMarkersPerBucket,
      'options.maxMarkersPerBucket',
      ERROR_REASON.INVALID_LIMIT,
    )
    : KPI_DEFAULTS.maxMarkersPerBucket;
  if (maxMarkersPerBucket > LIMITS.hardMaxMarkersPerBucket) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxMarkersPerBucket: maximum is ${LIMITS.hardMaxMarkersPerBucket}`,
    );
  }
  const maxControlIntervalsPerBucket = hasOption('maxControlIntervalsPerBucket')
    ? readPositiveSafeInteger(
      options.maxControlIntervalsPerBucket,
      'options.maxControlIntervalsPerBucket',
      ERROR_REASON.INVALID_LIMIT,
    )
    : KPI_DEFAULTS.maxControlIntervalsPerBucket;
  if (maxControlIntervalsPerBucket > LIMITS.hardMaxControlIntervalsPerBucket) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxControlIntervalsPerBucket: maximum is ${LIMITS.hardMaxControlIntervalsPerBucket}`,
    );
  }
  let overflowPolicy = KPI_DEFAULTS.overflowPolicy;
  if (hasOption('overflowPolicy')) {
    if (typeof options.overflowPolicy !== 'string' || !OVERFLOW_POLICY_SET.has(options.overflowPolicy)) {
      fail(ERROR_REASON.INVALID_OVERFLOW_POLICY, 'options.overflowPolicy: expected EVICT or REFUSE');
    }
    overflowPolicy = options.overflowPolicy;
  }

  const limitsSnapshot = Object.freeze({
    maxDays,
    maxMonths,
    maxIdempotencyKeys,
    maxMarkersPerBucket,
    maxControlIntervalsPerBucket,
    overflowPolicy,
  });
  const initialCalendarConfigId = config.configId;
  const initialEpochStartTick = epochStartTick;
  const initialEpochIndex = epochIndex;
  const initialExposureWatermark = epochStartTick;

  let tickVar = initialTick;
  let dayBuckets = new Map();
  let monthBuckets = new Map();
  let dayOrder = [];
  let monthOrder = [];
  let cumulative = createAccumulator();
  let counters = createCounters();
  let idempotency = new Map();
  let idempotencyOrder = [];
  let exposureWatermark = initialExposureWatermark;
  let lastExposure = null;
  let evictedDayWatermarks = new Map();
  let evictedMonthWatermarks = new Map();
  let deletedDayIds = [];
  let deletedMonthIds = [];
  let deletedDaySet = new Set();
  let deletedMonthSet = new Set();
  let lastRefusal = null;
  let lastEviction = null;
  let lastDeletion = null;
  let disposed = false;
  const readCounters = {
    cumulativeTotalsReads: 0,
    historyWindows: 0,
    projections: 0,
    readModels: 0,
    bucketReads: 0,
    snapshots: 0,
  };

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'KPI store disposed');
  }

  /* ---- Calendar and period resolution ---- */

  function currentCalendarOptions() {
    return { epochStartTick, epochIndex, config };
  }

  function clockPeriodAtTick(kind, tickInput) {
    const tick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
    if (tick < epochStartTick) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes epochStartTick');
    }
    try {
      const raw = kind === KPI_PERIOD_KINDS.DAY
        ? economyDayPeriodAtTick(tick, currentCalendarOptions())
        : economyMonthPeriodAtTick(tick, currentCalendarOptions());
      return {
        ...raw,
        periodId: periodIdForDescriptor(raw),
      };
    } catch (error) {
      if (error instanceof KpiError) throw error;
      fail(ERROR_REASON.INVALID_PERIOD, `tick: ${error.message}`);
    }
  }

  function dayPeriodAt(tickInput) {
    return clockPeriodAtTick(KPI_PERIOD_KINDS.DAY, tickInput);
  }

  function monthPeriodAt(tickInput) {
    return clockPeriodAtTick(KPI_PERIOD_KINDS.MONTH, tickInput);
  }

  function slotPeriod(kind, index) {
    const duration = kind === KPI_PERIOD_KINDS.DAY ? config.dayTicks : config.monthTicks;
    const startTick = epochStartTick + index * duration;
    if (!Number.isSafeInteger(startTick)) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'period start tick exceeds safe integer bounds');
    }
    return clockPeriodAtTick(kind, startTick);
  }

  function resolveQueryTick(input, path = 'tick') {
    if (input === undefined) return tickVar;
    const value = readNonNegativeSafeInteger(input, path, ERROR_REASON.INVALID_TICK);
    if (value < epochStartTick) fail(ERROR_REASON.STALE_TICK, `${path}: precedes epochStartTick`);
    return value;
  }

  /* ---- Bucket state helpers ---- */

  function createBucket(period) {
    return {
      periodId: period.periodId,
      kind: period.kind,
      configId: period.configId,
      economyClockVersion: period.economyClockVersion,
      epochIndex: period.epochIndex,
      periodIndex: period.periodIndex,
      startTick: period.startTick,
      endTick: period.endTick,
      durationTicks: period.durationTicks,
      dayTicks: config.dayTicks,
      monthTicks: config.monthTicks,
      daysPerMonth: config.daysPerMonth,
      dayIndex: period.dayIndex,
      monthIndex: period.monthIndex,
      day: period.day,
      month: period.month,
      dayOfMonth: period.dayOfMonth,
      dayNumber: period.dayNumber,
      monthNumber: period.monthNumber,
      currency: KPI_CURRENCY,
      currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
      ...createAccumulator(),
      profileActivationMarkers: [],
      controlIntervals: [],
    };
  }

  function mapsFor(kind) {
    return kind === KPI_PERIOD_KINDS.DAY
      ? { map: dayBuckets, order: dayOrder }
      : { map: monthBuckets, order: monthOrder };
  }

  function sortOrder(order, map) {
    order.sort((left, right) => {
      const a = map.get(left);
      const b = map.get(right);
      if (!a || !b) return 0;
      if (a.startTick !== b.startTick) return a.startTick - b.startTick;
      if (a.periodId < b.periodId) return -1;
      if (a.periodId > b.periodId) return 1;
      return 0;
    });
  }

  function addBucket(kind, period) {
    const { map, order } = mapsFor(kind);
    const bucket = createBucket(period);
    map.set(period.periodId, bucket);
    order.push(period.periodId);
    sortOrder(order, map);
    if (kind === KPI_PERIOD_KINDS.DAY) counters.dayBucketsCreated += 1;
    else counters.monthBucketsCreated += 1;
    return bucket;
  }

  function evictOverflow(kind) {
    const { map, order } = mapsFor(kind);
    const limit = kind === KPI_PERIOD_KINDS.DAY ? maxDays : maxMonths;
    while (order.length > limit) {
      const periodId = order.shift();
      const bucket = map.get(periodId);
      map.delete(periodId);
      if (!bucket) continue;
      if (kind === KPI_PERIOD_KINDS.DAY) {
        counters.dayBucketsEvicted += 1;
        const seriesKey = seriesKeyFor(bucket.configId, bucket.epochIndex);
        const previous = evictedDayWatermarks.get(seriesKey);
        if (previous === undefined || bucket.periodIndex > previous) {
          evictedDayWatermarks.set(seriesKey, bucket.periodIndex);
        }
      } else {
        counters.monthBucketsEvicted += 1;
        const seriesKey = seriesKeyFor(bucket.configId, bucket.epochIndex);
        const previous = evictedMonthWatermarks.get(seriesKey);
        if (previous === undefined || bucket.periodIndex > previous) {
          evictedMonthWatermarks.set(seriesKey, bucket.periodIndex);
        }
      }
      lastEviction = {
        kind,
        periodId: bucket.periodId,
        reason: 'CAPACITY',
        startTick: bucket.startTick,
        endTick: bucket.endTick,
      };
    }
  }

  function enforceCapacity() {
    if (overflowPolicy !== KPI_OVERFLOW_POLICIES.EVICT) return;
    evictOverflow(KPI_PERIOD_KINDS.DAY);
    evictOverflow(KPI_PERIOD_KINDS.MONTH);
  }

  function locateBucket(kind, period) {
    const { map } = mapsFor(kind);
    const existing = map.get(period.periodId) ?? null;
    if (existing) return { existing, create: false, refuse: null };
    const deletedSet = kind === KPI_PERIOD_KINDS.DAY ? deletedDaySet : deletedMonthSet;
    if (deletedSet.has(period.periodId)) {
      return { existing: null, create: false, refuse: KPI_RESULT_REASONS.PERIOD_DELETED };
    }
    const watermarkMap = kind === KPI_PERIOD_KINDS.DAY
      ? evictedDayWatermarks
      : evictedMonthWatermarks;
    const watermark = watermarkMap.get(seriesKeyFor(period.configId, period.epochIndex));
    if (watermark !== undefined && period.periodIndex <= watermark) {
      return { existing: null, create: false, refuse: KPI_RESULT_REASONS.PERIOD_EVICTED };
    }
    if (period.configId !== config.configId || period.epochIndex !== epochIndex) {
      return { existing: null, create: false, refuse: KPI_RESULT_REASONS.PERIOD_NOT_RETAINED };
    }
    return { existing: null, create: true, refuse: null };
  }

  function uniquePeriods(periods) {
    const out = [];
    const seen = new Set();
    for (const period of periods) {
      if (seen.has(period.periodId)) continue;
      seen.add(period.periodId);
      out.push(period);
    }
    return out;
  }

  function planPeriods(dayPeriodsInput, monthPeriodsInput, planOptions = {}) {
    const dayPeriods = uniquePeriods(dayPeriodsInput);
    const monthPeriods = uniquePeriods(monthPeriodsInput);
    const skipMissingDay = planOptions.skipMissingDay === true;
    const monthPlans = [];
    const dayPlans = [];
    for (const period of monthPeriods) {
      const location = locateBucket(KPI_PERIOD_KINDS.MONTH, period);
      if (location.refuse) {
        return { refusal: location.refuse, plans: null };
      }
      monthPlans.push({ period, existing: location.existing, create: location.create });
    }
    for (const period of dayPeriods) {
      const location = locateBucket(KPI_PERIOD_KINDS.DAY, period);
      if (location.refuse) {
        if (skipMissingDay && !location.existing) {
          dayPlans.push({ period, existing: null, create: false, skipped: location.refuse });
          continue;
        }
        return { refusal: location.refuse, plans: null };
      }
      dayPlans.push({ period, existing: location.existing, create: location.create });
    }
    if (overflowPolicy === KPI_OVERFLOW_POLICIES.REFUSE) {
      const newDays = dayPlans.reduce((count, entry) => count + (entry.create ? 1 : 0), 0);
      const newMonths = monthPlans.reduce((count, entry) => count + (entry.create ? 1 : 0), 0);
      if (newDays > 0 && dayBuckets.size + newDays > maxDays) {
        return { refusal: KPI_RESULT_REASONS.DAY_HISTORY_LIMIT, plans: null };
      }
      if (newMonths > 0 && monthBuckets.size + newMonths > maxMonths) {
        return { refusal: KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT, plans: null };
      }
    }
    return { refusal: null, plans: { days: dayPlans, months: monthPlans } };
  }

  function materializePlan(plans) {
    const days = [];
    const months = [];
    for (const entry of plans.months) {
      const bucket = entry.existing ?? addBucket(KPI_PERIOD_KINDS.MONTH, entry.period);
      months.push(bucket);
    }
    for (const entry of plans.days) {
      if (entry.skipped) {
        counters.dayUpdatesSkippedRetention += 1;
        days.push(null);
        continue;
      }
      const bucket = entry.existing ?? addBucket(KPI_PERIOD_KINDS.DAY, entry.period);
      days.push(bucket);
    }
    return { days, months };
  }

  function notePlanRefusal(kindOfEvent, reason, details = {}) {
    if (reason === KPI_RESULT_REASONS.DAY_HISTORY_LIMIT) counters.dayCapacityRefusals += 1;
    if (reason === KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT) counters.monthCapacityRefusals += 1;
    lastRefusal = deepFreeze({ kind: kindOfEvent, reason, ...details });
  }

  /* ---- Counters / idempotency ---- */

  function createCounters() {
    const out = {};
    for (const key of COUNTER_KEYS) out[key] = 0;
    return out;
  }

  function cloneCounters(source) {
    const out = {};
    for (const key of COUNTER_KEYS) out[key] = source[key];
    return out;
  }

  function idempotencyGet(key) {
    return idempotency.get(key) ?? null;
  }

  function idempotencySet(key, record) {
    if (!idempotency.has(key)) {
      idempotencyOrder.push(key);
      while (idempotencyOrder.length > maxIdempotencyKeys) {
        const evicted = idempotencyOrder.shift();
        idempotency.delete(evicted);
        counters.idempotencyKeysEvicted += 1;
      }
    }
    idempotency.set(key, record);
  }

  function resultBase(kind, status, reason, fields) {
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tickHz: KPI_TICK_HZ,
      kind,
      status,
      reason: reason ?? null,
      duplicate: status === KPI_OUTCOME_STATUSES.DUPLICATE,
      conflict: false,
      historyScans: 0,
      ...fields,
    });
  }

  /* ---- Trade / settlement / cost / review application ---- */

  function parseMinor(value, path, nonNegative, reason) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > MAX_MINOR) {
      fail(reason ?? ERROR_REASON.INVALID_AMOUNT, `${path}: expected a safe integer amount within minor-unit bounds`);
    }
    if (nonNegative && value < 0) {
      fail(reason ?? ERROR_REASON.INVALID_AMOUNT, `${path}: must not be negative`);
    }
    return value;
  }

  const SETTLEMENT_ALLOWED_KEYS = new Set([
    'version', 'schemaVersion', 'units', 'kind', 'sequence', 'settlementId',
    'idempotencyKey', 'quoteId', 'rideId', 'requestId', 'taxiId', 'terminalState',
    'terminalReason', 'cause', 'passengerAboard', 'tick', 'currency',
    'currencyMinorUnitsPerMajor', 'pricingVersion', 'acceptedTariff', 'fareMinorUnits',
    'serviceFeeMinorUnits', 'amountReceivedMinorUnits', 'refundMinorUnits',
    'revenueMinorUnits', 'state', 'reason', 'vehicleKind', 'driverKind',
  ]);
  const ACCEPTED_TARIFF_ALLOWED_KEYS = new Set([
    'pricingVersion', 'roundingMode', 'plannedDistanceM', 'referenceDurationSeconds',
    'baseFareMinorUnits', 'distanceRateMinorUnitsPerKm', 'timeRateMinorUnitsPerMinute',
    'distanceChargeMinorUnits', 'timeChargeMinorUnits', 'fareMinorUnits',
    'serviceFeeMinorUnits',
  ]);

  function parseDistanceAndDuration(acceptedTariff, path) {
    if (acceptedTariff === undefined || acceptedTariff === null) {
      return { plannedDistanceMm: null, referenceDurationMs: null };
    }
    inspectPlainRecord(acceptedTariff, path, ERROR_REASON.INVALID_SETTLEMENT);
    checkAllowedKeys(acceptedTariff, ACCEPTED_TARIFF_ALLOWED_KEYS, path, ERROR_REASON.INVALID_SETTLEMENT);
    let plannedDistanceMm = null;
    let referenceDurationMs = null;
    if (hasOwn(acceptedTariff, 'plannedDistanceM')) {
      const metres = readFiniteNonNegative(
        acceptedTariff.plannedDistanceM,
        `${path}.plannedDistanceM`,
        ERROR_REASON.INVALID_SETTLEMENT,
        LIMITS.maxDistanceM,
      );
      const millimetres = Math.round(metres * 1000);
      if (!Number.isSafeInteger(millimetres)) {
        fail(ERROR_REASON.INVALID_SETTLEMENT, `${path}.plannedDistanceM: out of bounds`);
      }
      plannedDistanceMm = millimetres;
    }
    if (hasOwn(acceptedTariff, 'referenceDurationSeconds')) {
      const seconds = readFiniteNonNegative(
        acceptedTariff.referenceDurationSeconds,
        `${path}.referenceDurationSeconds`,
        ERROR_REASON.INVALID_SETTLEMENT,
        LIMITS.maxDurationSeconds,
      );
      const milliseconds = Math.round(seconds * 1000);
      if (!Number.isSafeInteger(milliseconds)) {
        fail(ERROR_REASON.INVALID_SETTLEMENT, `${path}.referenceDurationSeconds: out of bounds`);
      }
      referenceDurationMs = milliseconds;
    }
    return { plannedDistanceMm, referenceDurationMs };
  }

  function parseSettlementInput(input) {
    inspectPlainRecord(input, 'settlement', ERROR_REASON.INVALID_SETTLEMENT);
    checkAllowedKeys(input, SETTLEMENT_ALLOWED_KEYS, 'settlement', ERROR_REASON.UNKNOWN_FIELD);
    requireFields(input, ['rideId', 'tick', 'revenueMinorUnits'], 'settlement');
    const rideId = readBoundedString(input.rideId, 'settlement.rideId');
    const tick = readNonNegativeSafeInteger(input.tick, 'settlement.tick', ERROR_REASON.INVALID_TICK);
    const hasTerminalState = hasOwn(input, 'terminalState');
    const hasState = hasOwn(input, 'state');
    if (!hasTerminalState && !hasState) {
      fail(ERROR_REASON.MISSING_FIELD, 'settlement: terminalState or state is required');
    }
    const stateValue = hasTerminalState ? input.terminalState : input.state;
    if (typeof stateValue !== 'string' || !RIDE_TERMINAL_STATES.has(stateValue)) {
      fail(ERROR_REASON.INVALID_STATE, 'settlement: expected COMPLETED, FAILED or CANCELLED');
    }
    if (hasTerminalState && hasState && input.terminalState !== input.state) {
      fail(ERROR_REASON.INVALID_STATE, 'settlement: terminalState and state disagree');
    }
    const state = stateValue;
    const rawReason = hasOwn(input, 'terminalReason')
      ? input.terminalReason
      : hasOwn(input, 'reason')
        ? input.reason
        : null;
    let reason = null;
    if (rawReason !== null && rawReason !== undefined) {
      reason = readBoundedString(rawReason, 'settlement.reason', LIMITS.maxReasonCodeUnits, ERROR_REASON.INVALID_REASON);
    }
    if (state === RIDE_STATES.COMPLETED && reason !== null) {
      fail(ERROR_REASON.INVALID_STATE, 'settlement.reason: COMPLETED must not carry a reason');
    }
    if (hasOwn(input, 'vehicleKind') && input.vehicleKind !== null) {
      if (input.vehicleKind !== 'TAXI' && input.vehicleKind !== 'CIVILIAN') {
        fail(ERROR_REASON.INVALID_INPUT, 'settlement.vehicleKind: expected TAXI or CIVILIAN');
      }
    }
    if (hasOwn(input, 'driverKind') && input.driverKind !== null) {
      if (input.driverKind !== 'TAXI' && input.driverKind !== 'CIVILIAN') {
        fail(ERROR_REASON.INVALID_INPUT, 'settlement.driverKind: expected TAXI or CIVILIAN');
      }
    }
    const isCivilian = input.vehicleKind === 'CIVILIAN' || input.driverKind === 'CIVILIAN';
    const hasVehicle = input.vehicleKind !== undefined && input.vehicleKind !== null;
    const hasDriver = input.driverKind !== undefined && input.driverKind !== null;
    if (hasVehicle && hasDriver && input.vehicleKind !== input.driverKind) {
      fail(ERROR_REASON.INVALID_INPUT, 'settlement: vehicleKind and driverKind disagree');
    }
    if (hasOwn(input, 'kind') && input.kind !== 'SETTLEMENT') {
      fail(ERROR_REASON.INVALID_SETTLEMENT, 'settlement.kind: expected SETTLEMENT');
    }
    if (hasOwn(input, 'units') && input.units !== KPI_UNITS) {
      fail(ERROR_REASON.INVALID_SETTLEMENT, 'settlement.units: expected SI');
    }
    let currency = KPI_CURRENCY;
    if (hasOwn(input, 'currency')) {
      if (input.currency !== KPI_CURRENCY) {
        fail(ERROR_REASON.INVALID_CURRENCY, `settlement.currency: expected ${KPI_CURRENCY}`);
      }
      currency = input.currency;
    }
    if (hasOwn(input, 'currencyMinorUnitsPerMajor')
      && input.currencyMinorUnitsPerMajor !== KPI_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.INVALID_CURRENCY, 'settlement.currencyMinorUnitsPerMajor: expected 100');
    }
    if (hasOwn(input, 'idempotencyKey')) {
      readBoundedString(
        input.idempotencyKey,
        'settlement.idempotencyKey',
        LIMITS.maxIdCodeUnits + 32,
      );
      if (input.idempotencyKey !== `ride-settled:${rideId}`) {
        fail(ERROR_REASON.INVALID_ID, 'settlement.idempotencyKey: must match ride-settled:<rideId>');
      }
    }
    const revenueMinorUnits = parseMinor(
      input.revenueMinorUnits,
      'settlement.revenueMinorUnits',
      true,
      ERROR_REASON.INVALID_AMOUNT,
    );
    if (hasOwn(input, 'amountReceivedMinorUnits')) {
      const received = parseMinor(input.amountReceivedMinorUnits, 'settlement.amountReceivedMinorUnits', true);
      if (hasOwn(input, 'refundMinorUnits')) {
        const refund = parseMinor(input.refundMinorUnits, 'settlement.refundMinorUnits', true);
        if (received - refund !== revenueMinorUnits) {
          fail(ERROR_REASON.INVALID_AMOUNT, 'settlement: revenueMinorUnits must equal amountReceived - refund');
        }
      }
    } else if (hasOwn(input, 'refundMinorUnits')) {
      parseMinor(input.refundMinorUnits, 'settlement.refundMinorUnits', true);
    }
    const route = parseDistanceAndDuration(input.acceptedTariff, 'settlement.acceptedTariff');
    const routeKnown = route.plannedDistanceMm !== null && route.referenceDurationMs !== null;
    const fingerprint = {
      category: 'SETTLEMENT',
      rideId,
      tick,
      terminalState: state,
      revenueMinorUnits,
      currency,
      plannedDistanceMm: routeKnown ? route.plannedDistanceMm : null,
      referenceDurationMs: routeKnown ? route.referenceDurationMs : null,
      terminalReason: state === RIDE_STATES.COMPLETED ? null : reason,
    };
    return {
      rideId,
      tick,
      state,
      reason: state === RIDE_STATES.COMPLETED ? null : reason,
      revenueMinorUnits,
      currency,
      isCivilian,
      plannedDistanceMm: routeKnown ? route.plannedDistanceMm : null,
      referenceDurationMs: routeKnown ? route.referenceDurationMs : null,
      routeKnown,
      settlementId: readOptionalBoundedString(input.settlementId, 'settlement.settlementId'),
      fingerprint,
    };
  }

  function applySettlement(input) {
    assertLive();
    const parsed = parseSettlementInput(input);
    if (parsed.isCivilian) {
      counters.settlementsRejected += 1;
      lastRefusal = deepFreeze({ kind: 'SETTLEMENT', reason: KPI_RESULT_REASONS.CIVILIAN_REJECTED, rideId: parsed.rideId });
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.REJECTED, KPI_RESULT_REASONS.CIVILIAN_REJECTED, {
        rideId: parsed.rideId,
        tick: parsed.tick,
        terminalState: parsed.state,
        settlementId: parsed.settlementId,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    const key = `ride-settled:${parsed.rideId}`;
    const existing = idempotencyGet(key);
    if (existing) {
      if (existing.category !== 'SETTLEMENT') {
        fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for ride settlement');
      }
      const conflict = !plainEqual(existing, parsed.fingerprint);
      counters.settlementDuplicates += 1;
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        conflict,
        rideId: parsed.rideId,
        tick: parsed.tick,
        terminalState: parsed.state,
        settlementId: parsed.settlementId,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (parsed.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'settlement.tick: precedes current authoritative tick');
    }
    const dayPeriod = dayPeriodAt(parsed.tick);
    const monthPeriod = monthPeriodAt(parsed.tick);
    const planned = planPeriods([dayPeriod], [monthPeriod]);
    if (planned.refusal) {
      counters.settlementsRejected += 1;
      notePlanRefusal('SETTLEMENT', planned.refusal, { rideId: parsed.rideId, tick: parsed.tick });
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        rideId: parsed.rideId,
        tick: parsed.tick,
        terminalState: parsed.state,
        settlementId: parsed.settlementId,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const delta = {
      eventCount: 1,
      revenueMinorUnits: parsed.revenueMinorUnits,
      completedRides: parsed.state === RIDE_STATES.COMPLETED ? 1 : 0,
      failedRides: parsed.state === RIDE_STATES.FAILED ? 1 : 0,
      cancelledRides: parsed.state === RIDE_STATES.CANCELLED ? 1 : 0,
    };
    if (parsed.routeKnown) {
      delta.plannedDistanceMm = parsed.plannedDistanceMm;
      delta.referenceDurationMs = parsed.referenceDurationMs;
      delta.routeKnownRides = 1;
    }
    for (const bucket of days) applyAggregateDelta(bucket, delta, bucket.periodId);
    for (const bucket of months) applyAggregateDelta(bucket, delta, bucket.periodId);
    applyAggregateDelta(cumulative, delta, 'cumulative');
    idempotencySet(key, parsed.fingerprint);
    counters.settlementsAccepted += 1;
    tickVar = parsed.tick;
    enforceCapacity();
    return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      rideId: parsed.rideId,
      tick: parsed.tick,
      terminalState: parsed.state,
      settlementId: parsed.settlementId,
      revenueMinorUnits: parsed.revenueMinorUnits,
      dayPeriodId: dayPeriod.periodId,
      monthPeriodId: monthPeriod.periodId,
      bucketIds: Object.freeze({ day: dayPeriod.periodId, month: monthPeriod.periodId }),
    });
  }

  function mapSourceReason(reason, fallback) {
    if (reason === null || reason === undefined) return fallback;
    if (typeof reason !== 'string' || !isBoundedString(reason, LIMITS.maxReasonCodeUnits)) {
      fail(ERROR_REASON.INVALID_INPUT, 'source result reason: expected a bounded string');
    }
    return RESULT_REASON_SET.has(reason) ? reason : fallback;
  }

  function ingestSettlementResult(result) {
    assertLive();
    inspectPlainRecord(result, 'settlementResult', ERROR_REASON.INVALID_SETTLEMENT_RESULT);
    const status = result.status;
    if (typeof status !== 'string') {
      fail(ERROR_REASON.INVALID_SETTLEMENT_RESULT, 'settlementResult.status: expected a string');
    }
    const rideId = hasOwn(result, 'rideId')
      ? readBoundedString(result.rideId, 'settlementResult.rideId')
      : hasOwn(result.settlement)
        ? readBoundedString(result.settlement.rideId, 'settlementResult.settlement.rideId')
        : null;
    if (status === 'SETTLED') {
      if (!hasOwn(result, 'settlement') || result.settlement === null) {
        fail(ERROR_REASON.INVALID_SETTLEMENT_RESULT, 'settlementResult.settlement: required for SETTLED');
      }
      return applySettlement(result.settlement);
    }
    if (status === 'DUPLICATE') {
      if (rideId === null) {
        fail(ERROR_REASON.INVALID_SETTLEMENT_RESULT, 'settlementResult.rideId: required');
      }
      counters.settlementDuplicates += 1;
      const conflict = result.conflict === true;
      const duplicateSettlement = hasOwn(result, 'settlement') ? result.settlement : null;
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        conflict,
        rideId,
        tick: duplicateSettlement && typeof duplicateSettlement.tick === 'number' ? duplicateSettlement.tick : null,
        terminalState: duplicateSettlement && typeof duplicateSettlement.terminalState === 'string'
          ? duplicateSettlement.terminalState
          : null,
        settlementId: hasOwn(result, 'settlementId') ? result.settlementId : null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (status === 'SKIPPED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_SKIPPED);
      counters.settlementsSkipped += 1;
      lastRefusal = deepFreeze({ kind: 'SETTLEMENT', reason, rideId });
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.SKIPPED, reason, {
        rideId,
        tick: null,
        terminalState: null,
        settlementId: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (status === 'REJECTED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_REJECTED);
      counters.settlementsRejected += 1;
      lastRefusal = deepFreeze({ kind: 'SETTLEMENT', reason, rideId });
      return resultBase('KPI_SETTLEMENT_RESULT', KPI_OUTCOME_STATUSES.REJECTED, reason, {
        rideId,
        tick: null,
        terminalState: null,
        settlementId: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    fail(ERROR_REASON.INVALID_SETTLEMENT_RESULT, `settlementResult.status: unknown status ${status}`);
  }

  const ADJUSTMENT_ALLOWED_KEYS = new Set([
    'version', 'schemaVersion', 'units', 'kind', 'sequence', 'adjustmentId',
    'adjustmentKind', 'settlementId', 'rideId', 'tick', 'currency',
    'currencyMinorUnitsPerMajor', 'pricingVersion', 'amountMinorUnits', 'cause',
    'automatic',
  ]);

  function parseAdjustmentInput(input) {
    inspectPlainRecord(input, 'adjustment', ERROR_REASON.INVALID_ADJUSTMENT);
    checkAllowedKeys(input, ADJUSTMENT_ALLOWED_KEYS, 'adjustment', ERROR_REASON.UNKNOWN_FIELD);
    requireFields(input, ['adjustmentId', 'rideId', 'amountMinorUnits', 'tick'], 'adjustment');
    const adjustmentId = readBoundedString(input.adjustmentId, 'adjustment.adjustmentId');
    const rideId = readBoundedString(input.rideId, 'adjustment.rideId');
    const tick = readNonNegativeSafeInteger(input.tick, 'adjustment.tick', ERROR_REASON.INVALID_TICK);
    const amountMinorUnits = parseMinor(input.amountMinorUnits, 'adjustment.amountMinorUnits', false);
    if (hasOwn(input, 'kind') && input.kind !== 'ADJUSTMENT') {
      fail(ERROR_REASON.INVALID_ADJUSTMENT, 'adjustment.kind: expected ADJUSTMENT');
    }
    if (hasOwn(input, 'units') && input.units !== KPI_UNITS) {
      fail(ERROR_REASON.INVALID_ADJUSTMENT, 'adjustment.units: expected SI');
    }
    if (hasOwn(input, 'currency') && input.currency !== KPI_CURRENCY) {
      fail(ERROR_REASON.INVALID_CURRENCY, `adjustment.currency: expected ${KPI_CURRENCY}`);
    }
    if (hasOwn(input, 'currencyMinorUnitsPerMajor')
      && input.currencyMinorUnitsPerMajor !== KPI_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.INVALID_CURRENCY, 'adjustment.currencyMinorUnitsPerMajor: expected 100');
    }
    let automatic = false;
    if (hasOwn(input, 'automatic')) {
      automatic = readBoolean(input.automatic, 'adjustment.automatic', ERROR_REASON.INVALID_ADJUSTMENT);
    }
    let adjustmentKind = 'ADJUSTMENT';
    if (hasOwn(input, 'adjustmentKind')) {
      if (input.adjustmentKind !== 'ADJUSTMENT' && input.adjustmentKind !== 'REFUND') {
        fail(ERROR_REASON.INVALID_ADJUSTMENT, 'adjustment.adjustmentKind: expected ADJUSTMENT or REFUND');
      }
      adjustmentKind = input.adjustmentKind;
    }
    const cause = hasOwn(input, 'cause')
      ? readBoundedString(input.cause, 'adjustment.cause', LIMITS.maxCauseCodeUnits, ERROR_REASON.INVALID_REASON)
      : null;
    const fingerprint = {
      category: 'ADJUSTMENT',
      adjustmentId,
      rideId,
      tick,
      amountMinorUnits,
      cause,
    };
    return {
      adjustmentId,
      rideId,
      tick,
      amountMinorUnits,
      cause,
      automatic: automatic || adjustmentKind === 'REFUND',
      fingerprint,
    };
  }

  function applyAdjustment(input) {
    assertLive();
    const parsed = parseAdjustmentInput(input);
    if (parsed.automatic) {
      counters.adjustmentsSkipped += 1;
      lastRefusal = deepFreeze({
        kind: 'ADJUSTMENT',
        reason: KPI_RESULT_REASONS.AUTOMATIC_REFUND_EMBEDDED,
        adjustmentId: parsed.adjustmentId,
        rideId: parsed.rideId,
      });
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.SKIPPED, KPI_RESULT_REASONS.AUTOMATIC_REFUND_EMBEDDED, {
        adjustmentId: parsed.adjustmentId,
        rideId: parsed.rideId,
        tick: parsed.tick,
        amountMinorUnits: parsed.amountMinorUnits,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    const key = `adjustment:${parsed.adjustmentId}`;
    const existing = idempotencyGet(key);
    if (existing) {
      if (existing.category !== 'ADJUSTMENT') {
        fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for adjustment');
      }
      if (!plainEqual(existing, parsed.fingerprint)) {
        fail(ERROR_REASON.ADJUSTMENT_ID_CONFLICT, 'adjustment.adjustmentId: conflicting reuse');
      }
      counters.adjustmentDuplicates += 1;
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        adjustmentId: parsed.adjustmentId,
        rideId: parsed.rideId,
        tick: parsed.tick,
        amountMinorUnits: parsed.amountMinorUnits,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (parsed.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'adjustment.tick: precedes current authoritative tick');
    }
    const dayPeriod = dayPeriodAt(parsed.tick);
    const monthPeriod = monthPeriodAt(parsed.tick);
    const planned = planPeriods([dayPeriod], [monthPeriod]);
    if (planned.refusal) {
      counters.adjustmentsRejected += 1;
      notePlanRefusal('ADJUSTMENT', planned.refusal, {
        adjustmentId: parsed.adjustmentId,
        rideId: parsed.rideId,
        tick: parsed.tick,
      });
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        adjustmentId: parsed.adjustmentId,
        rideId: parsed.rideId,
        tick: parsed.tick,
        amountMinorUnits: parsed.amountMinorUnits,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const delta = { eventCount: 1, revenueMinorUnits: parsed.amountMinorUnits };
    for (const bucket of days) applyAggregateDelta(bucket, delta, bucket.periodId);
    for (const bucket of months) applyAggregateDelta(bucket, delta, bucket.periodId);
    applyAggregateDelta(cumulative, delta, 'cumulative');
    idempotencySet(key, parsed.fingerprint);
    counters.adjustmentsAccepted += 1;
    tickVar = parsed.tick;
    enforceCapacity();
    return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      adjustmentId: parsed.adjustmentId,
      rideId: parsed.rideId,
      tick: parsed.tick,
      amountMinorUnits: parsed.amountMinorUnits,
      dayPeriodId: dayPeriod.periodId,
      monthPeriodId: monthPeriod.periodId,
    });
  }

  function ingestAdjustmentResult(result) {
    assertLive();
    inspectPlainRecord(result, 'adjustmentResult', ERROR_REASON.INVALID_ADJUSTMENT_RESULT);
    const status = result.status;
    if (typeof status !== 'string') {
      fail(ERROR_REASON.INVALID_ADJUSTMENT_RESULT, 'adjustmentResult.status: expected a string');
    }
    if (status === 'ADJUSTED') {
      if (!hasOwn(result, 'adjustment') || result.adjustment === null) {
        fail(ERROR_REASON.INVALID_ADJUSTMENT_RESULT, 'adjustmentResult.adjustment: required for ADJUSTED');
      }
      return applyAdjustment(result.adjustment);
    }
    const adjustmentId = hasOwn(result, 'adjustmentId')
      ? readBoundedString(result.adjustmentId, 'adjustmentResult.adjustmentId')
      : hasOwn(result, 'adjustment') && result.adjustment
        ? readOptionalBoundedString(result.adjustment.adjustmentId, 'adjustmentResult.adjustment.adjustmentId')
        : null;
    if (status === 'DUPLICATE') {
      counters.adjustmentDuplicates += 1;
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        adjustmentId,
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
        tick: null,
        amountMinorUnits: null,
        dayPeriodId: null,
        monthPeriodId: null,
        conflict: result.conflict === true,
      });
    }
    if (status === 'REJECTED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_REJECTED);
      counters.adjustmentsRejected += 1;
      lastRefusal = deepFreeze({ kind: 'ADJUSTMENT', reason, adjustmentId });
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.REJECTED, reason, {
        adjustmentId,
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
        tick: null,
        amountMinorUnits: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (status === 'SKIPPED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_SKIPPED);
      counters.adjustmentsSkipped += 1;
      lastRefusal = deepFreeze({ kind: 'ADJUSTMENT', reason, adjustmentId });
      return resultBase('KPI_ADJUSTMENT_RESULT', KPI_OUTCOME_STATUSES.SKIPPED, reason, {
        adjustmentId,
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
        tick: null,
        amountMinorUnits: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    fail(ERROR_REASON.INVALID_ADJUSTMENT_RESULT, `adjustmentResult.status: unknown status ${status}`);
  }

  const COST_ALLOWED_KEYS = new Set(['costId', 'tick', 'amountMinorUnits', 'kind']);

  function applyCost(input) {
    assertLive();
    inspectPlainRecord(input, 'cost', ERROR_REASON.INVALID_COST);
    checkAllowedKeys(input, COST_ALLOWED_KEYS, 'cost', ERROR_REASON.UNKNOWN_FIELD);
    requireFields(input, ['costId', 'tick', 'amountMinorUnits'], 'cost');
    const costId = readBoundedString(input.costId, 'cost.costId');
    const tick = readNonNegativeSafeInteger(input.tick, 'cost.tick', ERROR_REASON.INVALID_TICK);
    let kind = KPI_COST_KINDS.VARIABLE;
    if (hasOwn(input, 'kind')) {
      if (typeof input.kind !== 'string' || !COST_KIND_SET.has(input.kind)) {
        fail(ERROR_REASON.INVALID_COST, 'cost.kind: expected FIXED, VARIABLE or ADJUSTMENT');
      }
      kind = input.kind;
    }
    const amountMinorUnits = parseMinor(
      input.amountMinorUnits,
      'cost.amountMinorUnits',
      kind !== KPI_COST_KINDS.ADJUSTMENT,
    );
    const fingerprint = { category: 'COST', costId, tick, kind, amountMinorUnits };
    const key = `cost:${costId}`;
    const existing = idempotencyGet(key);
    if (existing) {
      if (existing.category !== 'COST') {
        fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for cost');
      }
      if (!plainEqual(existing, fingerprint)) {
        fail(ERROR_REASON.COST_ID_CONFLICT, 'cost.costId: conflicting reuse');
      }
      counters.costDuplicates += 1;
      return resultBase('KPI_COST_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        costId,
        tick,
        kind,
        amountMinorUnits,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'cost.tick: precedes current authoritative tick');
    }
    const dayPeriod = dayPeriodAt(tick);
    const monthPeriod = monthPeriodAt(tick);
    const planned = planPeriods([dayPeriod], [monthPeriod]);
    if (planned.refusal) {
      counters.costsRejected += 1;
      notePlanRefusal('COST', planned.refusal, { costId, tick });
      return resultBase('KPI_COST_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        costId,
        tick,
        kind,
        amountMinorUnits,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const delta = {
      eventCount: 1,
      costMinorUnits: amountMinorUnits,
      fixedCostMinorUnits: kind === KPI_COST_KINDS.FIXED ? amountMinorUnits : 0,
      variableCostMinorUnits: kind === KPI_COST_KINDS.VARIABLE ? amountMinorUnits : 0,
      costAdjustmentMinorUnits: kind === KPI_COST_KINDS.ADJUSTMENT ? amountMinorUnits : 0,
    };
    for (const bucket of days) applyAggregateDelta(bucket, delta, bucket.periodId);
    for (const bucket of months) applyAggregateDelta(bucket, delta, bucket.periodId);
    applyAggregateDelta(cumulative, delta, 'cumulative');
    idempotencySet(key, fingerprint);
    counters.costsAccepted += 1;
    tickVar = tick;
    enforceCapacity();
    return resultBase('KPI_COST_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      costId,
      tick,
      kind,
      amountMinorUnits,
      dayPeriodId: dayPeriod.periodId,
      monthPeriodId: monthPeriod.periodId,
    });
  }

  /* ---- Review delta application ---- */

  const REVIEW_RECORD_ALLOWED_KEYS = new Set([
    'version', 'schemaVersion', 'units', 'kind', 'reviewId', 'idempotencyKey',
    'rideId', 'customerId', 'revision', 'rating', 'reasonCodes',
    'reasonVocabularyVersion', 'tick', 'updatedTick', 'reviewModelVersion',
    'reviewModel', 'preferenceSeed', 'preferenceDraw', 'preferenceAdjustment',
    'delayPenalty', 'comfortPenalty', 'collisionPenalty', 'blockedPenalty',
    'incidentPenalty', 'failurePenalty', 'dimensions', 'exposure',
    'controlIntervals', 'profileVersions', 'evidence', 'history',
  ]);
  const REVIEW_COMPACT_ALLOWED_KEYS = new Set([
    'rideId', 'rating', 'revision', 'tick', 'updatedTick', 'reviewId',
    'controlIntervals', 'profileVersions',
  ]);

  function normalizeControlIntervals(raw, path) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) fail(ERROR_REASON.INVALID_REVIEW, `${path}: expected an array`);
    if (raw.length > 64) fail(ERROR_REASON.INVALID_REVIEW, `${path}: exceeds 64 intervals`);
    const out = [];
    for (let index = 0; index < raw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw, index)) {
        fail(ERROR_REASON.INVALID_REVIEW, `${path}[${index}]: sparse array`);
      }
      const entry = raw[index];
      inspectPlainRecord(entry, `${path}[${index}]`, ERROR_REASON.INVALID_CONTROL_INTERVAL);
      checkAllowedKeys(entry, new Set(['mode', 'startTick', 'endTick']), `${path}[${index}]`, ERROR_REASON.UNKNOWN_FIELD);
      requireFields(entry, ['mode', 'startTick', 'endTick'], `${path}[${index}]`);
      if (typeof entry.mode !== 'string' || !CONTROL_MODE_SET.has(entry.mode)) {
        fail(ERROR_REASON.INVALID_CONTROL_INTERVAL, `${path}[${index}].mode: expected AUTO, MANUAL or LEARNING`);
      }
      const startTick = readNonNegativeSafeInteger(entry.startTick, `${path}[${index}].startTick`, ERROR_REASON.INVALID_CONTROL_INTERVAL);
      const endTick = readNonNegativeSafeInteger(entry.endTick, `${path}[${index}].endTick`, ERROR_REASON.INVALID_CONTROL_INTERVAL);
      if (startTick > endTick) {
        fail(ERROR_REASON.INVALID_CONTROL_INTERVAL, `${path}[${index}]: startTick exceeds endTick`);
      }
      out.push({ mode: entry.mode, startTick, endTick });
    }
    return out;
  }

  function normalizeProfileVersions(raw, path) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) fail(ERROR_REASON.INVALID_REVIEW, `${path}: expected an array`);
    if (raw.length > 32) fail(ERROR_REASON.INVALID_REVIEW, `${path}: exceeds 32 profile versions`);
    const out = [];
    for (let index = 0; index < raw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw, index)) {
        fail(ERROR_REASON.INVALID_REVIEW, `${path}[${index}]: sparse array`);
      }
      const entry = raw[index];
      if (typeof entry === 'string') {
        readBoundedString(entry, `${path}[${index}]`);
        out.push({ profileId: entry, versionId: null, checksum: null, activatedTick: null });
        continue;
      }
      inspectPlainRecord(entry, `${path}[${index}]`, ERROR_REASON.INVALID_PROFILE_MARKER);
      checkAllowedKeys(
        entry,
        new Set(['profileId', 'versionId', 'checksum', 'activatedTick']),
        `${path}[${index}]`,
        ERROR_REASON.UNKNOWN_FIELD,
      );
      requireFields(entry, ['profileId'], `${path}[${index}]`);
      const profileId = readBoundedString(entry.profileId, `${path}[${index}].profileId`);
      const versionId = readOptionalBoundedString(entry.versionId, `${path}[${index}].versionId`);
      const checksum = readOptionalBoundedString(entry.checksum, `${path}[${index}].checksum`);
      let activatedTick = null;
      if (hasOwn(entry, 'activatedTick') && entry.activatedTick !== null) {
        activatedTick = readNonNegativeSafeInteger(
          entry.activatedTick,
          `${path}[${index}].activatedTick`,
          ERROR_REASON.INVALID_PROFILE_MARKER,
        );
      }
      out.push({ profileId, versionId, checksum, activatedTick });
    }
    return out;
  }

  function extractReviewServiceFacts(record) {
    if (!hasOwn(record, 'dimensions') || record.dimensions === null || record.dimensions === undefined) {
      return { collisionCount: null, blockedSeconds: null };
    }
    const dimensions = record.dimensions;
    if (!isPlainObject(dimensions) || !isPlainObject(dimensions.incident)) {
      return { collisionCount: null, blockedSeconds: null };
    }
    const incident = dimensions.incident;
    let collisionCount = null;
    let blockedSeconds = null;
    if (isPlainObject(incident.collisions) && incident.collisions.state === 'AVAILABLE') {
      collisionCount = readNonNegativeSafeInteger(
        incident.collisions.count,
        'review.dimensions.incident.collisions.count',
        ERROR_REASON.INVALID_REVIEW,
      );
    }
    if (isPlainObject(incident.blocked) && incident.blocked.state === 'AVAILABLE') {
      blockedSeconds = readFiniteNonNegative(
        incident.blocked.blockedSeconds,
        'review.dimensions.incident.blocked.blockedSeconds',
        ERROR_REASON.INVALID_REVIEW,
        LIMITS.maxBlockedSeconds,
      );
    }
    return { collisionCount, blockedSeconds };
  }

  function normalizeReviewInput(input) {
    inspectPlainRecord(input, 'review', ERROR_REASON.INVALID_REVIEW);
    const isRecord = input.kind === 'REVIEW' || hasOwn(input, 'reviewModel') || hasOwn(input, 'evidence');
    if (isRecord) {
      checkAllowedKeys(input, REVIEW_RECORD_ALLOWED_KEYS, 'review', ERROR_REASON.UNKNOWN_FIELD);
      requireFields(input, ['rideId', 'rating', 'tick'], 'review');
      if (hasOwn(input, 'kind') && input.kind !== 'REVIEW') {
        fail(ERROR_REASON.INVALID_REVIEW, 'review.kind: expected REVIEW');
      }
    } else {
      checkAllowedKeys(input, REVIEW_COMPACT_ALLOWED_KEYS, 'review', ERROR_REASON.UNKNOWN_FIELD);
      requireFields(input, ['rideId', 'rating', 'tick'], 'review');
    }
    const rideId = readBoundedString(input.rideId, 'review.rideId');
    const rating = input.rating;
    if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 0 || rating > 5) {
      fail(ERROR_REASON.INVALID_REVIEW, 'review.rating: expected an integer 0..5');
    }
    const revision = hasOwn(input, 'revision')
      ? readPositiveSafeInteger(input.revision, 'review.revision', ERROR_REASON.INVALID_REVIEW)
      : 1;
    if (revision > 16) fail(ERROR_REASON.INVALID_REVIEW, 'review.revision: exceeds 16');
    const tick = readNonNegativeSafeInteger(input.tick, 'review.tick', ERROR_REASON.INVALID_TICK);
    let updatedTick = tick;
    if (hasOwn(input, 'updatedTick') && input.updatedTick !== null) {
      updatedTick = readNonNegativeSafeInteger(input.updatedTick, 'review.updatedTick', ERROR_REASON.INVALID_TICK);
    }
    if (updatedTick < tick) fail(ERROR_REASON.INVALID_REVIEW, 'review.updatedTick: precedes terminal tick');
    const reviewId = hasOwn(input, 'reviewId')
      ? readOptionalBoundedString(input.reviewId, 'review.reviewId')
      : null;
    const controlIntervals = normalizeControlIntervals(input.controlIntervals, 'review.controlIntervals');
    const profileVersions = normalizeProfileVersions(input.profileVersions, 'review.profileVersions');
    const facts = extractReviewServiceFacts(input);
    return {
      rideId,
      rating,
      revision,
      terminalTick: tick,
      reportedTick: updatedTick,
      reviewId,
      controlIntervals,
      profileVersions,
      collisionCount: facts.collisionCount,
      blockedSeconds: facts.blockedSeconds,
    };
  }

  function normalizeReviewDelta(deltaInput, path = 'review.delta') {
    inspectPlainRecord(deltaInput, path, ERROR_REASON.INVALID_REVIEW_DELTA);
    requireFields(deltaInput, [
      'reviewCountDelta', 'ratingSumDelta', 'histogramDelta', 'terminalTick', 'reportedTick',
    ], path, ERROR_REASON.INVALID_REVIEW_DELTA);
    const reviewCountDelta = deltaInput.reviewCountDelta;
    if (typeof reviewCountDelta !== 'number' || !Number.isSafeInteger(reviewCountDelta)) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.reviewCountDelta: expected an integer`);
    }
    const ratingSumDelta = deltaInput.ratingSumDelta;
    if (typeof ratingSumDelta !== 'number' || !Number.isSafeInteger(ratingSumDelta)) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.ratingSumDelta: expected an integer`);
    }
    if (!Array.isArray(deltaInput.histogramDelta) || deltaInput.histogramDelta.length !== 6) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.histogramDelta: expected six buckets`);
    }
    const histogramDelta = [];
    let histogramCount = 0;
    let weighted = 0;
    for (let rating = 0; rating <= 5; rating += 1) {
      if (!Object.prototype.hasOwnProperty.call(deltaInput.histogramDelta, rating)) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.histogramDelta[${rating}]: sparse array`);
      }
      const amount = deltaInput.histogramDelta[rating];
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}.histogramDelta[${rating}]: expected an integer`);
      }
      histogramDelta.push(amount);
      histogramCount += amount;
      weighted += rating * amount;
    }
    if (histogramCount !== reviewCountDelta) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}: histogramDelta sum must equal reviewCountDelta`);
    }
    if (weighted !== ratingSumDelta) {
      fail(ERROR_REASON.INVALID_REVIEW_DELTA, `${path}: ratingSumDelta must match histogramDelta`);
    }
    const terminalTick = readNonNegativeSafeInteger(
      deltaInput.terminalTick,
      `${path}.terminalTick`,
      ERROR_REASON.INVALID_REVIEW_DELTA,
    );
    const reportedTick = readNonNegativeSafeInteger(
      deltaInput.reportedTick,
      `${path}.reportedTick`,
      ERROR_REASON.INVALID_REVIEW_DELTA,
    );
    return {
      reviewCountDelta,
      ratingSumDelta,
      histogramDelta,
      terminalTick,
      reportedTick,
    };
  }

  function derivedReviewDelta(previousRating, nextRating, terminalTick, reportedTick) {
    const histogramDelta = [0, 0, 0, 0, 0, 0];
    if (previousRating !== null) histogramDelta[previousRating] -= 1;
    histogramDelta[nextRating] += 1;
    return {
      reviewCountDelta: previousRating === null ? 1 : 0,
      ratingSumDelta: nextRating - (previousRating ?? 0),
      histogramDelta,
      terminalTick,
      reportedTick,
    };
  }

  function addMarkerToBucket(bucket, marker) {
    const exists = bucket.profileActivationMarkers.some((entry) => entry.markerId === marker.markerId);
    if (exists) return false;
    if (bucket.profileActivationMarkers.length >= maxMarkersPerBucket) {
      bucket.profileActivationMarkers.shift();
      counters.markersEvicted += 1;
    }
    bucket.profileActivationMarkers.push(marker);
    return true;
  }

  function addControlIntervalToBucket(bucket, interval) {
    const key = `${interval.mode}:${interval.startTick}:${interval.endTick}`;
    const exists = bucket.controlIntervals.some(
      (entry) => `${entry.mode}:${entry.startTick}:${entry.endTick}` === key,
    );
    if (exists) return false;
    if (bucket.controlIntervals.length >= maxControlIntervalsPerBucket) {
      bucket.controlIntervals.shift();
      counters.controlIntervalsEvicted += 1;
    }
    bucket.controlIntervals.push(interval);
    return true;
  }

  function reviewMarkersFor(profileVersions, terminalTick) {
    const out = [];
    for (const entry of profileVersions) {
      const versionPart = entry.versionId === null ? '-' : entry.versionId;
      const activatedPart = entry.activatedTick === null ? '-' : String(entry.activatedTick);
      const markerId = `profile-activation:${entry.profileId}:${versionPart}:${activatedPart}`;
      out.push({
        markerId,
        profileId: entry.profileId,
        versionId: entry.versionId,
        checksum: entry.checksum,
        activatedTick: entry.activatedTick,
        recordedTick: terminalTick,
        source: 'REVIEW',
      });
    }
    return out;
  }

  function applyReviewInternal(normalized, providedDelta = null) {
    const key = `ride-review:${normalized.rideId}`;
    const existing = idempotencyGet(key);
    if (existing && existing.category !== 'REVIEW') {
      fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for ride review');
    }
    let delta;
    let dayPeriodId;
    let monthPeriodId;
    let isInitialReview = false;
    let existingState = existing;

    if (existingState !== null) {
      if (normalized.revision < existingState.revision) {
        counters.reviewsRejected += 1;
        lastRefusal = deepFreeze({
          kind: 'REVIEW',
          reason: KPI_RESULT_REASONS.STALE_REVIEW_REVISION,
          rideId: normalized.rideId,
        });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, KPI_RESULT_REASONS.STALE_REVIEW_REVISION, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId: null,
          monthPeriodId: null,
        });
      }
      if (normalized.revision === existingState.revision) {
        const conflict = normalized.rating !== existingState.rating
          || normalized.terminalTick !== existingState.terminalTick;
        counters.reviewDuplicates += 1;
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
          conflict,
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId: null,
          monthPeriodId: null,
        });
      }
      if (normalized.terminalTick !== existingState.terminalTick) {
        counters.reviewsRejected += 1;
        lastRefusal = deepFreeze({
          kind: 'REVIEW',
          reason: KPI_RESULT_REASONS.REVIEW_CONFLICT,
          rideId: normalized.rideId,
        });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, KPI_RESULT_REASONS.REVIEW_CONFLICT, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId: null,
          monthPeriodId: null,
        });
      }
      delta = derivedReviewDelta(
        existingState.rating,
        normalized.rating,
        existingState.terminalTick,
        normalized.reportedTick,
      );
      if (providedDelta !== null) {
        if (providedDelta.reviewCountDelta !== delta.reviewCountDelta
          || providedDelta.ratingSumDelta !== delta.ratingSumDelta
          || !plainEqual(providedDelta.histogramDelta, delta.histogramDelta)
          || providedDelta.terminalTick !== existingState.terminalTick
          || providedDelta.reportedTick !== normalized.reportedTick) {
          fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'review delta does not match stored review revision');
        }
      }
      dayPeriodId = existingState.dayPeriodId;
      monthPeriodId = existingState.monthPeriodId;
    } else if (providedDelta !== null) {
      if (providedDelta.terminalTick !== normalized.terminalTick) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'review delta terminalTick disagrees with review.tick');
      }
      if (providedDelta.reportedTick !== normalized.reportedTick) {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'review delta reportedTick disagrees with review.updatedTick');
      }
      if (providedDelta.reviewCountDelta === 1) {
        if (providedDelta.ratingSumDelta !== normalized.rating
          || providedDelta.histogramDelta[normalized.rating] !== 1) {
          fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'initial review delta disagrees with review.rating');
        }
        isInitialReview = true;
      } else if (providedDelta.reviewCountDelta === 0) {
        const positiveAtNew = providedDelta.histogramDelta[normalized.rating] === 1;
        const negativeCount = providedDelta.histogramDelta.filter((v) => v === -1).length;
        if (!positiveAtNew || negativeCount !== 1) {
          fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'reissue review delta is not a single-rating change');
        }
      } else {
        fail(ERROR_REASON.INVALID_REVIEW_DELTA, 'review delta reviewCountDelta must be 0 or 1');
      }
      delta = {
        reviewCountDelta: providedDelta.reviewCountDelta,
        ratingSumDelta: providedDelta.ratingSumDelta,
        histogramDelta: providedDelta.histogramDelta.slice(),
        terminalTick: normalized.terminalTick,
        reportedTick: normalized.reportedTick,
      };
    } else {
      if (normalized.revision !== 1) {
        counters.reviewsRejected += 1;
        lastRefusal = deepFreeze({
          kind: 'REVIEW',
          reason: KPI_RESULT_REASONS.REVIEW_STATE_MISSING,
          rideId: normalized.rideId,
        });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, KPI_RESULT_REASONS.REVIEW_STATE_MISSING, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId: null,
          monthPeriodId: null,
        });
      }
      isInitialReview = true;
      delta = derivedReviewDelta(
        null,
        normalized.rating,
        normalized.terminalTick,
        normalized.reportedTick,
      );
    }

    if (normalized.reportedTick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'review.updatedTick: precedes current authoritative tick');
    }

    let dayPeriod = null;
    let monthPeriod = null;
    if (existingState !== null) {
      const monthBucketExisting = monthBuckets.get(monthPeriodId) ?? null;
      const dayBucketExisting = dayBuckets.get(dayPeriodId) ?? null;
      if (!monthBucketExisting) {
        counters.reviewsRejected += 1;
        const reason = deletedMonthSet.has(monthPeriodId)
          ? KPI_RESULT_REASONS.PERIOD_DELETED
          : KPI_RESULT_REASONS.PERIOD_EVICTED;
        lastRefusal = deepFreeze({ kind: 'REVIEW', reason, rideId: normalized.rideId });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, reason, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId,
          monthPeriodId,
        });
      }
      if (!dayBucketExisting) counters.dayUpdatesSkippedRetention += 1;
      delta = { ...delta, reportedTick: normalized.reportedTick };
    } else {
      dayPeriod = dayPeriodAt(normalized.terminalTick);
      monthPeriod = monthPeriodAt(normalized.terminalTick);
      dayPeriodId = dayPeriod.periodId;
      monthPeriodId = monthPeriod.periodId;
      if (delta.reviewCountDelta === 0 && !monthBuckets.has(monthPeriodId)) {
        counters.reviewsRejected += 1;
        const reason = deletedMonthSet.has(monthPeriodId)
          ? KPI_RESULT_REASONS.PERIOD_DELETED
          : KPI_RESULT_REASONS.REVIEW_STATE_MISSING;
        lastRefusal = deepFreeze({ kind: 'REVIEW', reason, rideId: normalized.rideId });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, reason, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId,
          monthPeriodId,
        });
      }
    }

    let dayBucketsTarget;
    let monthBucketsTarget;
    if (existingState !== null) {
      const monthBucket = monthBuckets.get(monthPeriodId);
      const dayBucket = dayBuckets.get(dayPeriodId) ?? null;
      if (!monthBucket) {
        counters.reviewsRejected += 1;
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, KPI_RESULT_REASONS.PERIOD_EVICTED, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId,
          monthPeriodId,
        });
      }
      monthBucketsTarget = [monthBucket];
      dayBucketsTarget = dayBucket ? [dayBucket] : [];
    } else {
      const planned = planPeriods([dayPeriod], [monthPeriod]);
      if (planned.refusal) {
        counters.reviewsRejected += 1;
        notePlanRefusal('REVIEW', planned.refusal, { rideId: normalized.rideId, tick: normalized.terminalTick });
        return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
          rideId: normalized.rideId,
          revision: normalized.revision,
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
          dayPeriodId,
          monthPeriodId,
        });
      }
      const materialized = materializePlan(planned.plans);
      dayBucketsTarget = materialized.days.filter(Boolean);
      monthBucketsTarget = materialized.months;
    }

    const serviceFacts = (isInitialReview || (existingState === null && delta.reviewCountDelta === 1))
      ? {
        collisionCount: normalized.collisionCount,
        blockedSeconds: normalized.blockedSeconds,
      }
      : { collisionCount: null, blockedSeconds: null };

    const bucketDelta = {
      eventCount: 1,
      reviewCount: delta.reviewCountDelta,
      ratingSum: delta.ratingSumDelta,
      ratingHistogramDelta: delta.histogramDelta.slice(),
    };
    if (serviceFacts.collisionCount !== null) {
      bucketDelta.collisionCount = serviceFacts.collisionCount;
      bucketDelta.collisionEvidenceReviews = 1;
    }
    if (serviceFacts.blockedSeconds !== null) {
      bucketDelta.blockedSeconds = serviceFacts.blockedSeconds;
      bucketDelta.blockedEvidenceReviews = 1;
    }
    const cumulativeDelta = { ...bucketDelta };
    if (serviceFacts.collisionCount !== null) {
      cumulativeDelta.collisionCount = serviceFacts.collisionCount;
      cumulativeDelta.collisionEvidenceReviews = 1;
    }
    if (serviceFacts.blockedSeconds !== null) {
      cumulativeDelta.blockedSeconds = serviceFacts.blockedSeconds;
      cumulativeDelta.blockedEvidenceReviews = 1;
    }

    // Validate all target mutations before mutating any state.
    for (const bucket of dayBucketsTarget) {
      const scratch = cloneAccumulator(bucket);
      applyAggregateDelta(scratch, bucketDelta, 'reviewDelta');
    }
    for (const bucket of monthBucketsTarget) {
      const scratch = cloneAccumulator(bucket);
      applyAggregateDelta(scratch, bucketDelta, 'reviewDelta');
    }
    const cumulativeScratch = cloneAccumulator(cumulative);
    applyAggregateDelta(cumulativeScratch, cumulativeDelta, 'cumulative');

    for (const bucket of dayBucketsTarget) {
      applyAggregateDelta(bucket, bucketDelta, bucket.periodId);
    }
    for (const bucket of monthBucketsTarget) {
      applyAggregateDelta(bucket, bucketDelta, bucket.periodId);
    }
    applyAggregateDelta(cumulative, cumulativeDelta, 'cumulative');

    const markers = reviewMarkersFor(normalized.profileVersions, normalized.terminalTick);
    const intervals = normalized.controlIntervals.map((interval) => ({
      mode: interval.mode,
      startTick: interval.startTick,
      endTick: interval.endTick,
      recordedTick: normalized.reportedTick,
    }));
    for (const bucket of [...dayBucketsTarget, ...monthBucketsTarget]) {
      for (const marker of markers) addMarkerToBucket(bucket, marker);
      for (const interval of intervals) addControlIntervalToBucket(bucket, interval);
    }

    const revision = normalized.revision;
    const nextRecord = {
      category: 'REVIEW',
      rideId: normalized.rideId,
      reviewId: normalized.reviewId,
      revision,
      rating: normalized.rating,
      terminalTick: normalized.terminalTick,
      dayPeriodId,
      monthPeriodId,
    };
    idempotencySet(key, nextRecord);
    if (isInitialReview || (existingState === null && delta.reviewCountDelta === 1)) {
      counters.reviewsAccepted += 1;
    } else {
      counters.reviewReissuesApplied += 1;
    }
    tickVar = normalized.reportedTick;
    enforceCapacity();
    return resultBase(
      'KPI_REVIEW_RESULT',
      KPI_OUTCOME_STATUSES.ACCEPTED,
      null,
      {
        rideId: normalized.rideId,
        revision,
        terminalTick: normalized.terminalTick,
        reportedTick: normalized.reportedTick,
        rating: normalized.rating,
        dayPeriodId,
        monthPeriodId,
        delta: {
          reviewCountDelta: delta.reviewCountDelta,
          ratingSumDelta: delta.ratingSumDelta,
          histogramDelta: delta.histogramDelta.slice(),
          terminalTick: normalized.terminalTick,
          reportedTick: normalized.reportedTick,
        },
      },
    );
  }

  function applyReview(input) {
    assertLive();
    inspectPlainRecord(input, 'reviewInput', ERROR_REASON.INVALID_REVIEW);
    if (hasOwn(input, 'status') || input.kind === 'REVIEW_RESULT') {
      return ingestReviewResult(input);
    }
    const normalized = normalizeReviewInput(input);
    return applyReviewInternal(normalized, null);
  }

  function ingestReviewResult(result) {
    assertLive();
    inspectPlainRecord(result, 'reviewResult', ERROR_REASON.INVALID_REVIEW_RESULT);
    const status = result.status;
    if (typeof status !== 'string') {
      fail(ERROR_REASON.INVALID_REVIEW_RESULT, 'reviewResult.status: expected a string');
    }
    if (status === 'RECORDED' || status === 'REISSUED') {
      if (!hasOwn(result, 'review') || result.review === null) {
        fail(ERROR_REASON.INVALID_REVIEW_RESULT, 'reviewResult.review: required for RECORDED/REISSUED');
      }
      const normalized = normalizeReviewInput(result.review);
      const delta = hasOwn(result, 'delta') && result.delta !== null
        ? normalizeReviewDelta(result.delta)
        : null;
      return applyReviewInternal(normalized, delta);
    }
    if (status === 'DUPLICATE') {
      let rideId = null;
      if (hasOwn(result, 'rideId')) rideId = readBoundedString(result.rideId, 'reviewResult.rideId');
      else if (hasOwn(result, 'review') && result.review) rideId = readOptionalBoundedString(result.review.rideId, 'reviewResult.review.rideId');
      counters.reviewDuplicates += 1;
      return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        conflict: result.conflict === true,
        rideId,
        revision: hasOwn(result, 'review') && result.review ? result.review.revision ?? null : null,
        terminalTick: hasOwn(result, 'review') && result.review ? result.review.tick ?? null : null,
        reportedTick: hasOwn(result, 'review') && result.review ? result.review.updatedTick ?? null : null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (status === 'SKIPPED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_SKIPPED);
      counters.reviewsSkipped += 1;
      lastRefusal = deepFreeze({
        kind: 'REVIEW',
        reason,
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
      });
      return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.SKIPPED, reason, {
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
        revision: null,
        terminalTick: null,
        reportedTick: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (status === 'REJECTED') {
      const reason = mapSourceReason(result.reason, KPI_RESULT_REASONS.SOURCE_REJECTED);
      counters.reviewsRejected += 1;
      lastRefusal = deepFreeze({
        kind: 'REVIEW',
        reason,
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
      });
      return resultBase('KPI_REVIEW_RESULT', KPI_OUTCOME_STATUSES.REJECTED, reason, {
        rideId: hasOwn(result, 'rideId') ? result.rideId : null,
        revision: null,
        terminalTick: null,
        reportedTick: null,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    fail(ERROR_REASON.INVALID_REVIEW_RESULT, `reviewResult.status: unknown status ${status}`);
  }

  /* ---- Exposure ---- */

  function parseExposureInput(input) {
    inspectPlainRecord(input, 'exposure', ERROR_REASON.INVALID_EXPOSURE);
    checkAllowedKeys(
      input,
      new Set(['exposureId', 'rideId', 'fromTick', 'toTick', 'certified', 'source']),
      'exposure',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    requireFields(input, ['fromTick', 'toTick'], 'exposure', ERROR_REASON.INVALID_EXPOSURE);
    const fromTick = readNonNegativeSafeInteger(input.fromTick, 'exposure.fromTick', ERROR_REASON.INVALID_EXPOSURE);
    const toTick = readNonNegativeSafeInteger(input.toTick, 'exposure.toTick', ERROR_REASON.INVALID_EXPOSURE);
    if (toTick <= fromTick) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure: toTick must exceed fromTick');
    }
    if (fromTick < epochStartTick) {
      fail(ERROR_REASON.STALE_TICK, 'exposure.fromTick: precedes epochStartTick');
    }
    const exposureId = hasOwn(input, 'exposureId')
      ? readOptionalBoundedString(input.exposureId, 'exposure.exposureId')
      : null;
    const rideId = hasOwn(input, 'rideId')
      ? readOptionalBoundedString(input.rideId, 'exposure.rideId')
      : null;
    let certified = true;
    if (hasOwn(input, 'certified')) {
      certified = readBoolean(input.certified, 'exposure.certified', ERROR_REASON.INVALID_EXPOSURE);
    }
    let source = KPI_EXPOSURE_SOURCES.AUTHORITATIVE_STEP;
    if (hasOwn(input, 'source')) {
      if (typeof input.source !== 'string' || !EXPOSURE_SOURCE_SET.has(input.source)) {
        fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.source: expected AUTHORITATIVE_STEP or CERTIFIED_RIDE');
      }
      source = input.source;
    }
    if (source === KPI_EXPOSURE_SOURCES.CERTIFIED_RIDE && rideId === null) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.rideId: required for CERTIFIED_RIDE source');
    }
    return { exposureId, rideId, fromTick, toTick, certified, source };
  }

  function exposureFingerprint(parsed) {
    return {
      category: 'EXPOSURE',
      exposureId: parsed.exposureId,
      rideId: parsed.rideId,
      fromTick: parsed.fromTick,
      toTick: parsed.toTick,
      certified: parsed.certified,
      source: parsed.source,
    };
  }

  function exposureDuplicateResult(parsed, conflict) {
    return resultBase('KPI_EXPOSURE_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
      conflict,
      exposureId: parsed.exposureId,
      rideId: parsed.rideId,
      fromTick: parsed.fromTick,
      toTick: parsed.toTick,
      ticks: parsed.toTick - parsed.fromTick,
      certified: parsed.certified,
      source: parsed.source,
      dayPeriodIds: EMPTY,
      monthPeriodIds: EMPTY,
      delta: { exposureTicks: 0, exposureUncertifiedTicks: 0 },
    });
  }

  function recordExposure(input) {
    assertLive();
    const parsed = parseExposureInput(input);
    const explicitKey = parsed.exposureId !== null
      ? `exposure:${parsed.exposureId}`
      : parsed.source === KPI_EXPOSURE_SOURCES.CERTIFIED_RIDE
        ? `ride-exposure:${parsed.rideId}:${parsed.fromTick}:${parsed.toTick}`
        : null;
    if (explicitKey !== null) {
      const existing = idempotencyGet(explicitKey);
      if (existing) {
        if (existing.category !== 'EXPOSURE') {
          fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for exposure');
        }
        if (!plainEqual(existing, exposureFingerprint(parsed))) {
          fail(ERROR_REASON.EXPOSURE_ID_CONFLICT, 'exposure.exposureId: conflicting reuse');
        }
        counters.duplicateExposures += 1;
        return exposureDuplicateResult(parsed, false);
      }
    } else if (lastExposure !== null
      && lastExposure.fromTick === parsed.fromTick
      && lastExposure.toTick === parsed.toTick
      && lastExposure.certified === parsed.certified
      && lastExposure.source === parsed.source
      && lastExposure.rideId === parsed.rideId) {
      counters.duplicateExposures += 1;
      return exposureDuplicateResult(parsed, false);
    }
    if (parsed.fromTick < exposureWatermark) {
      fail(ERROR_REASON.EXPOSURE_OVERLAP, 'exposure: interval overlaps or precedes recorded exposure');
    }

    const firstDayIndex = Math.floor((parsed.fromTick - epochStartTick) / config.dayTicks);
    const lastDayIndex = Math.floor((parsed.toTick - 1 - epochStartTick) / config.dayTicks);
    const spanDays = lastDayIndex - firstDayIndex + 1;
    if (spanDays > maxDays) {
      fail(
        ERROR_REASON.EXPOSURE_INTERVAL_TOO_LARGE,
        `exposure: interval spans ${spanDays} day periods, exceeding capacity ${maxDays}`,
      );
    }
    const dayPeriods = [];
    for (let index = firstDayIndex; index <= lastDayIndex; index += 1) {
      dayPeriods.push(slotPeriod(KPI_PERIOD_KINDS.DAY, index));
    }
    const monthIndexes = [];
    const seenMonths = new Set();
    for (const day of dayPeriods) {
      if (seenMonths.has(day.monthIndex)) continue;
      seenMonths.add(day.monthIndex);
      monthIndexes.push(day.monthIndex);
    }
    const monthPeriods = monthIndexes.map((index) => slotPeriod(KPI_PERIOD_KINDS.MONTH, index));

    const planned = planPeriods(dayPeriods, monthPeriods);
    if (planned.refusal) {
      counters.exposuresRejected += 1;
      notePlanRefusal('EXPOSURE', planned.refusal, {
        exposureId: parsed.exposureId,
        fromTick: parsed.fromTick,
        toTick: parsed.toTick,
      });
      return resultBase('KPI_EXPOSURE_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        exposureId: parsed.exposureId,
        rideId: parsed.rideId,
        fromTick: parsed.fromTick,
        toTick: parsed.toTick,
        ticks: parsed.toTick - parsed.fromTick,
        certified: parsed.certified,
        source: parsed.source,
        dayPeriodIds: EMPTY,
        monthPeriodIds: EMPTY,
        delta: { exposureTicks: 0, exposureUncertifiedTicks: 0 },
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const intervals = [];
    const dayBucketsByPeriod = new Map();
    for (let index = 0; index < dayPeriods.length; index += 1) {
      const period = dayPeriods[index];
      const overlap = Math.min(parsed.toTick, period.endTick) - Math.max(parsed.fromTick, period.startTick);
      if (overlap <= 0) continue;
      dayBucketsByPeriod.set(period.periodId, { bucket: days[index], ticks: overlap });
      intervals.push({ period, ticks: overlap });
    }
    const certifiedTicks = parsed.certified ? parsed.toTick - parsed.fromTick : 0;
    const uncertifiedTicks = parsed.certified ? 0 : parsed.toTick - parsed.fromTick;

    const applyExposureDelta = (bucket, ticks, isDayBucket) => {
      if (parsed.certified) {
        applyAggregateDelta(bucket, { eventCount: 1, exposureTicks: ticks }, bucket.periodId);
      } else {
        applyAggregateDelta(
          bucket,
          { eventCount: 1, exposureUncertifiedTicks: ticks, exposureUncertifiedCount: 1 },
          bucket.periodId,
        );
      }
      return isDayBucket;
    };
    for (const interval of intervals) {
      const dayEntry = dayBucketsByPeriod.get(interval.period.periodId);
      if (dayEntry && dayEntry.bucket) applyExposureDelta(dayEntry.bucket, interval.ticks, true);
    }
    for (const monthPeriod of monthPeriods) {
      const monthBucket = monthBuckets.get(monthPeriod.periodId);
      if (!monthBucket) continue;
      const overlap = Math.min(parsed.toTick, monthPeriod.endTick)
        - Math.max(parsed.fromTick, monthPeriod.startTick);
      if (overlap <= 0) continue;
      applyExposureDelta(monthBucket, overlap, false);
    }
    const cumulativeDelta = parsed.certified
      ? { eventCount: 1, exposureTicks: certifiedTicks }
      : {
        eventCount: 1,
        exposureUncertifiedTicks: uncertifiedTicks,
        exposureUncertifiedCount: 1,
      };
    applyAggregateDelta(cumulative, cumulativeDelta, 'cumulative');

    const fingerprint = exposureFingerprint(parsed);
    if (explicitKey !== null) idempotencySet(explicitKey, fingerprint);
    exposureWatermark = parsed.toTick;
    lastExposure = {
      fromTick: parsed.fromTick,
      toTick: parsed.toTick,
      certified: parsed.certified,
      source: parsed.source,
      rideId: parsed.rideId,
    };
    counters.exposuresAccepted += 1;
    if (!parsed.certified) counters.uncertifiedExposures += 1;
    enforceCapacity();
    return resultBase('KPI_EXPOSURE_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      exposureId: parsed.exposureId,
      rideId: parsed.rideId,
      fromTick: parsed.fromTick,
      toTick: parsed.toTick,
      ticks: parsed.toTick - parsed.fromTick,
      certified: parsed.certified,
      source: parsed.source,
      dayPeriodIds: freezeArray(intervals.map((entry) => entry.period.periodId)),
      monthPeriodIds: freezeArray(monthPeriods.map((period) => period.periodId)),
      delta: {
        exposureTicks: certifiedTicks,
        exposureUncertifiedTicks: uncertifiedTicks,
      },
    });
  }

  function recordExposureStep(tickInput, stepOptionsInput) {
    assertLive();
    const stepTick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
    if (stepTick === Number.MAX_SAFE_INTEGER) {
      fail(ERROR_REASON.INVALID_TICK, 'tick: step interval overflows safe integer');
    }
    const stepOptions = stepOptionsInput === undefined ? {} : stepOptionsInput;
    inspectPlainRecord(stepOptions, 'stepOptions', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(
      stepOptions,
      new Set(['certified', 'source', 'exposureId', 'rideId']),
      'stepOptions',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    return recordExposure({
      fromTick: stepTick,
      toTick: stepTick + 1,
      ...(hasOwn(stepOptions, 'certified') ? { certified: stepOptions.certified } : {}),
      ...(hasOwn(stepOptions, 'source') ? { source: stepOptions.source } : {}),
      ...(hasOwn(stepOptions, 'exposureId') ? { exposureId: stepOptions.exposureId } : {}),
      ...(hasOwn(stepOptions, 'rideId') ? { rideId: stepOptions.rideId } : {}),
    });
  }

  /* ---- Profile activation markers and control intervals ---- */

  function markerIdFor(profileId, versionId, activatedTick) {
    const versionPart = versionId === null ? '-' : versionId;
    return `profile-activation:${profileId}:${versionPart}:${activatedTick}`;
  }

  function applyProfileActivation(input) {
    assertLive();
    inspectPlainRecord(input, 'profileActivation', ERROR_REASON.INVALID_PROFILE_MARKER);
    checkAllowedKeys(
      input,
      new Set(['profileId', 'versionId', 'checksum', 'activatedTick', 'tick']),
      'profileActivation',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    requireFields(input, ['profileId', 'versionId'], 'profileActivation');
    const profileId = readBoundedString(input.profileId, 'profileActivation.profileId');
    const versionId = readBoundedString(input.versionId, 'profileActivation.versionId');
    const checksum = hasOwn(input, 'checksum')
      ? readOptionalBoundedString(input.checksum, 'profileActivation.checksum')
      : null;
    const eventTick = hasOwn(input, 'tick')
      ? readNonNegativeSafeInteger(input.tick, 'profileActivation.tick', ERROR_REASON.INVALID_TICK)
      : hasOwn(input, 'activatedTick')
        ? readNonNegativeSafeInteger(input.activatedTick, 'profileActivation.activatedTick', ERROR_REASON.INVALID_TICK)
        : fail(ERROR_REASON.MISSING_FIELD, 'profileActivation.tick: is required');
    const activatedTick = hasOwn(input, 'activatedTick') && input.activatedTick !== null
      ? readNonNegativeSafeInteger(input.activatedTick, 'profileActivation.activatedTick', ERROR_REASON.INVALID_TICK)
      : eventTick;
    const markerId = markerIdFor(profileId, versionId, activatedTick);
    if (markerId.length > LIMITS.maxMarkerIdCodeUnits) {
      fail(ERROR_REASON.INVALID_PROFILE_MARKER, 'profileActivation: marker identity exceeds bounds');
    }
    const fingerprint = {
      category: 'PROFILE_ACTIVATION',
      markerId,
      profileId,
      versionId,
      checksum,
      activatedTick,
      tick: eventTick,
    };
    const identity = { markerId, profileId, versionId, checksum, activatedTick };
    const key = `profile-activation:${markerId}`;
    const existing = idempotencyGet(key);
    if (existing) {
      if (existing.category !== 'PROFILE_ACTIVATION') {
        fail(ERROR_REASON.INVALID_INPUT, 'idempotency key collision for profile activation');
      }
      const existingIdentity = {
        markerId: existing.markerId,
        profileId: existing.profileId,
        versionId: existing.versionId,
        checksum: existing.checksum,
        activatedTick: existing.activatedTick,
      };
      if (!plainEqual(existingIdentity, identity)) {
        fail(ERROR_REASON.MARKER_ID_CONFLICT, 'profileActivation: conflicting marker identity');
      }
      counters.profileMarkerDuplicates += 1;
      return resultBase('KPI_PROFILE_ACTIVATION_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        markerId,
        profileId,
        versionId,
        activatedTick,
        tick: eventTick,
        dayPeriodId: null,
        monthPeriodId: null,
      });
    }
    if (eventTick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'profileActivation.tick: precedes current authoritative tick');
    }
    const dayPeriod = dayPeriodAt(eventTick);
    const monthPeriod = monthPeriodAt(eventTick);
    const existingMonth = monthBuckets.get(monthPeriod.periodId) ?? null;
    const existingDay = dayBuckets.get(dayPeriod.periodId) ?? null;
    const alreadyPresent = (existingMonth && existingMonth.profileActivationMarkers.some((m) => m.markerId === markerId))
      || (existingDay && existingDay.profileActivationMarkers.some((m) => m.markerId === markerId));
    if (alreadyPresent) {
      idempotencySet(key, fingerprint);
      counters.profileMarkerDuplicates += 1;
      return resultBase('KPI_PROFILE_ACTIVATION_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        markerId,
        profileId,
        versionId,
        activatedTick,
        tick: eventTick,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const planned = planPeriods([dayPeriod], [monthPeriod]);
    if (planned.refusal) {
      counters.profileMarkersRejected += 1;
      notePlanRefusal('PROFILE_ACTIVATION', planned.refusal, { markerId, tick: eventTick });
      return resultBase('KPI_PROFILE_ACTIVATION_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        markerId,
        profileId,
        versionId,
        activatedTick,
        tick: eventTick,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const marker = {
      markerId,
      profileId,
      versionId,
      checksum,
      activatedTick,
      recordedTick: eventTick,
      source: 'PROFILE_ACTIVATION',
    };
    for (const bucket of [...days, ...months]) {
      addMarkerToBucket(bucket, marker);
      applyAggregateDelta(bucket, { eventCount: 1 }, bucket.periodId);
    }
    applyAggregateDelta(cumulative, { eventCount: 1 }, 'cumulative');
    idempotencySet(key, fingerprint);
    counters.profileMarkersAccepted += 1;
    tickVar = eventTick;
    enforceCapacity();
    return resultBase('KPI_PROFILE_ACTIVATION_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      markerId,
      profileId,
      versionId,
      activatedTick,
      tick: eventTick,
      dayPeriodId: dayPeriod.periodId,
      monthPeriodId: monthPeriod.periodId,
    });
  }

  function applyControlInterval(input) {
    assertLive();
    inspectPlainRecord(input, 'controlInterval', ERROR_REASON.INVALID_CONTROL_INTERVAL);
    checkAllowedKeys(
      input,
      new Set(['mode', 'startTick', 'endTick', 'tick']),
      'controlInterval',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    requireFields(input, ['mode', 'startTick', 'endTick'], 'controlInterval');
    if (typeof input.mode !== 'string' || !CONTROL_MODE_SET.has(input.mode)) {
      fail(ERROR_REASON.INVALID_CONTROL_INTERVAL, 'controlInterval.mode: expected AUTO, MANUAL or LEARNING');
    }
    const startTick = readNonNegativeSafeInteger(input.startTick, 'controlInterval.startTick', ERROR_REASON.INVALID_CONTROL_INTERVAL);
    const endTick = readNonNegativeSafeInteger(input.endTick, 'controlInterval.endTick', ERROR_REASON.INVALID_CONTROL_INTERVAL);
    if (startTick > endTick) {
      fail(ERROR_REASON.INVALID_CONTROL_INTERVAL, 'controlInterval: startTick exceeds endTick');
    }
    const eventTick = hasOwn(input, 'tick')
      ? readNonNegativeSafeInteger(input.tick, 'controlInterval.tick', ERROR_REASON.INVALID_TICK)
      : endTick;
    if (eventTick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'controlInterval.tick: precedes current authoritative tick');
    }
    const dayPeriod = dayPeriodAt(eventTick);
    const monthPeriod = monthPeriodAt(eventTick);
    const intervalKey = `${input.mode}:${startTick}:${endTick}`;
    const existingMonth = monthBuckets.get(monthPeriod.periodId) ?? null;
    const existingDay = dayBuckets.get(dayPeriod.periodId) ?? null;
    const inBucket = (bucket) => bucket && bucket.controlIntervals.some(
      (entry) => `${entry.mode}:${entry.startTick}:${entry.endTick}` === intervalKey,
    );
    if (inBucket(existingMonth) || inBucket(existingDay)) {
      counters.controlIntervalDuplicates += 1;
      return resultBase('KPI_CONTROL_INTERVAL_RESULT', KPI_OUTCOME_STATUSES.DUPLICATE, KPI_RESULT_REASONS.DUPLICATE, {
        intervalKey,
        mode: input.mode,
        startTick,
        endTick,
        tick: eventTick,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const planned = planPeriods([dayPeriod], [monthPeriod]);
    if (planned.refusal) {
      counters.controlIntervalsRejected += 1;
      notePlanRefusal('CONTROL_INTERVAL', planned.refusal, { intervalKey, tick: eventTick });
      return resultBase('KPI_CONTROL_INTERVAL_RESULT', KPI_OUTCOME_STATUSES.REJECTED, planned.refusal, {
        intervalKey,
        mode: input.mode,
        startTick,
        endTick,
        tick: eventTick,
        dayPeriodId: dayPeriod.periodId,
        monthPeriodId: monthPeriod.periodId,
      });
    }
    const { days, months } = materializePlan(planned.plans);
    const interval = {
      mode: input.mode,
      startTick,
      endTick,
      recordedTick: eventTick,
    };
    for (const bucket of [...days, ...months]) {
      addControlIntervalToBucket(bucket, interval);
      applyAggregateDelta(bucket, { eventCount: 1 }, bucket.periodId);
    }
    applyAggregateDelta(cumulative, { eventCount: 1 }, 'cumulative');
    counters.controlIntervalsAccepted += 1;
    tickVar = eventTick;
    enforceCapacity();
    return resultBase('KPI_CONTROL_INTERVAL_RESULT', KPI_OUTCOME_STATUSES.ACCEPTED, null, {
      intervalKey,
      mode: input.mode,
      startTick,
      endTick,
      tick: eventTick,
      dayPeriodId: dayPeriod.periodId,
      monthPeriodId: monthPeriod.periodId,
    });
  }

  /* ---- Clock / series ---- */

  function setTick(tickInput) {
    assertLive();
    const nextTick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
    if (nextTick < epochStartTick) {
      fail(ERROR_REASON.INVALID_TICK, 'tick: precedes epochStartTick');
    }
    if (nextTick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes current authoritative tick');
    }
    tickVar = nextTick;
    return deepFreeze({
      tick: tickVar,
      epochIndex,
      epochStartTick,
      date: economyDateAtTick(tickVar, currentCalendarOptions()),
    });
  }

  function reconfigure(input = {}) {
    assertLive();
    inspectPlainRecord(input, 'reconfigure', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(
      input,
      new Set(['clockConfig', 'epochStartTick', 'epochIndex', 'tick']),
      'reconfigure',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    const hasClockConfig = hasOwn(input, 'clockConfig');
    const hasEpochStart = hasOwn(input, 'epochStartTick');
    const hasEpochIndex = hasOwn(input, 'epochIndex');
    const hasTick = hasOwn(input, 'tick');
    const nextTick = hasTick
      ? readNonNegativeSafeInteger(input.tick, 'reconfigure.tick', ERROR_REASON.INVALID_TICK)
      : tickVar;
    if (nextTick < tickVar) fail(ERROR_REASON.STALE_TICK, 'reconfigure.tick: precedes current tick');
    const nextConfig = resolveClockConfig(hasClockConfig ? input.clockConfig : config);
    const nextEpochStartTick = hasEpochStart
      ? readNonNegativeSafeInteger(input.epochStartTick, 'reconfigure.epochStartTick', ERROR_REASON.INVALID_TICK)
      : (hasClockConfig || hasEpochIndex)
        ? nextTick
        : epochStartTick;
    let nextEpochIndex = epochIndex;
    if (hasEpochIndex) {
      nextEpochIndex = readNonNegativeSafeInteger(input.epochIndex, 'reconfigure.epochIndex', ERROR_REASON.INVALID_TICK);
    } else if (hasClockConfig || hasEpochStart) {
      nextEpochIndex = epochIndex + 1;
    }
    if (nextTick < nextEpochStartTick) {
      fail(ERROR_REASON.INVALID_TICK, 'reconfigure.tick: precedes epochStartTick');
    }
    if (nextConfig.configId === config.configId
      && nextEpochStartTick === epochStartTick
      && nextEpochIndex === epochIndex) {
      fail(ERROR_REASON.CONFIG_UNCHANGED, 'reconfigure: calendar configuration is unchanged');
    }
    const previous = {
      configId: config.configId,
      economyClockVersion: config.clockVersion,
      epochStartTick,
      epochIndex,
    };
    config = nextConfig;
    epochStartTick = nextEpochStartTick;
    epochIndex = nextEpochIndex;
    tickVar = nextTick;
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      reconfigured: true,
      previous,
      current: {
        configId: config.configId,
        economyClockVersion: config.clockVersion,
        epochStartTick,
        epochIndex,
        clockConfig: config,
      },
      tick: tickVar,
      epochStartTick,
      epochIndex,
      configId: config.configId,
      economyClockVersion: config.clockVersion,
      historyScans: 0,
    });
  }

  /* ---- Read models ---- */

  function readDayAt(tickInput) {
    assertLive();
    const tick = resolveQueryTick(tickInput);
    const period = dayPeriodAt(tick);
    const bucket = dayBuckets.get(period.periodId) ?? null;
    readCounters.bucketReads += 1;
    return bucket
      ? deepFreeze(buildBucketReadModel(bucket, tick, config))
      : deepFreeze(buildBucketNoDataReadModel(period, period.periodId, tick, config));
  }

  function readMonthAt(tickInput) {
    assertLive();
    const tick = resolveQueryTick(tickInput);
    const period = monthPeriodAt(tick);
    const bucket = monthBuckets.get(period.periodId) ?? null;
    readCounters.bucketReads += 1;
    return bucket
      ? deepFreeze(buildBucketReadModel(bucket, tick, config))
      : deepFreeze(buildBucketNoDataReadModel(period, period.periodId, tick, config));
  }

  function getDay(tickInput) {
    assertLive();
    const tick = resolveQueryTick(tickInput);
    const period = dayPeriodAt(tick);
    const bucket = dayBuckets.get(period.periodId) ?? null;
    if (!bucket) return null;
    readCounters.bucketReads += 1;
    return deepFreeze(buildBucketReadModel(bucket, tick, config));
  }

  function getMonth(tickInput) {
    assertLive();
    const tick = resolveQueryTick(tickInput);
    const period = monthPeriodAt(tick);
    const bucket = monthBuckets.get(period.periodId) ?? null;
    if (!bucket) return null;
    readCounters.bucketReads += 1;
    return deepFreeze(buildBucketReadModel(bucket, tick, config));
  }

  function getBucket(periodIdInput) {
    assertLive();
    const periodId = readBoundedString(periodIdInput, 'periodId', 2048);
    const bucket = dayBuckets.get(periodId) ?? monthBuckets.get(periodId) ?? null;
    if (!bucket) return null;
    readCounters.bucketReads += 1;
    const reportTick = Math.max(tickVar, bucket.startTick);
    return deepFreeze(buildBucketReadModel(bucket, reportTick, {
      dayTicks: bucket.dayTicks,
      monthTicks: bucket.monthTicks,
      daysPerMonth: bucket.daysPerMonth,
    }));
  }

  function resolveHistoryOptions(optionsInput, kind) {
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(['window', 'endTick']), 'options', ERROR_REASON.UNKNOWN_FIELD);
    const defaultWindow = kind === KPI_PERIOD_KINDS.MONTH
      ? LIMITS.defaultMonthHistoryWindow
      : LIMITS.defaultDayHistoryWindow;
    const maxWindow = kind === KPI_PERIOD_KINDS.MONTH
      ? LIMITS.maxMonthHistoryWindow
      : LIMITS.maxDayHistoryWindow;
    let window = defaultWindow;
    if (hasOwn(options, 'window')) {
      window = readPositiveSafeInteger(options.window, 'options.window', ERROR_REASON.INVALID_HISTORY_WINDOW);
      if (window > maxWindow) {
        fail(ERROR_REASON.INVALID_HISTORY_WINDOW, `options.window: maximum is ${maxWindow}`);
      }
    }
    const endTick = hasOwn(options, 'endTick')
      ? resolveQueryTick(options.endTick, 'options.endTick')
      : tickVar;
    return { window, endTick };
  }

  function buildHistory(kind, optionsInput) {
    assertLive();
    const { window, endTick } = resolveHistoryOptions(optionsInput, kind);
    const currentPeriod = kind === KPI_PERIOD_KINDS.MONTH
      ? monthPeriodAt(endTick)
      : dayPeriodAt(endTick);
    const totalElapsed = currentPeriod.periodIndex + 1;
    const slots = Math.min(window, totalElapsed);
    const startIndex = currentPeriod.periodIndex - slots + 1;
    const entries = [];
    const map = kind === KPI_PERIOD_KINDS.MONTH ? monthBuckets : dayBuckets;
    let presentCount = 0;
    for (let index = startIndex; index <= currentPeriod.periodIndex; index += 1) {
      const period = slotPeriod(kind, index);
      const bucket = map.get(period.periodId) ?? null;
      if (bucket) {
        presentCount += 1;
        entries.push(deepFreeze(buildBucketReadModel(bucket, endTick, config)));
      } else {
        entries.push(deepFreeze(buildBucketNoDataReadModel(period, period.periodId, endTick, config)));
      }
    }
    readCounters.historyWindows += 1;
    readCounters.bucketReads += entries.length;
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tickHz: KPI_TICK_HZ,
      kind: kind === KPI_PERIOD_KINDS.MONTH ? 'KPI_MONTH_HISTORY' : 'KPI_DAY_HISTORY',
      periodKind: kind,
      window,
      endTick,
      reportTick: endTick,
      economyClockVersion: config.clockVersion,
      configId: config.configId,
      epochIndex,
      epochStartTick,
      totalElapsedPeriods: totalElapsed,
      startIndex,
      endIndex: currentPeriod.periodIndex,
      presentCount,
      noDataCount: entries.length - presentCount,
      entries: freezeArray(entries),
      historyScans: 0,
    });
  }

  function monthHistory(optionsInput) {
    return buildHistory(KPI_PERIOD_KINDS.MONTH, optionsInput);
  }

  function dayHistory(optionsInput) {
    return buildHistory(KPI_PERIOD_KINDS.DAY, optionsInput);
  }

  function totals() {
    assertLive();
    readCounters.cumulativeTotalsReads += 1;
    const extras = {
      retainedDays: dayBuckets.size,
      retainedMonths: monthBuckets.size,
      maxDays,
      maxMonths,
    };
    if (cumulative.eventCount === 0) {
      return deepFreeze(buildNoDataTotalsReadModel('KPI_TOTALS', extras));
    }
    return deepFreeze(buildAvailableTotalsReadModel(cumulative, 'KPI_TOTALS', extras));
  }

  function windowTotals(optionsInput) {
    assertLive();
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(['kind', 'window', 'endTick']), 'options', ERROR_REASON.UNKNOWN_FIELD);
    let kind = KPI_PERIOD_KINDS.MONTH;
    if (hasOwn(options, 'kind')) {
      if (options.kind !== KPI_PERIOD_KINDS.DAY && options.kind !== KPI_PERIOD_KINDS.MONTH) {
        fail(ERROR_REASON.INVALID_BUCKET_KIND, 'options.kind: expected DAY or MONTH');
      }
      kind = options.kind;
    }
    const history = buildHistory(kind, {
      ...(hasOwn(options, 'window') ? { window: options.window } : {}),
      ...(hasOwn(options, 'endTick') ? { endTick: options.endTick } : {}),
    });
    const aggregated = aggregateReadModelEntries(history.entries, 'KPI_WINDOW_TOTALS', {
      periodKind: kind,
      window: history.window,
      endTick: history.endTick,
      startIndex: history.startIndex,
      endIndex: history.endIndex,
      totalElapsedPeriods: history.totalElapsedPeriods,
      historyScans: 0,
    });
    return aggregated;
  }

  function roundHalfAwayFromZero(numerator, denominator) {
    const negative = numerator < 0n;
    const abs = negative ? -numerator : numerator;
    const rounded = (abs * 2n + denominator) / (2n * denominator);
    const signed = negative ? -rounded : rounded;
    if (signed > BigInt(MAX_MINOR) || signed < -BigInt(MAX_MINOR)) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'projection: exceeds minor-unit bounds');
    }
    return Number(signed);
  }

  function projection(optionsInput = {}) {
    assertLive();
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'projection options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(['tick']), 'projection options', ERROR_REASON.UNKNOWN_FIELD);
    const queryTick = hasOwn(options, 'tick') ? resolveQueryTick(options.tick) : tickVar;
    const monthPeriod = monthPeriodAt(queryTick);
    const bucket = monthBuckets.get(monthPeriod.periodId) ?? null;
    const completeness = queryTick < monthPeriod.endTick
      ? KPI_COMPLETENESS.PARTIAL
      : KPI_COMPLETENESS.COMPLETE;
    const partial = completeness === KPI_COMPLETENESS.PARTIAL;
    const observedTicks = Math.max(
      0,
      Math.min(queryTick, monthPeriod.endTick) - monthPeriod.startTick,
    );
    const observedSeconds = observedTicks / TICK_HZ;
    const observedDays = observedTicks / config.dayTicks;
    const monthTicks = monthPeriod.durationTicks;
    const thresholds = {
      minTerminalRides: KPI_PROJECTION_MIN_TERMINAL_RIDES,
      minExposureSeconds: KPI_PROJECTION_MIN_EXPOSURE_SECONDS,
      minExposureTicks: KPI_PROJECTION_MIN_EXPOSURE_TICKS,
      roundingMode: KPI_PROJECTION_ROUNDING_MODE,
    };
    const base = {
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tickHz: KPI_TICK_HZ,
      kind: 'KPI_PROJECTION',
      currency: KPI_CURRENCY,
      currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
      monthPeriodId: monthPeriod.periodId,
      monthIndex: monthPeriod.monthIndex,
      monthNumber: monthPeriod.monthNumber,
      dayIndex: monthPeriod.dayIndex,
      epochIndex: monthPeriod.epochIndex,
      startTick: monthPeriod.startTick,
      endTick: monthPeriod.endTick,
      economyClockVersion: monthPeriod.economyClockVersion,
      configId: monthPeriod.configId,
      reportTick: queryTick,
      completeness,
      partial,
      comparableAsFullMonth: !partial,
      partialNoteCode: partial ? 'PARTIAL_MONTH_OBSERVED_ONLY' : null,
      observedTicks,
      observedSeconds,
      observedDays,
      monthTicks,
      monthSeconds: monthTicks / TICK_HZ,
      monthDays: config.daysPerMonth,
      thresholds,
      replacesRealizedRevenue: false,
      formula: 'realizedRevenue * monthTicks / observedTicks',
      historyScans: 0,
    };
    readCounters.projections += 1;
    if (!bucket) {
      return deepFreeze({
        ...base,
        state: KPI_PROJECTION_STATES.INSUFFICIENT_DATA,
        reason: KPI_PROJECTION_REASONS.NO_MONTH,
        reasons: freezeArray([KPI_PROJECTION_REASONS.NO_MONTH]),
        realizedRevenueState: KPI_BUCKET_STATES.NO_DATA,
        realizedRevenueMinorUnits: null,
        realizedRevenue: {
          id: 'realizedRevenue',
          unit: 'minorUnits',
          currency: KPI_CURRENCY,
          state: KPI_BUCKET_STATES.NO_DATA,
          value: null,
          reason: KPI_PROJECTION_REASONS.NO_MONTH,
        },
        projectedMonthlyRevenueState: KPI_PROJECTION_STATES.INSUFFICIENT_DATA,
        projectedMonthlyRevenueMinorUnits: null,
        projectedMonthlyRevenue: null,
        observed: {
          terminalRides: 0,
          completedRides: 0,
          failedRides: 0,
          cancelledRides: 0,
          exposureTicks: 0,
          exposureSeconds: 0,
        },
        missing: freezeArray([{
          reason: KPI_PROJECTION_REASONS.NO_MONTH,
          observed: 0,
          required: 1,
          unit: 'month',
        }]),
      });
    }
    const terminalRides = bucket.completedRides + bucket.failedRides + bucket.cancelledRides;
    const reasons = [];
    const missing = [];
    if (observedTicks <= 0) {
      reasons.push(KPI_PROJECTION_REASONS.NO_MONTH);
      missing.push({
        reason: KPI_PROJECTION_REASONS.NO_MONTH,
        observed: observedTicks,
        required: 1,
        unit: 'ticks',
      });
    } else {
      if (terminalRides < KPI_PROJECTION_MIN_TERMINAL_RIDES) {
        reasons.push(KPI_PROJECTION_REASONS.FEW_RIDES);
        missing.push({
          reason: KPI_PROJECTION_REASONS.FEW_RIDES,
          observed: terminalRides,
          required: KPI_PROJECTION_MIN_TERMINAL_RIDES,
          unit: 'rides',
        });
      }
      if (bucket.exposureTicks < KPI_PROJECTION_MIN_EXPOSURE_TICKS) {
        reasons.push(KPI_PROJECTION_REASONS.SHORT_EXPOSURE);
        missing.push({
          reason: KPI_PROJECTION_REASONS.SHORT_EXPOSURE,
          observed: bucket.exposureTicks,
          observedSeconds: bucket.exposureTicks / TICK_HZ,
          required: KPI_PROJECTION_MIN_EXPOSURE_TICKS,
          requiredTicks: KPI_PROJECTION_MIN_EXPOSURE_TICKS,
          requiredSeconds: KPI_PROJECTION_MIN_EXPOSURE_SECONDS,
          unit: 'ticks',
        });
      }
    }
    const realizedRevenue = bucket.revenueMinorUnits;
    const observed = {
      terminalRides,
      completedRides: bucket.completedRides,
      failedRides: bucket.failedRides,
      cancelledRides: bucket.cancelledRides,
      exposureTicks: bucket.exposureTicks,
      exposureSeconds: bucket.exposureTicks / TICK_HZ,
    };
    if (reasons.length > 0) {
      return deepFreeze({
        ...base,
        state: KPI_PROJECTION_STATES.INSUFFICIENT_DATA,
        reason: reasons[0],
        reasons: freezeArray(reasons),
        realizedRevenueState: KPI_BUCKET_STATES.AVAILABLE,
        realizedRevenueMinorUnits: realizedRevenue,
        realizedRevenue: {
          id: 'realizedRevenue',
          unit: 'minorUnits',
          currency: KPI_CURRENCY,
          state: KPI_BUCKET_STATES.AVAILABLE,
          value: realizedRevenue,
          reason: null,
        },
        projectedMonthlyRevenueState: KPI_PROJECTION_STATES.INSUFFICIENT_DATA,
        projectedMonthlyRevenueMinorUnits: null,
        projectedMonthlyRevenue: null,
        observed,
        missing: freezeArray(missing),
      });
    }
    const projected = roundHalfAwayFromZero(
      BigInt(realizedRevenue) * BigInt(monthTicks),
      BigInt(observedTicks),
    );
    return deepFreeze({
      ...base,
      state: KPI_PROJECTION_STATES.AVAILABLE,
      reason: null,
      reasons: EMPTY,
      realizedRevenueState: KPI_BUCKET_STATES.AVAILABLE,
      realizedRevenueMinorUnits: realizedRevenue,
      realizedRevenue: {
        id: 'realizedRevenue',
        unit: 'minorUnits',
        currency: KPI_CURRENCY,
        state: KPI_BUCKET_STATES.AVAILABLE,
        value: realizedRevenue,
        reason: null,
      },
      projectedMonthlyRevenueState: KPI_PROJECTION_STATES.AVAILABLE,
      projectedMonthlyRevenueMinorUnits: projected,
      projectedMonthlyRevenue: {
        id: 'projectedMonthlyRevenue',
        unit: 'minorUnits',
        currency: KPI_CURRENCY,
        state: KPI_PROJECTION_STATES.AVAILABLE,
        value: projected,
        reason: null,
      },
      observed,
      missing: EMPTY,
    });
  }

  function readModel(optionsInput = {}) {
    assertLive();
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'readModel options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(['months', 'days', 'tick']), 'readModel options', ERROR_REASON.UNKNOWN_FIELD);
    const reportTick = hasOwn(options, 'tick') ? resolveQueryTick(options.tick) : tickVar;
    let monthsWindow = LIMITS.defaultMonthHistoryWindow;
    if (hasOwn(options, 'months')) {
      monthsWindow = readPositiveSafeInteger(options.months, 'options.months', ERROR_REASON.INVALID_HISTORY_WINDOW);
      if (monthsWindow > LIMITS.maxMonthHistoryWindow) {
        fail(ERROR_REASON.INVALID_HISTORY_WINDOW, `options.months: maximum is ${LIMITS.maxMonthHistoryWindow}`);
      }
    }
    let daysWindow = LIMITS.defaultDayHistoryWindow;
    if (hasOwn(options, 'days')) {
      daysWindow = readPositiveSafeInteger(options.days, 'options.days', ERROR_REASON.INVALID_HISTORY_WINDOW);
      if (daysWindow > LIMITS.maxDayHistoryWindow) {
        fail(ERROR_REASON.INVALID_HISTORY_WINDOW, `options.days: maximum is ${LIMITS.maxDayHistoryWindow}`);
      }
    }
    const monthsHistory = buildHistory(KPI_PERIOD_KINDS.MONTH, { window: monthsWindow, endTick: reportTick });
    const daysHistory = buildHistory(KPI_PERIOD_KINDS.DAY, { window: daysWindow, endTick: reportTick });
    const monthTotals = aggregateReadModelEntries(monthsHistory.entries, 'KPI_WINDOW_TOTALS', {
      periodKind: KPI_PERIOD_KINDS.MONTH,
      window: monthsHistory.window,
      endTick: reportTick,
      startIndex: monthsHistory.startIndex,
      endIndex: monthsHistory.endIndex,
      totalElapsedPeriods: monthsHistory.totalElapsedPeriods,
      historyScans: 0,
    });
    const dayTotals = aggregateReadModelEntries(daysHistory.entries, 'KPI_WINDOW_TOTALS', {
      periodKind: KPI_PERIOD_KINDS.DAY,
      window: daysHistory.window,
      endTick: reportTick,
      startIndex: daysHistory.startIndex,
      endIndex: daysHistory.endIndex,
      totalElapsedPeriods: daysHistory.totalElapsedPeriods,
      historyScans: 0,
    });
    const currentMonth = readMonthAt(reportTick);
    const currentDay = readDayAt(reportTick);
    const projectionData = projection({ tick: reportTick });
    readCounters.readModels += 1;
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tickHz: KPI_TICK_HZ,
      kind: 'KPI_READ_MODEL',
      tick: reportTick,
      currency: KPI_CURRENCY,
      currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
      economyClockVersion: config.clockVersion,
      configId: config.configId,
      epochIndex,
      epochStartTick,
      date: economyDateAtTick(reportTick, currentCalendarOptions()),
      currentDay,
      currentMonth,
      realizedRevenueState: currentMonth.state,
      realizedRevenueMinorUnits: currentMonth.state === KPI_BUCKET_STATES.AVAILABLE
        ? currentMonth.revenueMinorUnits
        : null,
      projection: projectionData,
      months: monthsHistory.entries,
      days: daysHistory.entries,
      monthWindow: {
        window: monthsHistory.window,
        startIndex: monthsHistory.startIndex,
        endIndex: monthsHistory.endIndex,
        totalElapsedPeriods: monthsHistory.totalElapsedPeriods,
        presentCount: monthsHistory.presentCount,
        noDataCount: monthsHistory.noDataCount,
      },
      dayWindow: {
        window: daysHistory.window,
        startIndex: daysHistory.startIndex,
        endIndex: daysHistory.endIndex,
        totalElapsedPeriods: daysHistory.totalElapsedPeriods,
        presentCount: daysHistory.presentCount,
        noDataCount: daysHistory.noDataCount,
      },
      monthTotals,
      dayTotals,
      cumulative: totals(),
      historyScans: 0,
      sideEffects: KPI_SIDE_EFFECTS,
    });
  }

  function deleteBucket(periodIdInput, optionsInput = {}) {
    assertLive();
    const periodId = readBoundedString(periodIdInput, 'periodId', 2048, ERROR_REASON.INVALID_PERIOD);
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'delete options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(options, new Set(['reason']), 'delete options', ERROR_REASON.UNKNOWN_FIELD);
    let reason = KPI_DELETE_REASONS.MANUAL;
    if (hasOwn(options, 'reason')) {
      if (typeof options.reason !== 'string'
        || (options.reason !== KPI_DELETE_REASONS.MANUAL && options.reason !== KPI_DELETE_REASONS.RETENTION)) {
        fail(ERROR_REASON.INVALID_DELETE_REASON, 'delete options.reason: expected MANUAL or RETENTION');
      }
      reason = options.reason;
    }
    let kind = null;
    let map = null;
    let order = null;
    if (dayBuckets.has(periodId)) {
      kind = KPI_PERIOD_KINDS.DAY;
      map = dayBuckets;
      order = dayOrder;
    } else if (monthBuckets.has(periodId)) {
      kind = KPI_PERIOD_KINDS.MONTH;
      map = monthBuckets;
      order = monthOrder;
    } else {
      fail(ERROR_REASON.BUCKET_NOT_FOUND, `periodId: no retained bucket ${periodId}`);
    }
    const bucket = map.get(periodId);
    map.delete(periodId);
    const index = order.indexOf(periodId);
    if (index >= 0) order.splice(index, 1);
    const deletedIds = kind === KPI_PERIOD_KINDS.DAY ? deletedDayIds : deletedMonthIds;
    const deletedSet = kind === KPI_PERIOD_KINDS.DAY ? deletedDaySet : deletedMonthSet;
    if (!deletedSet.has(periodId)) {
      deletedSet.add(periodId);
      deletedIds.push(periodId);
      while (deletedIds.length > LIMITS.maxTrackedDeletedPeriods) {
        const removed = deletedIds.shift();
        deletedSet.delete(removed);
      }
    }
    counters.bucketsDeleted += 1;
    if (kind === KPI_PERIOD_KINDS.DAY) counters.daysDeleted += 1;
    else counters.monthsDeleted += 1;
    lastDeletion = { kind, periodId, reason, startTick: bucket.startTick, endTick: bucket.endTick };
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      deleted: true,
      periodId,
      kind,
      reason,
      cumulativePreserved: true,
      historyScans: 0,
    });
  }

  /* ---- Snapshot / restore / reset ---- */

  function serializeBucket(bucket) {
    return {
      periodId: bucket.periodId,
      kind: bucket.kind,
      configId: bucket.configId,
      economyClockVersion: bucket.economyClockVersion,
      epochIndex: bucket.epochIndex,
      periodIndex: bucket.periodIndex,
      startTick: bucket.startTick,
      endTick: bucket.endTick,
      durationTicks: bucket.durationTicks,
      dayTicks: bucket.dayTicks,
      monthTicks: bucket.monthTicks,
      daysPerMonth: bucket.daysPerMonth,
      dayIndex: bucket.dayIndex,
      monthIndex: bucket.monthIndex,
      day: bucket.day,
      month: bucket.month,
      dayOfMonth: bucket.dayOfMonth,
      dayNumber: bucket.dayNumber,
      monthNumber: bucket.monthNumber,
      currency: bucket.currency,
      currencyMinorUnitsPerMajor: bucket.currencyMinorUnitsPerMajor,
      revenueMinorUnits: bucket.revenueMinorUnits,
      completedRides: bucket.completedRides,
      failedRides: bucket.failedRides,
      cancelledRides: bucket.cancelledRides,
      reviewCount: bucket.reviewCount,
      ratingSum: bucket.ratingSum,
      ratingHistogram: bucket.ratingHistogram.slice(),
      exposureTicks: bucket.exposureTicks,
      exposureUncertifiedTicks: bucket.exposureUncertifiedTicks,
      exposureUncertifiedCount: bucket.exposureUncertifiedCount,
      costMinorUnits: bucket.costMinorUnits,
      fixedCostMinorUnits: bucket.fixedCostMinorUnits,
      variableCostMinorUnits: bucket.variableCostMinorUnits,
      costAdjustmentMinorUnits: bucket.costAdjustmentMinorUnits,
      plannedDistanceMm: bucket.plannedDistanceMm,
      referenceDurationMs: bucket.referenceDurationMs,
      routeKnownRides: bucket.routeKnownRides,
      collisionCount: bucket.collisionCount,
      collisionEvidenceReviews: bucket.collisionEvidenceReviews,
      blockedSeconds: bucket.blockedSeconds,
      blockedEvidenceReviews: bucket.blockedEvidenceReviews,
      profileActivationMarkers: bucket.profileActivationMarkers.map((marker) => ({ ...marker })),
      controlIntervals: bucket.controlIntervals.map((interval) => ({ ...interval })),
      eventCount: bucket.eventCount,
    };
  }

  function serializeCumulative() {
    return {
      ...cloneAccumulator(cumulative),
    };
  }

  function serializeIdempotency() {
    const entries = [];
    for (const key of idempotencyOrder) {
      const record = idempotency.get(key);
      if (!record) continue;
      entries.push({ key, record: { ...record } });
    }
    return entries;
  }

  function watermarkEntries(map) {
    const keys = Array.from(map.keys()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return keys.map((seriesKey) => ({ seriesKey, maxIndex: map.get(seriesKey) }));
  }

  function snapshot() {
    assertLive();
    readCounters.snapshots += 1;
    const days = [];
    for (const periodId of dayOrder) {
      const bucket = dayBuckets.get(periodId);
      if (bucket) days.push(serializeBucket(bucket));
    }
    const months = [];
    for (const periodId of monthOrder) {
      const bucket = monthBuckets.get(periodId);
      if (bucket) months.push(serializeBucket(bucket));
    }
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tick: tickVar,
      currency: KPI_CURRENCY,
      calendar: {
        clockConfig: config,
        epochStartTick,
        epochIndex,
      },
      limits: {
        maxDays,
        maxMonths,
        maxIdempotencyKeys,
        maxMarkersPerBucket,
        maxControlIntervalsPerBucket,
        overflowPolicy,
      },
      buckets: {
        days,
        months,
      },
      cumulative: serializeCumulative(),
      counters: cloneCounters(counters),
      idempotency: serializeIdempotency(),
      exposure: {
        watermark: exposureWatermark,
        last: lastExposure ? { ...lastExposure } : null,
      },
      evicted: {
        days: watermarkEntries(evictedDayWatermarks),
        months: watermarkEntries(evictedMonthWatermarks),
      },
      deleted: {
        days: deletedDayIds.slice(),
        months: deletedMonthIds.slice(),
      },
      lastRefusal: lastRefusal ? { ...lastRefusal } : null,
      lastEviction: lastEviction ? { ...lastEviction } : null,
      lastDeletion: lastDeletion ? { ...lastDeletion } : null,
      historyScans: 0,
      sideEffects: KPI_SIDE_EFFECTS,
    });
  }

  function isFreshState() {
    if (dayBuckets.size !== 0 || monthBuckets.size !== 0) return false;
    if (dayOrder.length !== 0 || monthOrder.length !== 0) return false;
    if (idempotency.size !== 0 || idempotencyOrder.length !== 0) return false;
    if (cumulative.eventCount !== 0) return false;
    for (const field of ACCUMULATOR_FIELDS) {
      if (field === 'ratingHistogram') continue;
      if (cumulative[field] !== 0) return false;
    }
    for (const value of cumulative.ratingHistogram) {
      if (value !== 0) return false;
    }
    for (const key of COUNTER_KEYS) {
      if (counters[key] !== 0) return false;
    }
    if (tickVar !== initialTick) return false;
    if (config.configId !== initialCalendarConfigId) return false;
    if (epochStartTick !== initialEpochStartTick) return false;
    if (epochIndex !== initialEpochIndex) return false;
    if (exposureWatermark !== initialExposureWatermark) return false;
    if (lastExposure !== null) return false;
    if (evictedDayWatermarks.size !== 0 || evictedMonthWatermarks.size !== 0) return false;
    if (deletedDayIds.length !== 0 || deletedMonthIds.length !== 0) return false;
    if (lastRefusal !== null || lastEviction !== null || lastDeletion !== null) return false;
    return true;
  }

  function validateSnapshotMarker(raw, path) {
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(raw, MARKER_KEY_SET, path, ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(raw, MARKER_KEYS, path, ERROR_REASON.INVALID_SNAPSHOT);
    const markerId = readBoundedString(raw.markerId, `${path}.markerId`, LIMITS.maxMarkerIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
    const profileId = readBoundedString(raw.profileId, `${path}.profileId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
    const versionId = readOptionalBoundedString(raw.versionId, `${path}.versionId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
    const checksum = readOptionalBoundedString(raw.checksum, `${path}.checksum`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
    const activatedTick = raw.activatedTick === null
      ? null
      : readNonNegativeSafeInteger(raw.activatedTick, `${path}.activatedTick`, ERROR_REASON.INVALID_SNAPSHOT);
    const recordedTick = readNonNegativeSafeInteger(raw.recordedTick, `${path}.recordedTick`, ERROR_REASON.INVALID_SNAPSHOT);
    if (typeof raw.source !== 'string' || !MARKER_SOURCE_SET.has(raw.source)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.source: invalid`);
    }
    return { markerId, profileId, versionId, checksum, activatedTick, recordedTick, source: raw.source };
  }

  function validateSnapshotControlInterval(raw, path) {
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(raw, CONTROL_INTERVAL_KEY_SET, path, ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(raw, CONTROL_INTERVAL_KEYS, path, ERROR_REASON.INVALID_SNAPSHOT);
    if (typeof raw.mode !== 'string' || !CONTROL_MODE_SET.has(raw.mode)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.mode: invalid`);
    }
    const startTick = readNonNegativeSafeInteger(raw.startTick, `${path}.startTick`, ERROR_REASON.INVALID_SNAPSHOT);
    const endTick = readNonNegativeSafeInteger(raw.endTick, `${path}.endTick`, ERROR_REASON.INVALID_SNAPSHOT);
    if (startTick > endTick) fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: startTick exceeds endTick`);
    const recordedTick = readNonNegativeSafeInteger(raw.recordedTick, `${path}.recordedTick`, ERROR_REASON.INVALID_SNAPSHOT);
    return { mode: raw.mode, startTick, endTick, recordedTick };
  }

  function validateSnapshotBucket(raw, path, kind) {
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(raw, BUCKET_SNAPSHOT_KEY_SET, path, ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(raw, BUCKET_SNAPSHOT_KEYS, path, ERROR_REASON.INVALID_SNAPSHOT);
    if (raw.kind !== kind) fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.kind: mismatch`);
    const configId = readBoundedString(raw.configId, `${path}.configId`, 512, ERROR_REASON.INVALID_SNAPSHOT);
    const economyClockVersion = readBoundedString(
      raw.economyClockVersion,
      `${path}.economyClockVersion`,
      512,
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    const epochIndexValue = readNonNegativeSafeInteger(raw.epochIndex, `${path}.epochIndex`, ERROR_REASON.INVALID_SNAPSHOT);
    const periodIndex = readNonNegativeSafeInteger(raw.periodIndex, `${path}.periodIndex`, ERROR_REASON.INVALID_SNAPSHOT);
    const expectedPeriodId = periodIdForDescriptor({
      kind,
      configId,
      epochIndex: epochIndexValue,
      periodIndex,
    });
    if (raw.periodId !== expectedPeriodId) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.periodId: does not match period identity`);
    }
    const startTick = readNonNegativeSafeInteger(raw.startTick, `${path}.startTick`, ERROR_REASON.INVALID_SNAPSHOT);
    const endTick = readNonNegativeSafeInteger(raw.endTick, `${path}.endTick`, ERROR_REASON.INVALID_SNAPSHOT);
    const durationTicks = readPositiveSafeInteger(raw.durationTicks, `${path}.durationTicks`, ERROR_REASON.INVALID_SNAPSHOT);
    const dayTicks = readPositiveSafeInteger(raw.dayTicks, `${path}.dayTicks`, ERROR_REASON.INVALID_SNAPSHOT);
    const monthTicks = readPositiveSafeInteger(raw.monthTicks, `${path}.monthTicks`, ERROR_REASON.INVALID_SNAPSHOT);
    const daysPerMonth = readPositiveSafeInteger(raw.daysPerMonth, `${path}.daysPerMonth`, ERROR_REASON.INVALID_SNAPSHOT);
    if (monthTicks !== dayTicks * daysPerMonth || !Number.isSafeInteger(monthTicks)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: monthTicks must equal dayTicks * daysPerMonth`);
    }
    const expectedDuration = kind === KPI_PERIOD_KINDS.DAY ? dayTicks : monthTicks;
    if (durationTicks !== expectedDuration || endTick - startTick !== durationTicks) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: durationTicks/endTick mismatch`);
    }
    const dayIndex = readNonNegativeSafeInteger(raw.dayIndex, `${path}.dayIndex`, ERROR_REASON.INVALID_SNAPSHOT);
    const monthIndex = readNonNegativeSafeInteger(raw.monthIndex, `${path}.monthIndex`, ERROR_REASON.INVALID_SNAPSHOT);
    const day = readPositiveSafeInteger(raw.day, `${path}.day`, ERROR_REASON.INVALID_SNAPSHOT);
    const month = readPositiveSafeInteger(raw.month, `${path}.month`, ERROR_REASON.INVALID_SNAPSHOT);
    const dayOfMonth = readPositiveSafeInteger(raw.dayOfMonth, `${path}.dayOfMonth`, ERROR_REASON.INVALID_SNAPSHOT);
    const dayNumber = readPositiveSafeInteger(raw.dayNumber, `${path}.dayNumber`, ERROR_REASON.INVALID_SNAPSHOT);
    const monthNumber = readPositiveSafeInteger(raw.monthNumber, `${path}.monthNumber`, ERROR_REASON.INVALID_SNAPSHOT);
    if (kind === KPI_PERIOD_KINDS.DAY) {
      if (monthIndex !== Math.floor(periodIndex / daysPerMonth)
        || dayOfMonth !== (periodIndex % daysPerMonth) + 1
        || month !== monthIndex + 1
        || day !== dayOfMonth
        || dayNumber !== periodIndex + 1
        || monthNumber !== monthIndex + 1
        || dayIndex !== periodIndex) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: calendar fields mismatch`);
      }
    } else if (dayIndex !== periodIndex * daysPerMonth
      || monthIndex !== periodIndex
      || day !== 1
      || dayOfMonth !== 1
      || month !== periodIndex + 1
      || dayNumber !== dayIndex + 1
      || monthNumber !== periodIndex + 1) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: calendar fields mismatch`);
    }
    if (raw.currency !== KPI_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== KPI_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: currency mismatch`);
    }
    const readMoney = (value, field, signed) => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > MAX_MINOR) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.${field}: invalid minor-unit amount`);
      }
      if (!signed && value < 0) fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.${field}: must not be negative`);
      return value;
    };
    const readCount = (value, field) => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.${field}: invalid non-negative integer`);
      }
      return value;
    };
    const revenueMinorUnits = readMoney(raw.revenueMinorUnits, 'revenueMinorUnits', true);
    const completedRides = readCount(raw.completedRides, 'completedRides');
    const failedRides = readCount(raw.failedRides, 'failedRides');
    const cancelledRides = readCount(raw.cancelledRides, 'cancelledRides');
    const reviewCount = readCount(raw.reviewCount, 'reviewCount');
    const ratingSum = readCount(raw.ratingSum, 'ratingSum');
    if (!Array.isArray(raw.ratingHistogram) || raw.ratingHistogram.length !== 6) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.ratingHistogram: expected six buckets`);
    }
    const ratingHistogram = [];
    let histogramCount = 0;
    let histogramSum = 0;
    for (let rating = 0; rating <= 5; rating += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.ratingHistogram, rating)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.ratingHistogram[${rating}]: sparse array`);
      }
      const count = readCount(raw.ratingHistogram[rating], `ratingHistogram[${rating}]`);
      ratingHistogram.push(count);
      histogramCount += count;
      histogramSum += rating * count;
    }
    if (histogramCount !== reviewCount || histogramSum !== ratingSum) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: rating histogram invariants violated`);
    }
    const exposureTicks = readCount(raw.exposureTicks, 'exposureTicks');
    const exposureUncertifiedTicks = readCount(raw.exposureUncertifiedTicks, 'exposureUncertifiedTicks');
    const exposureUncertifiedCount = readCount(raw.exposureUncertifiedCount, 'exposureUncertifiedCount');
    if (exposureUncertifiedCount === 0 && exposureUncertifiedTicks !== 0) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: uncertified ticks without uncertified count`);
    }
    if (exposureUncertifiedCount > 0 && exposureUncertifiedTicks === 0) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: uncertified count without uncertified ticks`);
    }
    const costMinorUnits = readMoney(raw.costMinorUnits, 'costMinorUnits', true);
    const fixedCostMinorUnits = readCount(raw.fixedCostMinorUnits, 'fixedCostMinorUnits');
    const variableCostMinorUnits = readCount(raw.variableCostMinorUnits, 'variableCostMinorUnits');
    const costAdjustmentMinorUnits = readMoney(raw.costAdjustmentMinorUnits, 'costAdjustmentMinorUnits', true);
    if (fixedCostMinorUnits + variableCostMinorUnits + costAdjustmentMinorUnits !== costMinorUnits) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}: cost components do not sum to costMinorUnits`);
    }
    const plannedDistanceMm = readCount(raw.plannedDistanceMm, 'plannedDistanceMm');
    const referenceDurationMs = readCount(raw.referenceDurationMs, 'referenceDurationMs');
    const routeKnownRides = readCount(raw.routeKnownRides, 'routeKnownRides');
    const collisionCount = readCount(raw.collisionCount, 'collisionCount');
    const collisionEvidenceReviews = readCount(raw.collisionEvidenceReviews, 'collisionEvidenceReviews');
    const blockedSeconds = readFiniteNonNegative(
      raw.blockedSeconds,
      `${path}.blockedSeconds`,
      ERROR_REASON.INVALID_SNAPSHOT,
      LIMITS.maxBlockedSeconds * 16,
    );
    const blockedEvidenceReviews = readCount(raw.blockedEvidenceReviews, 'blockedEvidenceReviews');
    if (!Array.isArray(raw.profileActivationMarkers)
      || raw.profileActivationMarkers.length > maxMarkersPerBucket) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.profileActivationMarkers: invalid length`);
    }
    const markers = [];
    const markerIds = new Set();
    for (let index = 0; index < raw.profileActivationMarkers.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.profileActivationMarkers, index)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.profileActivationMarkers[${index}]: sparse array`);
      }
      const marker = snapshotValidation(
        () => validateSnapshotMarker(raw.profileActivationMarkers[index], `${path}.profileActivationMarkers[${index}]`),
        `${path}.profileActivationMarkers[${index}]`,
      );
      if (markerIds.has(marker.markerId)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.profileActivationMarkers: duplicate markerId`);
      }
      markerIds.add(marker.markerId);
      markers.push(marker);
    }
    if (!Array.isArray(raw.controlIntervals)
      || raw.controlIntervals.length > maxControlIntervalsPerBucket) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.controlIntervals: invalid length`);
    }
    const intervals = [];
    const intervalKeys = new Set();
    for (let index = 0; index < raw.controlIntervals.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.controlIntervals, index)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.controlIntervals[${index}]: sparse array`);
      }
      const interval = snapshotValidation(
        () => validateSnapshotControlInterval(raw.controlIntervals[index], `${path}.controlIntervals[${index}]`),
        `${path}.controlIntervals[${index}]`,
      );
      const key = `${interval.mode}:${interval.startTick}:${interval.endTick}`;
      if (intervalKeys.has(key)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.controlIntervals: duplicate interval`);
      }
      intervalKeys.add(key);
      intervals.push(interval);
    }
    const eventCount = readPositiveSafeInteger(raw.eventCount, `${path}.eventCount`, ERROR_REASON.INVALID_SNAPSHOT);
    return {
      periodId: raw.periodId,
      kind,
      configId,
      economyClockVersion,
      epochIndex: epochIndexValue,
      periodIndex,
      startTick,
      endTick,
      durationTicks,
      dayTicks,
      monthTicks,
      daysPerMonth,
      dayIndex,
      monthIndex,
      day,
      month,
      dayOfMonth,
      dayNumber,
      monthNumber,
      currency: KPI_CURRENCY,
      currencyMinorUnitsPerMajor: KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
      revenueMinorUnits,
      completedRides,
      failedRides,
      cancelledRides,
      reviewCount,
      ratingSum,
      ratingHistogram,
      exposureTicks,
      exposureUncertifiedTicks,
      exposureUncertifiedCount,
      costMinorUnits,
      fixedCostMinorUnits,
      variableCostMinorUnits,
      costAdjustmentMinorUnits,
      plannedDistanceMm,
      referenceDurationMs,
      routeKnownRides,
      collisionCount,
      collisionEvidenceReviews,
      blockedSeconds,
      blockedEvidenceReviews,
      profileActivationMarkers: markers,
      controlIntervals: intervals,
      eventCount,
    };
  }

  function validateSnapshotCumulative(raw) {
    inspectPlainRecord(raw, 'snapshot.cumulative', ERROR_REASON.INVALID_SNAPSHOT);
    const keys = [...ACCUMULATOR_FIELDS, 'ratingHistogram'];
    checkAllowedKeys(raw, new Set(keys), 'snapshot.cumulative', ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(raw, keys, 'snapshot.cumulative', ERROR_REASON.INVALID_SNAPSHOT);
    for (const field of ACCUMULATOR_FIELDS) {
      if (field === 'blockedSeconds') {
        readFiniteNonNegative(
          raw[field],
          `snapshot.cumulative.${field}`,
          ERROR_REASON.INVALID_SNAPSHOT,
          LIMITS.maxBlockedSeconds * 16,
        );
      } else if (MONEY_FIELDS.includes(field)) {
        if (typeof raw[field] !== 'number' || !Number.isSafeInteger(raw[field])
          || Math.abs(raw[field]) > MAX_MINOR) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.cumulative.${field}: invalid amount`);
        }
      } else {
        readNonNegativeSafeInteger(raw[field], `snapshot.cumulative.${field}`, ERROR_REASON.INVALID_SNAPSHOT);
      }
    }
    if (!Array.isArray(raw.ratingHistogram) || raw.ratingHistogram.length !== 6) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.cumulative.ratingHistogram: expected six buckets');
    }
    const histogram = [];
    for (let rating = 0; rating <= 5; rating += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.ratingHistogram, rating)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.cumulative.ratingHistogram[${rating}]: sparse array`);
      }
      histogram.push(readNonNegativeSafeInteger(
        raw.ratingHistogram[rating],
        `snapshot.cumulative.ratingHistogram[${rating}]`,
        ERROR_REASON.INVALID_SNAPSHOT,
      ));
    }
    const out = {};
    for (const field of ACCUMULATOR_FIELDS) out[field] = raw[field];
    out.ratingHistogram = histogram;
    assertRatingInvariant(out, 'snapshot.cumulative');
    return out;
  }

  function validateSnapshotIdempotencyEntry(raw, path) {
    inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(raw, new Set(['key', 'record']), path, ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(raw, ['key', 'record'], path, ERROR_REASON.INVALID_SNAPSHOT);
    const key = readBoundedString(raw.key, `${path}.key`, 2048, ERROR_REASON.INVALID_SNAPSHOT);
    const record = raw.record;
    inspectPlainRecord(record, `${path}.record`, ERROR_REASON.INVALID_SNAPSHOT);
    const category = record.category;
    if (category === 'SETTLEMENT') {
      checkAllowedKeys(
        record,
        new Set(['category', 'rideId', 'tick', 'terminalState', 'revenueMinorUnits', 'currency', 'plannedDistanceMm', 'referenceDurationMs', 'terminalReason']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'rideId', 'tick', 'terminalState', 'revenueMinorUnits', 'currency', 'plannedDistanceMm', 'referenceDurationMs', 'terminalReason'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const rideId = readBoundedString(record.rideId, `${path}.record.rideId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      if (key !== `ride-settled:${rideId}`) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match settlement record`);
      }
      if (typeof record.terminalState !== 'string' || !RIDE_TERMINAL_STATES.has(record.terminalState)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.terminalState: invalid`);
      }
      if (record.currency !== KPI_CURRENCY) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.currency: invalid`);
      }
      return {
        key,
        record: {
          category: 'SETTLEMENT',
          rideId,
          tick: readNonNegativeSafeInteger(record.tick, `${path}.record.tick`, ERROR_REASON.INVALID_SNAPSHOT),
          terminalState: record.terminalState,
          revenueMinorUnits: readSignedSafeInteger(
            record.revenueMinorUnits,
            `${path}.record.revenueMinorUnits`,
            ERROR_REASON.INVALID_SNAPSHOT,
          ),
          currency: record.currency,
          plannedDistanceMm: record.plannedDistanceMm === null
            ? null
            : readNonNegativeSafeInteger(record.plannedDistanceMm, `${path}.record.plannedDistanceMm`, ERROR_REASON.INVALID_SNAPSHOT),
          referenceDurationMs: record.referenceDurationMs === null
            ? null
            : readNonNegativeSafeInteger(record.referenceDurationMs, `${path}.record.referenceDurationMs`, ERROR_REASON.INVALID_SNAPSHOT),
          terminalReason: record.terminalReason === null
            ? null
            : readBoundedString(record.terminalReason, `${path}.record.terminalReason`, LIMITS.maxReasonCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
        },
      };
    }
    if (category === 'ADJUSTMENT') {
      checkAllowedKeys(
        record,
        new Set(['category', 'adjustmentId', 'rideId', 'tick', 'amountMinorUnits', 'cause']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'adjustmentId', 'rideId', 'tick', 'amountMinorUnits', 'cause'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const adjustmentId = readBoundedString(record.adjustmentId, `${path}.record.adjustmentId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      if (key !== `adjustment:${adjustmentId}`) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match adjustment record`);
      }
      return {
        key,
        record: {
          category: 'ADJUSTMENT',
          adjustmentId,
          rideId: readBoundedString(record.rideId, `${path}.record.rideId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
          tick: readNonNegativeSafeInteger(record.tick, `${path}.record.tick`, ERROR_REASON.INVALID_SNAPSHOT),
          amountMinorUnits: readSignedSafeInteger(record.amountMinorUnits, `${path}.record.amountMinorUnits`, ERROR_REASON.INVALID_SNAPSHOT),
          cause: record.cause === null
            ? null
            : readBoundedString(record.cause, `${path}.record.cause`, LIMITS.maxCauseCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
        },
      };
    }
    if (category === 'COST') {
      checkAllowedKeys(
        record,
        new Set(['category', 'costId', 'tick', 'kind', 'amountMinorUnits']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'costId', 'tick', 'kind', 'amountMinorUnits'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const costId = readBoundedString(record.costId, `${path}.record.costId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      if (key !== `cost:${costId}`) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match cost record`);
      }
      if (typeof record.kind !== 'string' || !COST_KIND_SET.has(record.kind)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.kind: invalid`);
      }
      return {
        key,
        record: {
          category: 'COST',
          costId,
          tick: readNonNegativeSafeInteger(record.tick, `${path}.record.tick`, ERROR_REASON.INVALID_SNAPSHOT),
          kind: record.kind,
          amountMinorUnits: readSignedSafeInteger(record.amountMinorUnits, `${path}.record.amountMinorUnits`, ERROR_REASON.INVALID_SNAPSHOT),
        },
      };
    }
    if (category === 'REVIEW') {
      checkAllowedKeys(
        record,
        new Set(['category', 'rideId', 'reviewId', 'revision', 'rating', 'terminalTick', 'dayPeriodId', 'monthPeriodId']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'rideId', 'reviewId', 'revision', 'rating', 'terminalTick', 'dayPeriodId', 'monthPeriodId'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const rideId = readBoundedString(record.rideId, `${path}.record.rideId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      if (key !== `ride-review:${rideId}`) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match review record`);
      }
      if (typeof record.rating !== 'number' || !Number.isInteger(record.rating) || record.rating < 0 || record.rating > 5) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.rating: invalid`);
      }
      const revision = readPositiveSafeInteger(record.revision, `${path}.record.revision`, ERROR_REASON.INVALID_SNAPSHOT);
      if (revision > 16) fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.revision: exceeds 16`);
      const dayPeriodId = readBoundedString(
        record.dayPeriodId,
        `${path}.record.dayPeriodId`,
        2048,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const monthPeriodId = readBoundedString(
        record.monthPeriodId,
        `${path}.record.monthPeriodId`,
        2048,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      if (!dayPeriodId.startsWith('day:') || !monthPeriodId.startsWith('month:')) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record: invalid period identity`);
      }
      return {
        key,
        record: {
          category: 'REVIEW',
          rideId,
          reviewId: record.reviewId === null
            ? null
            : readBoundedString(record.reviewId, `${path}.record.reviewId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
          revision,
          rating: record.rating,
          terminalTick: readNonNegativeSafeInteger(record.terminalTick, `${path}.record.terminalTick`, ERROR_REASON.INVALID_SNAPSHOT),
          dayPeriodId,
          monthPeriodId,
        },
      };
    }
    if (category === 'EXPOSURE') {
      checkAllowedKeys(
        record,
        new Set(['category', 'exposureId', 'rideId', 'fromTick', 'toTick', 'certified', 'source']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'exposureId', 'rideId', 'fromTick', 'toTick', 'certified', 'source'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const exposureId = record.exposureId === null
        ? null
        : readBoundedString(record.exposureId, `${path}.record.exposureId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      const rideId = record.rideId === null
        ? null
        : readBoundedString(record.rideId, `${path}.record.rideId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      const fromTick = readNonNegativeSafeInteger(record.fromTick, `${path}.record.fromTick`, ERROR_REASON.INVALID_SNAPSHOT);
      const toTick = readNonNegativeSafeInteger(record.toTick, `${path}.record.toTick`, ERROR_REASON.INVALID_SNAPSHOT);
      if (toTick <= fromTick) fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record: invalid exposure interval`);
      if (typeof record.certified !== 'boolean') {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.certified: invalid`);
      }
      if (typeof record.source !== 'string' || !EXPOSURE_SOURCE_SET.has(record.source)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.source: invalid`);
      }
      const expectedKey = exposureId !== null
        ? `exposure:${exposureId}`
        : `ride-exposure:${rideId}:${fromTick}:${toTick}`;
      if (key !== expectedKey) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match exposure record`);
      }
      return {
        key,
        record: {
          category: 'EXPOSURE',
          exposureId,
          rideId,
          fromTick,
          toTick,
          certified: record.certified,
          source: record.source,
        },
      };
    }
    if (category === 'PROFILE_ACTIVATION') {
      checkAllowedKeys(
        record,
        new Set(['category', 'markerId', 'profileId', 'versionId', 'checksum', 'activatedTick', 'tick']),
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        record,
        ['category', 'markerId', 'profileId', 'versionId', 'checksum', 'activatedTick', 'tick'],
        `${path}.record`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      const markerId = readBoundedString(record.markerId, `${path}.record.markerId`, LIMITS.maxMarkerIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT);
      if (key !== `profile-activation:${markerId}`) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.key: does not match profile activation record`);
      }
      return {
        key,
        record: {
          category: 'PROFILE_ACTIVATION',
          markerId,
          profileId: readBoundedString(record.profileId, `${path}.record.profileId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
          versionId: readBoundedString(record.versionId, `${path}.record.versionId`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
          checksum: record.checksum === null
            ? null
            : readBoundedString(record.checksum, `${path}.record.checksum`, LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
          activatedTick: readNonNegativeSafeInteger(record.activatedTick, `${path}.record.activatedTick`, ERROR_REASON.INVALID_SNAPSHOT),
          tick: readNonNegativeSafeInteger(record.tick, `${path}.record.tick`, ERROR_REASON.INVALID_SNAPSHOT),
        },
      };
    }
    fail(ERROR_REASON.INVALID_SNAPSHOT, `${path}.record.category: unknown category`);
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: KPI store is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.INVALID_SNAPSHOT);
    checkAllowedKeys(snapshotInput, new Set([
      'version', 'schemaVersion', 'units', 'tick', 'currency', 'calendar',
      'limits', 'buckets', 'cumulative', 'counters', 'idempotency', 'exposure',
      'evicted', 'deleted', 'lastRefusal', 'lastEviction', 'lastDeletion',
      'historyScans', 'sideEffects',
    ]), 'snapshot', ERROR_REASON.INVALID_SNAPSHOT);
    requireFields(snapshotInput, [
      'version', 'schemaVersion', 'units', 'tick', 'currency', 'calendar',
      'limits', 'buckets', 'cumulative', 'counters', 'idempotency', 'exposure',
      'evicted', 'deleted', 'lastRefusal', 'lastEviction', 'lastDeletion',
      'historyScans',
    ], 'snapshot', ERROR_REASON.INVALID_SNAPSHOT);
    if (snapshotInput.version !== KPI_VERSION
      || snapshotInput.schemaVersion !== KPI_SCHEMA_VERSION
      || snapshotInput.units !== KPI_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version, schema or units');
    }
    if (snapshotInput.historyScans !== 0) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.historyScans: must be 0');
    }
    if (snapshotInput.currency !== KPI_CURRENCY) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.currency: expected SDA');
    }
    const snapCalendar = snapshotInput.calendar;
    snapshotValidation(() => {
      inspectPlainRecord(snapCalendar, 'snapshot.calendar', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapCalendar, new Set(['clockConfig', 'epochStartTick', 'epochIndex']), 'snapshot.calendar', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapCalendar, ['clockConfig', 'epochStartTick', 'epochIndex'], 'snapshot.calendar', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.calendar');
    const nextConfig = snapshotValidation(
      () => resolveClockConfig(snapCalendar.clockConfig),
      'snapshot.calendar.clockConfig',
    );
    const nextEpochStartTick = readNonNegativeSafeInteger(
      snapCalendar.epochStartTick,
      'snapshot.calendar.epochStartTick',
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    const nextEpochIndex = readNonNegativeSafeInteger(
      snapCalendar.epochIndex,
      'snapshot.calendar.epochIndex',
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    const snapLimits = snapshotInput.limits;
    snapshotValidation(() => {
      inspectPlainRecord(snapLimits, 'snapshot.limits', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(
        snapLimits,
        new Set(['maxDays', 'maxMonths', 'maxIdempotencyKeys', 'maxMarkersPerBucket', 'maxControlIntervalsPerBucket', 'overflowPolicy']),
        'snapshot.limits',
        ERROR_REASON.INVALID_SNAPSHOT,
      );
      requireFields(
        snapLimits,
        ['maxDays', 'maxMonths', 'maxIdempotencyKeys', 'maxMarkersPerBucket', 'maxControlIntervalsPerBucket', 'overflowPolicy'],
        'snapshot.limits',
        ERROR_REASON.INVALID_SNAPSHOT,
      );
    }, 'snapshot.limits');
    if (snapLimits.maxDays !== maxDays
      || snapLimits.maxMonths !== maxMonths
      || snapLimits.maxIdempotencyKeys !== maxIdempotencyKeys
      || snapLimits.maxMarkersPerBucket !== maxMarkersPerBucket
      || snapLimits.maxControlIntervalsPerBucket !== maxControlIntervalsPerBucket
      || snapLimits.overflowPolicy !== overflowPolicy) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.limits: does not match store configuration');
    }
    const nextTick = readNonNegativeSafeInteger(snapshotInput.tick, 'snapshot.tick', ERROR_REASON.INVALID_SNAPSHOT);
    if (nextTick < nextEpochStartTick) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.tick: precedes snapshot epochStartTick');
    }

    const snapBuckets = snapshotInput.buckets;
    snapshotValidation(() => {
      inspectPlainRecord(snapBuckets, 'snapshot.buckets', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapBuckets, new Set(['days', 'months']), 'snapshot.buckets', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapBuckets, ['days', 'months'], 'snapshot.buckets', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.buckets');
    const parseBucketList = (rawList, kind, field) => {
      if (!Array.isArray(rawList)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.buckets.${field}: expected an array`);
      }
      const max = kind === KPI_PERIOD_KINDS.DAY ? maxDays : maxMonths;
      if (rawList.length > max) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.buckets.${field}: exceeds capacity ${max}`);
      }
      const list = [];
      const seen = new Set();
      for (let index = 0; index < rawList.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(rawList, index)) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.buckets.${field}[${index}]: sparse array`);
        }
        const bucket = snapshotValidation(
          () => validateSnapshotBucket(rawList[index], `snapshot.buckets.${field}[${index}]`, kind),
          `snapshot.buckets.${field}[${index}]`,
        );
        if (seen.has(bucket.periodId)) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.buckets.${field}[${index}]: duplicate periodId`);
        }
        seen.add(bucket.periodId);
        list.push(bucket);
      }
      return list;
    };
    const nextDays = parseBucketList(snapBuckets.days, KPI_PERIOD_KINDS.DAY, 'days');
    const nextMonths = parseBucketList(snapBuckets.months, KPI_PERIOD_KINDS.MONTH, 'months');
    const nextCumulative = snapshotValidation(
      () => validateSnapshotCumulative(snapshotInput.cumulative),
      'snapshot.cumulative',
    );
    const retainedCompleted = nextDays.reduce((sum, bucket) => sum + bucket.completedRides, 0);
    const retainedFailed = nextDays.reduce((sum, bucket) => sum + bucket.failedRides, 0);
    const retainedCancelled = nextDays.reduce((sum, bucket) => sum + bucket.cancelledRides, 0);
    if (nextCumulative.completedRides < retainedCompleted
      || nextCumulative.failedRides < retainedFailed
      || nextCumulative.cancelledRides < retainedCancelled) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.cumulative: ride counts below retained day buckets');
    }
    for (let rating = 0; rating <= 5; rating += 1) {
      const retained = nextDays.reduce((sum, bucket) => sum + bucket.ratingHistogram[rating], 0);
      if (nextCumulative.ratingHistogram[rating] < retained) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.cumulative: rating histogram below retained day buckets');
      }
    }
    const retainedMonthCompleted = nextMonths.reduce((sum, bucket) => sum + bucket.completedRides, 0);
    const retainedMonthFailed = nextMonths.reduce((sum, bucket) => sum + bucket.failedRides, 0);
    const retainedMonthCancelled = nextMonths.reduce((sum, bucket) => sum + bucket.cancelledRides, 0);
    if (nextCumulative.completedRides < retainedMonthCompleted
      || nextCumulative.failedRides < retainedMonthFailed
      || nextCumulative.cancelledRides < retainedMonthCancelled) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.cumulative: ride counts below retained month buckets');
    }
    for (let rating = 0; rating <= 5; rating += 1) {
      const retained = nextMonths.reduce((sum, bucket) => sum + bucket.ratingHistogram[rating], 0);
      if (nextCumulative.ratingHistogram[rating] < retained) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.cumulative: rating histogram below retained month buckets');
      }
    }

    const snapCounters = snapshotInput.counters;
    snapshotValidation(() => {
      inspectPlainRecord(snapCounters, 'snapshot.counters', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapCounters, COUNTER_KEY_SET, 'snapshot.counters', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapCounters, COUNTER_KEYS, 'snapshot.counters', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.counters');
    const nextCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(
        snapCounters[key],
        `snapshot.counters.${key}`,
        ERROR_REASON.INVALID_SNAPSHOT,
      );
    }

    if (!Array.isArray(snapshotInput.idempotency)) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.idempotency: expected an array');
    }
    if (snapshotInput.idempotency.length > maxIdempotencyKeys) {
      fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.idempotency: exceeds capacity ${maxIdempotencyKeys}`);
    }
    const nextIdempotency = new Map();
    const nextIdempotencyOrder = [];
    for (let index = 0; index < snapshotInput.idempotency.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.idempotency, index)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.idempotency[${index}]: sparse array`);
      }
      const entry = snapshotValidation(
        () => validateSnapshotIdempotencyEntry(snapshotInput.idempotency[index], `snapshot.idempotency[${index}]`),
        `snapshot.idempotency[${index}]`,
      );
      if (nextIdempotency.has(entry.key)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.idempotency[${index}]: duplicate key`);
      }
      nextIdempotency.set(entry.key, entry.record);
      nextIdempotencyOrder.push(entry.key);
    }

    const snapExposure = snapshotInput.exposure;
    snapshotValidation(() => {
      inspectPlainRecord(snapExposure, 'snapshot.exposure', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapExposure, new Set(['watermark', 'last']), 'snapshot.exposure', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapExposure, ['watermark', 'last'], 'snapshot.exposure', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.exposure');
    const nextExposureWatermark = readNonNegativeSafeInteger(
      snapExposure.watermark,
      'snapshot.exposure.watermark',
      ERROR_REASON.INVALID_SNAPSHOT,
    );
    let nextLastExposure = null;
    if (snapExposure.last !== null) {
      snapshotValidation(() => {
        inspectPlainRecord(snapExposure.last, 'snapshot.exposure.last', ERROR_REASON.INVALID_SNAPSHOT);
        checkAllowedKeys(
          snapExposure.last,
          new Set(['fromTick', 'toTick', 'certified', 'source', 'rideId']),
          'snapshot.exposure.last',
          ERROR_REASON.INVALID_SNAPSHOT,
        );
        requireFields(
          snapExposure.last,
          ['fromTick', 'toTick', 'certified', 'source', 'rideId'],
          'snapshot.exposure.last',
          ERROR_REASON.INVALID_SNAPSHOT,
        );
      }, 'snapshot.exposure.last');
      const fromTick = readNonNegativeSafeInteger(snapExposure.last.fromTick, 'snapshot.exposure.last.fromTick', ERROR_REASON.INVALID_SNAPSHOT);
      const toTick = readNonNegativeSafeInteger(snapExposure.last.toTick, 'snapshot.exposure.last.toTick', ERROR_REASON.INVALID_SNAPSHOT);
      if (toTick <= fromTick || toTick !== nextExposureWatermark) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.exposure.last: interval does not match watermark');
      }
      if (typeof snapExposure.last.certified !== 'boolean') {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.exposure.last.certified: invalid');
      }
      if (typeof snapExposure.last.source !== 'string' || !EXPOSURE_SOURCE_SET.has(snapExposure.last.source)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, 'snapshot.exposure.last.source: invalid');
      }
      nextLastExposure = {
        fromTick,
        toTick,
        certified: snapExposure.last.certified,
        source: snapExposure.last.source,
        rideId: snapExposure.last.rideId === null
          ? null
          : readBoundedString(snapExposure.last.rideId, 'snapshot.exposure.last.rideId', LIMITS.maxIdCodeUnits, ERROR_REASON.INVALID_SNAPSHOT),
      };
    }

    const parseWatermarks = (rawList, field) => {
      if (!Array.isArray(rawList)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.evicted.${field}: expected an array`);
      }
      const result = new Map();
      for (let index = 0; index < rawList.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(rawList, index)) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.evicted.${field}[${index}]: sparse array`);
        }
        const raw = rawList[index];
        snapshotValidation(() => {
          inspectPlainRecord(raw, `snapshot.evicted.${field}[${index}]`, ERROR_REASON.INVALID_SNAPSHOT);
          checkAllowedKeys(raw, new Set(['seriesKey', 'maxIndex']), `snapshot.evicted.${field}[${index}]`, ERROR_REASON.INVALID_SNAPSHOT);
          requireFields(raw, ['seriesKey', 'maxIndex'], `snapshot.evicted.${field}[${index}]`, ERROR_REASON.INVALID_SNAPSHOT);
        }, `snapshot.evicted.${field}[${index}]`);
        const seriesKey = readBoundedString(raw.seriesKey, `snapshot.evicted.${field}[${index}].seriesKey`, 1024, ERROR_REASON.INVALID_SNAPSHOT);
        const maxIndex = readNonNegativeSafeInteger(raw.maxIndex, `snapshot.evicted.${field}[${index}].maxIndex`, ERROR_REASON.INVALID_SNAPSHOT);
        if (result.has(seriesKey)) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.evicted.${field}: duplicate seriesKey`);
        }
        result.set(seriesKey, maxIndex);
      }
      return result;
    };
    const snapEvicted = snapshotInput.evicted;
    snapshotValidation(() => {
      inspectPlainRecord(snapEvicted, 'snapshot.evicted', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapEvicted, new Set(['days', 'months']), 'snapshot.evicted', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapEvicted, ['days', 'months'], 'snapshot.evicted', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.evicted');
    const nextEvictedDays = parseWatermarks(snapEvicted.days, 'days');
    const nextEvictedMonths = parseWatermarks(snapEvicted.months, 'months');

    const parseDeleted = (rawList, field) => {
      if (!Array.isArray(rawList)) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.deleted.${field}: expected an array`);
      }
      if (rawList.length > LIMITS.maxTrackedDeletedPeriods) {
        fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.deleted.${field}: exceeds capacity`);
      }
      const out = [];
      const set = new Set();
      for (let index = 0; index < rawList.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(rawList, index)) {
          fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.deleted.${field}[${index}]: sparse array`);
        }
        const id = readBoundedString(rawList[index], `snapshot.deleted.${field}[${index}]`, 2048, ERROR_REASON.INVALID_SNAPSHOT);
        if (set.has(id)) fail(ERROR_REASON.INVALID_SNAPSHOT, `snapshot.deleted.${field}: duplicate periodId`);
        set.add(id);
        out.push(id);
      }
      return { out, set };
    };
    const snapDeleted = snapshotInput.deleted;
    snapshotValidation(() => {
      inspectPlainRecord(snapDeleted, 'snapshot.deleted', ERROR_REASON.INVALID_SNAPSHOT);
      checkAllowedKeys(snapDeleted, new Set(['days', 'months']), 'snapshot.deleted', ERROR_REASON.INVALID_SNAPSHOT);
      requireFields(snapDeleted, ['days', 'months'], 'snapshot.deleted', ERROR_REASON.INVALID_SNAPSHOT);
    }, 'snapshot.deleted');
    const nextDeletedDays = parseDeleted(snapDeleted.days, 'days');
    const nextDeletedMonths = parseDeleted(snapDeleted.months, 'months');

    const parseOptionalRecord = (raw, path, allowedKeys) => {
      if (raw === null || raw === undefined) return null;
      snapshotValidation(() => {
        inspectPlainRecord(raw, path, ERROR_REASON.INVALID_SNAPSHOT);
        checkAllowedKeys(raw, allowedKeys, path, ERROR_REASON.INVALID_SNAPSHOT);
      }, path);
      return { ...raw };
    };
    const nextLastRefusal = parseOptionalRecord(
      snapshotInput.lastRefusal,
      'snapshot.lastRefusal',
      new Set([
        'kind', 'reason', 'rideId', 'adjustmentId', 'costId', 'exposureId',
        'fromTick', 'toTick', 'markerId', 'intervalKey', 'tick', 'settlementId',
      ]),
    );
    const nextLastEviction = parseOptionalRecord(
      snapshotInput.lastEviction,
      'snapshot.lastEviction',
      new Set(['kind', 'periodId', 'reason', 'startTick', 'endTick']),
    );
    const nextLastDeletion = parseOptionalRecord(
      snapshotInput.lastDeletion,
      'snapshot.lastDeletion',
      new Set(['kind', 'periodId', 'reason', 'startTick', 'endTick']),
    );

    // Commit the validated snapshot atomically.
    config = nextConfig;
    epochStartTick = nextEpochStartTick;
    epochIndex = nextEpochIndex;
    tickVar = nextTick;
    dayBuckets = new Map();
    monthBuckets = new Map();
    dayOrder = [];
    monthOrder = [];
    for (const bucket of nextDays) {
      dayBuckets.set(bucket.periodId, bucket);
      dayOrder.push(bucket.periodId);
    }
    for (const bucket of nextMonths) {
      monthBuckets.set(bucket.periodId, bucket);
      monthOrder.push(bucket.periodId);
    }
    sortOrder(dayOrder, dayBuckets);
    sortOrder(monthOrder, monthBuckets);
    cumulative = nextCumulative;
    counters = nextCounters;
    idempotency = nextIdempotency;
    idempotencyOrder = nextIdempotencyOrder;
    exposureWatermark = nextExposureWatermark;
    lastExposure = nextLastExposure;
    evictedDayWatermarks = nextEvictedDays;
    evictedMonthWatermarks = nextEvictedMonths;
    deletedDayIds = nextDeletedDays.out;
    deletedMonthIds = nextDeletedMonths.out;
    deletedDaySet = nextDeletedDays.set;
    deletedMonthSet = nextDeletedMonths.set;
    lastRefusal = nextLastRefusal;
    lastEviction = nextLastEviction;
    lastDeletion = nextLastDeletion;
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      restored: true,
      tick: tickVar,
      days: dayBuckets.size,
      months: monthBuckets.size,
      idempotencyKeys: idempotency.size,
      revenueMinorUnits: cumulative.revenueMinorUnits,
      historyScans: 0,
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    const input = resetInput === undefined ? {} : resetInput;
    inspectPlainRecord(input, 'reset options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(input, new Set(['tick', 'preserveStats']), 'reset options', ERROR_REASON.UNKNOWN_FIELD);
    let startTick = epochStartTick;
    if (hasOwn(input, 'tick')) {
      startTick = readNonNegativeSafeInteger(input.tick, 'reset.tick', ERROR_REASON.INVALID_TICK);
      if (startTick < epochStartTick) {
        fail(ERROR_REASON.INVALID_TICK, 'reset.tick: precedes epochStartTick');
      }
    }
    let preserveStats = false;
    if (hasOwn(input, 'preserveStats')) {
      preserveStats = readBoolean(input.preserveStats, 'reset.preserveStats', ERROR_REASON.INVALID_INPUT);
    }
    const clearedDays = dayBuckets.size;
    const clearedMonths = monthBuckets.size;
    const clearedIdempotencyKeys = idempotency.size;
    dayBuckets = new Map();
    monthBuckets = new Map();
    dayOrder = [];
    monthOrder = [];
    cumulative = createAccumulator();
    idempotency = new Map();
    idempotencyOrder = [];
    exposureWatermark = startTick;
    lastExposure = null;
    evictedDayWatermarks = new Map();
    evictedMonthWatermarks = new Map();
    deletedDayIds = [];
    deletedMonthIds = [];
    deletedDaySet = new Set();
    deletedMonthSet = new Set();
    lastRefusal = null;
    lastEviction = null;
    lastDeletion = null;
    tickVar = startTick;
    if (!preserveStats) counters = createCounters();
    for (const key of Object.keys(readCounters)) readCounters[key] = 0;
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      fullReset: true,
      tick: startTick,
      clearedDays,
      clearedMonths,
      clearedIdempotencyKeys,
      preserveStats,
      historyScans: 0,
    });
  }

  function stats() {
    return deepFreeze({
      version: KPI_VERSION,
      schemaVersion: KPI_SCHEMA_VERSION,
      units: KPI_UNITS,
      tickHz: KPI_TICK_HZ,
      kind: 'KPI_STORE',
      historyScans: 0,
      disposed,
      tick: disposed ? 0 : tickVar,
      retainedDays: disposed ? 0 : dayBuckets.size,
      retainedMonths: disposed ? 0 : monthBuckets.size,
      retainedIdempotencyKeys: disposed ? 0 : idempotency.size,
      maxDays,
      maxMonths,
      maxIdempotencyKeys,
      maxMarkersPerBucket,
      maxControlIntervalsPerBucket,
      overflowPolicy,
      currency: KPI_CURRENCY,
      economyClockVersion: disposed ? null : config.clockVersion,
      configId: disposed ? null : config.configId,
      epochStartTick: disposed ? null : epochStartTick,
      epochIndex: disposed ? null : epochIndex,
      counters: deepFreeze(disposed ? createCounters() : cloneCounters(counters)),
      readCounters: deepFreeze({ ...readCounters, historyScans: 0, ledgerScans: 0, reviewScans: 0 }),
      lastRefusal: disposed ? null : lastRefusal,
      lastEviction: disposed ? null : lastEviction,
      lastDeletion: disposed ? null : lastDeletion,
      sideEffects: KPI_SIDE_EFFECTS,
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  function tick() {
    assertLive();
    return tickVar;
  }

  const api = {
    applySettlement,
    ingestSettlementResult,
    applyAdjustment,
    ingestAdjustmentResult,
    applyCost,
    applyReview,
    ingestReviewResult,
    applyProfileActivation,
    recordProfileActivation: applyProfileActivation,
    applyControlInterval,
    recordExposure,
    recordExposureStep,
    setTick,
    advanceTo: setTick,
    reconfigure,
    getDay,
    readDay: readDayAt,
    getMonth,
    readMonth: readMonthAt,
    getBucket,
    dayHistory,
    monthHistory,
    totals,
    windowTotals,
    projection,
    readModel,
    deleteBucket,
    snapshot,
    restore,
    reset,
    stats,
    tick,
    dispose,
  };
  Object.defineProperty(api, 'disposed', {
    get() { return disposed; },
    enumerable: true,
  });
  return Object.freeze(api);
}
