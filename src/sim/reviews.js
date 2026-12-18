/**
 * Deterministic simulated customer reviews for taxi rides (PBI 324).
 *
 * Invariants: pure CPU ES module; no renderer, DOM, wall clock, timers, network,
 * `Math.random`, XP, progression or profile-store dependency. Every review is
 * derived from real ride facts supplied by their owners: planned vs actual ride
 * timing, the passenger-only comfort snapshot derived once by the shared
 * `deriveComfortIntervals` helper (PBI 299), explicit incident facts, explicit
 * blocked-time facts and the closed terminal ride outcome. Missing optional
 * facts stay unavailable (their applied penalty term is 0) and are never
 * invented.
 *
 * Rating model: `reviews-v1` computes
 *
 *   rating = clamp(round(5
 *     - delayPenalty
 *     - comfortPenalty
 *     - incidentPenalty
 *     - failurePenalty
 *     + preferenceAdjustment), 0, 5)
 *
 * with an integer 0-5 result (`HALF_UP` rounding), versioned coefficients and a
 * deterministic preference draw seeded only from `(rideId, customerId)` via a
 * stable FNV-1a 64-bit preference seed. Comfort, incident, delay, failure and
 * preference dimensions stay separate and inspectable, so a high overall score
 * never masks a collision, blocked route or harsh comfort; suppression windows
 * only affect the comfort snapshot (excluded sample/interval counters are
 * retained) and never erase a real incident, delay or failure.
 *
 * Closed review reason vocabulary (`review-reasons-v1`): `ON_TIME`,
 * `SMOOTH_DRIVE`, `EFFICIENT_DELIVERY`, `LATE_ARRIVAL`, `HARD_BRAKING`,
 * `COLLISION`, `BLOCKED_ROUTE`, `RIDE_FAILED`, `RIDE_CANCELLED`. The open
 * `BLOCKED_ROUTE` decision from ECONOMY.md is resolved by including it in this
 * versioned vocabulary; no unknown reason code can be emitted.
 *
 * Uniqueness and reissue: at most one review exists per evaluable ride, keyed
 * idempotently by `ride-review:<rideId>`. A repeated event returns `DUPLICATE`
 * with the existing review and changes nothing. Civilians are rejected
 * (`CIVILIAN_REJECTED`), `SCENARIO_RESET` closures and passenger-less rides are
 * skipped without inventing a rating. Historical reviews are never recalculated
 * silently when the active model changes. The only reissue path is explicit
 * `reissueReview({ rideId, tick, acknowledgeModelChange: true, ... })`: it
 * keeps one review, increments `revision`, records the new model version,
 * preserves every prior revision in `history`, and applies only the returned
 * delta to aggregates/histograms (review count unchanged). The store exposes
 * cumulative aggregates with `meanRating = ratingSum / reviewCount`, and
 * `UNAVAILABLE` / `NO_REVIEWS` when no reviews exist, bounded FIFO registries
 * (4096 reviews, 8192 idempotency keys), verified snapshot/restore, an explicit
 * low-level reset for clean fixtures and structural zero side effects towards
 * XP, profiles or ride demand (`ratingToDemandFeedback: false`).
 *
 * Contract: `createReviewStore({ model?, maxReviews?, maxIdempotencyKeys?,
 * tick? })` returns `recordReview`, `record` (alias), `reissueReview`,
 * `getReview`, `review` (alias), `listReviews`, `aggregate`, `readModel`,
 * `setModel`, `snapshot`, `restore`, `reset`, `stats`, `tick`, `dispose`.
 * Pure exports: `createReviewModel`, `computeReviewRating`,
 * `preferenceSeedFor`, `preferenceDrawFor`, `preferenceAdjustmentFor`,
 * `reviewIdFor`, `reviewKeyFor`, `DEFAULT_REVIEW_MODEL`,
 * `REVIEW_MODEL_VERSION`, `REVIEW_REASON_CODES`, closed statuses, result
 * reasons, error reasons, limits and constants.
 */

import { TICK_HZ } from './events.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
  RIDE_STATES,
} from './ride-fsm.js';
import { CONTROL_MODES, RIDE_PHASES } from './metrics.js';

export const REVIEWS_VERSION = '324-reviews-v1';
export const REVIEWS_SCHEMA_VERSION = 1;
export const REVIEWS_UNITS = 'SI';
export const REVIEWS_TICK_HZ = TICK_HZ;
export const REVIEW_MODEL_VERSION = 'reviews-v1';
export const REVIEW_REASON_VOCABULARY_VERSION = 'review-reasons-v1';

/** Closed rating roundings (versioned; only HALF_UP is defined in v1). */
export const REVIEW_ROUNDING_MODES = Object.freeze({
  HALF_UP: 'HALF_UP',
});

/** Closed review reason vocabulary for `review-reasons-v1`. */
export const REVIEW_REASON_CODES = Object.freeze({
  ON_TIME: 'ON_TIME',
  SMOOTH_DRIVE: 'SMOOTH_DRIVE',
  EFFICIENT_DELIVERY: 'EFFICIENT_DELIVERY',
  LATE_ARRIVAL: 'LATE_ARRIVAL',
  HARD_BRAKING: 'HARD_BRAKING',
  COLLISION: 'COLLISION',
  BLOCKED_ROUTE: 'BLOCKED_ROUTE',
  RIDE_FAILED: 'RIDE_FAILED',
  RIDE_CANCELLED: 'RIDE_CANCELLED',
});
export const REVIEW_REASON_CODE_LIST = Object.freeze(Object.values(REVIEW_REASON_CODES));
const REASON_CODE_SET = new Set(REVIEW_REASON_CODE_LIST);

/** Closed review result statuses. */
export const REVIEW_RESULT_STATUSES = Object.freeze({
  RECORDED: 'RECORDED',
  REISSUED: 'REISSUED',
  DUPLICATE: 'DUPLICATE',
  REJECTED: 'REJECTED',
  SKIPPED: 'SKIPPED',
});

/** Closed non-throwing result reasons (refusals, skips and duplicates). */
export const REVIEW_RESULT_REASONS = Object.freeze({
  DUPLICATE: 'DUPLICATE',
  CIVILIAN_REJECTED: 'CIVILIAN_REJECTED',
  NO_PASSENGER: 'NO_PASSENGER',
  SCENARIO_RESET: 'SCENARIO_RESET',
  ACKNOWLEDGEMENT_REQUIRED: 'ACKNOWLEDGEMENT_REQUIRED',
  REVIEW_NOT_FOUND: 'REVIEW_NOT_FOUND',
  REVISION_LIMIT: 'REVISION_LIMIT',
});

/** Closed aggregate rating availability states/reasons. */
export const REVIEW_RATING_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
});
export const REVIEW_UNAVAILABLE_REASONS = Object.freeze({
  NO_REVIEWS: 'NO_REVIEWS',
});

/** Closed terminal states accepted by reviews. */
export const REVIEW_TERMINAL_STATES = Object.freeze({
  COMPLETED: RIDE_STATES.COMPLETED,
  FAILED: RIDE_STATES.FAILED,
  CANCELLED: RIDE_STATES.CANCELLED,
});
const TERMINAL_STATE_SET = new Set(Object.values(REVIEW_TERMINAL_STATES));
const FAILURE_REASON_SET = new Set(Object.values(RIDE_FAILURE_REASONS));
const CANCELLATION_REASON_SET = new Set(Object.values(RIDE_CANCELLATION_REASONS));
const CONTROL_MODE_SET = new Set(Object.values(CONTROL_MODES));
const RIDE_PHASE_SET = new Set(Object.values(RIDE_PHASES));

/** Closed incident fact kinds; both count as real incident consequences. */
export const REVIEW_INCIDENT_KINDS = Object.freeze({
  COLLISION: 'COLLISION',
  IMPACT: 'IMPACT',
});
const INCIDENT_KIND_SET = new Set(Object.values(REVIEW_INCIDENT_KINDS));

const VEHICLE_KINDS = Object.freeze({
  TAXI: 'TAXI',
  CIVILIAN: 'CIVILIAN',
});

/** Closed error reasons carried by `ReviewsError`. */
export const REVIEWS_ERROR_REASONS = Object.freeze({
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
  INVALID_MODEL: 'INVALID_MODEL',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_TERMINAL_STATE: 'INVALID_TERMINAL_STATE',
  INVALID_TERMINAL_REASON: 'INVALID_TERMINAL_REASON',
  INVALID_PASSENGER_FLAG: 'INVALID_PASSENGER_FLAG',
  INVALID_VEHICLE_KIND: 'INVALID_VEHICLE_KIND',
  INVALID_DURATION: 'INVALID_DURATION',
  INVALID_COMFORT_EVIDENCE: 'INVALID_COMFORT_EVIDENCE',
  INVALID_INCIDENT: 'INVALID_INCIDENT',
  DUPLICATE_INCIDENT: 'DUPLICATE_INCIDENT',
  INCIDENT_LIMIT: 'INCIDENT_LIMIT',
  INVALID_BLOCKED_EVIDENCE: 'INVALID_BLOCKED_EVIDENCE',
  INVALID_CONTROL_INTERVALS: 'INVALID_CONTROL_INTERVALS',
  INVALID_PROFILE_VERSIONS: 'INVALID_PROFILE_VERSIONS',
  INVALID_EXPOSURE: 'INVALID_EXPOSURE',
  INVALID_REASON_CODE: 'INVALID_REASON_CODE',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  DISPOSED: 'DISPOSED',
});
const ERROR_REASON_SET = new Set(Object.values(REVIEWS_ERROR_REASONS));

/** Deterministic domain error carrying a closed reason code. */
export class ReviewsError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'ReviewsError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

/** Documented bounded capacities and validation ceilings. */
export const REVIEWS_LIMITS = Object.freeze({
  defaultMaxReviews: 4096,
  hardMaxReviews: 4096,
  defaultMaxIdempotencyKeys: 8192,
  hardMaxIdempotencyKeys: 8192,
  maxRevisionsPerReview: 16,
  maxIncidentsPerRide: 64,
  maxControlIntervals: 64,
  maxProfileVersions: 32,
  maxRideIdCodeUnits: 512,
  maxCustomerIdCodeUnits: 256,
  maxTaxiIdCodeUnits: 512,
  maxModelVersionCodeUnits: 128,
  maxSourceIdCodeUnits: 512,
  maxReasonCodeUnits: 64,
  maxExposureSeconds: 1_000_000_000,
  maxDurationSeconds: 1_000_000_000,
  maxBlockedSeconds: 1_000_000_000,
  maxImpulseNs: 1e12,
  maxIntensity: 1e9,
});

export const REVIEWS_DEFAULTS = Object.freeze({
  maxReviews: REVIEWS_LIMITS.defaultMaxReviews,
  maxIdempotencyKeys: REVIEWS_LIMITS.defaultMaxIdempotencyKeys,
  tick: 0,
});

/** Structural proof that reviews have no XP, profile or demand write path. */
export const REVIEW_SIDE_EFFECTS = Object.freeze({
  xpWrites: 0,
  xpDebits: 0,
  profileWrites: 0,
  learningJobs: 0,
  demandWrites: 0,
  ratingToDemandFeedback: false,
});

/** Versioned default review model (provisional calibration values). */
export const DEFAULT_REVIEW_MODEL = Object.freeze({
  reviewModelVersion: REVIEW_MODEL_VERSION,
  roundingMode: REVIEW_ROUNDING_MODES.HALF_UP,
  delayPenaltyPerMinute: 1,
  delayPenaltyCap: 3,
  comfortPenaltyCap: 5,
  collisionPenaltyPerIncident: 1,
  collisionPenaltyCap: 3,
  blockedGraceSeconds: 30,
  blockedPenaltyPerMinute: 1,
  blockedPenaltyCap: 2,
  incidentPenaltyCap: 5,
  failedRidePenalty: 3,
  cancelledWithPassengerPenalty: 2,
  preferenceMin: -0.5,
  preferenceMax: 0.5,
});
export const REVIEW_MODEL_KEYS = Object.freeze(Object.keys(DEFAULT_REVIEW_MODEL));
const REVIEW_MODEL_KEY_SET = new Set(REVIEW_MODEL_KEYS);

const ERROR_REASON = REVIEWS_ERROR_REASONS;
const LIMITS = REVIEWS_LIMITS;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMPTY = Object.freeze([]);
const FLOAT_SCALE = 1e9;
const UINT32_MAX = 0xffffffff;
const SEED_PATTERN = /^[0-9a-f]{16}$/;

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  if (!ERROR_REASON_SET.has(reason)) {
    throw new Error(`unknown ReviewsError reason ${reason}`);
  }
  throw new ReviewsError(message, reason, details);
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
      fail(shapeReason, `${path}.${key}: is not inspectable`);
    }
    if (!descriptor) continue;
    if (descriptor.get || descriptor.set) {
      fail(ERROR_REASON.ACCESSOR_FIELD, `${path}.${key}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(ERROR_REASON.NON_ENUMERABLE_FIELD, `${path}.${key}: non-enumerable properties are not allowed`);
    }
  }
  return value;
}

function checkAllowedKeys(record, allowedSet, path, reason = ERROR_REASON.UNKNOWN_FIELD) {
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) fail(reason, `${path}.${key}: unknown field`, { field: key });
  }
}

function requireFields(record, keys, path, reason = ERROR_REASON.MISSING_FIELD) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      fail(reason, `${path}.${key}: is required`, { field: key });
    }
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  if (Object.isFrozen(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  Object.freeze(value);
  return value;
}

function quantize(value) {
  if (!Number.isFinite(value)) return value;
  const rounded = Math.round(value * FLOAT_SCALE) / FLOAT_SCALE;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isBoundedString(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.trim().length > 0
    && !CONTROL_CHARS.test(value);
}

function readBoundedString(value, path, maxLength, reason = ERROR_REASON.INVALID_ID) {
  if (!isBoundedString(value, maxLength)) {
    fail(reason, `${path}: expected a non-empty bounded string`);
  }
  return value;
}

function readNonNegativeSafeInteger(value, path, reason) {
  if (!isNonNegativeSafeInteger(value)) {
    fail(reason, `${path}: expected a non-negative safe integer`);
  }
  return value === 0 ? 0 : value;
}

function readPositiveSafeInteger(value, path, reason) {
  if (!isPositiveSafeInteger(value)) {
    fail(reason, `${path}: expected a positive safe integer`);
  }
  return value;
}

function readNonNegativeFinite(value, path, reason, max = Infinity) {
  if (!isFiniteNumber(value) || value < 0 || value > max) {
    fail(reason, `${path}: expected a non-negative finite number`);
  }
  return value === 0 ? 0 : value;
}

function readBoolean(value, path, reason) {
  if (typeof value !== 'boolean') fail(reason, `${path}: expected a boolean`);
  return value;
}

function deepEqualPlain(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualPlain(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqualPlain(a[key], b[key])) return false;
  }
  return true;
}

function snapshotValidation(run, path) {
  try {
    return run();
  } catch (error) {
    if (error instanceof ReviewsError) {
      if (error.reason === ERROR_REASON.SNAPSHOT_INVALID
        || error.reason === ERROR_REASON.SNAPSHOT_VERSION) {
        throw error;
      }
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: ${error.message}`);
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Versioned model and deterministic preference/rating helpers                */
/* -------------------------------------------------------------------------- */

/** Validate and freeze a versioned review model (partial overrides allowed). */
export function createReviewModel(overridesInput = {}) {
  const overrides = overridesInput === undefined ? {} : overridesInput;
  inspectPlainRecord(overrides, 'reviewModel', ERROR_REASON.INVALID_MODEL);
  checkAllowedKeys(overrides, REVIEW_MODEL_KEY_SET, 'reviewModel', ERROR_REASON.INVALID_MODEL);
  const merged = { ...DEFAULT_REVIEW_MODEL, ...overrides };
  if (!isBoundedString(merged.reviewModelVersion, LIMITS.maxModelVersionCodeUnits)) {
    fail(ERROR_REASON.INVALID_MODEL, 'reviewModel.reviewModelVersion: expected a bounded string');
  }
  if (merged.roundingMode !== REVIEW_ROUNDING_MODES.HALF_UP) {
    fail(ERROR_REASON.INVALID_MODEL, 'reviewModel.roundingMode: unsupported rounding mode');
  }
  const nonNegative = [
    'delayPenaltyPerMinute',
    'collisionPenaltyPerIncident',
    'blockedGraceSeconds',
    'blockedPenaltyPerMinute',
  ];
  for (const key of nonNegative) {
    if (!isFiniteNumber(merged[key]) || merged[key] < 0) {
      fail(ERROR_REASON.INVALID_MODEL, `reviewModel.${key}: expected a non-negative finite number`);
    }
  }
  const capped = [
    'delayPenaltyCap',
    'comfortPenaltyCap',
    'collisionPenaltyCap',
    'blockedPenaltyCap',
    'incidentPenaltyCap',
    'failedRidePenalty',
    'cancelledWithPassengerPenalty',
  ];
  for (const key of capped) {
    if (!isFiniteNumber(merged[key]) || merged[key] < 0 || merged[key] > 5) {
      fail(ERROR_REASON.INVALID_MODEL, `reviewModel.${key}: expected a number in 0..5`);
    }
  }
  if (!isFiniteNumber(merged.preferenceMin) || merged.preferenceMin < -5 || merged.preferenceMin > 5) {
    fail(ERROR_REASON.INVALID_MODEL, 'reviewModel.preferenceMin: expected a number in -5..5');
  }
  if (!isFiniteNumber(merged.preferenceMax) || merged.preferenceMax < -5 || merged.preferenceMax > 5) {
    fail(ERROR_REASON.INVALID_MODEL, 'reviewModel.preferenceMax: expected a number in -5..5');
  }
  if (merged.preferenceMin > merged.preferenceMax) {
    fail(ERROR_REASON.INVALID_MODEL, 'reviewModel.preferenceMin: must not exceed preferenceMax');
  }
  return deepFreeze({
    reviewModelVersion: merged.reviewModelVersion,
    roundingMode: merged.roundingMode,
    delayPenaltyPerMinute: merged.delayPenaltyPerMinute,
    delayPenaltyCap: merged.delayPenaltyCap,
    comfortPenaltyCap: merged.comfortPenaltyCap,
    collisionPenaltyPerIncident: merged.collisionPenaltyPerIncident,
    collisionPenaltyCap: merged.collisionPenaltyCap,
    blockedGraceSeconds: merged.blockedGraceSeconds,
    blockedPenaltyPerMinute: merged.blockedPenaltyPerMinute,
    blockedPenaltyCap: merged.blockedPenaltyCap,
    incidentPenaltyCap: merged.incidentPenaltyCap,
    failedRidePenalty: merged.failedRidePenalty,
    cancelledWithPassengerPenalty: merged.cancelledWithPassengerPenalty,
    preferenceMin: merged.preferenceMin,
    preferenceMax: merged.preferenceMax,
  });
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Stable review identity (also the idempotency key) for a ride. */
export function reviewIdFor(rideIdInput) {
  const rideId = readBoundedString(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
  return `ride-review:${rideId}`;
}

/** Stable idempotency key `ride-review:<rideId>`. */
export function reviewKeyFor(rideIdInput) {
  return reviewIdFor(rideIdInput);
}

/** Deterministic preference seed derived only from ride and customer identity. */
export function preferenceSeedFor(rideIdInput, customerIdInput) {
  const rideId = readBoundedString(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
  const customerId = readBoundedString(customerIdInput, 'customerId', LIMITS.maxCustomerIdCodeUnits);
  return fnv1a64Hex(`${rideId}\u0000${customerId}`);
}

/** Deterministic 32-bit preference draw derived from a 16-hex seed. */
export function preferenceDrawFor(seedInput) {
  if (typeof seedInput !== 'string' || !SEED_PATTERN.test(seedInput)) {
    fail(ERROR_REASON.INVALID_INPUT, 'preference seed: expected 16 lowercase hex digits');
  }
  return Number.parseInt(seedInput.slice(0, 8), 16);
}

/** Deterministic preference adjustment for a seed under a versioned model. */
export function preferenceAdjustmentFor(seedInput, modelInput = DEFAULT_REVIEW_MODEL) {
  if (typeof seedInput !== 'string' || !SEED_PATTERN.test(seedInput)) {
    fail(ERROR_REASON.INVALID_INPUT, 'preference seed: expected 16 lowercase hex digits');
  }
  const model = isPlainObject(modelInput) ? createReviewModel(modelInput) : modelInput;
  if (!isPlainObject(model)) {
    fail(ERROR_REASON.INVALID_MODEL, 'model: expected a review model');
  }
  const draw = preferenceDrawFor(seedInput);
  const raw = draw / UINT32_MAX;
  const adjustment = quantize(model.preferenceMin + (model.preferenceMax - model.preferenceMin) * raw);
  return deepFreeze({
    seed: seedInput,
    draw,
    raw,
    adjustment,
    min: model.preferenceMin,
    max: model.preferenceMax,
  });
}

/** Pure rating formula `clamp(round(5 - penalties + preference), 0, 5)`. */
export function computeReviewRating(termsInput, modelInput = DEFAULT_REVIEW_MODEL) {
  const terms = termsInput === undefined ? {} : termsInput;
  inspectPlainRecord(terms, 'ratingTerms', ERROR_REASON.INVALID_INPUT);
  const allowed = new Set([
    'delayPenalty',
    'comfortPenalty',
    'incidentPenalty',
    'failurePenalty',
    'preferenceAdjustment',
  ]);
  checkAllowedKeys(terms, allowed, 'ratingTerms', ERROR_REASON.INVALID_INPUT);
  const read = (key) => {
    if (!Object.prototype.hasOwnProperty.call(terms, key) || terms[key] === undefined) return 0;
    if (!isFiniteNumber(terms[key])) {
      fail(ERROR_REASON.INVALID_INPUT, `ratingTerms.${key}: expected a finite number`);
    }
    return terms[key];
  };
  const model = isPlainObject(modelInput) ? createReviewModel(modelInput) : modelInput;
  if (!isPlainObject(model) || model.roundingMode !== REVIEW_ROUNDING_MODES.HALF_UP) {
    fail(ERROR_REASON.INVALID_MODEL, 'model: expected a validated HALF_UP review model');
  }
  const raw = 5
    - read('delayPenalty')
    - read('comfortPenalty')
    - read('incidentPenalty')
    - read('failurePenalty')
    + read('preferenceAdjustment');
  const rounded = Math.floor(raw + 0.5);
  const clamped = Math.min(5, Math.max(0, rounded));
  return clamped === 0 ? 0 : clamped;
}

function computeRatingFromTerms(terms, model) {
  return computeReviewRating(terms, model);
}

/* -------------------------------------------------------------------------- */
/* Evidence normalization                                                     */
/* -------------------------------------------------------------------------- */

const COMFORT_EVIDENCE_KEYS = Object.freeze([
  'state',
  'reason',
  'penalty',
  'score',
  'rideId',
  'intervals',
  'passengerTicks',
  'passengerSeconds',
  'jerkSamples',
  'lateralSamples',
  'totalSamples',
  'usedSamples',
  'accelerationViolations',
  'jerkViolations',
  'lateralViolations',
  'excludedSamples',
  'excludedIntervals',
  'omittedIntervals',
  'suppressionWindowCount',
  'peakLongitudinalAcceleration',
  'meanLongitudinalAcceleration',
  'peakLateralAcceleration',
  'meanLateralAcceleration',
  'peakJerk',
  'lateralCapabilityMps2',
  'lateralCapabilityCertified',
  'exposureCertified',
  'thresholds',
  'scoreModelVersion',
  'controlMode',
  'learningEligible',
  'taxiId',
  'ridePhase',
  'startTick',
  'endTick',
]);
const COMFORT_EVIDENCE_KEY_SET = new Set(COMFORT_EVIDENCE_KEYS);

const COMFORT_INPUT_ALLOWED_KEYS = new Set([
  ...COMFORT_EVIDENCE_KEYS,
  'ok',
  'comfortPenalty',
  'comfortScore',
  'scoreState',
  'scoreReason',
  'thresholds',
  'accelerationJerkMps3',
  'comfortDecelerationMps2',
  'passengerAboard',
]);

function readOptionalCount(fields, name, reason = ERROR_REASON.INVALID_COMFORT_EVIDENCE) {
  if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) return null;
  const value = fields.get(name);
  if (!isNonNegativeSafeInteger(value)) fail(reason, `comfort.${name}: expected a non-negative integer`);
  return value === 0 ? 0 : value;
}

function readOptionalNonNegativeNumber(fields, name, reason = ERROR_REASON.INVALID_COMFORT_EVIDENCE) {
  if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) return null;
  const value = fields.get(name);
  if (!isFiniteNumber(value) || value < 0) fail(reason, `comfort.${name}: expected a non-negative finite number`);
  return value === 0 ? 0 : value;
}

function readOptionalBoolean(fields, name, reason = ERROR_REASON.INVALID_COMFORT_EVIDENCE) {
  if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) return null;
  const value = fields.get(name);
  if (typeof value !== 'boolean') fail(reason, `comfort.${name}: expected a boolean`);
  return value;
}

function readOptionalString(fields, name, maxLength, reason = ERROR_REASON.INVALID_COMFORT_EVIDENCE) {
  if (!fields.has(name) || fields.get(name) === undefined || fields.get(name) === null) return null;
  const value = fields.get(name);
  if (!isBoundedString(value, maxLength)) fail(reason, `comfort.${name}: expected a bounded string`);
  return value;
}

function normalizeThresholds(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.thresholds: expected a plain object');
  }
  inspectPlainRecord(raw, 'comfort.thresholds', ERROR_REASON.INVALID_COMFORT_EVIDENCE);
  const allowed = new Set(['comfortDecelerationMps2', 'accelerationJerkMps3', 'source']);
  checkAllowedKeys(raw, allowed, 'comfort.thresholds', ERROR_REASON.INVALID_COMFORT_EVIDENCE);
  const decel = raw.comfortDecelerationMps2 === undefined || raw.comfortDecelerationMps2 === null
    ? null
    : raw.comfortDecelerationMps2;
  const jerk = raw.accelerationJerkMps3 === undefined || raw.accelerationJerkMps3 === null
    ? null
    : raw.accelerationJerkMps3;
  if (decel !== null && (!isFiniteNumber(decel) || decel <= 0)) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.thresholds.comfortDecelerationMps2: invalid');
  }
  if (jerk !== null && (!isFiniteNumber(jerk) || jerk <= 0)) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.thresholds.accelerationJerkMps3: invalid');
  }
  let source = null;
  if (raw.source !== undefined && raw.source !== null) {
    if (!isBoundedString(raw.source, 128)) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.thresholds.source: invalid');
    }
    source = raw.source;
  }
  return deepFreeze({
    comfortDecelerationMps2: decel,
    accelerationJerkMps3: jerk,
    source,
  });
}

function emptyComfortEvidence(rideId, reason) {
  return deepFreeze({
    state: REVIEW_RATING_STATES.UNAVAILABLE,
    reason,
    penalty: null,
    score: null,
    rideId,
    intervals: null,
    passengerTicks: null,
    passengerSeconds: null,
    jerkSamples: null,
    lateralSamples: null,
    totalSamples: null,
    usedSamples: null,
    accelerationViolations: null,
    jerkViolations: null,
    lateralViolations: null,
    excludedSamples: null,
    excludedIntervals: null,
    omittedIntervals: null,
    suppressionWindowCount: null,
    peakLongitudinalAcceleration: null,
    meanLongitudinalAcceleration: null,
    peakLateralAcceleration: null,
    meanLateralAcceleration: null,
    peakJerk: null,
    lateralCapabilityMps2: null,
    lateralCapabilityCertified: null,
    exposureCertified: null,
    thresholds: null,
    scoreModelVersion: null,
    controlMode: null,
    learningEligible: null,
    taxiId: null,
    ridePhase: null,
    startTick: null,
    endTick: null,
  });
}

/**
 * Normalize an exact passenger comfort snapshot derived once by
 * `deriveComfortIntervals` or retained by the comfort metrics ride record.
 * Does not derive comfort again and never invents missing counters.
 */
function normalizeComfortEvidence(rawInput, rideId, terminalTick) {
  const raw = rawInput;
  if (raw === undefined || raw === null) {
    return emptyComfortEvidence(rideId, 'NO_EXPOSURE');
  }
  inspectPlainRecord(raw, 'comfort', ERROR_REASON.INVALID_COMFORT_EVIDENCE);
  const fields = new Map(Object.entries(raw));
  checkAllowedKeys(raw, COMFORT_INPUT_ALLOWED_KEYS, 'comfort', ERROR_REASON.INVALID_COMFORT_EVIDENCE);
  if (fields.has('rideId') && fields.get('rideId') !== null) {
    if (!isBoundedString(fields.get('rideId'), LIMITS.maxRideIdCodeUnits)
      || fields.get('rideId') !== rideId) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.rideId: must match the reviewed ride');
    }
  }
  if (fields.has('passengerAboard') && fields.get('passengerAboard') !== null
    && fields.get('passengerAboard') !== true) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.passengerAboard: comfort requires a passenger');
  }
  const ridePhase = (() => {
    if (!fields.has('ridePhase') || fields.get('ridePhase') === null) return null;
    const value = fields.get('ridePhase');
    if (!RIDE_PHASE_SET.has(value)) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.ridePhase: invalid ride phase');
    }
    return value;
  })();
  const controlMode = (() => {
    if (!fields.has('controlMode') || fields.get('controlMode') === null) return null;
    const value = fields.get('controlMode');
    if (!CONTROL_MODE_SET.has(value)) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.controlMode: invalid control mode');
    }
    return value;
  })();
  const taxiId = (() => {
    if (!fields.has('taxiId') || fields.get('taxiId') === null) return null;
    const value = fields.get('taxiId');
    if (!isBoundedString(value, LIMITS.maxTaxiIdCodeUnits)) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.taxiId: invalid id');
    }
    return value;
  })();
  const startTick = readOptionalCount(fields, 'startTick');
  const endTick = readOptionalCount(fields, 'endTick');
  if (startTick !== null && endTick !== null && startTick > endTick) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.startTick: exceeds endTick');
  }
  if (endTick !== null && terminalTick !== null && endTick > terminalTick) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.endTick: after terminal tick');
  }
  const intervals = readOptionalCount(fields, 'intervals');
  const passengerTicks = readOptionalCount(fields, 'passengerTicks');
  const passengerSeconds = readOptionalNonNegativeNumber(fields, 'passengerSeconds');
  if (passengerTicks !== null && passengerSeconds !== null
    && Math.abs(passengerSeconds - passengerTicks / TICK_HZ) > 1e-9) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.passengerSeconds: does not match passengerTicks');
  }
  const jerkSamples = readOptionalCount(fields, 'jerkSamples');
  const lateralSamples = readOptionalCount(fields, 'lateralSamples');
  const totalSamples = readOptionalCount(fields, 'totalSamples');
  const usedSamples = readOptionalCount(fields, 'usedSamples');
  if (totalSamples !== null && usedSamples !== null && usedSamples > totalSamples) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.usedSamples: exceeds totalSamples');
  }
  const accelerationViolations = readOptionalCount(fields, 'accelerationViolations');
  const jerkViolations = readOptionalCount(fields, 'jerkViolations');
  const lateralViolations = readOptionalCount(fields, 'lateralViolations');
  if (intervals !== null && accelerationViolations !== null && accelerationViolations > intervals) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.accelerationViolations: exceeds intervals');
  }
  if (jerkSamples !== null && jerkViolations !== null && jerkViolations > jerkSamples) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.jerkViolations: exceeds jerkSamples');
  }
  if (lateralSamples !== null && lateralViolations !== null && lateralViolations > lateralSamples) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.lateralViolations: exceeds lateralSamples');
  }
  const excludedSamples = readOptionalCount(fields, 'excludedSamples');
  const excludedIntervals = readOptionalCount(fields, 'excludedIntervals');
  const omittedIntervals = readOptionalCount(fields, 'omittedIntervals');
  const suppressionWindowCount = readOptionalCount(fields, 'suppressionWindowCount');
  const peakLongitudinalAcceleration = readOptionalNonNegativeNumber(fields, 'peakLongitudinalAcceleration');
  const meanLongitudinalAcceleration = readOptionalNonNegativeNumber(fields, 'meanLongitudinalAcceleration');
  const peakLateralAcceleration = readOptionalNonNegativeNumber(fields, 'peakLateralAcceleration');
  const meanLateralAcceleration = readOptionalNonNegativeNumber(fields, 'meanLateralAcceleration');
  const peakJerk = readOptionalNonNegativeNumber(fields, 'peakJerk');
  const lateralCapabilityMps2 = (() => {
    if (!fields.has('lateralCapabilityMps2') || fields.get('lateralCapabilityMps2') === null) return null;
    const value = fields.get('lateralCapabilityMps2');
    if (!isFiniteNumber(value) || value <= 0) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.lateralCapabilityMps2: invalid');
    }
    return value;
  })();
  const lateralCapabilityCertified = readOptionalBoolean(fields, 'lateralCapabilityCertified');
  const exposureCertified = readOptionalBoolean(fields, 'exposureCertified');
  const learningEligible = readOptionalBoolean(fields, 'learningEligible');
  const thresholds = fields.has('thresholds') ? normalizeThresholds(fields.get('thresholds')) : null;
  const scoreModelVersion = readOptionalString(fields, 'scoreModelVersion', 128);
  if (fields.has('ok') && fields.get('ok') !== undefined) {
    if (typeof fields.get('ok') !== 'boolean') {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.ok: expected a boolean');
    }
    if (fields.get('ok') === false) {
      const rawReason = readOptionalString(fields, 'reason', LIMITS.maxReasonCodeUnits)
        ?? readOptionalString(fields, 'scoreReason', LIMITS.maxReasonCodeUnits)
        ?? 'NO_EXPOSURE';
      return deepFreeze({
        state: REVIEW_RATING_STATES.UNAVAILABLE,
        reason: rawReason,
        penalty: null,
        score: null,
        rideId,
        intervals,
        passengerTicks,
        passengerSeconds,
        jerkSamples,
        lateralSamples,
        totalSamples,
        usedSamples,
        accelerationViolations,
        jerkViolations,
        lateralViolations,
        excludedSamples,
        excludedIntervals,
        omittedIntervals,
        suppressionWindowCount,
        peakLongitudinalAcceleration,
        meanLongitudinalAcceleration,
        peakLateralAcceleration,
        meanLateralAcceleration,
        peakJerk,
        lateralCapabilityMps2,
        lateralCapabilityCertified,
        exposureCertified,
        thresholds,
        scoreModelVersion,
        controlMode,
        learningEligible,
        taxiId,
        ridePhase,
        startTick,
        endTick,
      });
    }
  }
  let stateCandidate = null;
  if (fields.has('state') && fields.get('state') !== undefined && fields.get('state') !== null) {
    const value = fields.get('state');
    if (value !== REVIEW_RATING_STATES.AVAILABLE && value !== REVIEW_RATING_STATES.UNAVAILABLE) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.state: invalid');
    }
    stateCandidate = value;
  }
  if (fields.has('scoreState') && fields.get('scoreState') !== undefined && fields.get('scoreState') !== null) {
    const value = fields.get('scoreState');
    if (value !== REVIEW_RATING_STATES.AVAILABLE && value !== REVIEW_RATING_STATES.UNAVAILABLE) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.scoreState: invalid');
    }
    if (stateCandidate !== null && stateCandidate !== value) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.state: conflicts with scoreState');
    }
    stateCandidate = value;
  }
  let penaltyRaw;
  if (fields.has('comfortPenalty')) penaltyRaw = fields.get('comfortPenalty');
  else if (fields.has('penalty')) penaltyRaw = fields.get('penalty');
  else penaltyRaw = undefined;
  let scoreRaw;
  if (fields.has('comfortScore')) scoreRaw = fields.get('comfortScore');
  else if (fields.has('score')) scoreRaw = fields.get('score');
  else scoreRaw = undefined;

  const explicitlyUnavailable = stateCandidate === REVIEW_RATING_STATES.UNAVAILABLE || penaltyRaw === null;
  if (explicitlyUnavailable) {
    if (stateCandidate === REVIEW_RATING_STATES.AVAILABLE) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.state: AVAILABLE requires a numeric penalty');
    }
    if (penaltyRaw !== undefined && penaltyRaw !== null) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.penalty: UNAVAILABLE must be null');
    }
    if (scoreRaw !== undefined && scoreRaw !== null) {
      fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.score: UNAVAILABLE must be null');
    }
    const reason = readOptionalString(fields, 'scoreReason', LIMITS.maxReasonCodeUnits)
      ?? readOptionalString(fields, 'reason', LIMITS.maxReasonCodeUnits)
      ?? 'NO_EXPOSURE';
    return deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason,
      penalty: null,
      score: null,
      rideId,
      intervals,
      passengerTicks,
      passengerSeconds,
      jerkSamples,
      lateralSamples,
      totalSamples,
      usedSamples,
      accelerationViolations,
      jerkViolations,
      lateralViolations,
      excludedSamples,
      excludedIntervals,
      omittedIntervals,
      suppressionWindowCount,
      peakLongitudinalAcceleration,
      meanLongitudinalAcceleration,
      peakLateralAcceleration,
      meanLateralAcceleration,
      peakJerk,
      lateralCapabilityMps2,
      lateralCapabilityCertified,
      exposureCertified,
      thresholds,
      scoreModelVersion,
      controlMode,
      learningEligible,
      taxiId,
      ridePhase,
      startTick,
      endTick,
    });
  }
  if (!isFiniteNumber(penaltyRaw) || penaltyRaw < 0 || penaltyRaw > 5) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.penalty: expected a number in 0..5');
  }
  if (intervals === null || intervals <= 0) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.intervals: available comfort requires intervals > 0');
  }
  if (!isFiniteNumber(scoreRaw) || scoreRaw < 0 || scoreRaw > 5) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.score: expected a number in 0..5');
  }
  if (Math.abs(scoreRaw - (5 - penaltyRaw)) > 1e-9) {
    fail(ERROR_REASON.INVALID_COMFORT_EVIDENCE, 'comfort.score: must equal 5 - comfortPenalty');
  }
  return deepFreeze({
    state: REVIEW_RATING_STATES.AVAILABLE,
    reason: null,
    penalty: penaltyRaw === 0 ? 0 : penaltyRaw,
    score: scoreRaw === 0 ? 0 : scoreRaw,
    rideId,
    intervals,
    passengerTicks,
    passengerSeconds,
    jerkSamples,
    lateralSamples,
    totalSamples,
    usedSamples,
    accelerationViolations,
    jerkViolations,
    lateralViolations,
    excludedSamples,
    excludedIntervals,
    omittedIntervals,
    suppressionWindowCount,
    peakLongitudinalAcceleration,
    meanLongitudinalAcceleration,
    peakLateralAcceleration,
    meanLateralAcceleration,
    peakJerk,
    lateralCapabilityMps2,
    lateralCapabilityCertified,
    exposureCertified,
    thresholds,
    scoreModelVersion,
    controlMode,
    learningEligible,
    taxiId,
    ridePhase,
    startTick,
    endTick,
  });
}

const INCIDENT_INPUT_KEYS = new Set(['incidentId', 'kind', 'tick', 'impulseNs', 'intensity']);
const INCIDENT_ITEM_KEYS = Object.freeze(['incidentId', 'kind', 'tick', 'impulseNs', 'intensity']);

function normalizeIncidents(raw, terminalTick) {
  if (raw === undefined || raw === null) {
    return deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: 'NO_INCIDENT_EVIDENCE',
      items: EMPTY,
    });
  }
  if (!Array.isArray(raw)) {
    fail(ERROR_REASON.INVALID_INCIDENT, 'incidents: expected an array');
  }
  if (raw.length > LIMITS.maxIncidentsPerRide) {
    fail(ERROR_REASON.INCIDENT_LIMIT, `incidents: exceeds ${LIMITS.maxIncidentsPerRide} entries`);
  }
  const seen = new Set();
  const items = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(ERROR_REASON.INVALID_INCIDENT, `incidents[${index}]: sparse array`);
    }
    const entry = raw[index];
    inspectPlainRecord(entry, `incidents[${index}]`, ERROR_REASON.INVALID_INCIDENT);
    checkAllowedKeys(entry, INCIDENT_INPUT_KEYS, `incidents[${index}]`, ERROR_REASON.INVALID_INCIDENT);
    requireFields(entry, ['incidentId', 'tick'], `incidents[${index}]`, ERROR_REASON.INVALID_INCIDENT);
    if (!isBoundedString(entry.incidentId, LIMITS.maxSourceIdCodeUnits)) {
      fail(ERROR_REASON.INVALID_INCIDENT, `incidents[${index}].incidentId: invalid id`);
    }
    if (seen.has(entry.incidentId)) {
      fail(ERROR_REASON.DUPLICATE_INCIDENT, `incidents[${index}].incidentId: duplicate`);
    }
    seen.add(entry.incidentId);
    let kind = REVIEW_INCIDENT_KINDS.COLLISION;
    if (entry.kind !== undefined) {
      if (!INCIDENT_KIND_SET.has(entry.kind)) {
        fail(ERROR_REASON.INVALID_INCIDENT, `incidents[${index}].kind: unknown kind`);
      }
      kind = entry.kind;
    }
    const tick = readNonNegativeSafeInteger(entry.tick, `incidents[${index}].tick`, ERROR_REASON.INVALID_INCIDENT);
    if (tick > terminalTick) {
      fail(ERROR_REASON.INVALID_INCIDENT, `incidents[${index}].tick: after terminal tick`);
    }
    let impulseNs = null;
    if (entry.impulseNs !== undefined && entry.impulseNs !== null) {
      impulseNs = readNonNegativeFinite(
        entry.impulseNs,
        `incidents[${index}].impulseNs`,
        ERROR_REASON.INVALID_INCIDENT,
        LIMITS.maxImpulseNs,
      );
    }
    let intensity = null;
    if (entry.intensity !== undefined && entry.intensity !== null) {
      intensity = readNonNegativeFinite(
        entry.intensity,
        `incidents[${index}].intensity`,
        ERROR_REASON.INVALID_INCIDENT,
        LIMITS.maxIntensity,
      );
    }
    items.push({
      incidentId: entry.incidentId,
      kind,
      tick,
      impulseNs,
      intensity,
    });
  }
  items.sort((a, b) => (a.tick - b.tick) || (a.incidentId < b.incidentId ? -1 : a.incidentId > b.incidentId ? 1 : 0));
  return deepFreeze({
    state: REVIEW_RATING_STATES.AVAILABLE,
    reason: null,
    items: Object.freeze(items),
  });
}

function normalizeBlocked(blockedSecondsInput, blockedTicksInput) {
  const hasSeconds = blockedSecondsInput !== undefined && blockedSecondsInput !== null;
  const hasTicks = blockedTicksInput !== undefined && blockedTicksInput !== null;
  if (!hasSeconds && !hasTicks) {
    return deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: 'NO_BLOCKED_EVIDENCE',
      blockedSeconds: null,
      blockedTicks: null,
    });
  }
  let seconds = null;
  let ticks = null;
  if (hasSeconds) {
    seconds = readNonNegativeFinite(
      blockedSecondsInput,
      'blockedSeconds',
      ERROR_REASON.INVALID_BLOCKED_EVIDENCE,
      LIMITS.maxBlockedSeconds,
    );
  }
  if (hasTicks) {
    ticks = readNonNegativeSafeInteger(blockedTicksInput, 'blockedTicks', ERROR_REASON.INVALID_BLOCKED_EVIDENCE);
    if (ticks / TICK_HZ > LIMITS.maxBlockedSeconds) {
      fail(ERROR_REASON.INVALID_BLOCKED_EVIDENCE, 'blockedTicks: exceeds maximum blocked seconds');
    }
  }
  if (seconds !== null && ticks !== null && Math.abs(seconds - ticks / TICK_HZ) > 1e-9) {
    fail(ERROR_REASON.INVALID_BLOCKED_EVIDENCE, 'blockedSeconds and blockedTicks disagree');
  }
  const blockedSeconds = seconds !== null ? seconds : quantize(ticks / TICK_HZ);
  return deepFreeze({
    state: REVIEW_RATING_STATES.AVAILABLE,
    reason: null,
    blockedSeconds,
    blockedTicks: ticks,
  });
}

function normalizeTiming(actualInput, referenceInput) {
  const hasActual = actualInput !== undefined && actualInput !== null;
  const hasReference = referenceInput !== undefined && referenceInput !== null;
  let actual = null;
  let reference = null;
  if (hasActual) {
    actual = readNonNegativeFinite(
      actualInput,
      'actualDurationSeconds',
      ERROR_REASON.INVALID_DURATION,
      LIMITS.maxDurationSeconds,
    );
  }
  if (hasReference) {
    reference = readNonNegativeFinite(
      referenceInput,
      'referenceDurationSeconds',
      ERROR_REASON.INVALID_DURATION,
      LIMITS.maxDurationSeconds,
    );
  }
  if (!hasActual || !hasReference) {
    return deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: 'NO_TIMING_EVIDENCE',
      actualDurationSeconds: actual,
      referenceDurationSeconds: reference,
      delaySeconds: null,
    });
  }
  const delay = Math.max(0, actual - reference);
  return deepFreeze({
    state: REVIEW_RATING_STATES.AVAILABLE,
    reason: null,
    actualDurationSeconds: actual,
    referenceDurationSeconds: reference,
    delaySeconds: delay === 0 ? 0 : delay,
  });
}

const CONTROL_INTERVAL_KEYS = Object.freeze(['mode', 'startTick', 'endTick']);
const CONTROL_INTERVAL_KEY_SET = new Set(CONTROL_INTERVAL_KEYS);

function normalizeControlIntervals(raw) {
  if (raw === undefined) return EMPTY;
  if (!Array.isArray(raw)) {
    fail(ERROR_REASON.INVALID_CONTROL_INTERVALS, 'controlIntervals: expected an array');
  }
  if (raw.length > LIMITS.maxControlIntervals) {
    fail(ERROR_REASON.INVALID_CONTROL_INTERVALS, `controlIntervals: exceeds ${LIMITS.maxControlIntervals}`);
  }
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(ERROR_REASON.INVALID_CONTROL_INTERVALS, `controlIntervals[${index}]: sparse array`);
    }
    const entry = raw[index];
    inspectPlainRecord(entry, `controlIntervals[${index}]`, ERROR_REASON.INVALID_CONTROL_INTERVALS);
    checkAllowedKeys(entry, CONTROL_INTERVAL_KEY_SET, `controlIntervals[${index}]`, ERROR_REASON.INVALID_CONTROL_INTERVALS);
    requireFields(entry, CONTROL_INTERVAL_KEYS, `controlIntervals[${index}]`, ERROR_REASON.INVALID_CONTROL_INTERVALS);
    if (!CONTROL_MODE_SET.has(entry.mode)) {
      fail(ERROR_REASON.INVALID_CONTROL_INTERVALS, `controlIntervals[${index}].mode: invalid mode`);
    }
    const startTick = readNonNegativeSafeInteger(
      entry.startTick,
      `controlIntervals[${index}].startTick`,
      ERROR_REASON.INVALID_CONTROL_INTERVALS,
    );
    const endTick = readNonNegativeSafeInteger(
      entry.endTick,
      `controlIntervals[${index}].endTick`,
      ERROR_REASON.INVALID_CONTROL_INTERVALS,
    );
    if (endTick < startTick) {
      fail(ERROR_REASON.INVALID_CONTROL_INTERVALS, `controlIntervals[${index}]: endTick precedes startTick`);
    }
    out.push({ mode: entry.mode, startTick, endTick });
  }
  out.sort((a, b) => (a.startTick - b.startTick)
    || (a.endTick - b.endTick)
    || (a.mode < b.mode ? -1 : a.mode > b.mode ? 1 : 0));
  return deepFreeze(out);
}

const PROFILE_VERSION_KEYS = Object.freeze(['profileId', 'versionId', 'checksum', 'activatedTick']);
const PROFILE_VERSION_KEY_SET = new Set(PROFILE_VERSION_KEYS);

function normalizeProfileVersions(raw) {
  if (raw === undefined) return EMPTY;
  if (!Array.isArray(raw)) {
    fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, 'profileVersions: expected an array');
  }
  if (raw.length > LIMITS.maxProfileVersions) {
    fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions: exceeds ${LIMITS.maxProfileVersions}`);
  }
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions[${index}]: sparse array`);
    }
    const entry = raw[index];
    if (typeof entry === 'string') {
      if (!isBoundedString(entry, LIMITS.maxSourceIdCodeUnits)) {
        fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions[${index}]: invalid id`);
      }
      out.push(entry);
      continue;
    }
    inspectPlainRecord(entry, `profileVersions[${index}]`, ERROR_REASON.INVALID_PROFILE_VERSIONS);
    checkAllowedKeys(entry, PROFILE_VERSION_KEY_SET, `profileVersions[${index}]`, ERROR_REASON.INVALID_PROFILE_VERSIONS);
    requireFields(entry, ['profileId'], `profileVersions[${index}]`, ERROR_REASON.INVALID_PROFILE_VERSIONS);
    if (!isBoundedString(entry.profileId, LIMITS.maxSourceIdCodeUnits)) {
      fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions[${index}].profileId: invalid id`);
    }
    let versionId = null;
    if (entry.versionId !== undefined && entry.versionId !== null) {
      if (!isBoundedString(entry.versionId, LIMITS.maxSourceIdCodeUnits)) {
        fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions[${index}].versionId: invalid id`);
      }
      versionId = entry.versionId;
    }
    let checksum = null;
    if (entry.checksum !== undefined && entry.checksum !== null) {
      if (!isBoundedString(entry.checksum, LIMITS.maxSourceIdCodeUnits)) {
        fail(ERROR_REASON.INVALID_PROFILE_VERSIONS, `profileVersions[${index}].checksum: invalid value`);
      }
      checksum = entry.checksum;
    }
    let activatedTick = null;
    if (entry.activatedTick !== undefined && entry.activatedTick !== null) {
      activatedTick = readNonNegativeSafeInteger(
        entry.activatedTick,
        `profileVersions[${index}].activatedTick`,
        ERROR_REASON.INVALID_PROFILE_VERSIONS,
      );
    }
    out.push({
      profileId: entry.profileId,
      versionId,
      checksum,
      activatedTick,
    });
  }
  return deepFreeze(out);
}

const EXPOSURE_KEYS = Object.freeze([
  'state',
  'reason',
  'passengerSeconds',
  'passengerTicks',
  'certified',
  'source',
  'startTick',
  'endTick',
]);
const EXPOSURE_KEY_SET = new Set(EXPOSURE_KEYS);
const EXPOSURE_INPUT_KEYS = new Set(EXPOSURE_KEYS);

function deriveExposureFromComfort(comfort) {
  if (comfort.state === REVIEW_RATING_STATES.AVAILABLE) {
    return deepFreeze({
      state: REVIEW_RATING_STATES.AVAILABLE,
      reason: null,
      passengerSeconds: comfort.passengerSeconds,
      passengerTicks: comfort.passengerTicks,
      certified: comfort.exposureCertified,
      source: 'COMFORT_SNAPSHOT',
      startTick: comfort.startTick,
      endTick: comfort.endTick,
    });
  }
  return deepFreeze({
    state: REVIEW_RATING_STATES.UNAVAILABLE,
    reason: comfort.reason ?? 'NO_EXPOSURE',
    passengerSeconds: null,
    passengerTicks: null,
    certified: null,
    source: 'NONE',
    startTick: null,
    endTick: null,
  });
}

function normalizeExposure(rawInput, comfort, terminalTick) {
  if (rawInput === undefined || rawInput === null) {
    return deriveExposureFromComfort(comfort);
  }
  inspectPlainRecord(rawInput, 'exposure', ERROR_REASON.INVALID_EXPOSURE);
  checkAllowedKeys(rawInput, EXPOSURE_INPUT_KEYS, 'exposure', ERROR_REASON.INVALID_EXPOSURE);
  let state;
  if (rawInput.state !== undefined && rawInput.state !== null) {
    if (rawInput.state !== REVIEW_RATING_STATES.AVAILABLE
      && rawInput.state !== REVIEW_RATING_STATES.UNAVAILABLE) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.state: invalid');
    }
    state = rawInput.state;
  } else {
    const hasValues = (rawInput.passengerSeconds !== undefined && rawInput.passengerSeconds !== null)
      || (rawInput.passengerTicks !== undefined && rawInput.passengerTicks !== null);
    state = hasValues ? REVIEW_RATING_STATES.AVAILABLE : REVIEW_RATING_STATES.UNAVAILABLE;
  }
  let reason = null;
  if (rawInput.reason !== undefined && rawInput.reason !== null) {
    if (!isBoundedString(rawInput.reason, LIMITS.maxReasonCodeUnits)) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.reason: invalid reason');
    }
    reason = rawInput.reason;
  }
  if (state === REVIEW_RATING_STATES.UNAVAILABLE && reason === null) reason = 'NO_EXPOSURE';
  if (state === REVIEW_RATING_STATES.AVAILABLE && reason !== null) {
    fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.reason: must be null when AVAILABLE');
  }
  let passengerSeconds = null;
  if (rawInput.passengerSeconds !== undefined && rawInput.passengerSeconds !== null) {
    passengerSeconds = readNonNegativeFinite(
      rawInput.passengerSeconds,
      'exposure.passengerSeconds',
      ERROR_REASON.INVALID_EXPOSURE,
      LIMITS.maxExposureSeconds,
    );
  }
  let passengerTicks = null;
  if (rawInput.passengerTicks !== undefined && rawInput.passengerTicks !== null) {
    passengerTicks = readNonNegativeSafeInteger(
      rawInput.passengerTicks,
      'exposure.passengerTicks',
      ERROR_REASON.INVALID_EXPOSURE,
    );
  }
  if (passengerSeconds !== null && passengerTicks !== null
    && Math.abs(passengerSeconds - passengerTicks / TICK_HZ) > 1e-9) {
    fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure: passengerSeconds and passengerTicks disagree');
  }
  if (state === REVIEW_RATING_STATES.UNAVAILABLE
    && (passengerSeconds !== null || passengerTicks !== null)) {
    fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure: UNAVAILABLE must not carry exposure values');
  }
  let certified = null;
  if (rawInput.certified !== undefined && rawInput.certified !== null) {
    certified = readBoolean(rawInput.certified, 'exposure.certified', ERROR_REASON.INVALID_EXPOSURE);
  }
  let source = null;
  if (rawInput.source !== undefined && rawInput.source !== null) {
    if (!isBoundedString(rawInput.source, 128)) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.source: invalid source');
    }
    source = rawInput.source;
  }
  let startTick = null;
  if (rawInput.startTick !== undefined && rawInput.startTick !== null) {
    startTick = readNonNegativeSafeInteger(rawInput.startTick, 'exposure.startTick', ERROR_REASON.INVALID_EXPOSURE);
  }
  let endTick = null;
  if (rawInput.endTick !== undefined && rawInput.endTick !== null) {
    endTick = readNonNegativeSafeInteger(rawInput.endTick, 'exposure.endTick', ERROR_REASON.INVALID_EXPOSURE);
  }
  if (startTick !== null && endTick !== null && startTick > endTick) {
    fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.startTick: exceeds endTick');
  }
  if (endTick !== null && terminalTick !== null && endTick > terminalTick) {
    fail(ERROR_REASON.INVALID_EXPOSURE, 'exposure.endTick: after terminal tick');
  }
  return deepFreeze({
    state,
    reason,
    passengerSeconds,
    passengerTicks,
    certified,
    source,
    startTick,
    endTick,
  });
}

function normalizeOutcome(rawState, rawReason, rawPassenger, rawVehicleKind, rawDriverKind) {
  if (typeof rawState !== 'string' || !TERMINAL_STATE_SET.has(rawState)) {
    fail(ERROR_REASON.INVALID_TERMINAL_STATE, 'state: expected COMPLETED, FAILED or CANCELLED');
  }
  let reason = rawReason === undefined ? null : rawReason;
  if (rawState === RIDE_STATES.COMPLETED) {
    if (reason !== null) {
      fail(ERROR_REASON.INVALID_TERMINAL_REASON, 'reason: COMPLETED must not carry a reason');
    }
  } else if (rawState === RIDE_STATES.FAILED) {
    if (typeof reason !== 'string' || !FAILURE_REASON_SET.has(reason)) {
      fail(ERROR_REASON.INVALID_TERMINAL_REASON, 'reason: expected a closed FAILED reason');
    }
  } else if (typeof reason !== 'string' || !CANCELLATION_REASON_SET.has(reason)) {
    fail(ERROR_REASON.INVALID_TERMINAL_REASON, 'reason: expected a closed CANCELLED reason');
  }
  const passengerAboard = readBoolean(rawPassenger, 'passengerAboard', ERROR_REASON.INVALID_PASSENGER_FLAG);
  let vehicleKind = null;
  if (rawVehicleKind !== undefined && rawVehicleKind !== null) {
    if (typeof rawVehicleKind !== 'string'
      || (rawVehicleKind !== VEHICLE_KINDS.TAXI && rawVehicleKind !== VEHICLE_KINDS.CIVILIAN)) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'vehicleKind: expected TAXI or CIVILIAN');
    }
    vehicleKind = rawVehicleKind;
  }
  if (rawDriverKind !== undefined && rawDriverKind !== null) {
    if (typeof rawDriverKind !== 'string'
      || (rawDriverKind !== VEHICLE_KINDS.TAXI && rawDriverKind !== VEHICLE_KINDS.CIVILIAN)) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'driverKind: expected TAXI or CIVILIAN');
    }
    if (vehicleKind !== null && vehicleKind !== rawDriverKind) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'vehicleKind and driverKind disagree');
    }
    vehicleKind = rawDriverKind;
  }
  return {
    state: rawState,
    reason,
    passengerAboard,
    vehicleKind: vehicleKind ?? VEHICLE_KINDS.TAXI,
  };
}

/* -------------------------------------------------------------------------- */
/* Scoring evaluator                                                          */
/* -------------------------------------------------------------------------- */

function evaluateReviewFacts(evidence, model, seed, draw) {
  const outcome = evidence.outcome;
  const timing = evidence.timing;
  const comfort = evidence.comfort;
  const incidentFacts = evidence.incidents;
  const blockedFacts = evidence.blocked;

  // Delay dimension.
  let delayState;
  let delayReason;
  let delayPenaltyValue;
  let delayApplied;
  if (timing.state === REVIEW_RATING_STATES.AVAILABLE) {
    delayState = REVIEW_RATING_STATES.AVAILABLE;
    delayReason = null;
    delayPenaltyValue = quantize(Math.min(
      model.delayPenaltyCap,
      (timing.delaySeconds / 60) * model.delayPenaltyPerMinute,
    ));
    delayApplied = delayPenaltyValue;
  } else {
    delayState = REVIEW_RATING_STATES.UNAVAILABLE;
    delayReason = timing.reason;
    delayPenaltyValue = null;
    delayApplied = 0;
  }

  // Comfort dimension: exact shared snapshot, capped only by the versioned model.
  let comfortState;
  let comfortReason;
  let comfortPenaltyValue;
  let comfortScoreValue;
  let comfortApplied;
  if (comfort.state === REVIEW_RATING_STATES.AVAILABLE) {
    comfortState = REVIEW_RATING_STATES.AVAILABLE;
    comfortReason = null;
    comfortPenaltyValue = quantize(Math.min(model.comfortPenaltyCap, comfort.penalty));
    comfortScoreValue = quantize(5 - comfortPenaltyValue);
    comfortApplied = comfortPenaltyValue;
  } else {
    comfortState = REVIEW_RATING_STATES.UNAVAILABLE;
    comfortReason = comfort.reason;
    comfortPenaltyValue = null;
    comfortScoreValue = null;
    comfortApplied = 0;
  }

  // Collision/incident dimension.
  let collisionsState;
  let collisionsReason;
  let collisionCount;
  let collisionPenaltyValue;
  let collisionApplied;
  if (incidentFacts.state === REVIEW_RATING_STATES.AVAILABLE) {
    collisionsState = REVIEW_RATING_STATES.AVAILABLE;
    collisionsReason = null;
    collisionCount = incidentFacts.items.length;
    collisionPenaltyValue = quantize(Math.min(
      model.collisionPenaltyCap,
      collisionCount * model.collisionPenaltyPerIncident,
    ));
    collisionApplied = collisionPenaltyValue;
  } else {
    collisionsState = REVIEW_RATING_STATES.UNAVAILABLE;
    collisionsReason = incidentFacts.reason;
    collisionCount = null;
    collisionPenaltyValue = null;
    collisionApplied = 0;
  }

  // Blocked-seconds dimension.
  let blockedState;
  let blockedReason;
  let blockedPenaltyValue;
  let blockedApplied;
  if (blockedFacts.state === REVIEW_RATING_STATES.AVAILABLE) {
    blockedState = REVIEW_RATING_STATES.AVAILABLE;
    blockedReason = null;
    const overage = Math.max(0, blockedFacts.blockedSeconds - model.blockedGraceSeconds);
    blockedPenaltyValue = quantize(Math.min(
      model.blockedPenaltyCap,
      (overage / 60) * model.blockedPenaltyPerMinute,
    ));
    blockedApplied = blockedPenaltyValue;
  } else {
    blockedState = REVIEW_RATING_STATES.UNAVAILABLE;
    blockedReason = blockedFacts.reason;
    blockedPenaltyValue = null;
    blockedApplied = 0;
  }

  const incidentAvailable = collisionsState === REVIEW_RATING_STATES.AVAILABLE
    || blockedState === REVIEW_RATING_STATES.AVAILABLE;
  const incidentPenalty = quantize(Math.min(
    model.incidentPenaltyCap,
    collisionApplied + blockedApplied,
  ));

  // Failure/cancellation dimension (only evaluable rides reach scoring).
  const failurePenalty = quantize(
    outcome.state === RIDE_STATES.FAILED
      ? model.failedRidePenalty
      : outcome.state === RIDE_STATES.CANCELLED
        ? model.cancelledWithPassengerPenalty
        : 0,
  );

  // Preference dimension.
  const raw = draw / UINT32_MAX;
  const preferenceAdjustment = quantize(
    model.preferenceMin + (model.preferenceMax - model.preferenceMin) * raw,
  );

  const rating = computeRatingFromTerms({
    delayPenalty: delayApplied,
    comfortPenalty: comfortApplied,
    incidentPenalty,
    failurePenalty,
    preferenceAdjustment,
  }, model);

  // Closed reason codes, emitted in canonical vocabulary order.
  const flags = new Set();
  if (outcome.state === RIDE_STATES.COMPLETED) {
    if (delayState === REVIEW_RATING_STATES.AVAILABLE && timing.delaySeconds === 0) {
      flags.add(REVIEW_REASON_CODES.ON_TIME);
    }
    if (comfortState === REVIEW_RATING_STATES.AVAILABLE
      && comfortApplied === 0
      && collisionCount === 0) {
      flags.add(REVIEW_REASON_CODES.SMOOTH_DRIVE);
    }
    if (delayState === REVIEW_RATING_STATES.AVAILABLE
      && timing.delaySeconds === 0
      && collisionCount === 0
      && blockedApplied === 0
      && failurePenalty === 0) {
      flags.add(REVIEW_REASON_CODES.EFFICIENT_DELIVERY);
    }
  }
  if (delayState === REVIEW_RATING_STATES.AVAILABLE && timing.delaySeconds > 0) {
    flags.add(REVIEW_REASON_CODES.LATE_ARRIVAL);
  }
  if (comfortState === REVIEW_RATING_STATES.AVAILABLE && comfortApplied > 0) {
    flags.add(REVIEW_REASON_CODES.HARD_BRAKING);
  }
  if (collisionsState === REVIEW_RATING_STATES.AVAILABLE && collisionCount > 0) {
    flags.add(REVIEW_REASON_CODES.COLLISION);
  }
  if (blockedState === REVIEW_RATING_STATES.AVAILABLE && blockedApplied > 0) {
    flags.add(REVIEW_REASON_CODES.BLOCKED_ROUTE);
  }
  if (outcome.state === RIDE_STATES.FAILED) {
    flags.add(REVIEW_REASON_CODES.RIDE_FAILED);
  } else if (outcome.state === RIDE_STATES.CANCELLED) {
    flags.add(REVIEW_REASON_CODES.RIDE_CANCELLED);
  }
  const reasonCodes = REVIEW_REASON_CODE_LIST.filter((code) => flags.has(code));

  const dimensions = {
    delay: {
      state: delayState,
      reason: delayReason,
      actualDurationSeconds: timing.actualDurationSeconds,
      referenceDurationSeconds: timing.referenceDurationSeconds,
      delaySeconds: timing.delaySeconds,
      penalty: delayPenaltyValue,
      appliedPenalty: delayApplied,
    },
    comfort: {
      state: comfortState,
      reason: comfortReason,
      penalty: comfortPenaltyValue,
      score: comfortScoreValue,
      appliedPenalty: comfortApplied,
      sourcePenalty: comfort.penalty,
      sourceScore: comfort.score,
      intervals: comfort.intervals,
      excludedSamples: comfort.excludedSamples,
      excludedIntervals: comfort.excludedIntervals,
      suppressionWindowCount: comfort.suppressionWindowCount,
      scoreModelVersion: comfort.scoreModelVersion,
    },
    incident: {
      state: incidentAvailable ? REVIEW_RATING_STATES.AVAILABLE : REVIEW_RATING_STATES.UNAVAILABLE,
      reason: incidentAvailable ? null : 'NO_INCIDENT_EVIDENCE',
      penalty: incidentAvailable ? incidentPenalty : null,
      appliedPenalty: incidentPenalty,
      collisions: {
        state: collisionsState,
        reason: collisionsReason,
        count: collisionCount,
        penalty: collisionPenaltyValue,
        appliedPenalty: collisionApplied,
      },
      blocked: {
        state: blockedState,
        reason: blockedReason,
        blockedSeconds: blockedFacts.blockedSeconds,
        blockedTicks: blockedFacts.blockedTicks,
        penalty: blockedPenaltyValue,
        appliedPenalty: blockedApplied,
      },
    },
    failure: {
      state: REVIEW_RATING_STATES.AVAILABLE,
      outcome: outcome.state,
      reason: outcome.reason,
      penalty: failurePenalty,
      appliedPenalty: failurePenalty,
    },
    preference: {
      state: REVIEW_RATING_STATES.AVAILABLE,
      seed,
      draw,
      raw,
      adjustment: preferenceAdjustment,
      min: model.preferenceMin,
      max: model.preferenceMax,
    },
  };

  return {
    rating,
    reasonCodes,
    penalties: {
      delayPenalty: delayApplied,
      comfortPenalty: comfortApplied,
      collisionPenalty: collisionApplied,
      blockedPenalty: blockedApplied,
      incidentPenalty,
      failurePenalty,
      preferenceAdjustment,
    },
    dimensions,
  };
}

/* -------------------------------------------------------------------------- */
/* Stored record builders and validators                                      */
/* -------------------------------------------------------------------------- */

const REVIEW_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'reviewId',
  'idempotencyKey',
  'rideId',
  'customerId',
  'revision',
  'rating',
  'reasonCodes',
  'reasonVocabularyVersion',
  'tick',
  'updatedTick',
  'reviewModelVersion',
  'reviewModel',
  'preferenceSeed',
  'preferenceDraw',
  'preferenceAdjustment',
  'delayPenalty',
  'comfortPenalty',
  'collisionPenalty',
  'blockedPenalty',
  'incidentPenalty',
  'failurePenalty',
  'dimensions',
  'exposure',
  'controlIntervals',
  'profileVersions',
  'evidence',
  'history',
]);
const REVIEW_KEY_SET = new Set(REVIEW_KEYS);

const HISTORY_KEYS = Object.freeze([
  'revision',
  'reviewModelVersion',
  'reviewModel',
  'rating',
  'reasonCodes',
  'reasonVocabularyVersion',
  'tick',
  'updatedTick',
  'preferenceAdjustment',
  'delayPenalty',
  'comfortPenalty',
  'collisionPenalty',
  'blockedPenalty',
  'incidentPenalty',
  'failurePenalty',
  'dimensions',
]);
const HISTORY_KEY_SET = new Set(HISTORY_KEYS);

const EVIDENCE_KEYS = Object.freeze(['outcome', 'timing', 'comfort', 'incidents', 'blocked']);
const EVIDENCE_KEY_SET = new Set(EVIDENCE_KEYS);
const OUTCOME_EVIDENCE_KEYS = Object.freeze(['state', 'reason', 'passengerAboard', 'vehicleKind']);
const OUTCOME_EVIDENCE_KEY_SET = new Set(OUTCOME_EVIDENCE_KEYS);
const TIMING_EVIDENCE_KEYS = Object.freeze([
  'state',
  'reason',
  'actualDurationSeconds',
  'referenceDurationSeconds',
  'delaySeconds',
]);
const TIMING_EVIDENCE_KEY_SET = new Set(TIMING_EVIDENCE_KEYS);
const INCIDENTS_EVIDENCE_KEYS = Object.freeze(['state', 'reason', 'items']);
const INCIDENTS_EVIDENCE_KEY_SET = new Set(INCIDENTS_EVIDENCE_KEYS);
const BLOCKED_EVIDENCE_KEYS = Object.freeze(['state', 'reason', 'blockedSeconds', 'blockedTicks']);
const BLOCKED_EVIDENCE_KEY_SET = new Set(BLOCKED_EVIDENCE_KEYS);

function buildHistoryEntry(record) {
  return deepFreeze({
    revision: record.revision,
    reviewModelVersion: record.reviewModelVersion,
    reviewModel: record.reviewModel,
    rating: record.rating,
    reasonCodes: record.reasonCodes,
    reasonVocabularyVersion: record.reasonVocabularyVersion,
    tick: record.tick,
    updatedTick: record.updatedTick,
    preferenceAdjustment: record.preferenceAdjustment,
    delayPenalty: record.delayPenalty,
    comfortPenalty: record.comfortPenalty,
    collisionPenalty: record.collisionPenalty,
    blockedPenalty: record.blockedPenalty,
    incidentPenalty: record.incidentPenalty,
    failurePenalty: record.failurePenalty,
    dimensions: record.dimensions,
  });
}

function buildReviewRecord({
  rideId,
  customerId,
  revision,
  tick,
  updatedTick,
  model,
  evidence,
  exposure,
  controlIntervals,
  profileVersions,
  history,
}) {
  const seed = preferenceSeedFor(rideId, customerId);
  const draw = preferenceDrawFor(seed);
  const scored = evaluateReviewFacts(evidence, model, seed, draw);
  return deepFreeze({
    version: REVIEWS_VERSION,
    schemaVersion: REVIEWS_SCHEMA_VERSION,
    units: REVIEWS_UNITS,
    kind: 'REVIEW',
    reviewId: reviewIdFor(rideId),
    idempotencyKey: reviewKeyFor(rideId),
    rideId,
    customerId,
    revision,
    rating: scored.rating,
    reasonCodes: Object.freeze(scored.reasonCodes.slice()),
    reasonVocabularyVersion: REVIEW_REASON_VOCABULARY_VERSION,
    tick,
    updatedTick,
    reviewModelVersion: model.reviewModelVersion,
    reviewModel: model,
    preferenceSeed: seed,
    preferenceDraw: draw,
    preferenceAdjustment: scored.penalties.preferenceAdjustment,
    delayPenalty: scored.penalties.delayPenalty,
    comfortPenalty: scored.penalties.comfortPenalty,
    collisionPenalty: scored.penalties.collisionPenalty,
    blockedPenalty: scored.penalties.blockedPenalty,
    incidentPenalty: scored.penalties.incidentPenalty,
    failurePenalty: scored.penalties.failurePenalty,
    dimensions: deepFreeze(scored.dimensions),
    exposure,
    controlIntervals,
    profileVersions,
    evidence,
    history: Object.freeze(history.slice()),
  });
}

function validateEvidenceSnapshot(rawInput, terminalTick) {
  inspectPlainRecord(rawInput, 'evidence', ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(rawInput, EVIDENCE_KEY_SET, 'evidence', ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(rawInput, EVIDENCE_KEYS, 'evidence', ERROR_REASON.SNAPSHOT_INVALID);

  // Outcome evidence.
  const rawOutcome = rawInput.outcome;
  snapshotValidation(() => {
    inspectPlainRecord(rawOutcome, 'evidence.outcome', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(rawOutcome, OUTCOME_EVIDENCE_KEY_SET, 'evidence.outcome', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(rawOutcome, OUTCOME_EVIDENCE_KEYS, 'evidence.outcome', ERROR_REASON.SNAPSHOT_INVALID);
  }, 'evidence.outcome');
  const outcome = snapshotValidation(
    () => normalizeOutcome(
      rawOutcome.state,
      rawOutcome.reason,
      rawOutcome.passengerAboard,
      rawOutcome.vehicleKind,
      undefined,
    ),
    'evidence.outcome',
  );
  if (outcome.passengerAboard !== true || outcome.vehicleKind !== VEHICLE_KINDS.TAXI) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.outcome: stored reviews require a TAXI with a passenger');
  }
  if (outcome.reason === RIDE_FAILURE_REASONS.SCENARIO_RESET) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.outcome: SCENARIO_RESET cannot store a review');
  }

  // Timing evidence.
  const rawTiming = rawInput.timing;
  snapshotValidation(() => {
    inspectPlainRecord(rawTiming, 'evidence.timing', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(rawTiming, TIMING_EVIDENCE_KEY_SET, 'evidence.timing', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(rawTiming, TIMING_EVIDENCE_KEYS, 'evidence.timing', ERROR_REASON.SNAPSHOT_INVALID);
  }, 'evidence.timing');
  let timing;
  if (rawTiming.state === REVIEW_RATING_STATES.AVAILABLE) {
    if (rawTiming.reason !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.timing.reason: must be null when AVAILABLE');
    }
    const actual = snapshotValidation(
      () => readNonNegativeFinite(
        rawTiming.actualDurationSeconds,
        'evidence.timing.actualDurationSeconds',
        ERROR_REASON.INVALID_DURATION,
        LIMITS.maxDurationSeconds,
      ),
      'evidence.timing',
    );
    const reference = snapshotValidation(
      () => readNonNegativeFinite(
        rawTiming.referenceDurationSeconds,
        'evidence.timing.referenceDurationSeconds',
        ERROR_REASON.INVALID_DURATION,
        LIMITS.maxDurationSeconds,
      ),
      'evidence.timing',
    );
    const delay = Math.max(0, actual - reference);
    if (!isFiniteNumber(rawTiming.delaySeconds)
      || Math.abs(rawTiming.delaySeconds - delay) > 1e-9) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.timing.delaySeconds: mismatch');
    }
    timing = deepFreeze({
      state: REVIEW_RATING_STATES.AVAILABLE,
      reason: null,
      actualDurationSeconds: actual,
      referenceDurationSeconds: reference,
      delaySeconds: rawTiming.delaySeconds === 0 ? 0 : rawTiming.delaySeconds,
    });
  } else if (rawTiming.state === REVIEW_RATING_STATES.UNAVAILABLE) {
    if (!isBoundedString(rawTiming.reason, LIMITS.maxReasonCodeUnits)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.timing.reason: invalid reason');
    }
    if (rawTiming.delaySeconds !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.timing.delaySeconds: must be null when UNAVAILABLE');
    }
    const readNullable = (value, name) => {
      if (value === null) return null;
      return snapshotValidation(
        () => readNonNegativeFinite(
          value,
          `evidence.timing.${name}`,
          ERROR_REASON.INVALID_DURATION,
          LIMITS.maxDurationSeconds,
        ),
        'evidence.timing',
      );
    };
    timing = deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: rawTiming.reason,
      actualDurationSeconds: readNullable(rawTiming.actualDurationSeconds, 'actualDurationSeconds'),
      referenceDurationSeconds: readNullable(rawTiming.referenceDurationSeconds, 'referenceDurationSeconds'),
      delaySeconds: null,
    });
  } else {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.timing.state: invalid');
  }

  // Comfort evidence.
  const rawComfort = rawInput.comfort;
  snapshotValidation(() => {
    inspectPlainRecord(rawComfort, 'evidence.comfort', ERROR_REASON.SNAPSHOT_INVALID);
    const keys = Object.keys(rawComfort);
    if (keys.length !== COMFORT_EVIDENCE_KEYS.length
      || keys.some((key) => !COMFORT_EVIDENCE_KEY_SET.has(key))) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.comfort: invalid keys');
    }
  }, 'evidence.comfort');
  const comfort = snapshotValidation(() => {
    const normalized = normalizeComfortEvidence(rawComfort, rawComfort.rideId, terminalTick);
    if (!deepEqualPlain(normalized, rawComfort)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.comfort: non-canonical snapshot');
    }
    return normalized;
  }, 'evidence.comfort');

  // Incident evidence.
  const rawIncidents = rawInput.incidents;
  snapshotValidation(() => {
    inspectPlainRecord(rawIncidents, 'evidence.incidents', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(rawIncidents, INCIDENTS_EVIDENCE_KEY_SET, 'evidence.incidents', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(rawIncidents, INCIDENTS_EVIDENCE_KEYS, 'evidence.incidents', ERROR_REASON.SNAPSHOT_INVALID);
  }, 'evidence.incidents');
  let incidents;
  if (rawIncidents.state === REVIEW_RATING_STATES.AVAILABLE) {
    if (rawIncidents.reason !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.incidents.reason: must be null when AVAILABLE');
    }
    const normalized = snapshotValidation(
      () => normalizeIncidents(rawIncidents.items, terminalTick),
      'evidence.incidents',
    );
    if (!deepEqualPlain(normalized, rawIncidents)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.incidents: non-canonical snapshot');
    }
    incidents = normalized;
  } else if (rawIncidents.state === REVIEW_RATING_STATES.UNAVAILABLE) {
    if (!isBoundedString(rawIncidents.reason, LIMITS.maxReasonCodeUnits)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.incidents.reason: invalid reason');
    }
    if (!Array.isArray(rawIncidents.items) || rawIncidents.items.length !== 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.incidents.items: must be empty when UNAVAILABLE');
    }
    incidents = deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: rawIncidents.reason,
      items: EMPTY,
    });
  } else {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.incidents.state: invalid');
  }

  // Blocked evidence.
  const rawBlocked = rawInput.blocked;
  snapshotValidation(() => {
    inspectPlainRecord(rawBlocked, 'evidence.blocked', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(rawBlocked, BLOCKED_EVIDENCE_KEY_SET, 'evidence.blocked', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(rawBlocked, BLOCKED_EVIDENCE_KEYS, 'evidence.blocked', ERROR_REASON.SNAPSHOT_INVALID);
  }, 'evidence.blocked');
  let blocked;
  if (rawBlocked.state === REVIEW_RATING_STATES.AVAILABLE) {
    if (rawBlocked.reason !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.blocked.reason: must be null when AVAILABLE');
    }
    const seconds = snapshotValidation(
      () => readNonNegativeFinite(
        rawBlocked.blockedSeconds,
        'evidence.blocked.blockedSeconds',
        ERROR_REASON.INVALID_BLOCKED_EVIDENCE,
        LIMITS.maxBlockedSeconds,
      ),
      'evidence.blocked',
    );
    let ticks = null;
    if (rawBlocked.blockedTicks !== null) {
      ticks = snapshotValidation(
        () => readNonNegativeSafeInteger(
          rawBlocked.blockedTicks,
          'evidence.blocked.blockedTicks',
          ERROR_REASON.INVALID_BLOCKED_EVIDENCE,
        ),
        'evidence.blocked',
      );
      if (Math.abs(seconds - ticks / TICK_HZ) > 1e-9) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.blocked: seconds/ticks disagree');
      }
    }
    blocked = deepFreeze({
      state: REVIEW_RATING_STATES.AVAILABLE,
      reason: null,
      blockedSeconds: seconds,
      blockedTicks: ticks,
    });
  } else if (rawBlocked.state === REVIEW_RATING_STATES.UNAVAILABLE) {
    if (!isBoundedString(rawBlocked.reason, LIMITS.maxReasonCodeUnits)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.blocked.reason: invalid reason');
    }
    if (rawBlocked.blockedSeconds !== null || rawBlocked.blockedTicks !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.blocked: UNAVAILABLE must not carry values');
    }
    blocked = deepFreeze({
      state: REVIEW_RATING_STATES.UNAVAILABLE,
      reason: rawBlocked.reason,
      blockedSeconds: null,
      blockedTicks: null,
    });
  } else {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'evidence.blocked.state: invalid');
  }

  return deepFreeze({ outcome, timing, comfort, incidents, blocked });
}

function validateScoredFields(raw, expected, path) {
  if (raw.rating !== expected.rating) fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.rating: mismatch`);
  if (!Array.isArray(raw.reasonCodes) || !deepEqualPlain(raw.reasonCodes, expected.reasonCodes)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.reasonCodes: mismatch`);
  }
  const p = expected.penalties;
  if (raw.preferenceAdjustment !== p.preferenceAdjustment
    || raw.delayPenalty !== p.delayPenalty
    || raw.comfortPenalty !== p.comfortPenalty
    || raw.collisionPenalty !== p.collisionPenalty
    || raw.blockedPenalty !== p.blockedPenalty
    || raw.incidentPenalty !== p.incidentPenalty
    || raw.failurePenalty !== p.failurePenalty) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: penalty mismatch`);
  }
  if (!deepEqualPlain(raw.dimensions, expected.dimensions)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.dimensions: mismatch`);
  }
}

function validateStoredReview(rawInput, snapshotTick) {
  inspectPlainRecord(rawInput, 'review', ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(rawInput, REVIEW_KEY_SET, 'review', ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(rawInput, REVIEW_KEYS, 'review', ERROR_REASON.SNAPSHOT_INVALID);
  const raw = rawInput;
  if (raw.version !== REVIEWS_VERSION
    || raw.schemaVersion !== REVIEWS_SCHEMA_VERSION
    || raw.units !== REVIEWS_UNITS
    || raw.kind !== 'REVIEW') {
    fail(ERROR_REASON.SNAPSHOT_VERSION, 'review: unsupported version, units or kind');
  }
  const rideId = snapshotValidation(() => readBoundedString(
    raw.rideId,
    'review.rideId',
    LIMITS.maxRideIdCodeUnits,
  ), 'review.rideId');
  const customerId = snapshotValidation(() => readBoundedString(
    raw.customerId,
    'review.customerId',
    LIMITS.maxCustomerIdCodeUnits,
  ), 'review.customerId');
  if (raw.reviewId !== reviewIdFor(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.reviewId: mismatch');
  }
  if (raw.idempotencyKey !== reviewKeyFor(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.idempotencyKey: mismatch');
  }
  const revision = snapshotValidation(
    () => readPositiveSafeInteger(raw.revision, 'review.revision', ERROR_REASON.SNAPSHOT_INVALID),
    'review.revision',
  );
  if (revision > LIMITS.maxRevisionsPerReview) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.revision: exceeds maximum revisions');
  }
  const tick = snapshotValidation(
    () => readNonNegativeSafeInteger(raw.tick, 'review.tick', ERROR_REASON.SNAPSHOT_INVALID),
    'review.tick',
  );
  const updatedTick = snapshotValidation(
    () => readNonNegativeSafeInteger(raw.updatedTick, 'review.updatedTick', ERROR_REASON.SNAPSHOT_INVALID),
    'review.updatedTick',
  );
  if (tick > updatedTick || updatedTick > snapshotTick) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review: tick ordering mismatch');
  }
  if (raw.reasonVocabularyVersion !== REVIEW_REASON_VOCABULARY_VERSION) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.reasonVocabularyVersion: unsupported vocabulary');
  }
  if (raw.preferenceSeed !== preferenceSeedFor(rideId, customerId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.preferenceSeed: mismatch');
  }
  if (raw.preferenceDraw !== preferenceDrawFor(raw.preferenceSeed)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.preferenceDraw: mismatch');
  }
  if (typeof raw.reviewModelVersion !== 'string'
    || !isBoundedString(raw.reviewModelVersion, LIMITS.maxModelVersionCodeUnits)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.reviewModelVersion: invalid');
  }
  const model = snapshotValidation(() => createReviewModel(raw.reviewModel), 'review.reviewModel');
  if (raw.reviewModelVersion !== model.reviewModelVersion) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.reviewModelVersion: mismatch with model');
  }
  const evidence = validateEvidenceSnapshot(raw.evidence, tick);
  // Exposure: exact canonical keys and validated normalization.
  snapshotValidation(() => {
    inspectPlainRecord(raw.exposure, 'review.exposure', ERROR_REASON.SNAPSHOT_INVALID);
    const keys = Object.keys(raw.exposure);
    if (keys.length !== EXPOSURE_KEYS.length || keys.some((key) => !EXPOSURE_KEY_SET.has(key))) {
      fail(ERROR_REASON.INVALID_EXPOSURE, 'review.exposure: invalid keys');
    }
  }, 'review.exposure');
  const exposure = snapshotValidation(
    () => normalizeExposure(raw.exposure, evidence.comfort, tick),
    'review.exposure',
  );
  if (!deepEqualPlain(exposure, raw.exposure)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.exposure: non-canonical snapshot');
  }
  const controlIntervals = snapshotValidation(
    () => normalizeControlIntervals(raw.controlIntervals),
    'review.controlIntervals',
  );
  if (!deepEqualPlain(controlIntervals, raw.controlIntervals)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.controlIntervals: non-canonical snapshot');
  }
  const profileVersions = snapshotValidation(
    () => normalizeProfileVersions(raw.profileVersions),
    'review.profileVersions',
  );
  if (!deepEqualPlain(profileVersions, raw.profileVersions)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.profileVersions: non-canonical snapshot');
  }

  const expected = evaluateReviewFacts(evidence, model, raw.preferenceSeed, raw.preferenceDraw);
  validateScoredFields(raw, expected, 'review');

  if (!Array.isArray(raw.history)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.history: expected an array');
  }
  if (raw.history.length !== revision - 1) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'review.history: length must equal revision - 1');
  }
  const history = [];
  let previousUpdatedTick = tick;
  for (let index = 0; index < raw.history.length; index += 1) {
    const rawEntry = raw.history[index];
    const path = `review.history[${index}]`;
    snapshotValidation(() => {
      inspectPlainRecord(rawEntry, path, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(rawEntry, HISTORY_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
      requireFields(rawEntry, HISTORY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    }, path);
    if (rawEntry.revision !== index + 1) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.revision: mismatch`);
    }
    if (rawEntry.tick !== tick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: must equal terminal tick`);
    }
    const entryUpdatedTick = snapshotValidation(
      () => readNonNegativeSafeInteger(rawEntry.updatedTick, `${path}.updatedTick`, ERROR_REASON.SNAPSHOT_INVALID),
      path,
    );
    if (entryUpdatedTick < previousUpdatedTick || entryUpdatedTick > updatedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.updatedTick: not monotonic`);
    }
    previousUpdatedTick = entryUpdatedTick;
    if (rawEntry.reasonVocabularyVersion !== REVIEW_REASON_VOCABULARY_VERSION) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.reasonVocabularyVersion: unsupported vocabulary`);
    }
    if (typeof rawEntry.reviewModelVersion !== 'string'
      || !isBoundedString(rawEntry.reviewModelVersion, LIMITS.maxModelVersionCodeUnits)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.reviewModelVersion: invalid`);
    }
    const entryModel = snapshotValidation(
      () => createReviewModel(rawEntry.reviewModel),
      `${path}.reviewModel`,
    );
    if (rawEntry.reviewModelVersion !== entryModel.reviewModelVersion) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.reviewModelVersion: mismatch with model`);
    }
    const entryExpected = evaluateReviewFacts(
      evidence,
      entryModel,
      raw.preferenceSeed,
      raw.preferenceDraw,
    );
    validateScoredFields(rawEntry, entryExpected, path);
    history.push(buildHistoryEntry({
      revision: rawEntry.revision,
      reviewModelVersion: rawEntry.reviewModelVersion,
      reviewModel: entryModel,
      rating: rawEntry.rating,
      reasonCodes: Object.freeze(rawEntry.reasonCodes.slice()),
      reasonVocabularyVersion: rawEntry.reasonVocabularyVersion,
      tick: rawEntry.tick,
      updatedTick: entryUpdatedTick,
      preferenceAdjustment: rawEntry.preferenceAdjustment,
      delayPenalty: rawEntry.delayPenalty,
      comfortPenalty: rawEntry.comfortPenalty,
      collisionPenalty: rawEntry.collisionPenalty,
      blockedPenalty: rawEntry.blockedPenalty,
      incidentPenalty: rawEntry.incidentPenalty,
      failurePenalty: rawEntry.failurePenalty,
      dimensions: rawEntry.dimensions,
    }));
  }

  return deepFreeze({
    version: REVIEWS_VERSION,
    schemaVersion: REVIEWS_SCHEMA_VERSION,
    units: REVIEWS_UNITS,
    kind: 'REVIEW',
    reviewId: raw.reviewId,
    idempotencyKey: raw.idempotencyKey,
    rideId,
    customerId,
    revision,
    rating: raw.rating,
    reasonCodes: Object.freeze(raw.reasonCodes.slice()),
    reasonVocabularyVersion: REVIEW_REASON_VOCABULARY_VERSION,
    tick,
    updatedTick,
    reviewModelVersion: model.reviewModelVersion,
    reviewModel: model,
    preferenceSeed: raw.preferenceSeed,
    preferenceDraw: raw.preferenceDraw,
    preferenceAdjustment: raw.preferenceAdjustment,
    delayPenalty: raw.delayPenalty,
    comfortPenalty: raw.comfortPenalty,
    collisionPenalty: raw.collisionPenalty,
    blockedPenalty: raw.blockedPenalty,
    incidentPenalty: raw.incidentPenalty,
    failurePenalty: raw.failurePenalty,
    dimensions: deepFreeze(raw.dimensions),
    exposure,
    controlIntervals,
    profileVersions,
    evidence,
    history: Object.freeze(history),
  });
}

/* -------------------------------------------------------------------------- */
/* Store factory                                                              */
/* -------------------------------------------------------------------------- */

const COUNTER_KEYS = Object.freeze([
  'recorded',
  'duplicates',
  'reissued',
  'rejected',
  'skipped',
  'civiliansRejected',
  'scenarioResetSkips',
  'noPassengerSkips',
  'acknowledgementRefusals',
  'notFoundRefusals',
  'revisionLimitRefusals',
  'evictedReviews',
  'evictedIdempotencyKeys',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);
const OPTION_KEYS = Object.freeze(['model', 'maxReviews', 'maxIdempotencyKeys', 'tick']);
const OPTION_KEY_SET = new Set(OPTION_KEYS);
const RESET_OPTION_KEYS = Object.freeze(['tick', 'preserveStats']);
const RESET_OPTION_KEY_SET = new Set(RESET_OPTION_KEYS);
const RECORD_INPUT_KEYS = Object.freeze([
  'rideId',
  'customerId',
  'tick',
  'state',
  'reason',
  'passengerAboard',
  'vehicleKind',
  'driverKind',
  'actualDurationSeconds',
  'referenceDurationSeconds',
  'comfort',
  'incidents',
  'blockedSeconds',
  'blockedTicks',
  'exposure',
  'controlIntervals',
  'profileVersions',
]);
const RECORD_INPUT_KEY_SET = new Set(RECORD_INPUT_KEYS);
const REISSUE_INPUT_KEYS = Object.freeze([
  'rideId',
  'tick',
  'acknowledgeModelChange',
  'model',
  'reviewModelVersion',
]);
const REISSUE_INPUT_KEY_SET = new Set(REISSUE_INPUT_KEYS);
const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'tick',
  'model',
  'reviews',
  'idempotencyKeys',
  'totals',
  'counters',
  'lastRefusal',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);
const LAST_REFUSAL_KEYS = Object.freeze(['reason', 'rideId', 'field']);
const LAST_REFUSAL_KEY_SET = new Set(LAST_REFUSAL_KEYS);
const RESULT_REASON_SET = new Set(Object.values(REVIEW_RESULT_REASONS));
const TOTALS_KEYS = Object.freeze(['reviewCount', 'ratingSum', 'ratingHistogram']);
const TOTALS_KEY_SET = new Set(TOTALS_KEYS);
const READ_MODEL_OPTION_KEYS = Object.freeze(['includeReviews']);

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

function createTotals() {
  return {
    reviewCount: 0,
    ratingSum: 0,
    ratingHistogram: [0, 0, 0, 0, 0, 0],
  };
}

function cloneTotals(source) {
  return {
    reviewCount: source.reviewCount,
    ratingSum: source.ratingSum,
    ratingHistogram: source.ratingHistogram.slice(),
  };
}

function emptyDelta(terminalTick, reportedTick) {
  return deepFreeze({
    reviewCountDelta: 0,
    ratingSumDelta: 0,
    histogramDelta: Object.freeze([0, 0, 0, 0, 0, 0]),
    terminalTick,
    reportedTick,
  });
}

function ratingDelta(previousRating, nextRating, terminalTick, reportedTick, countDelta) {
  const histogramDelta = [0, 0, 0, 0, 0, 0];
  if (previousRating !== null && previousRating !== undefined) histogramDelta[previousRating] -= 1;
  if (nextRating !== null && nextRating !== undefined) histogramDelta[nextRating] += 1;
  return deepFreeze({
    reviewCountDelta: countDelta,
    ratingSumDelta: (nextRating ?? 0) - (previousRating ?? 0),
    histogramDelta: Object.freeze(histogramDelta),
    terminalTick,
    reportedTick,
  });
}

function emptyReviewResult(status, reason, rideId, extras = {}) {
  const out = {
    version: REVIEWS_VERSION,
    schemaVersion: REVIEWS_SCHEMA_VERSION,
    units: REVIEWS_UNITS,
    kind: 'REVIEW_RESULT',
    status,
    reason,
    duplicate: false,
    existing: false,
    conflict: false,
    rideId,
    reviewId: typeof rideId === 'string' ? reviewIdFor(rideId) : null,
    review: null,
    previousReview: null,
    delta: null,
    ...extras,
  };
  return deepFreeze(out);
}

/**
 * Create a pure deterministic simulated review store.
 * Options: `model` (partial overrides over `DEFAULT_REVIEW_MODEL`), `maxReviews`
 * (1..4096), `maxIdempotencyKeys` (maxReviews..8192) and initial `tick`.
 */
export function createReviewStore(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => Object.prototype.hasOwnProperty.call(options, key)
    && options[key] !== undefined;

  let activeModel = hasOption('model')
    ? createReviewModel(options.model)
    : DEFAULT_REVIEW_MODEL;
  const maxReviews = hasOption('maxReviews')
    ? readPositiveSafeInteger(options.maxReviews, 'options.maxReviews', ERROR_REASON.INVALID_LIMIT)
    : REVIEWS_DEFAULTS.maxReviews;
  if (maxReviews > LIMITS.hardMaxReviews) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxReviews: maximum is ${LIMITS.hardMaxReviews}`);
  }
  const maxIdempotencyKeys = hasOption('maxIdempotencyKeys')
    ? readPositiveSafeInteger(
      options.maxIdempotencyKeys,
      'options.maxIdempotencyKeys',
      ERROR_REASON.INVALID_LIMIT,
    )
    : REVIEWS_DEFAULTS.maxIdempotencyKeys;
  if (maxIdempotencyKeys > LIMITS.hardMaxIdempotencyKeys) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxIdempotencyKeys: maximum is ${LIMITS.hardMaxIdempotencyKeys}`);
  }
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick', ERROR_REASON.INVALID_TICK)
    : 0;

  let reviews = new Map();
  let reviewOrder = [];
  let idempotency = new Set();
  let idempotencyOrder = [];
  let totals = createTotals();
  let counters = createCounters();
  let lastTick = initialTick;
  let lastRefusal = null;
  let disposed = false;

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'review store disposed');
  }

  function noteRefusal(reason, rideId, field = null) {
    lastRefusal = deepFreeze({
      reason,
      rideId: rideId ?? null,
      field,
    });
  }

  function addIdempotencyKey(key) {
    if (idempotency.has(key)) return;
    idempotency.add(key);
    idempotencyOrder.push(key);
    while (idempotencyOrder.length > maxIdempotencyKeys) {
      const evicted = idempotencyOrder.shift();
      idempotency.delete(evicted);
      counters.evictedIdempotencyKeys += 1;
    }
  }

  function addReviewRecord(record) {
    reviews.set(record.rideId, record);
    reviewOrder.push(record.rideId);
    while (reviewOrder.length > maxReviews) {
      const evictedRideId = reviewOrder.shift();
      reviews.delete(evictedRideId);
      counters.evictedReviews += 1;
    }
  }

  function recordReview(rawInput) {
    assertLive();
    inspectPlainRecord(rawInput, 'reviewInput', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(rawInput, RECORD_INPUT_KEY_SET, 'reviewInput');
    requireFields(
      rawInput,
      ['rideId', 'customerId', 'tick', 'state', 'passengerAboard'],
      'reviewInput',
    );
    const rideId = readBoundedString(rawInput.rideId, 'rideId', LIMITS.maxRideIdCodeUnits);
    const customerId = readBoundedString(
      rawInput.customerId,
      'customerId',
      LIMITS.maxCustomerIdCodeUnits,
    );
    const tick = readNonNegativeSafeInteger(rawInput.tick, 'tick', ERROR_REASON.INVALID_TICK);
    const outcome = normalizeOutcome(
      rawInput.state,
      rawInput.reason,
      rawInput.passengerAboard,
      rawInput.vehicleKind,
      rawInput.driverKind,
    );

    // Civilians are rejected before any review fact is evaluated or stored.
    if (outcome.vehicleKind === VEHICLE_KINDS.CIVILIAN) {
      counters.civiliansRejected += 1;
      counters.rejected += 1;
      noteRefusal(REVIEW_RESULT_REASONS.CIVILIAN_REJECTED, rideId);
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.REJECTED,
        REVIEW_RESULT_REASONS.CIVILIAN_REJECTED,
        rideId,
        { vehicleKind: VEHICLE_KINDS.CIVILIAN },
      );
    }

    const timing = normalizeTiming(rawInput.actualDurationSeconds, rawInput.referenceDurationSeconds);
    const comfort = normalizeComfortEvidence(rawInput.comfort, rideId, tick);
    const incidents = normalizeIncidents(rawInput.incidents, tick);
    const blocked = normalizeBlocked(rawInput.blockedSeconds, rawInput.blockedTicks);
    const exposure = normalizeExposure(rawInput.exposure, comfort, tick);
    const controlIntervals = normalizeControlIntervals(rawInput.controlIntervals);
    const profileVersions = normalizeProfileVersions(rawInput.profileVersions);

    const key = reviewKeyFor(rideId);
    const existing = reviews.get(rideId) ?? null;
    if (existing !== null || idempotency.has(key)) {
      counters.duplicates += 1;
      const conflict = existing !== null && (
        existing.customerId !== customerId
        || existing.evidence.outcome.state !== outcome.state
        || existing.evidence.outcome.reason !== outcome.reason
        || existing.evidence.outcome.passengerAboard !== outcome.passengerAboard
      );
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.DUPLICATE,
        REVIEW_RESULT_REASONS.DUPLICATE,
        rideId,
        {
          duplicate: true,
          existing: existing !== null,
          conflict,
          review: existing,
        },
      );
    }

    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes last processed review tick');
    }

    if (outcome.state === RIDE_STATES.FAILED && outcome.reason === RIDE_FAILURE_REASONS.SCENARIO_RESET) {
      counters.skipped += 1;
      counters.scenarioResetSkips += 1;
      noteRefusal(REVIEW_RESULT_REASONS.SCENARIO_RESET, rideId);
      lastTick = tick;
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.SKIPPED,
        REVIEW_RESULT_REASONS.SCENARIO_RESET,
        rideId,
      );
    }

    if (outcome.passengerAboard !== true) {
      counters.skipped += 1;
      counters.noPassengerSkips += 1;
      noteRefusal(REVIEW_RESULT_REASONS.NO_PASSENGER, rideId);
      lastTick = tick;
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.SKIPPED,
        REVIEW_RESULT_REASONS.NO_PASSENGER,
        rideId,
      );
    }

    const evidence = deepFreeze({
      outcome: {
        state: outcome.state,
        reason: outcome.reason,
        passengerAboard: true,
        vehicleKind: VEHICLE_KINDS.TAXI,
      },
      timing,
      comfort,
      incidents,
      blocked,
    });
    const record = buildReviewRecord({
      rideId,
      customerId,
      revision: 1,
      tick,
      updatedTick: tick,
      model: activeModel,
      evidence,
      exposure,
      controlIntervals,
      profileVersions,
      history: [],
    });

    totals.reviewCount += 1;
    totals.ratingSum += record.rating;
    totals.ratingHistogram[record.rating] += 1;
    addReviewRecord(record);
    addIdempotencyKey(key);
    lastTick = tick;
    counters.recorded += 1;

    return emptyReviewResult(
      REVIEW_RESULT_STATUSES.RECORDED,
      null,
      rideId,
      {
        review: record,
        delta: ratingDelta(null, record.rating, record.tick, record.updatedTick, 1),
      },
    );
  }

  function reissueReview(rawInput) {
    assertLive();
    inspectPlainRecord(rawInput, 'reissueInput', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(rawInput, REISSUE_INPUT_KEY_SET, 'reissueInput');
    requireFields(rawInput, ['rideId', 'tick'], 'reissueInput');
    const rideId = readBoundedString(rawInput.rideId, 'reissue.rideId', LIMITS.maxRideIdCodeUnits);
    const tick = readNonNegativeSafeInteger(rawInput.tick, 'reissue.tick', ERROR_REASON.INVALID_TICK);
    let acknowledged = false;
    if (Object.prototype.hasOwnProperty.call(rawInput, 'acknowledgeModelChange')
      && rawInput.acknowledgeModelChange !== undefined) {
      if (typeof rawInput.acknowledgeModelChange !== 'boolean') {
        fail(ERROR_REASON.INVALID_INPUT, 'reissue.acknowledgeModelChange: expected a boolean');
      }
      acknowledged = rawInput.acknowledgeModelChange;
    }
    let explicitModel = null;
    if (Object.prototype.hasOwnProperty.call(rawInput, 'model')
      && rawInput.model !== undefined && rawInput.model !== null) {
      const candidate = createReviewModel(rawInput.model);
      explicitModel = candidate;
    }
    let requestedVersion = null;
    if (Object.prototype.hasOwnProperty.call(rawInput, 'reviewModelVersion')
      && rawInput.reviewModelVersion !== undefined && rawInput.reviewModelVersion !== null) {
      if (!isBoundedString(rawInput.reviewModelVersion, LIMITS.maxModelVersionCodeUnits)) {
        fail(ERROR_REASON.INVALID_MODEL, 'reissue.reviewModelVersion: expected a bounded string');
      }
      requestedVersion = rawInput.reviewModelVersion;
    }
    if (explicitModel !== null && requestedVersion !== null
      && explicitModel.reviewModelVersion !== requestedVersion) {
      fail(ERROR_REASON.INVALID_MODEL, 'reissue.reviewModelVersion: disagrees with model');
    }
    if (!acknowledged) {
      counters.acknowledgementRefusals += 1;
      counters.rejected += 1;
      noteRefusal(REVIEW_RESULT_REASONS.ACKNOWLEDGEMENT_REQUIRED, rideId, 'acknowledgeModelChange');
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.REJECTED,
        REVIEW_RESULT_REASONS.ACKNOWLEDGEMENT_REQUIRED,
        rideId,
      );
    }
    const existing = reviews.get(rideId) ?? null;
    if (existing === null) {
      counters.notFoundRefusals += 1;
      counters.rejected += 1;
      noteRefusal(REVIEW_RESULT_REASONS.REVIEW_NOT_FOUND, rideId);
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.REJECTED,
        REVIEW_RESULT_REASONS.REVIEW_NOT_FOUND,
        rideId,
      );
    }
    if (tick < lastTick || tick < existing.updatedTick) {
      fail(ERROR_REASON.STALE_TICK, 'reissue.tick: precedes last processed review tick');
    }
    if (existing.revision >= LIMITS.maxRevisionsPerReview) {
      counters.revisionLimitRefusals += 1;
      counters.rejected += 1;
      noteRefusal(REVIEW_RESULT_REASONS.REVISION_LIMIT, rideId);
      return emptyReviewResult(
        REVIEW_RESULT_STATUSES.REJECTED,
        REVIEW_RESULT_REASONS.REVISION_LIMIT,
        rideId,
      );
    }
    const newModel = explicitModel !== null
      ? explicitModel
      : requestedVersion !== null
        ? createReviewModel({ ...activeModel, reviewModelVersion: requestedVersion })
        : activeModel;
    const history = existing.history.concat([buildHistoryEntry(existing)]);
    const reissued = buildReviewRecord({
      rideId: existing.rideId,
      customerId: existing.customerId,
      revision: existing.revision + 1,
      tick: existing.tick,
      updatedTick: tick,
      model: newModel,
      evidence: existing.evidence,
      exposure: existing.exposure,
      controlIntervals: existing.controlIntervals,
      profileVersions: existing.profileVersions,
      history,
    });
    const delta = ratingDelta(existing.rating, reissued.rating, existing.tick, tick, 0);
    totals.ratingSum += delta.ratingSumDelta;
    totals.ratingHistogram[existing.rating] -= 1;
    totals.ratingHistogram[reissued.rating] += 1;
    if (totals.ratingHistogram[existing.rating] < 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'review aggregate histogram underflow');
    }
    reviews.set(rideId, reissued);
    lastTick = tick;
    counters.reissued += 1;
    return emptyReviewResult(
      REVIEW_RESULT_STATUSES.REISSUED,
      null,
      rideId,
      {
        review: reissued,
        previousReview: existing,
        delta,
      },
    );
  }

  function getReview(rideIdInput) {
    assertLive();
    const rideId = readBoundedString(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
    return reviews.get(rideId) ?? null;
  }

  function listReviews() {
    assertLive();
    const out = [];
    for (const rideId of reviewOrder) {
      const record = reviews.get(rideId);
      if (record) out.push(record);
    }
    return deepFreeze(out);
  }

  function buildAggregate() {
    const reviewCount = totals.reviewCount;
    const ratingSum = totals.ratingSum;
    const histogram = Object.freeze(totals.ratingHistogram.slice());
    const available = reviewCount > 0;
    const meanRating = available ? ratingSum / reviewCount : null;
    const state = available ? REVIEW_RATING_STATES.AVAILABLE : REVIEW_RATING_STATES.UNAVAILABLE;
    const reason = available ? null : REVIEW_UNAVAILABLE_REASONS.NO_REVIEWS;
    return deepFreeze({
      state,
      reason,
      reviewCount,
      ratingSum,
      ratingHistogram: histogram,
      meanRating,
      meanRatingMetric: {
        id: 'meanRating',
        unit: 'rating',
        state,
        value: meanRating,
        sampleSize: reviewCount,
        reason,
      },
    });
  }

  function aggregate() {
    assertLive();
    return buildAggregate();
  }

  function readModel(optionsArg) {
    assertLive();
    let includeReviews = true;
    if (optionsArg !== undefined) {
      inspectPlainRecord(optionsArg, 'readModel options', ERROR_REASON.INVALID_OPTIONS);
      checkAllowedKeys(optionsArg, new Set(READ_MODEL_OPTION_KEYS), 'readModel options', ERROR_REASON.INVALID_OPTIONS);
      if (Object.prototype.hasOwnProperty.call(optionsArg, 'includeReviews')
        && optionsArg.includeReviews !== undefined) {
        if (typeof optionsArg.includeReviews !== 'boolean') {
          fail(ERROR_REASON.INVALID_OPTIONS, 'readModel.includeReviews: expected a boolean');
        }
        includeReviews = optionsArg.includeReviews;
      }
    }
    const aggregateData = buildAggregate();
    const model = deepFreeze({ ...activeModel });
    const base = {
      version: REVIEWS_VERSION,
      schemaVersion: REVIEWS_SCHEMA_VERSION,
      units: REVIEWS_UNITS,
      tickHz: REVIEWS_TICK_HZ,
      kind: 'reviews',
      scope: 'cumulative',
      historyScans: 0,
      tick: lastTick,
      reviewModelVersion: model.reviewModelVersion,
      reviewModel: model,
      reasonVocabularyVersion: REVIEW_REASON_VOCABULARY_VERSION,
      ...aggregateData,
      registry: {
        retainedReviews: reviews.size,
        maxReviews,
        retainedIdempotencyKeys: idempotency.size,
        maxIdempotencyKeys,
        maxRevisionsPerReview: LIMITS.maxRevisionsPerReview,
      },
      counters: cloneCounters(counters),
      lastRefusal,
      sideEffects: REVIEW_SIDE_EFFECTS,
      xpWrites: 0,
      profileWrites: 0,
      ratingToDemandFeedback: false,
    };
    if (includeReviews) base.reviews = listReviews();
    return deepFreeze(base);
  }

  function setModel(modelInput) {
    assertLive();
    activeModel = createReviewModel(modelInput);
    return activeModel;
  }

  function tick() {
    assertLive();
    return lastTick;
  }

  function stats() {
    return deepFreeze({
      version: REVIEWS_VERSION,
      schemaVersion: REVIEWS_SCHEMA_VERSION,
      units: REVIEWS_UNITS,
      tickHz: REVIEWS_TICK_HZ,
      kind: 'reviews',
      historyScans: 0,
      disposed,
      tick: disposed ? 0 : lastTick,
      retainedReviews: disposed ? 0 : reviews.size,
      retainedIdempotencyKeys: disposed ? 0 : idempotency.size,
      maxReviews,
      maxIdempotencyKeys,
      maxRevisionsPerReview: LIMITS.maxRevisionsPerReview,
      reviewModelVersion: activeModel.reviewModelVersion,
      counters: Object.freeze(disposed ? createCounters() : cloneCounters(counters)),
      sideEffects: REVIEW_SIDE_EFFECTS,
      xpWrites: 0,
      profileWrites: 0,
      ratingToDemandFeedback: false,
    });
  }

  function snapshot() {
    assertLive();
    return deepFreeze({
      version: REVIEWS_VERSION,
      schemaVersion: REVIEWS_SCHEMA_VERSION,
      units: REVIEWS_UNITS,
      tick: lastTick,
      model: deepFreeze({ ...activeModel }),
      reviews: listReviews(),
      idempotencyKeys: idempotencyOrder.slice(),
      totals: cloneTotals(totals),
      counters: cloneCounters(counters),
      lastRefusal,
    });
  }

  function isFreshState() {
    if (reviews.size !== 0 || reviewOrder.length !== 0) return false;
    if (idempotency.size !== 0 || idempotencyOrder.length !== 0) return false;
    if (lastTick !== initialTick) return false;
    if (totals.reviewCount !== 0 || totals.ratingSum !== 0) return false;
    for (const count of totals.ratingHistogram) {
      if (count !== 0) return false;
    }
    for (const key of COUNTER_KEYS) {
      if (counters[key] !== 0) return false;
    }
    return true;
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: review store is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapshotInput.version !== REVIEWS_VERSION
      || snapshotInput.schemaVersion !== REVIEWS_SCHEMA_VERSION
      || snapshotInput.units !== REVIEWS_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version, schema or units');
    }
    const nextTick = readNonNegativeSafeInteger(snapshotInput.tick, 'snapshot.tick', ERROR_REASON.SNAPSHOT_INVALID);
    const nextModel = snapshotValidation(
      () => createReviewModel(snapshotInput.model),
      'snapshot.model',
    );
    if (!Array.isArray(snapshotInput.reviews)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.reviews: expected an array');
    }
    if (snapshotInput.reviews.length > maxReviews) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.reviews: exceeds capacity ${maxReviews}`);
    }
    const nextReviews = new Map();
    const nextReviewOrder = [];
    for (let index = 0; index < snapshotInput.reviews.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.reviews, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.reviews[${index}]: sparse array`);
      }
      const record = snapshotValidation(
        () => validateStoredReview(snapshotInput.reviews[index], nextTick),
        `snapshot.reviews[${index}]`,
      );
      if (nextReviews.has(record.rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.reviews[${index}]: duplicate rideId`);
      }
      nextReviews.set(record.rideId, record);
      nextReviewOrder.push(record.rideId);
    }

    if (!Array.isArray(snapshotInput.idempotencyKeys)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.idempotencyKeys: expected an array');
    }
    if (snapshotInput.idempotencyKeys.length > maxIdempotencyKeys) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys: exceeds capacity ${maxIdempotencyKeys}`);
    }
    const nextIdempotency = new Set();
    const nextIdempotencyOrder = [];
    for (let index = 0; index < snapshotInput.idempotencyKeys.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.idempotencyKeys, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: sparse array`);
      }
      const key = snapshotInput.idempotencyKeys[index];
      if (typeof key !== 'string' || !key.startsWith('ride-review:')) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: invalid key`);
      }
      const rideId = key.slice('ride-review:'.length);
      if (!isBoundedString(rideId, LIMITS.maxRideIdCodeUnits)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: invalid ride identity`);
      }
      if (nextIdempotency.has(key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: duplicate key`);
      }
      nextIdempotency.add(key);
      nextIdempotencyOrder.push(key);
    }
    if (!isPlainObject(snapshotInput.totals)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: expected a plain object');
    }
    snapshotValidation(() => {
      inspectPlainRecord(snapshotInput.totals, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(snapshotInput.totals, TOTALS_KEY_SET, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
      requireFields(snapshotInput.totals, TOTALS_KEYS, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
    }, 'snapshot.totals');
    const nextTotals = {
      reviewCount: readNonNegativeSafeInteger(
        snapshotInput.totals.reviewCount,
        'snapshot.totals.reviewCount',
        ERROR_REASON.SNAPSHOT_INVALID,
      ),
      ratingSum: readNonNegativeSafeInteger(
        snapshotInput.totals.ratingSum,
        'snapshot.totals.ratingSum',
        ERROR_REASON.SNAPSHOT_INVALID,
      ),
      ratingHistogram: [0, 0, 0, 0, 0, 0],
    };
    if (!Array.isArray(snapshotInput.totals.ratingHistogram)
      || snapshotInput.totals.ratingHistogram.length !== 6) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.ratingHistogram: expected six buckets');
    }
    let histogramTotal = 0;
    let histogramRatingSum = 0;
    for (let rating = 0; rating <= 5; rating += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.totals.ratingHistogram, rating)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.ratingHistogram: sparse array');
      }
      const count = readNonNegativeSafeInteger(
        snapshotInput.totals.ratingHistogram[rating],
        `snapshot.totals.ratingHistogram[${rating}]`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      nextTotals.ratingHistogram[rating] = count;
      histogramTotal += count;
      histogramRatingSum += rating * count;
    }
    if (histogramTotal !== nextTotals.reviewCount) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: histogram sum must equal reviewCount');
    }
    if (histogramRatingSum !== nextTotals.ratingSum) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: ratingSum must match histogram');
    }
    const retainedHistogram = [0, 0, 0, 0, 0, 0];
    let retainedRatingSum = 0;
    for (const record of nextReviews.values()) {
      retainedHistogram[record.rating] += 1;
      retainedRatingSum += record.rating;
    }
    if (nextTotals.reviewCount < nextReviews.size) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: reviewCount below retained reviews');
    }
    for (let rating = 0; rating <= 5; rating += 1) {
      if (nextTotals.ratingHistogram[rating] < retainedHistogram[rating]) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: histogram below retained reviews');
      }
    }
    if (nextTotals.ratingSum < retainedRatingSum) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: ratingSum below retained reviews');
    }

    if (!isPlainObject(snapshotInput.counters)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.counters: expected a plain object');
    }
    snapshotValidation(() => {
      inspectPlainRecord(snapshotInput.counters, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(snapshotInput.counters, COUNTER_KEY_SET, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
      requireFields(snapshotInput.counters, COUNTER_KEYS, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    }, 'snapshot.counters');
    const nextCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(
        snapshotInput.counters[key],
        `snapshot.counters.${key}`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    let retainedRevisions = 0;
    for (const record of nextReviews.values()) retainedRevisions += record.revision - 1;
    if (nextCounters.reissued < retainedRevisions) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.counters.reissued: below retained revisions');
    }

    let nextLastRefusal = null;
    if (snapshotInput.lastRefusal !== null && snapshotInput.lastRefusal !== undefined) {
      snapshotValidation(() => {
        inspectPlainRecord(snapshotInput.lastRefusal, 'snapshot.lastRefusal', ERROR_REASON.SNAPSHOT_INVALID);
        checkAllowedKeys(
          snapshotInput.lastRefusal,
          LAST_REFUSAL_KEY_SET,
          'snapshot.lastRefusal',
          ERROR_REASON.SNAPSHOT_INVALID,
        );
        requireFields(
          snapshotInput.lastRefusal,
          LAST_REFUSAL_KEYS,
          'snapshot.lastRefusal',
          ERROR_REASON.SNAPSHOT_INVALID,
        );
        if (!RESULT_REASON_SET.has(snapshotInput.lastRefusal.reason)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastRefusal.reason: invalid');
        }
        if (snapshotInput.lastRefusal.rideId !== null
          && !isBoundedString(snapshotInput.lastRefusal.rideId, LIMITS.maxRideIdCodeUnits)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastRefusal.rideId: invalid');
        }
        if (snapshotInput.lastRefusal.field !== null
          && !isBoundedString(snapshotInput.lastRefusal.field, 128)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastRefusal.field: invalid');
        }
      }, 'snapshot.lastRefusal');
      nextLastRefusal = deepFreeze({
        reason: snapshotInput.lastRefusal.reason,
        rideId: snapshotInput.lastRefusal.rideId,
        field: snapshotInput.lastRefusal.field,
      });
    }

    reviews = nextReviews;
    reviewOrder = nextReviewOrder;
    idempotency = nextIdempotency;
    idempotencyOrder = nextIdempotencyOrder;
    totals = nextTotals;
    counters = nextCounters;
    lastTick = nextTick;
    activeModel = nextModel;
    lastRefusal = nextLastRefusal;
    return deepFreeze({
      restored: true,
      tick: lastTick,
      reviews: reviews.size,
      idempotencyKeys: idempotency.size,
      reviewCount: totals.reviewCount,
      ratingSum: totals.ratingSum,
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    const input = resetInput === undefined ? {} : resetInput;
    inspectPlainRecord(input, 'reset options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(input, RESET_OPTION_KEY_SET, 'reset options', ERROR_REASON.INVALID_OPTIONS);
    let startTick = 0;
    if (Object.prototype.hasOwnProperty.call(input, 'tick') && input.tick !== undefined) {
      startTick = readNonNegativeSafeInteger(input.tick, 'reset.tick', ERROR_REASON.INVALID_TICK);
    }
    let preserveStats = false;
    if (Object.prototype.hasOwnProperty.call(input, 'preserveStats') && input.preserveStats !== undefined) {
      if (typeof input.preserveStats !== 'boolean') {
        fail(ERROR_REASON.INVALID_INPUT, 'reset.preserveStats: expected a boolean');
      }
      preserveStats = input.preserveStats;
    }
    const clearedReviews = reviews.size;
    const clearedIdempotencyKeys = idempotency.size;
    reviews = new Map();
    reviewOrder = [];
    idempotency = new Set();
    idempotencyOrder = [];
    totals = createTotals();
    lastTick = startTick;
    lastRefusal = null;
    if (!preserveStats) counters = createCounters();
    return deepFreeze({
      fullReset: true,
      tick: startTick,
      clearedReviews,
      clearedIdempotencyKeys,
      preserveStats,
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  const api = {
    recordReview,
    record: recordReview,
    reissueReview,
    getReview,
    review: getReview,
    listReviews,
    aggregate,
    readModel,
    setModel,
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
