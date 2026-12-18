/**
 * Deterministic versioned tariff schedules and frozen ride quotes (PBI 323).
 *
 * Invariants: pure CPU ES module; no renderer, DOM, wall clock, timers, network
 * or unseeded randomness dependency. Money is integer minor units in the
 * fictional currency `SDA` (100 minor units per major unit). Pricing uses exact
 * BigInt rational arithmetic with a closed rounding mode declared by each
 * versioned schedule; inputs are quantized deterministically to integer
 * millimetres and milliseconds.
 *
 * A quote is computed once when the ride is accepted from the planned route
 * distance (metres) and the reference trip duration (seconds) and then frozen.
 * Detours, waiting, traffic delays or later tariff versions never rewrite an
 * existing quote; re-quoting the same `rideId` returns the frozen quote as
 * `DUPLICATE` without changing any stored value. Civilians are rejected before
 * any quote is created (`CIVILIAN_REJECTED`). Tariff schedules and quotes are
 * bounded registries with verified snapshot/restore and an explicit low-level
 * reset for clean fixtures.
 *
 * Contract: `createTariffProgram(options)` returns `quote`, `quoteFor`,
 * `hasQuote`, `quotes`, `registerSchedule`, `setActivePricingVersion`,
 * `activePricingVersion`, `schedule`, `schedules`, `tick`, `stats`, `snapshot`,
 * `restore`, `reset`, `dispose`. Pure helpers: `createTariffSchedule`,
 * `computeTariffFare`, `plannedRouteDistanceM`, `tariffQuoteId`,
 * `tariffSchedulesEqual`, `DEFAULT_TARIFF_SCHEDULE`, `DEFAULT_TARIFF_SCHEDULES`.
 *
 * Exports: `createTariffProgram`, `createTariffSchedule`, `computeTariffFare`,
 * `plannedRouteDistanceM`, `tariffQuoteId`, `tariffSchedulesEqual`,
 * `ECONOMY_TARIFF_VERSION`, `ECONOMY_TARIFF_SCHEMA_VERSION`,
 * `ECONOMY_TARIFF_UNITS`, `ECONOMY_TARIFF_TICK_HZ`, `ECONOMY_CURRENCY`,
 * `ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR`, `TARIFF_ROUNDING_MODES`,
 * `TARIFF_VEHICLE_KINDS`, `TARIFF_QUOTE_STATUSES`, `TARIFF_QUOTE_REASONS`,
 * `TARIFF_SCHEDULE_STATUSES`, `TARIFF_RULES`, `ECONOMY_TARIFF_LIMITS`,
 * `ECONOMY_TARIFF_DEFAULTS`, `DEFAULT_TARIFF_SCHEDULE`,
 * `DEFAULT_TARIFF_SCHEDULES`, `ECONOMY_TARIFF_ERROR_REASONS`,
 * `EconomyTariffError`.
 */

export const ECONOMY_TARIFF_VERSION = '323-economy-tariff-v1';
export const ECONOMY_TARIFF_SCHEMA_VERSION = 1;
export const ECONOMY_TARIFF_UNITS = 'SI';
export const ECONOMY_TARIFF_TICK_HZ = 120;
export const ECONOMY_CURRENCY = 'SDA';
export const ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR = 100;

/** Closed rounding modes used by versioned tariff schedules. */
export const TARIFF_ROUNDING_MODES = Object.freeze({
  HALF_UP: 'HALF_UP',
  HALF_EVEN: 'HALF_EVEN',
  CEIL: 'CEIL',
  FLOOR: 'FLOOR',
});
const ROUNDING_MODE_SET = new Set(Object.values(TARIFF_ROUNDING_MODES));

/** Closed vehicle kinds accepted by quoting; civilians are rejected. */
export const TARIFF_VEHICLE_KINDS = Object.freeze({
  TAXI: 'TAXI',
  CIVILIAN: 'CIVILIAN',
});
const VEHICLE_KIND_SET = new Set(Object.values(TARIFF_VEHICLE_KINDS));

/** Closed quote result statuses. */
export const TARIFF_QUOTE_STATUSES = Object.freeze({
  QUOTED: 'QUOTED',
  DUPLICATE: 'DUPLICATE',
  REJECTED: 'REJECTED',
});

/** Closed quote result reasons. */
export const TARIFF_QUOTE_REASONS = Object.freeze({
  RIDE_ALREADY_QUOTED: 'RIDE_ALREADY_QUOTED',
  CIVILIAN_REJECTED: 'CIVILIAN_REJECTED',
});

/** Closed schedule registration statuses. */
export const TARIFF_SCHEDULE_STATUSES = Object.freeze({
  REGISTERED: 'REGISTERED',
  EXISTING: 'EXISTING',
});

/** Documented tariff rules and units (120 Hz base). */
export const TARIFF_RULES = Object.freeze({
  tickRateHz: ECONOMY_TARIFF_TICK_HZ,
  currency: ECONOMY_CURRENCY,
  currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
  distanceUnit: 'metres',
  durationUnit: 'seconds',
  distanceScaleMillimetresPerMetre: 1000,
  durationScaleMillisecondsPerSecond: 1000,
  distanceRateUnit: 'minor-units-per-kilometre',
  timeRateUnit: 'minor-units-per-minute',
  rounding: 'per-term closed mode declared by schedule',
  formula: 'baseFare + distanceRate * plannedDistance + timeRate * referenceDuration',
});

/** Bounds for schedules, quotes, identifiers and monetary values. */
export const ECONOMY_TARIFF_LIMITS = Object.freeze({
  maxSchedules: 64,
  hardMaxSchedules: 256,
  maxQuotes: 4096,
  hardMaxQuotes: 8192,
  maxIdCodeUnits: 512,
  maxRideIdCodeUnits: 512,
  maxRequestIdCodeUnits: 256,
  maxPricingVersionCodeUnits: 128,
  maxRouteLanes: 256,
  maxDistanceM: 1_000_000,
  maxReferenceDurationSeconds: 1_000_000,
  maxMinorUnits: 1_000_000_000_000_000,
});

/**
 * Authored provisional V1 calibration for the default versioned schedule.
 * These coefficients are explicit versioned data, not confirmed market rates.
 */
export const DEFAULT_TARIFF_SCHEDULE = Object.freeze({
  pricingVersion: 'tariffs-sda-v1',
  currency: ECONOMY_CURRENCY,
  roundingMode: TARIFF_ROUNDING_MODES.HALF_UP,
  baseFareMinorUnits: 12_000,
  distanceRateMinorUnitsPerKm: 8_500,
  timeRateMinorUnitsPerMinute: 5_500,
  serviceFeeMinorUnits: 16_500,
});

export const DEFAULT_TARIFF_SCHEDULES = Object.freeze([DEFAULT_TARIFF_SCHEDULE]);

export const ECONOMY_TARIFF_DEFAULTS = Object.freeze({
  activePricingVersion: DEFAULT_TARIFF_SCHEDULE.pricingVersion,
  maxSchedules: ECONOMY_TARIFF_LIMITS.maxSchedules,
  maxQuotes: ECONOMY_TARIFF_LIMITS.maxQuotes,
  tick: 0,
});

/** Closed error reasons; thrown errors carry one of these codes. */
export const ECONOMY_TARIFF_ERROR_REASONS = Object.freeze({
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
  INVALID_PRICING_VERSION: 'INVALID_PRICING_VERSION',
  INVALID_SCHEDULE: 'INVALID_SCHEDULE',
  INVALID_CURRENCY: 'INVALID_CURRENCY',
  INVALID_ROUNDING_MODE: 'INVALID_ROUNDING_MODE',
  INVALID_RATE: 'INVALID_RATE',
  SCHEDULE_VERSION_CONFLICT: 'SCHEDULE_VERSION_CONFLICT',
  SCHEDULE_LIMIT: 'SCHEDULE_LIMIT',
  UNKNOWN_SCHEDULE: 'UNKNOWN_SCHEDULE',
  INVALID_DISTANCE: 'INVALID_DISTANCE',
  INVALID_DURATION: 'INVALID_DURATION',
  FARE_OVERFLOW: 'FARE_OVERFLOW',
  INVALID_VEHICLE_KIND: 'INVALID_VEHICLE_KIND',
  INVALID_ROUTE: 'INVALID_ROUTE',
  ROUTE_TOO_LONG: 'ROUTE_TOO_LONG',
  ROUTE_LANE_MISSING: 'ROUTE_LANE_MISSING',
  ROUTE_LANE_NOT_TAXI: 'ROUTE_LANE_NOT_TAXI',
  ROUTE_GEOMETRY_INVALID: 'ROUTE_GEOMETRY_INVALID',
  INVALID_LIMIT: 'INVALID_LIMIT',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  DISPOSED: 'DISPOSED',
});

export class EconomyTariffError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'EconomyTariffError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = ECONOMY_TARIFF_ERROR_REASONS;
const LIMITS = ECONOMY_TARIFF_LIMITS;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_MINOR_BIGINT = BigInt(LIMITS.maxMinorUnits);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const SCHEDULE_KEYS = Object.freeze([
  'pricingVersion',
  'currency',
  'roundingMode',
  'baseFareMinorUnits',
  'distanceRateMinorUnitsPerKm',
  'timeRateMinorUnitsPerMinute',
  'serviceFeeMinorUnits',
]);
const SCHEDULE_KEY_SET = new Set(SCHEDULE_KEYS);

const QUOTE_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'quoteId',
  'rideId',
  'requestId',
  'taxiId',
  'vehicleKind',
  'currency',
  'currencyMinorUnitsPerMajor',
  'pricingVersion',
  'roundingMode',
  'plannedDistanceM',
  'plannedDistanceMm',
  'referenceDurationSeconds',
  'referenceDurationMs',
  'baseFareMinorUnits',
  'distanceRateMinorUnitsPerKm',
  'timeRateMinorUnitsPerMinute',
  'distanceChargeMinorUnits',
  'timeChargeMinorUnits',
  'fareMinorUnits',
  'serviceFeeMinorUnits',
  'tick',
  'quotedAtTick',
]);
const QUOTE_KEY_SET = new Set(QUOTE_KEYS);

const QUOTE_REQUEST_KEYS = Object.freeze([
  'rideId',
  'requestId',
  'taxiId',
  'vehicleKind',
  'driverKind',
  'pricingVersion',
  'plannedDistanceM',
  'referenceDurationSeconds',
  'tick',
]);
const QUOTE_REQUEST_KEY_SET = new Set(QUOTE_REQUEST_KEYS);

const FARES_INPUT_KEYS = Object.freeze(['plannedDistanceM', 'referenceDurationSeconds']);
const FARES_INPUT_KEY_SET = new Set(FARES_INPUT_KEYS);

const OPTION_KEYS = Object.freeze([
  'schedules',
  'activePricingVersion',
  'maxSchedules',
  'maxQuotes',
  'tick',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'activePricingVersion',
  'schedules',
  'quotes',
  'lastTick',
  'counters',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);

const COUNTER_KEYS = Object.freeze([
  'quotesCreated',
  'duplicateQuotes',
  'civiliansRejected',
  'quotesEvicted',
  'schedulesRegistered',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);

const RESET_OPTION_KEYS = Object.freeze(['tick', 'preserveStats']);
const RESET_OPTION_KEY_SET = new Set(RESET_OPTION_KEYS);

const EMPTY = Object.freeze([]);

/* -------------------------------------------------------------------------- */
/* Generic validation helpers                                                 */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  throw new EconomyTariffError(message, reason, details);
}

function inspectPlainRecord(value, path, shapeReason = ERROR_REASON.INVALID_INPUT) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (proto !== Object.prototype && proto !== null) {
    fail(ERROR_REASON.NON_PLAIN_OBJECT, `${path}: expected a plain object`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(value);
  } catch {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (symbols.length > 0) {
    fail(ERROR_REASON.SYMBOL_FIELD, `${path}: symbol keys are not allowed`);
  }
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
    if (!allowedSet.has(key)) {
      fail(reason, `${path}.${key}: unknown field`, { field: key });
    }
  }
}

function requireFields(record, keys, path, reason = ERROR_REASON.MISSING_FIELD) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
      fail(reason, `${path}.${key}: is required`, { field: key });
    }
  }
}

function readNonNegativeSafeInteger(value, path, reason) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative safe integer`);
  }
  return value;
}

function readPositiveSafeInteger(value, path, reason) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(reason, `${path}: expected a positive safe integer`);
  }
  return value;
}

function readBoundedString(value, path, maxLength, reason) {
  if (typeof value !== 'string') {
    fail(reason, `${path}: expected a string`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    fail(reason, `${path}: must not be empty`);
  }
  if (value.length > maxLength) {
    fail(reason, `${path}: exceeds ${maxLength} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(reason, `${path}: control characters are not allowed`);
  }
  return value;
}

function readId(value, path, maxLength, reason = ERROR_REASON.INVALID_ID) {
  return readBoundedString(value, path, maxLength, reason);
}

function readOptionalId(value, path, maxLength) {
  if (value === undefined || value === null) return null;
  return readId(value, path, maxLength);
}

function readVehicleKind(record, path) {
  const hasVehicle = Object.prototype.hasOwnProperty.call(record, 'vehicleKind')
    && record.vehicleKind !== undefined && record.vehicleKind !== null;
  const hasDriver = Object.prototype.hasOwnProperty.call(record, 'driverKind')
    && record.driverKind !== undefined && record.driverKind !== null;
  if (!hasVehicle && !hasDriver) {
    fail(ERROR_REASON.INVALID_VEHICLE_KIND, `${path}: vehicleKind is required`);
  }
  let kind = null;
  if (hasVehicle) {
    if (typeof record.vehicleKind !== 'string' || !VEHICLE_KIND_SET.has(record.vehicleKind)) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, `${path}.vehicleKind: expected TAXI or CIVILIAN`);
    }
    kind = record.vehicleKind;
  }
  if (hasDriver) {
    if (typeof record.driverKind !== 'string' || !VEHICLE_KIND_SET.has(record.driverKind)) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, `${path}.driverKind: expected TAXI or CIVILIAN`);
    }
    if (kind !== null && kind !== record.driverKind) {
      fail(ERROR_REASON.INVALID_VEHICLE_KIND, `${path}: vehicleKind and driverKind disagree`);
    }
    kind = record.driverKind;
  }
  return kind;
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

/* -------------------------------------------------------------------------- */
/* Schedules and exact pricing                                                */
/* -------------------------------------------------------------------------- */

function readMinorRate(value, path) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_REASON.INVALID_RATE, `${path}: expected a non-negative integer minor-unit rate`);
  }
  if (value > LIMITS.maxMinorUnits) {
    fail(ERROR_REASON.INVALID_RATE, `${path}: exceeds ${LIMITS.maxMinorUnits} minor units`);
  }
  return value;
}

/**
 * Validate and normalize a versioned tariff schedule. All fields are explicit
 * versioned calibration data; unknown fields, negative rates, non-SDA currency
 * or unknown rounding modes are rejected.
 */
export function createTariffSchedule(input) {
  inspectPlainRecord(input, 'schedule', ERROR_REASON.INVALID_SCHEDULE);
  checkAllowedKeys(input, SCHEDULE_KEY_SET, 'schedule');
  requireFields(input, [
    'pricingVersion',
    'baseFareMinorUnits',
    'distanceRateMinorUnitsPerKm',
    'timeRateMinorUnitsPerMinute',
    'serviceFeeMinorUnits',
  ], 'schedule', ERROR_REASON.INVALID_SCHEDULE);
  const pricingVersion = readBoundedString(
    input.pricingVersion,
    'schedule.pricingVersion',
    LIMITS.maxPricingVersionCodeUnits,
    ERROR_REASON.INVALID_PRICING_VERSION,
  );
  let currency = ECONOMY_CURRENCY;
  if (Object.prototype.hasOwnProperty.call(input, 'currency') && input.currency !== undefined) {
    if (input.currency !== ECONOMY_CURRENCY) {
      fail(
        ERROR_REASON.INVALID_CURRENCY,
        `schedule.currency: only ${ECONOMY_CURRENCY} is supported`,
      );
    }
    currency = input.currency;
  }
  let roundingMode = TARIFF_ROUNDING_MODES.HALF_UP;
  if (Object.prototype.hasOwnProperty.call(input, 'roundingMode') && input.roundingMode !== undefined) {
    if (typeof input.roundingMode !== 'string' || !ROUNDING_MODE_SET.has(input.roundingMode)) {
      fail(ERROR_REASON.INVALID_ROUNDING_MODE, 'schedule.roundingMode: unknown rounding mode');
    }
    roundingMode = input.roundingMode;
  }
  const baseFareMinorUnits = readMinorRate(input.baseFareMinorUnits, 'schedule.baseFareMinorUnits');
  const distanceRateMinorUnitsPerKm = readMinorRate(
    input.distanceRateMinorUnitsPerKm,
    'schedule.distanceRateMinorUnitsPerKm',
  );
  const timeRateMinorUnitsPerMinute = readMinorRate(
    input.timeRateMinorUnitsPerMinute,
    'schedule.timeRateMinorUnitsPerMinute',
  );
  const serviceFeeMinorUnits = readMinorRate(
    input.serviceFeeMinorUnits,
    'schedule.serviceFeeMinorUnits',
  );
  return deepFreeze({
    pricingVersion,
    currency,
    roundingMode,
    baseFareMinorUnits,
    distanceRateMinorUnitsPerKm,
    timeRateMinorUnitsPerMinute,
    serviceFeeMinorUnits,
  });
}

/** Whether two normalized schedules are identical. */
export function tariffSchedulesEqual(left, right) {
  if (!left || !right) return false;
  return left.pricingVersion === right.pricingVersion
    && left.currency === right.currency
    && left.roundingMode === right.roundingMode
    && left.baseFareMinorUnits === right.baseFareMinorUnits
    && left.distanceRateMinorUnitsPerKm === right.distanceRateMinorUnitsPerKm
    && left.timeRateMinorUnitsPerMinute === right.timeRateMinorUnitsPerMinute
    && left.serviceFeeMinorUnits === right.serviceFeeMinorUnits;
}

function readDistanceInput(value, path = 'plannedDistanceM') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(ERROR_REASON.INVALID_DISTANCE, `${path}: expected a finite non-negative number`);
  }
  if (value > LIMITS.maxDistanceM) {
    fail(ERROR_REASON.INVALID_DISTANCE, `${path}: exceeds ${LIMITS.maxDistanceM} m`);
  }
  const normalized = value === 0 ? 0 : value;
  const millimetres = Math.round(normalized * TARIFF_RULES.distanceScaleMillimetresPerMetre);
  if (!Number.isSafeInteger(millimetres) || millimetres < 0) {
    fail(ERROR_REASON.INVALID_DISTANCE, `${path}: cannot be quantized to safe millimetres`);
  }
  return { metres: normalized, millimetres };
}

function readDurationInput(value, path = 'referenceDurationSeconds') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(ERROR_REASON.INVALID_DURATION, `${path}: expected a finite non-negative number`);
  }
  if (value > LIMITS.maxReferenceDurationSeconds) {
    fail(ERROR_REASON.INVALID_DURATION, `${path}: exceeds ${LIMITS.maxReferenceDurationSeconds} s`);
  }
  const normalized = value === 0 ? 0 : value;
  const milliseconds = Math.round(normalized * TARIFF_RULES.durationScaleMillisecondsPerSecond);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    fail(ERROR_REASON.INVALID_DURATION, `${path}: cannot be quantized to safe milliseconds`);
  }
  return { seconds: normalized, milliseconds };
}

function roundRatio(numerator, denominator, mode) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  switch (mode) {
    case TARIFF_ROUNDING_MODES.FLOOR:
      return quotient;
    case TARIFF_ROUNDING_MODES.CEIL:
      return quotient + 1n;
    case TARIFF_ROUNDING_MODES.HALF_UP:
      return remainder * 2n >= denominator ? quotient + 1n : quotient;
    case TARIFF_ROUNDING_MODES.HALF_EVEN: {
      const twice = remainder * 2n;
      if (twice > denominator) return quotient + 1n;
      if (twice < denominator) return quotient;
      return quotient % 2n === 0n ? quotient : quotient + 1n;
    }
    default:
      fail(ERROR_REASON.INVALID_ROUNDING_MODE, `rounding mode ${String(mode)} is not supported`);
  }
}

function bigToMinor(value, path) {
  if (value < 0n || value > BigInt(MAX_SAFE) || value > MAX_MINOR_BIGINT) {
    fail(ERROR_REASON.FARE_OVERFLOW, `${path}: exceeds safe minor-unit bounds`);
  }
  return Number(value);
}

/**
 * Compute the exact quoted fare components for a versioned schedule from
 * planned distance (metres) and reference duration (seconds). Each rate term
 * is rounded to integer minor units with the schedule's closed rounding mode.
 */
export function computeTariffFare(scheduleInput, pricingInput) {
  const schedule = createTariffSchedule(scheduleInput);
  const input = pricingInput === undefined ? {} : pricingInput;
  inspectPlainRecord(input, 'pricing', ERROR_REASON.INVALID_INPUT);
  checkAllowedKeys(input, FARES_INPUT_KEY_SET, 'pricing');
  requireFields(input, FARES_INPUT_KEYS, 'pricing');
  const distance = readDistanceInput(input.plannedDistanceM);
  const duration = readDurationInput(input.referenceDurationSeconds);

  const distanceNumerator = BigInt(schedule.distanceRateMinorUnitsPerKm)
    * BigInt(distance.millimetres);
  // 1 km = 1,000,000 millimetres exactly.
  const distanceCharge = bigToMinor(
    roundRatio(distanceNumerator, 1_000_000n, schedule.roundingMode),
    'distanceChargeMinorUnits',
  );
  const timeNumerator = BigInt(schedule.timeRateMinorUnitsPerMinute)
    * BigInt(duration.milliseconds);
  // 1 minute = 60,000 milliseconds exactly.
  const timeCharge = bigToMinor(
    roundRatio(timeNumerator, 60_000n, schedule.roundingMode),
    'timeChargeMinorUnits',
  );
  const fareTotal = BigInt(schedule.baseFareMinorUnits)
    + BigInt(distanceCharge)
    + BigInt(timeCharge);
  const fareMinorUnits = bigToMinor(fareTotal, 'fareMinorUnits');

  return deepFreeze({
    pricingVersion: schedule.pricingVersion,
    currency: schedule.currency,
    currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
    roundingMode: schedule.roundingMode,
    plannedDistanceM: distance.metres,
    plannedDistanceMm: distance.millimetres,
    referenceDurationSeconds: duration.seconds,
    referenceDurationMs: duration.milliseconds,
    baseFareMinorUnits: schedule.baseFareMinorUnits,
    distanceRateMinorUnitsPerKm: schedule.distanceRateMinorUnitsPerKm,
    timeRateMinorUnitsPerMinute: schedule.timeRateMinorUnitsPerMinute,
    distanceChargeMinorUnits: distanceCharge,
    timeChargeMinorUnits: timeCharge,
    fareMinorUnits,
    serviceFeeMinorUnits: schedule.serviceFeeMinorUnits,
  });
}

/** Stable quote identity derived from `rideId`. */
export function tariffQuoteId(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
  return `ride-quote:${rideId}`;
}

/**
 * Sum the real lane lengths of a planned route. Every lane ID must resolve in
 * the supplied lane graph to a real `TAXI`-accessible lane with positive
 * geometry; missing or invalid routes are rejected instead of guessing.
 */
export function plannedRouteDistanceM(routeInput, graphInput) {
  if (routeInput === null || typeof routeInput !== 'object' || Array.isArray(routeInput)) {
    fail(ERROR_REASON.INVALID_ROUTE, 'route: expected a route object');
  }
  if (graphInput === null || typeof graphInput !== 'object'
    || typeof graphInput.lane !== 'function') {
    fail(ERROR_REASON.INVALID_ROUTE, 'graph: expected a lane graph with lane(id)');
  }
  const path = routeInput.path;
  if (!Array.isArray(path) || path.length === 0) {
    fail(ERROR_REASON.INVALID_ROUTE, 'route.path: expected a non-empty lane ID array');
  }
  if (path.length > LIMITS.maxRouteLanes) {
    fail(ERROR_REASON.ROUTE_TOO_LONG, `route.path: exceeds ${LIMITS.maxRouteLanes} lanes`);
  }
  let total = 0;
  for (let index = 0; index < path.length; index += 1) {
    const laneId = path[index];
    if (typeof laneId !== 'string' || laneId.length === 0 || laneId.trim().length === 0
      || laneId.length > LIMITS.maxIdCodeUnits || CONTROL_CHARS.test(laneId)) {
      fail(ERROR_REASON.INVALID_ROUTE, `route.path[${index}]: invalid lane ID`);
    }
    const lane = graphInput.lane(laneId);
    if (!lane) {
      fail(ERROR_REASON.ROUTE_LANE_MISSING, `route.path[${index}]: unknown lane ${laneId}`);
    }
    if (!Array.isArray(lane.access) || !lane.access.includes('TAXI')) {
      fail(ERROR_REASON.ROUTE_LANE_NOT_TAXI, `route.path[${index}]: lane ${laneId} is not TAXI-accessible`);
    }
    const lengthM = lane.lengthM;
    if (typeof lengthM !== 'number' || !Number.isFinite(lengthM) || lengthM <= 0) {
      fail(ERROR_REASON.ROUTE_GEOMETRY_INVALID, `route.path[${index}]: lane ${laneId} has invalid geometry`);
    }
    total += lengthM;
  }
  if (!Number.isFinite(total) || total <= 0 || total > LIMITS.maxDistanceM) {
    fail(ERROR_REASON.INVALID_ROUTE, 'route.path: total distance is out of bounds');
  }
  return total;
}

/* -------------------------------------------------------------------------- */
/* Quote builder and restore validation                                       */
/* -------------------------------------------------------------------------- */

function buildQuote({ rideId, requestId, taxiId, tick, pricing }) {
  return deepFreeze({
    version: ECONOMY_TARIFF_VERSION,
    schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
    units: ECONOMY_TARIFF_UNITS,
    kind: 'TARIFF_QUOTE',
    quoteId: tariffQuoteId(rideId),
    rideId,
    requestId,
    taxiId,
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    currency: pricing.currency,
    currencyMinorUnitsPerMajor: pricing.currencyMinorUnitsPerMajor,
    pricingVersion: pricing.pricingVersion,
    roundingMode: pricing.roundingMode,
    plannedDistanceM: pricing.plannedDistanceM,
    plannedDistanceMm: pricing.plannedDistanceMm,
    referenceDurationSeconds: pricing.referenceDurationSeconds,
    referenceDurationMs: pricing.referenceDurationMs,
    baseFareMinorUnits: pricing.baseFareMinorUnits,
    distanceRateMinorUnitsPerKm: pricing.distanceRateMinorUnitsPerKm,
    timeRateMinorUnitsPerMinute: pricing.timeRateMinorUnitsPerMinute,
    distanceChargeMinorUnits: pricing.distanceChargeMinorUnits,
    timeChargeMinorUnits: pricing.timeChargeMinorUnits,
    fareMinorUnits: pricing.fareMinorUnits,
    serviceFeeMinorUnits: pricing.serviceFeeMinorUnits,
    tick,
    quotedAtTick: tick,
  });
}

function readQuoteSnapshot(raw, path, schedulesByVersion) {
  inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(raw, QUOTE_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(raw, QUOTE_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
  if (raw.version !== ECONOMY_TARIFF_VERSION
    || raw.schemaVersion !== ECONOMY_TARIFF_SCHEMA_VERSION
    || raw.units !== ECONOMY_TARIFF_UNITS
    || raw.kind !== 'TARIFF_QUOTE') {
    fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported quote version`);
  }
  const rideId = readId(raw.rideId, `${path}.rideId`, LIMITS.maxRideIdCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
  if (raw.quoteId !== tariffQuoteId(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.quoteId: does not match rideId`);
  }
  const requestId = readOptionalId(raw.requestId, `${path}.requestId`, LIMITS.maxRequestIdCodeUnits);
  const taxiId = readOptionalId(raw.taxiId, `${path}.taxiId`, LIMITS.maxIdCodeUnits);
  if (raw.vehicleKind !== TARIFF_VEHICLE_KINDS.TAXI) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.vehicleKind: expected TAXI`);
  }
  if (raw.currency !== ECONOMY_CURRENCY
    || raw.currencyMinorUnitsPerMajor !== ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
  }
  const pricingVersion = readBoundedString(
    raw.pricingVersion,
    `${path}.pricingVersion`,
    LIMITS.maxPricingVersionCodeUnits,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const schedule = schedulesByVersion ? schedulesByVersion.get(pricingVersion) : null;
  if (schedulesByVersion && !schedule) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.pricingVersion: schedule is not present`);
  }
  if (typeof raw.roundingMode !== 'string' || !ROUNDING_MODE_SET.has(raw.roundingMode)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.roundingMode: unknown rounding mode`);
  }
  const distance = readDistanceInput(raw.plannedDistanceM, `${path}.plannedDistanceM`);
  if (raw.plannedDistanceMm !== distance.millimetres) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.plannedDistanceMm: mismatch`);
  }
  const duration = readDurationInput(raw.referenceDurationSeconds, `${path}.referenceDurationSeconds`);
  if (raw.referenceDurationMs !== duration.milliseconds) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.referenceDurationMs: mismatch`);
  }
  const baseFare = readMinorRate(raw.baseFareMinorUnits, `${path}.baseFareMinorUnits`);
  const distanceRate = readMinorRate(
    raw.distanceRateMinorUnitsPerKm,
    `${path}.distanceRateMinorUnitsPerKm`,
  );
  const timeRate = readMinorRate(
    raw.timeRateMinorUnitsPerMinute,
    `${path}.timeRateMinorUnitsPerMinute`,
  );
  const distanceCharge = readMinorRate(
    raw.distanceChargeMinorUnits,
    `${path}.distanceChargeMinorUnits`,
  );
  const timeCharge = readMinorRate(raw.timeChargeMinorUnits, `${path}.timeChargeMinorUnits`);
  const fare = readMinorRate(raw.fareMinorUnits, `${path}.fareMinorUnits`);
  const serviceFee = readMinorRate(raw.serviceFeeMinorUnits, `${path}.serviceFeeMinorUnits`);
  if (fare !== baseFare + distanceCharge + timeCharge) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fareMinorUnits: does not match components`);
  }
  const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
  if (raw.quotedAtTick !== tick) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.quotedAtTick: mismatch`);
  }
  if (schedule) {
    const expected = computeTariffFare(schedule, {
      plannedDistanceM: raw.plannedDistanceM,
      referenceDurationSeconds: raw.referenceDurationSeconds,
    });
    if (raw.roundingMode !== expected.roundingMode
      || baseFare !== expected.baseFareMinorUnits
      || distanceRate !== expected.distanceRateMinorUnitsPerKm
      || timeRate !== expected.timeRateMinorUnitsPerMinute
      || distanceCharge !== expected.distanceChargeMinorUnits
      || timeCharge !== expected.timeChargeMinorUnits
      || fare !== expected.fareMinorUnits
      || serviceFee !== expected.serviceFeeMinorUnits) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: quote values do not match its tariff schedule`);
    }
  }
  return buildQuote({
    rideId,
    requestId,
    taxiId,
    tick,
    pricing: {
      currency: ECONOMY_CURRENCY,
      currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
      pricingVersion,
      roundingMode: raw.roundingMode,
      plannedDistanceM: distance.metres,
      plannedDistanceMm: distance.millimetres,
      referenceDurationSeconds: duration.seconds,
      referenceDurationMs: duration.milliseconds,
      baseFareMinorUnits: baseFare,
      distanceRateMinorUnitsPerKm: distanceRate,
      timeRateMinorUnitsPerMinute: timeRate,
      distanceChargeMinorUnits: distanceCharge,
      timeChargeMinorUnits: timeCharge,
      fareMinorUnits: fare,
      serviceFeeMinorUnits: serviceFee,
    },
  });
}

function snapshotSchedule(raw, path) {
  try {
    return createTariffSchedule(raw);
  } catch (error) {
    if (error instanceof EconomyTariffError) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid schedule (${error.reason})`);
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Tariff program factory                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure deterministic tariff program owning versioned schedules and a
 * bounded frozen-quote registry. Options: `schedules` (non-empty schedule
 * list), `activePricingVersion`, `maxSchedules` (1..256), `maxQuotes`
 * (1..8192) and initial `tick` (default 0).
 */
export function createTariffProgram(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => Object.prototype.hasOwnProperty.call(options, key)
    && options[key] !== undefined;

  const maxSchedules = hasOption('maxSchedules')
    ? readPositiveSafeInteger(options.maxSchedules, 'options.maxSchedules', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_TARIFF_DEFAULTS.maxSchedules;
  if (maxSchedules > LIMITS.hardMaxSchedules) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxSchedules: maximum is ${LIMITS.hardMaxSchedules}`);
  }
  const maxQuotes = hasOption('maxQuotes')
    ? readPositiveSafeInteger(options.maxQuotes, 'options.maxQuotes', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_TARIFF_DEFAULTS.maxQuotes;
  if (maxQuotes > LIMITS.hardMaxQuotes) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxQuotes: maximum is ${LIMITS.hardMaxQuotes}`);
  }
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick', ERROR_REASON.INVALID_TICK)
    : 0;

  let initialSchedules;
  if (hasOption('schedules')) {
    if (!Array.isArray(options.schedules) || options.schedules.length === 0) {
      fail(ERROR_REASON.INVALID_OPTIONS, 'options.schedules: expected a non-empty array');
    }
    if (options.schedules.length > maxSchedules) {
      fail(ERROR_REASON.SCHEDULE_LIMIT, 'options.schedules: exceeds schedule capacity');
    }
    initialSchedules = [];
    const seen = new Map();
    for (let index = 0; index < options.schedules.length; index += 1) {
      const raw = options.schedules[index];
      if (!Object.prototype.hasOwnProperty.call(options.schedules, index)) {
        fail(ERROR_REASON.INVALID_SCHEDULE, `options.schedules[${index}]: sparse array`);
      }
      const schedule = createTariffSchedule(raw);
      if (seen.has(schedule.pricingVersion)) {
        if (tariffSchedulesEqual(seen.get(schedule.pricingVersion), schedule)) continue;
        fail(
          ERROR_REASON.SCHEDULE_VERSION_CONFLICT,
          `options.schedules: conflicting duplicate pricingVersion ${schedule.pricingVersion}`,
        );
      }
      seen.set(schedule.pricingVersion, schedule);
      initialSchedules.push(schedule);
    }
  } else {
    initialSchedules = [createTariffSchedule(DEFAULT_TARIFF_SCHEDULE)];
  }

  const initialScheduleMap = new Map(initialSchedules.map((item) => [item.pricingVersion, item]));
  let initialActive;
  if (hasOption('activePricingVersion')) {
    const version = readBoundedString(
      options.activePricingVersion,
      'options.activePricingVersion',
      LIMITS.maxPricingVersionCodeUnits,
      ERROR_REASON.INVALID_PRICING_VERSION,
    );
    if (!initialScheduleMap.has(version)) {
      fail(ERROR_REASON.UNKNOWN_SCHEDULE, `options.activePricingVersion: unknown schedule ${version}`);
    }
    initialActive = version;
  } else if (initialScheduleMap.has(DEFAULT_TARIFF_SCHEDULE.pricingVersion)) {
    initialActive = DEFAULT_TARIFF_SCHEDULE.pricingVersion;
  } else {
    initialActive = initialSchedules[0].pricingVersion;
  }

  let scheduleMap = new Map(initialScheduleMap);
  let scheduleList = initialSchedules.slice();
  let activePricingVersion = initialActive;
  let quoteMap = new Map();
  let quoteOrder = [];
  let lastTick = initialTick;
  let disposed = false;
  let counters = createCounters();

  function createCounters() {
    return {
      quotesCreated: 0,
      duplicateQuotes: 0,
      civiliansRejected: 0,
      quotesEvicted: 0,
      schedulesRegistered: 0,
    };
  }

  function cloneCounters() {
    const out = {};
    for (const key of COUNTER_KEYS) out[key] = counters[key];
    return out;
  }

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Tariff program disposed');
  }

  function readSchedule(versionInput, path = 'pricingVersion') {
    if (typeof versionInput !== 'string' || versionInput.length === 0
      || versionInput.trim().length === 0 || versionInput.length > LIMITS.maxPricingVersionCodeUnits
      || CONTROL_CHARS.test(versionInput)) {
      fail(ERROR_REASON.INVALID_PRICING_VERSION, `${path}: expected a bounded pricing version`);
    }
    const schedule = scheduleMap.get(versionInput);
    if (!schedule) {
      fail(ERROR_REASON.UNKNOWN_SCHEDULE, `${path}: unknown schedule ${versionInput}`);
    }
    return schedule;
  }

  function registerSchedule(scheduleInput) {
    assertLive();
    const schedule = createTariffSchedule(scheduleInput);
    const existing = scheduleMap.get(schedule.pricingVersion);
    if (existing) {
      if (tariffSchedulesEqual(existing, schedule)) {
        return deepFreeze({
          version: ECONOMY_TARIFF_VERSION,
          schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
          units: ECONOMY_TARIFF_UNITS,
          status: TARIFF_SCHEDULE_STATUSES.EXISTING,
          duplicate: true,
          schedule: existing,
        });
      }
      fail(
        ERROR_REASON.SCHEDULE_VERSION_CONFLICT,
        `registerSchedule: pricingVersion ${schedule.pricingVersion} already exists with different data`,
      );
    }
    if (scheduleList.length >= maxSchedules) {
      fail(ERROR_REASON.SCHEDULE_LIMIT, `registerSchedule: schedule capacity ${maxSchedules} reached`);
    }
    scheduleMap.set(schedule.pricingVersion, schedule);
    scheduleList.push(schedule);
    counters.schedulesRegistered += 1;
    return deepFreeze({
      version: ECONOMY_TARIFF_VERSION,
      schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
      units: ECONOMY_TARIFF_UNITS,
      status: TARIFF_SCHEDULE_STATUSES.REGISTERED,
      duplicate: false,
      schedule,
    });
  }

  function setActivePricingVersion(versionInput) {
    assertLive();
    const schedule = readSchedule(versionInput, 'setActivePricingVersion');
    activePricingVersion = schedule.pricingVersion;
    return deepFreeze({
      version: ECONOMY_TARIFF_VERSION,
      schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
      units: ECONOMY_TARIFF_UNITS,
      activePricingVersion,
      schedule,
    });
  }

  function activeVersion() {
    assertLive();
    return activePricingVersion;
  }

  function schedule(versionInput) {
    assertLive();
    if (versionInput === undefined) {
      return readSchedule(activePricingVersion, 'schedule');
    }
    return readSchedule(versionInput, 'schedule');
  }

  function schedules() {
    assertLive();
    return freezeArray(scheduleList);
  }

  function validateQuoteRequest(input) {
    inspectPlainRecord(input, 'quote request', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, QUOTE_REQUEST_KEY_SET, 'quote request');
    requireFields(input, ['rideId', 'tick'], 'quote request');
    const rideId = readId(input.rideId, 'quote request.rideId', LIMITS.maxRideIdCodeUnits);
    const tick = readNonNegativeSafeInteger(input.tick, 'quote request.tick', ERROR_REASON.INVALID_TICK);
    const vehicleKind = readVehicleKind(input, 'quote request');
    return { rideId, tick, vehicleKind };
  }

  function quote(input) {
    assertLive();
    const { rideId, tick, vehicleKind } = validateQuoteRequest(input);
    if (vehicleKind === TARIFF_VEHICLE_KINDS.CIVILIAN) {
      counters.civiliansRejected += 1;
      return deepFreeze({
        version: ECONOMY_TARIFF_VERSION,
        schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
        units: ECONOMY_TARIFF_UNITS,
        status: TARIFF_QUOTE_STATUSES.REJECTED,
        reason: TARIFF_QUOTE_REASONS.CIVILIAN_REJECTED,
        duplicate: false,
        rideId,
        tick,
        quote: null,
      });
    }
    const existing = quoteMap.get(rideId);
    if (existing) {
      counters.duplicateQuotes += 1;
      return deepFreeze({
        version: ECONOMY_TARIFF_VERSION,
        schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
        units: ECONOMY_TARIFF_UNITS,
        status: TARIFF_QUOTE_STATUSES.DUPLICATE,
        reason: TARIFF_QUOTE_REASONS.RIDE_ALREADY_QUOTED,
        duplicate: true,
        rideId,
        tick,
        quote: existing,
      });
    }
    requireFields(input, ['plannedDistanceM', 'referenceDurationSeconds'], 'quote request');
    const requestId = readOptionalId(
      input.requestId,
      'quote request.requestId',
      LIMITS.maxRequestIdCodeUnits,
    );
    const taxiId = readOptionalId(input.taxiId, 'quote request.taxiId', LIMITS.maxIdCodeUnits);
    let requestedVersion = null;
    if (Object.prototype.hasOwnProperty.call(input, 'pricingVersion') && input.pricingVersion !== undefined) {
      requestedVersion = readBoundedString(
        input.pricingVersion,
        'quote request.pricingVersion',
        LIMITS.maxPricingVersionCodeUnits,
        ERROR_REASON.INVALID_PRICING_VERSION,
      );
    }
    const scheduleToUse = readSchedule(
      requestedVersion === null ? activePricingVersion : requestedVersion,
      'quote request.pricingVersion',
    );
    const pricing = computeTariffFare(scheduleToUse, {
      plannedDistanceM: input.plannedDistanceM,
      referenceDurationSeconds: input.referenceDurationSeconds,
    });
    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'quote request.tick: precedes last quoted tick');
    }
    const frozenQuote = buildQuote({
      rideId,
      requestId,
      taxiId,
      tick,
      pricing,
    });
    if (quoteOrder.length >= maxQuotes) {
      const evictedRideId = quoteOrder[0];
      quoteOrder.shift();
      quoteMap.delete(evictedRideId);
      counters.quotesEvicted += 1;
    }
    quoteMap.set(rideId, frozenQuote);
    quoteOrder.push(rideId);
    lastTick = tick;
    counters.quotesCreated += 1;
    return deepFreeze({
      version: ECONOMY_TARIFF_VERSION,
      schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
      units: ECONOMY_TARIFF_UNITS,
      status: TARIFF_QUOTE_STATUSES.QUOTED,
      reason: null,
      duplicate: false,
      rideId,
      tick,
      quote: frozenQuote,
    });
  }

  function hasQuote(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
    return quoteMap.has(rideId);
  }

  function quoteFor(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId', LIMITS.maxRideIdCodeUnits);
    return quoteMap.get(rideId) ?? null;
  }

  function quotes() {
    assertLive();
    const out = [];
    for (const rideId of quoteOrder) {
      const item = quoteMap.get(rideId);
      if (item) out.push(item);
    }
    return freezeArray(out);
  }

  function tick() {
    assertLive();
    return lastTick;
  }

  function stats() {
    const base = {
      version: ECONOMY_TARIFF_VERSION,
      schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
      units: ECONOMY_TARIFF_UNITS,
      tickHz: ECONOMY_TARIFF_TICK_HZ,
      currency: ECONOMY_CURRENCY,
      activePricingVersion: disposed ? null : activePricingVersion,
      disposed,
      schedules: disposed ? 0 : scheduleList.length,
      maxSchedules,
      quotes: disposed ? 0 : quoteMap.size,
      maxQuotes,
      tick: disposed ? 0 : lastTick,
      counters: Object.freeze(disposed ? createCounters() : cloneCounters()),
    };
    return deepFreeze(base);
  }

  function snapshot() {
    assertLive();
    return deepFreeze({
      version: ECONOMY_TARIFF_VERSION,
      schemaVersion: ECONOMY_TARIFF_SCHEMA_VERSION,
      units: ECONOMY_TARIFF_UNITS,
      activePricingVersion,
      schedules: freezeArray(scheduleList),
      quotes: quotes(),
      lastTick,
      counters: deepFreeze(cloneCounters()),
    });
  }

  function isFreshState() {
    if (quoteMap.size !== 0 || quoteOrder.length !== 0) return false;
    if (activePricingVersion !== initialActive) return false;
    if (scheduleList.length !== initialSchedules.length) return false;
    for (let index = 0; index < initialSchedules.length; index += 1) {
      const current = scheduleList[index];
      const initial = initialSchedules[index];
      if (!current || !initial || current.pricingVersion !== initial.pricingVersion
        || !tariffSchedulesEqual(current, initial)) {
        return false;
      }
    }
    if (lastTick !== initialTick) return false;
    for (const key of COUNTER_KEYS) {
      if (counters[key] !== 0) return false;
    }
    return true;
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: tariff program is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapshotInput.version !== ECONOMY_TARIFF_VERSION
      || snapshotInput.schemaVersion !== ECONOMY_TARIFF_SCHEMA_VERSION
      || snapshotInput.units !== ECONOMY_TARIFF_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version or units');
    }
    if (!Array.isArray(snapshotInput.schedules) || snapshotInput.schedules.length === 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.schedules: expected a non-empty array');
    }
    if (snapshotInput.schedules.length > maxSchedules) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.schedules: exceeds capacity ${maxSchedules}`);
    }
    const nextScheduleMap = new Map();
    const nextSchedules = [];
    for (let index = 0; index < snapshotInput.schedules.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.schedules, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.schedules[${index}]: sparse array`);
      }
      const scheduleItem = snapshotSchedule(snapshotInput.schedules[index], `snapshot.schedules[${index}]`);
      if (nextScheduleMap.has(scheduleItem.pricingVersion)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.schedules[${index}]: duplicate pricingVersion`);
      }
      nextScheduleMap.set(scheduleItem.pricingVersion, scheduleItem);
      nextSchedules.push(scheduleItem);
    }
    const nextActive = readBoundedString(
      snapshotInput.activePricingVersion,
      'snapshot.activePricingVersion',
      LIMITS.maxPricingVersionCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!nextScheduleMap.has(nextActive)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.activePricingVersion: unknown schedule');
    }
    const nextLastTick = readNonNegativeSafeInteger(
      snapshotInput.lastTick,
      'snapshot.lastTick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!Array.isArray(snapshotInput.quotes)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.quotes: expected an array');
    }
    if (snapshotInput.quotes.length > maxQuotes) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.quotes: exceeds capacity ${maxQuotes}`);
    }
    const nextQuoteMap = new Map();
    const nextQuoteOrder = [];
    for (let index = 0; index < snapshotInput.quotes.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.quotes, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.quotes[${index}]: sparse array`);
      }
      let restoredQuote;
      try {
        restoredQuote = readQuoteSnapshot(
          snapshotInput.quotes[index],
          `snapshot.quotes[${index}]`,
          nextScheduleMap,
        );
      } catch (error) {
        if (error instanceof EconomyTariffError
          && (error.reason === ERROR_REASON.SNAPSHOT_INVALID
            || error.reason === ERROR_REASON.SNAPSHOT_VERSION)) {
          throw error;
        }
        if (error instanceof EconomyTariffError) {
          fail(
            ERROR_REASON.SNAPSHOT_INVALID,
            `snapshot.quotes[${index}]: ${error.message}`,
          );
        }
        throw error;
      }
      if (nextQuoteMap.has(restoredQuote.rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.quotes[${index}]: duplicate rideId`);
      }
      if (restoredQuote.tick > nextLastTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.quotes[${index}]: tick after lastTick`);
      }
      nextQuoteMap.set(restoredQuote.rideId, restoredQuote);
      nextQuoteOrder.push(restoredQuote.rideId);
    }
    inspectPlainRecord(snapshotInput.counters, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput.counters, COUNTER_KEY_SET, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput.counters, COUNTER_KEYS, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    const nextCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(
        snapshotInput.counters[key],
        `snapshot.counters.${key}`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    if (nextCounters.quotesCreated < nextQuoteMap.size) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.counters.quotesCreated: below retained quotes');
    }

    scheduleMap = nextScheduleMap;
    scheduleList = nextSchedules;
    activePricingVersion = nextActive;
    quoteMap = nextQuoteMap;
    quoteOrder = nextQuoteOrder;
    lastTick = nextLastTick;
    counters = nextCounters;
    return deepFreeze({
      restored: true,
      tick: lastTick,
      activePricingVersion,
      schedules: scheduleList.length,
      quotes: quoteMap.size,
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
    const clearedQuotes = quoteMap.size;
    const clearedSchedules = scheduleList.length;
    scheduleMap = new Map(initialScheduleMap);
    scheduleList = initialSchedules.slice();
    activePricingVersion = initialActive;
    quoteMap = new Map();
    quoteOrder = [];
    lastTick = startTick;
    if (!preserveStats) counters = createCounters();
    return deepFreeze({
      fullReset: true,
      tick: startTick,
      clearedQuotes,
      clearedSchedules,
      preserveStats,
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  const api = {
    quote,
    quoteFor,
    hasQuote,
    quotes,
    registerSchedule,
    setActivePricingVersion,
    activePricingVersion: activeVersion,
    schedule,
    schedules,
    tick,
    stats,
    snapshot,
    restore,
    reset,
    dispose,
  };
  Object.defineProperty(api, 'disposed', {
    get() { return disposed; },
    enumerable: true,
  });
  return Object.freeze(api);
}
