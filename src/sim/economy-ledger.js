/**
 * Deterministic commercial settlement ledger for taxi rides (PBI 323).
 *
 * Invariants: pure CPU ES module; no renderer, DOM, wall clock, timers, network
 * or unseeded randomness dependency. The ledger consumes frozen tariff quotes
 * (owned by `economy-tariff.js`) and terminal ride facts (`COMPLETED`,
 * `FAILED`, `CANCELLED` with closed FSM reasons) and records each ride exactly
 * once under the idempotency key `ride-settled:<rideId>`.
 *
 * Settlement rules (ECONOMY.md section 4.3):
 * - `COMPLETED` collects the full frozen quoted fare exactly once.
 * - `FAILED` collects zero net revenue: the full quoted fare is reversed by an
 *   explicit signed `REFUND` adjustment referencing the original settlement
 *   and `rideId`.
 * - `CANCELLED` without a passenger collects zero net revenue with the same
 *   explicit full refund referencing the original settlement and `rideId`.
 * - `CANCELLED` with a passenger collects only the versioned service fee of
 *   the frozen quote.
 * - Civilians (`vehicleKind: 'CIVILIAN'`) are rejected before any quote or
 *   settlement record (`CIVILIAN_REJECTED`).
 * - Terminal `SCENARIO_RESET` closures are skipped and never settled.
 * - Duplicate deliveries return `DUPLICATE` and change no balance or history.
 * - Accepted tariff, amounts, refunds, adjustments, ticks and causes remain
 *   immutable and are never rewritten by later tariff versions or adjustments.
 *
 * Accounting: each settlement records the accepted tariff fields, the gross
 * amount received (`amountReceivedMinorUnits`), any immediate automatic full
 * refund (`refundMinorUnits`) and canonical net `revenueMinorUnits =
 * amountReceivedMinorUnits - refundMinorUnits`. Every refund or manual
 * correction is a separate signed adjustment entry referencing the original
 * `settlementId` and `rideId`; totals keep gross revenue, automatic refunds,
 * signed manual adjustments and net `revenueMinorUnits` incrementally with
 * `historyScans: 0`. A duplicate delivery is recognized before freshness
 * checks and never advances the tick or balances; a skipped `SCENARIO_RESET`
 * advances the monotonic terminal tick without writing history.
 *
 * Monetary values are integer minor units in fictional currency `SDA`. The
 * ledger keeps bounded FIFO registries (settlements, adjustments, idempotency
 * keys), incremental totals (never scanning history), frozen read models and
 * verified snapshot/restore for reload-safe persistence. A low-level full
 * `reset` is provided for clean fixtures; production epoch boundaries remain a
 * separate composition concern.
 *
 * Contract: `createSettlementLedger({ tariff, maxSettlements?, maxAdjustments?,
 * maxIdempotencyKeys?, tick? })` returns `settle`, `applyAdjustment`,
 * `getSettlement`, `settlement`, `settlements`, `adjustments`,
 * `adjustmentsFor`, `settlementReadModel`, `totals`, `stats`, `tick`,
 * `snapshot`, `restore`, `reset`, `dispose`. Pure identity helpers:
 * `settlementIdFor`, `settlementKeyFor`, `refundAdjustmentIdFor`.
 *
 * Exports: `createSettlementLedger`, `settlementIdFor`, `settlementKeyFor`,
 * `refundAdjustmentIdFor`, `ECONOMY_LEDGER_VERSION`,
 * `ECONOMY_LEDGER_SCHEMA_VERSION`, `ECONOMY_LEDGER_UNITS`,
 * `ECONOMY_LEDGER_TICK_HZ`, `SETTLEMENT_RESULT_STATUSES`,
 * `SETTLEMENT_REASONS`, `SETTLEMENT_CAUSES`, `ADJUSTMENT_KINDS`,
 * `ADJUSTMENT_CAUSES`, `TERMINAL_SETTLEMENT_STATES`, `ECONOMY_LEDGER_LIMITS`,
 * `ECONOMY_LEDGER_DEFAULTS`, `ECONOMY_LEDGER_ERROR_REASONS`,
 * `SettlementLedgerError`.
 */
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
  RIDE_STATES,
} from './ride-fsm.js';
import {
  ECONOMY_CURRENCY,
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
  ECONOMY_TARIFF_TICK_HZ,
} from './economy-tariff.js';

export const ECONOMY_LEDGER_VERSION = '323-economy-ledger-v1';
export const ECONOMY_LEDGER_SCHEMA_VERSION = 1;
export const ECONOMY_LEDGER_UNITS = 'SI';
export const ECONOMY_LEDGER_TICK_HZ = ECONOMY_TARIFF_TICK_HZ;

/** Closed settlement ledger result statuses. */
export const SETTLEMENT_RESULT_STATUSES = Object.freeze({
  SETTLED: 'SETTLED',
  ADJUSTED: 'ADJUSTED',
  DUPLICATE: 'DUPLICATE',
  REJECTED: 'REJECTED',
  SKIPPED: 'SKIPPED',
});

/** Closed result reasons for refusals, skips and duplicate deliveries. */
export const SETTLEMENT_REASONS = Object.freeze({
  DUPLICATE: 'DUPLICATE',
  CIVILIAN_REJECTED: 'CIVILIAN_REJECTED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  QUOTE_MISSING: 'QUOTE_MISSING',
  SETTLEMENT_NOT_FOUND: 'SETTLEMENT_NOT_FOUND',
  ADJUSTMENT_EXCEEDS_COLLECTED: 'ADJUSTMENT_EXCEEDS_COLLECTED',
});

/** Closed settlement causes derived from terminal state and passenger fact. */
export const SETTLEMENT_CAUSES = Object.freeze({
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED_WITHOUT_PASSENGER: 'CANCELLED_WITHOUT_PASSENGER',
  CANCELLED_WITH_PASSENGER: 'CANCELLED_WITH_PASSENGER',
});
const CAUSE_SET = new Set(Object.values(SETTLEMENT_CAUSES));

/** Closed terminal states that may settle. */
export const TERMINAL_SETTLEMENT_STATES = Object.freeze({
  COMPLETED: RIDE_STATES.COMPLETED,
  FAILED: RIDE_STATES.FAILED,
  CANCELLED: RIDE_STATES.CANCELLED,
});
const TERMINAL_STATE_SET = new Set(Object.values(TERMINAL_SETTLEMENT_STATES));
const FAILURE_REASON_SET = new Set(Object.values(RIDE_FAILURE_REASONS));
const CANCELLATION_REASON_SET = new Set(Object.values(RIDE_CANCELLATION_REASONS));

/** Signed adjustment kinds; automatic reversals are explicit `REFUND` entries. */
export const ADJUSTMENT_KINDS = Object.freeze({
  REFUND: 'REFUND',
  ADJUSTMENT: 'ADJUSTMENT',
});
const ADJUSTMENT_KIND_SET = new Set(Object.values(ADJUSTMENT_KINDS));

/** Closed adjustment causes. */
export const ADJUSTMENT_CAUSES = Object.freeze({
  RIDE_FAILED_REFUND: 'RIDE_FAILED_REFUND',
  CANCELLED_WITHOUT_PASSENGER_REFUND: 'CANCELLED_WITHOUT_PASSENGER_REFUND',
  EXPLICIT_REFUND: 'EXPLICIT_REFUND',
  GOODWILL_CREDIT: 'GOODWILL_CREDIT',
  PRICING_CORRECTION: 'PRICING_CORRECTION',
  SERVICE_RECOVERY: 'SERVICE_RECOVERY',
});
const ADJUSTMENT_CAUSE_SET = new Set(Object.values(ADJUSTMENT_CAUSES));
const REFUND_CAUSE_SET = new Set([
  ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND,
  ADJUSTMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER_REFUND,
]);

export const ECONOMY_LEDGER_LIMITS = Object.freeze({
  defaultMaxSettlements: 4096,
  hardMaxSettlements: 4096,
  defaultMaxAdjustments: 4096,
  hardMaxAdjustments: 4096,
  defaultMaxIdempotencyKeys: 8192,
  hardMaxIdempotencyKeys: 8192,
  maxIdCodeUnits: 512,
  maxRideIdCodeUnits: 512,
  maxRequestIdCodeUnits: 256,
  maxAdjustmentIdCodeUnits: 512,
  maxMinorUnits: 1_000_000_000_000_000,
});

export const ECONOMY_LEDGER_DEFAULTS = Object.freeze({
  maxSettlements: ECONOMY_LEDGER_LIMITS.defaultMaxSettlements,
  maxAdjustments: ECONOMY_LEDGER_LIMITS.defaultMaxAdjustments,
  maxIdempotencyKeys: ECONOMY_LEDGER_LIMITS.defaultMaxIdempotencyKeys,
  tick: 0,
});

/** Closed error reasons; thrown errors carry one of these codes. */
export const ECONOMY_LEDGER_ERROR_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_TARIFF_PORT: 'INVALID_TARIFF_PORT',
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
  INVALID_TERMINAL_STATE: 'INVALID_TERMINAL_STATE',
  INVALID_TERMINAL_REASON: 'INVALID_TERMINAL_REASON',
  INVALID_PASSENGER_FLAG: 'INVALID_PASSENGER_FLAG',
  INVALID_VEHICLE_KIND: 'INVALID_VEHICLE_KIND',
  INVALID_QUOTE: 'INVALID_QUOTE',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  INVALID_ADJUSTMENT_CAUSE: 'INVALID_ADJUSTMENT_CAUSE',
  ADJUSTMENT_ID_CONFLICT: 'ADJUSTMENT_ID_CONFLICT',
  AMOUNT_OVERFLOW: 'AMOUNT_OVERFLOW',
  INVALID_LIMIT: 'INVALID_LIMIT',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  DISPOSED: 'DISPOSED',
});

export class SettlementLedgerError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'SettlementLedgerError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = ECONOMY_LEDGER_ERROR_REASONS;
const LIMITS = ECONOMY_LEDGER_LIMITS;
const MAX_MINOR = LIMITS.maxMinorUnits;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const VEHICLE_KINDS = new Set(['TAXI', 'CIVILIAN']);

const SETTLEMENT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'sequence',
  'settlementId',
  'idempotencyKey',
  'quoteId',
  'rideId',
  'requestId',
  'taxiId',
  'terminalState',
  'terminalReason',
  'cause',
  'passengerAboard',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'pricingVersion',
  'acceptedTariff',
  'fareMinorUnits',
  'serviceFeeMinorUnits',
  'amountReceivedMinorUnits',
  'refundMinorUnits',
  'revenueMinorUnits',
]);
const SETTLEMENT_KEY_SET = new Set(SETTLEMENT_KEYS);

const ACCEPTED_TARIFF_KEYS = Object.freeze([
  'pricingVersion',
  'roundingMode',
  'plannedDistanceM',
  'referenceDurationSeconds',
  'baseFareMinorUnits',
  'distanceRateMinorUnitsPerKm',
  'timeRateMinorUnitsPerMinute',
  'distanceChargeMinorUnits',
  'timeChargeMinorUnits',
  'fareMinorUnits',
  'serviceFeeMinorUnits',
]);
const ACCEPTED_TARIFF_KEY_SET = new Set(ACCEPTED_TARIFF_KEYS);

const ADJUSTMENT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'sequence',
  'adjustmentId',
  'adjustmentKind',
  'settlementId',
  'rideId',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'pricingVersion',
  'amountMinorUnits',
  'cause',
  'automatic',
]);
const ADJUSTMENT_KEY_SET = new Set(ADJUSTMENT_KEYS);

const TOTALS_KEYS = Object.freeze([
  'settledRides',
  'completedRides',
  'failedRides',
  'cancelledRides',
  'cancelledWithPassengerRides',
  'cancelledWithoutPassengerRides',
  'grossRevenueMinorUnits',
  'refundMinorUnits',
  'adjustmentMinorUnits',
  'revenueMinorUnits',
]);
const TOTALS_KEY_SET = new Set(TOTALS_KEYS);

const COUNTER_KEYS = Object.freeze([
  'duplicates',
  'civiliansRejected',
  'skippedScenarioReset',
  'rejectedMissingQuote',
  'rejectedSettlementNotFound',
  'rejectedAdjustmentExceeds',
  'adjustmentsApplied',
  'adjustmentsDuplicated',
  'settlementsEvicted',
  'adjustmentsEvicted',
  'idempotencyKeysEvicted',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);

const OPTION_KEYS = Object.freeze([
  'tariff',
  'maxSettlements',
  'maxAdjustments',
  'maxIdempotencyKeys',
  'tick',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const TERMINAL_INPUT_KEYS = Object.freeze([
  'rideId',
  'requestId',
  'taxiId',
  'state',
  'reason',
  'tick',
  'passengerAboard',
  'vehicleKind',
  'driverKind',
]);
const TERMINAL_INPUT_KEY_SET = new Set(TERMINAL_INPUT_KEYS);

const ADJUSTMENT_INPUT_KEYS = Object.freeze([
  'adjustmentId',
  'rideId',
  'amountMinorUnits',
  'cause',
  'tick',
]);
const ADJUSTMENT_INPUT_KEY_SET = new Set(ADJUSTMENT_INPUT_KEYS);

const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'tick',
  'sequence',
  'settlements',
  'adjustments',
  'idempotencyKeys',
  'netRevenue',
  'totals',
  'counters',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);

const NET_REVENUE_KEYS = Object.freeze(['rideId', 'netRevenueMinorUnits']);
const NET_REVENUE_KEY_SET = new Set(NET_REVENUE_KEYS);

const RESET_OPTION_KEYS = Object.freeze(['tick', 'preserveStats']);
const RESET_OPTION_KEY_SET = new Set(RESET_OPTION_KEYS);

const EMPTY = Object.freeze([]);

/* -------------------------------------------------------------------------- */
/* Generic validation helpers                                                 */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  throw new SettlementLedgerError(message, reason, details);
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

function readId(value, path, maxLength = LIMITS.maxRideIdCodeUnits) {
  return readBoundedString(value, path, maxLength, ERROR_REASON.INVALID_ID);
}

function readOptionalId(value, path, maxLength) {
  if (value === undefined || value === null) return null;
  return readBoundedString(value, path, maxLength, ERROR_REASON.INVALID_ID);
}

function readBoolean(value, path, reason) {
  if (typeof value !== 'boolean') {
    fail(reason, `${path}: expected a boolean`);
  }
  return value;
}

function readMinorNonNegative(value, path, reason = ERROR_REASON.INVALID_AMOUNT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative integer minor-unit amount`);
  }
  if (value > MAX_MINOR) {
    fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  }
  return value;
}

function readSignedMinor(value, path, reason = ERROR_REASON.INVALID_AMOUNT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) {
    fail(reason, `${path}: expected a non-zero integer minor-unit amount`);
  }
  if (Math.abs(value) > MAX_MINOR) {
    fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  }
  return value;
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

function snapshotValidation(run, path) {
  try {
    return run();
  } catch (error) {
    if (error instanceof SettlementLedgerError) {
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
/* Stable identities                                                          */
/* -------------------------------------------------------------------------- */

/** Stable settlement/transaction identity for a ride. */
export function settlementIdFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `ride-settlement:${rideId}`;
}

/** Stable bounded idempotency key for terminal settlement of a ride. */
export function settlementKeyFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `ride-settled:${rideId}`;
}

/** Stable identity of the explicit automatic full refund for a ride. */
export function refundAdjustmentIdFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `ride-refund:${rideId}`;
}

/* -------------------------------------------------------------------------- */
/* State factories and read-model builders                                    */
/* -------------------------------------------------------------------------- */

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
    settledRides: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    cancelledWithPassengerRides: 0,
    cancelledWithoutPassengerRides: 0,
    grossRevenueMinorUnits: 0,
    refundMinorUnits: 0,
    adjustmentMinorUnits: 0,
    revenueMinorUnits: 0,
  };
}

function cloneTotals(source) {
  const out = {};
  for (const key of TOTALS_KEYS) out[key] = source[key];
  return out;
}

function totalsReadModel(source) {
  return deepFreeze({
    version: ECONOMY_LEDGER_VERSION,
    schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
    units: ECONOMY_LEDGER_UNITS,
    historyScans: 0,
    currency: ECONOMY_CURRENCY,
    currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
    terminalRides: source.completedRides + source.failedRides + source.cancelledRides,
    settledRides: source.settledRides,
    completedRides: source.completedRides,
    failedRides: source.failedRides,
    cancelledRides: source.cancelledRides,
    cancelledWithPassengerRides: source.cancelledWithPassengerRides,
    cancelledWithoutPassengerRides: source.cancelledWithoutPassengerRides,
    grossRevenueMinorUnits: source.grossRevenueMinorUnits,
    refundMinorUnits: source.refundMinorUnits,
    adjustmentMinorUnits: source.adjustmentMinorUnits,
    revenueMinorUnits: source.revenueMinorUnits,
  });
}

function validateQuoteForSettlement(quote, rideId) {
  if (quote === null || typeof quote !== 'object' || Array.isArray(quote)) {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: expected a frozen quote object');
  }
  if (quote.rideId !== rideId) {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: quote belongs to another ride');
  }
  if (quote.vehicleKind !== 'TAXI') {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: only TAXI quotes may settle');
  }
  if (quote.currency !== ECONOMY_CURRENCY
    || quote.currencyMinorUnitsPerMajor !== ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR) {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: unexpected currency');
  }
  if (typeof quote.pricingVersion !== 'string' || quote.pricingVersion.length === 0) {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: missing pricingVersion');
  }
  const fareMinorUnits = readMinorNonNegative(
    quote.fareMinorUnits,
    'quote.fareMinorUnits',
    ERROR_REASON.INVALID_QUOTE,
  );
  const serviceFeeMinorUnits = readMinorNonNegative(
    quote.serviceFeeMinorUnits,
    'quote.serviceFeeMinorUnits',
    ERROR_REASON.INVALID_QUOTE,
  );
  if (typeof quote.roundingMode !== 'string' || quote.roundingMode.length === 0) {
    fail(ERROR_REASON.INVALID_QUOTE, 'tariff.quoteFor: missing roundingMode');
  }
  const acceptedTariff = deepFreeze({
    pricingVersion: quote.pricingVersion,
    roundingMode: quote.roundingMode,
    plannedDistanceM: quote.plannedDistanceM,
    referenceDurationSeconds: quote.referenceDurationSeconds,
    baseFareMinorUnits: quote.baseFareMinorUnits,
    distanceRateMinorUnitsPerKm: quote.distanceRateMinorUnitsPerKm,
    timeRateMinorUnitsPerMinute: quote.timeRateMinorUnitsPerMinute,
    distanceChargeMinorUnits: quote.distanceChargeMinorUnits,
    timeChargeMinorUnits: quote.timeChargeMinorUnits,
    fareMinorUnits,
    serviceFeeMinorUnits,
  });
  for (const key of ACCEPTED_TARIFF_KEYS) {
    if (key === 'pricingVersion' || key === 'roundingMode') continue;
    if (typeof acceptedTariff[key] !== 'number' || !Number.isFinite(acceptedTariff[key])
      || acceptedTariff[key] < 0) {
      fail(ERROR_REASON.INVALID_QUOTE, `quote.${key}: invalid tariff value`);
    }
  }
  if (acceptedTariff.baseFareMinorUnits + acceptedTariff.distanceChargeMinorUnits
      + acceptedTariff.timeChargeMinorUnits !== fareMinorUnits) {
    fail(ERROR_REASON.INVALID_QUOTE, 'quote.fareMinorUnits: does not match tariff components');
  }
  return {
    quoteId: typeof quote.quoteId === 'string' && quote.quoteId.length > 0
      ? quote.quoteId
      : `ride-quote:${rideId}`,
    requestId: quote.requestId ?? null,
    taxiId: quote.taxiId ?? null,
    pricingVersion: quote.pricingVersion,
    fareMinorUnits,
    serviceFeeMinorUnits,
    acceptedTariff,
  };
}

function validateAcceptedTariff(raw, path) {
  inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(raw, ACCEPTED_TARIFF_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(raw, ACCEPTED_TARIFF_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
  const pricingVersion = readBoundedString(
    raw.pricingVersion,
    `${path}.pricingVersion`,
    LIMITS.maxIdCodeUnits,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const roundingMode = readBoundedString(
    raw.roundingMode,
    `${path}.roundingMode`,
    32,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const numeric = {};
  for (const key of ACCEPTED_TARIFF_KEYS) {
    if (key === 'pricingVersion' || key === 'roundingMode') continue;
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.${key}: invalid number`);
    }
    numeric[key] = raw[key];
  }
  return deepFreeze({
    pricingVersion,
    roundingMode,
    plannedDistanceM: numeric.plannedDistanceM,
    referenceDurationSeconds: numeric.referenceDurationSeconds,
    baseFareMinorUnits: numeric.baseFareMinorUnits,
    distanceRateMinorUnitsPerKm: numeric.distanceRateMinorUnitsPerKm,
    timeRateMinorUnitsPerMinute: numeric.timeRateMinorUnitsPerMinute,
    distanceChargeMinorUnits: numeric.distanceChargeMinorUnits,
    timeChargeMinorUnits: numeric.timeChargeMinorUnits,
    fareMinorUnits: numeric.fareMinorUnits,
    serviceFeeMinorUnits: numeric.serviceFeeMinorUnits,
  });
}

function validateSettlementSnapshot(raw, path, maxTick, maxSequence) {
  inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(raw, SETTLEMENT_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(raw, SETTLEMENT_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
  if (raw.version !== ECONOMY_LEDGER_VERSION
    || raw.schemaVersion !== ECONOMY_LEDGER_SCHEMA_VERSION
    || raw.units !== ECONOMY_LEDGER_UNITS
    || raw.kind !== 'SETTLEMENT') {
    fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported settlement version`);
  }
  const rideId = readId(raw.rideId, `${path}.rideId`);
  if (raw.settlementId !== settlementIdFor(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.settlementId: mismatch`);
  }
  if (raw.idempotencyKey !== settlementKeyFor(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.idempotencyKey: mismatch`);
  }
  if (raw.quoteId !== `ride-quote:${rideId}`) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.quoteId: mismatch`);
  }
  const requestId = readOptionalId(raw.requestId, `${path}.requestId`, LIMITS.maxRequestIdCodeUnits);
  const taxiId = readOptionalId(raw.taxiId, `${path}.taxiId`, LIMITS.maxIdCodeUnits);
  const state = raw.terminalState;
  if (typeof state !== 'string' || !TERMINAL_STATE_SET.has(state)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.terminalState: unknown terminal state`);
  }
  let reason = raw.terminalReason;
  if (state === RIDE_STATES.COMPLETED) {
    if (reason !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.terminalReason: COMPLETED must not have a reason`);
    }
  } else if (state === RIDE_STATES.FAILED) {
    if (typeof reason !== 'string' || !FAILURE_REASON_SET.has(reason)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.terminalReason: invalid failure reason`);
    }
  } else if (typeof reason !== 'string' || !CANCELLATION_REASON_SET.has(reason)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.terminalReason: invalid cancellation reason`);
  }
  const cause = raw.cause;
  if (typeof cause !== 'string' || !CAUSE_SET.has(cause)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: unknown settlement cause`);
  }
  const passengerAboard = readBoolean(raw.passengerAboard, `${path}.passengerAboard`, ERROR_REASON.SNAPSHOT_INVALID);
  if ((cause === SETTLEMENT_CAUSES.CANCELLED_WITH_PASSENGER && !passengerAboard)
    || (cause === SETTLEMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER && passengerAboard)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.passengerAboard: inconsistent with cause`);
  }
  const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
  if (tick > maxTick) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
  }
  const sequence = readPositiveSafeInteger(raw.sequence, `${path}.sequence`, ERROR_REASON.SNAPSHOT_INVALID);
  if (sequence >= maxSequence) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.sequence: not below snapshot sequence`);
  }
  if (raw.currency !== ECONOMY_CURRENCY
    || raw.currencyMinorUnitsPerMajor !== ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
  }
  const pricingVersion = readBoundedString(
    raw.pricingVersion,
    `${path}.pricingVersion`,
    LIMITS.maxIdCodeUnits,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const acceptedTariff = validateAcceptedTariff(raw.acceptedTariff, `${path}.acceptedTariff`);
  if (acceptedTariff.pricingVersion !== pricingVersion) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.pricingVersion: mismatch with accepted tariff`);
  }
  const fare = readMinorNonNegative(raw.fareMinorUnits, `${path}.fareMinorUnits`, ERROR_REASON.SNAPSHOT_INVALID);
  const serviceFee = readMinorNonNegative(
    raw.serviceFeeMinorUnits,
    `${path}.serviceFeeMinorUnits`,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  if (fare !== acceptedTariff.fareMinorUnits || serviceFee !== acceptedTariff.serviceFeeMinorUnits) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: fare/service fee mismatch with accepted tariff`);
  }
  const amountReceived = readMinorNonNegative(
    raw.amountReceivedMinorUnits,
    `${path}.amountReceivedMinorUnits`,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const refund = readMinorNonNegative(
    raw.refundMinorUnits,
    `${path}.refundMinorUnits`,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const revenue = readMinorNonNegative(
    raw.revenueMinorUnits,
    `${path}.revenueMinorUnits`,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  if (revenue !== amountReceived - refund) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.revenueMinorUnits: mismatch`);
  }
  if (state === RIDE_STATES.COMPLETED) {
    if (cause !== SETTLEMENT_CAUSES.COMPLETED || amountReceived !== fare || refund !== 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: inconsistent COMPLETED settlement`);
    }
  } else if (state === RIDE_STATES.FAILED) {
    if (cause !== SETTLEMENT_CAUSES.FAILED || amountReceived !== fare || refund !== fare) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: inconsistent FAILED settlement`);
    }
  } else if (cause === SETTLEMENT_CAUSES.CANCELLED_WITH_PASSENGER) {
    if (amountReceived !== serviceFee || refund !== 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: inconsistent passenger cancellation settlement`);
    }
  } else if (cause === SETTLEMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER) {
    if (amountReceived !== fare || refund !== fare) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: inconsistent passenger-less cancellation settlement`);
    }
  } else {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: inconsistent with terminal state`);
  }
  return deepFreeze({
    version: ECONOMY_LEDGER_VERSION,
    schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
    units: ECONOMY_LEDGER_UNITS,
    kind: 'SETTLEMENT',
    sequence,
    settlementId: raw.settlementId,
    idempotencyKey: raw.idempotencyKey,
    quoteId: raw.quoteId,
    rideId,
    requestId,
    taxiId,
    terminalState: state,
    terminalReason: reason,
    cause,
    passengerAboard,
    tick,
    currency: ECONOMY_CURRENCY,
    currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
    pricingVersion,
    acceptedTariff,
    fareMinorUnits: fare,
    serviceFeeMinorUnits: serviceFee,
    amountReceivedMinorUnits: amountReceived,
    refundMinorUnits: refund,
    revenueMinorUnits: revenue,
  });
}

function validateAdjustmentSnapshot(raw, path, maxTick, maxSequence, settlementsByRide) {
  inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(raw, ADJUSTMENT_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(raw, ADJUSTMENT_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
  if (raw.version !== ECONOMY_LEDGER_VERSION
    || raw.schemaVersion !== ECONOMY_LEDGER_SCHEMA_VERSION
    || raw.units !== ECONOMY_LEDGER_UNITS
    || raw.kind !== 'ADJUSTMENT') {
    fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported adjustment version`);
  }
  const sequence = readPositiveSafeInteger(raw.sequence, `${path}.sequence`, ERROR_REASON.SNAPSHOT_INVALID);
  if (sequence >= maxSequence) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.sequence: not below snapshot sequence`);
  }
  const adjustmentId = readId(raw.adjustmentId, `${path}.adjustmentId`, LIMITS.maxAdjustmentIdCodeUnits);
  const rideId = readId(raw.rideId, `${path}.rideId`);
  const settlementId = readId(raw.settlementId, `${path}.settlementId`, LIMITS.maxIdCodeUnits * 2);
  if (settlementId !== settlementIdFor(rideId)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.settlementId: mismatch`);
  }
  const adjustmentKind = raw.adjustmentKind;
  if (typeof adjustmentKind !== 'string' || !ADJUSTMENT_KIND_SET.has(adjustmentKind)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.adjustmentKind: unknown adjustment kind`);
  }
  const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
  if (tick > maxTick) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
  }
  if (raw.currency !== ECONOMY_CURRENCY
    || raw.currencyMinorUnitsPerMajor !== ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
  }
  const pricingVersion = readBoundedString(
    raw.pricingVersion,
    `${path}.pricingVersion`,
    LIMITS.maxIdCodeUnits,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const amountMinorUnits = readSignedMinor(
    raw.amountMinorUnits,
    `${path}.amountMinorUnits`,
    ERROR_REASON.SNAPSHOT_INVALID,
  );
  const cause = raw.cause;
  if (typeof cause !== 'string' || !ADJUSTMENT_CAUSE_SET.has(cause)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: unknown adjustment cause`);
  }
  const automatic = readBoolean(raw.automatic, `${path}.automatic`, ERROR_REASON.SNAPSHOT_INVALID);
  if (adjustmentKind === ADJUSTMENT_KINDS.REFUND) {
    if (!automatic || amountMinorUnits >= 0 || !REFUND_CAUSE_SET.has(cause)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid automatic REFUND entry`);
    }
    if (adjustmentId !== refundAdjustmentIdFor(rideId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.adjustmentId: mismatch for automatic refund`);
    }
  } else if (automatic || REFUND_CAUSE_SET.has(cause)) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid manual ADJUSTMENT entry`);
  }
  const settlement = settlementsByRide.get(rideId) ?? null;
  if (settlement) {
    if (automatic) {
      if (settlement.terminalState === RIDE_STATES.COMPLETED
        || settlement.refundMinorUnits !== -amountMinorUnits) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: automatic refund mismatch with settlement`);
      }
      const expectedCause = settlement.terminalState === RIDE_STATES.FAILED
        ? ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND
        : ADJUSTMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER_REFUND;
      if (cause !== expectedCause || settlement.pricingVersion !== pricingVersion) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: automatic refund cause/version mismatch`);
      }
    } else if (settlement.pricingVersion !== pricingVersion) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.pricingVersion: mismatch with settlement`);
    }
  }
  return deepFreeze({
    version: ECONOMY_LEDGER_VERSION,
    schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
    units: ECONOMY_LEDGER_UNITS,
    kind: 'ADJUSTMENT',
    sequence,
    adjustmentId,
    adjustmentKind,
    settlementId,
    rideId,
    tick,
    currency: ECONOMY_CURRENCY,
    currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
    pricingVersion,
    amountMinorUnits,
    cause,
    automatic,
  });
}

function validateTotalsSnapshot(raw) {  inspectPlainRecord(raw, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
  checkAllowedKeys(raw, TOTALS_KEY_SET, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
  requireFields(raw, TOTALS_KEYS, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
  const totals = createTotals();
  for (const key of TOTALS_KEYS) {
    if (key === 'adjustmentMinorUnits') {
      if (typeof raw[key] !== 'number' || !Number.isSafeInteger(raw[key])) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.totals.${key}: expected a safe integer`);
      }
      if (Math.abs(raw[key]) > MAX_MINOR) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.totals.${key}: out of range`);
      }
      totals[key] = raw[key];
    } else {
      totals[key] = readMinorNonNegative(
        raw[key],
        `snapshot.totals.${key}`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
  }
  if (totals.completedRides + totals.failedRides + totals.cancelledRides !== totals.settledRides) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: terminal ride counts mismatch');
  }
  if (totals.cancelledWithPassengerRides + totals.cancelledWithoutPassengerRides !== totals.cancelledRides) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: cancellation counts mismatch');
  }
  if (totals.revenueMinorUnits
      !== totals.grossRevenueMinorUnits - totals.refundMinorUnits + totals.adjustmentMinorUnits) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: revenue formula mismatch');
  }
  if (totals.revenueMinorUnits < 0 || totals.grossRevenueMinorUnits < totals.refundMinorUnits) {
    fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: negative revenue is not allowed');
  }
  return totals;
}

/* -------------------------------------------------------------------------- */
/* Settlement ledger factory                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure deterministic commercial settlement ledger over a tariff port
 * (`{ quoteFor(rideId) }`). Options: `maxSettlements` (1..4096),
 * `maxAdjustments` (1..4096), `maxIdempotencyKeys` (1..8192) and initial `tick`.
 */
export function createSettlementLedger(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => Object.prototype.hasOwnProperty.call(options, key)
    && options[key] !== undefined;

  if (!hasOption('tariff') || options.tariff === null || typeof options.tariff !== 'object'
    || typeof options.tariff.quoteFor !== 'function') {
    fail(ERROR_REASON.INVALID_TARIFF_PORT, 'options.tariff: expected a port with quoteFor(rideId)');
  }
  const tariffPort = options.tariff;
  const maxSettlements = hasOption('maxSettlements')
    ? readPositiveSafeInteger(options.maxSettlements, 'options.maxSettlements', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_LEDGER_DEFAULTS.maxSettlements;
  if (maxSettlements > LIMITS.hardMaxSettlements) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxSettlements: maximum is ${LIMITS.hardMaxSettlements}`);
  }
  const maxAdjustments = hasOption('maxAdjustments')
    ? readPositiveSafeInteger(options.maxAdjustments, 'options.maxAdjustments', ERROR_REASON.INVALID_LIMIT)
    : ECONOMY_LEDGER_DEFAULTS.maxAdjustments;
  if (maxAdjustments > LIMITS.hardMaxAdjustments) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxAdjustments: maximum is ${LIMITS.hardMaxAdjustments}`);
  }
  const maxIdempotencyKeys = hasOption('maxIdempotencyKeys')
    ? readPositiveSafeInteger(
      options.maxIdempotencyKeys,
      'options.maxIdempotencyKeys',
      ERROR_REASON.INVALID_LIMIT,
    )
    : ECONOMY_LEDGER_DEFAULTS.maxIdempotencyKeys;
  if (maxIdempotencyKeys > LIMITS.hardMaxIdempotencyKeys) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxIdempotencyKeys: maximum is ${LIMITS.hardMaxIdempotencyKeys}`,
    );
  }
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick', ERROR_REASON.INVALID_TICK)
    : 0;

  let settlements = new Map();
  let settlementOrder = [];
  let settlementNet = new Map();
  let adjustmentsById = new Map();
  let adjustmentsByRide = new Map();
  let adjustmentOrder = [];
  let idempotency = new Map();
  let idempotencyOrder = [];
  let totals = createTotals();
  let counters = createCounters();
  let lastTick = initialTick;
  let nextSequence = 1;
  let disposed = false;

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Settlement ledger disposed');
  }

  function adjustmentsForInternal(rideId) {
    const list = adjustmentsByRide.get(rideId);
    return list ? freezeArray(list) : EMPTY;
  }

  function addAdjustment(entry) {
    adjustmentsById.set(entry.adjustmentId, entry);
    adjustmentOrder.push(entry.adjustmentId);
    let list = adjustmentsByRide.get(entry.rideId);
    if (!list) {
      list = [];
      adjustmentsByRide.set(entry.rideId, list);
    }
    list.push(entry);
    while (adjustmentOrder.length > maxAdjustments) {
      const evictedId = adjustmentOrder.shift();
      const evicted = adjustmentsById.get(evictedId);
      adjustmentsById.delete(evictedId);
      if (evicted) {
        const rideAdjustments = adjustmentsByRide.get(evicted.rideId);
        if (rideAdjustments) {
          const position = rideAdjustments.findIndex((item) => item.adjustmentId === evictedId);
          if (position >= 0) rideAdjustments.splice(position, 1);
          if (rideAdjustments.length === 0) adjustmentsByRide.delete(evicted.rideId);
        }
      }
      counters.adjustmentsEvicted += 1;
    }
  }

  function addSettlement(entry) {
    settlements.set(entry.rideId, entry);
    settlementOrder.push(entry.rideId);
    settlementNet.set(entry.rideId, entry.revenueMinorUnits);
    while (settlementOrder.length > maxSettlements) {
      const evictedRideId = settlementOrder.shift();
      settlements.delete(evictedRideId);
      settlementNet.delete(evictedRideId);
      adjustmentsByRide.delete(evictedRideId);
      counters.settlementsEvicted += 1;
    }
  }

  function addIdempotencyKey(key, rideId, settlementId) {
    idempotency.set(key, Object.freeze({ rideId, settlementId }));
    idempotencyOrder.push(key);
    while (idempotencyOrder.length > maxIdempotencyKeys) {
      const evictedKey = idempotencyOrder.shift();
      idempotency.delete(evictedKey);
      counters.idempotencyKeysEvicted += 1;
    }
  }

  function checkTotalsOverflow() {
    for (const key of TOTALS_KEYS) {
      if (typeof totals[key] !== 'number' || !Number.isSafeInteger(totals[key])) {
        fail(ERROR_REASON.AMOUNT_OVERFLOW, `totals.${key}: exceeds safe integer bounds`);
      }
      if (key === 'adjustmentMinorUnits') continue;
      if (totals[key] > MAX_MINOR) {
        fail(ERROR_REASON.AMOUNT_OVERFLOW, `totals.${key}: exceeds ${MAX_MINOR} minor units`);
      }
    }
  }

  function readTerminalVehicleKind(record) {
    const hasVehicle = Object.prototype.hasOwnProperty.call(record, 'vehicleKind')
      && record.vehicleKind !== undefined && record.vehicleKind !== null;
    const hasDriver = Object.prototype.hasOwnProperty.call(record, 'driverKind')
      && record.driverKind !== undefined && record.driverKind !== null;
    if (!hasVehicle && !hasDriver) return null;
    let kind = null;
    if (hasVehicle) {
      if (typeof record.vehicleKind !== 'string' || !VEHICLE_KINDS.has(record.vehicleKind)) {
        fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'terminal.vehicleKind: expected TAXI or CIVILIAN');
      }
      kind = record.vehicleKind;
    }
    if (hasDriver) {
      if (typeof record.driverKind !== 'string' || !VEHICLE_KINDS.has(record.driverKind)) {
        fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'terminal.driverKind: expected TAXI or CIVILIAN');
      }
      if (kind !== null && kind !== record.driverKind) {
        fail(ERROR_REASON.INVALID_VEHICLE_KIND, 'terminal: vehicleKind and driverKind disagree');
      }
      kind = record.driverKind;
    }
    return kind;
  }

  function readTerminalStateReason(stateInput, reasonInput, path) {
    if (typeof stateInput !== 'string' || !TERMINAL_STATE_SET.has(stateInput)) {
      fail(ERROR_REASON.INVALID_TERMINAL_STATE, `${path}.state: expected COMPLETED, FAILED or CANCELLED`);
    }
    const state = stateInput;
    if (state === RIDE_STATES.COMPLETED) {
      if (reasonInput !== undefined && reasonInput !== null) {
        fail(ERROR_REASON.INVALID_TERMINAL_REASON, `${path}.reason: COMPLETED must not carry a reason`);
      }
      return { state, reason: null };
    }
    if (state === RIDE_STATES.FAILED) {
      if (typeof reasonInput !== 'string' || !FAILURE_REASON_SET.has(reasonInput)) {
        fail(ERROR_REASON.INVALID_TERMINAL_REASON, `${path}.reason: expected a closed FAILED reason`);
      }
      return { state, reason: reasonInput };
    }
    if (typeof reasonInput !== 'string' || !CANCELLATION_REASON_SET.has(reasonInput)) {
      fail(ERROR_REASON.INVALID_TERMINAL_REASON, `${path}.reason: expected a closed CANCELLED reason`);
    }
    return { state, reason: reasonInput };
  }

  function duplicateResult(existing, rideId, state, reason, passengerAboard) {
    const known = idempotency.get(settlementKeyFor(rideId));
    const conflict = existing !== null && (
      existing.terminalState !== state
      || existing.terminalReason !== reason
      || existing.passengerAboard !== passengerAboard
    );
    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      status: SETTLEMENT_RESULT_STATUSES.DUPLICATE,
      reason: SETTLEMENT_REASONS.DUPLICATE,
      duplicate: true,
      conflict,
      rideId,
      settlementId: existing ? existing.settlementId : (known?.settlementId ?? settlementIdFor(rideId)),
      settlement: existing,
      adjustments: existing ? adjustmentsForInternal(rideId) : EMPTY,
      netRevenueMinorUnits: existing && settlementNet.has(rideId)
        ? settlementNet.get(rideId)
        : null,
    });
  }

  function rejectedResult(reason, rideId, extra = {}) {
    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      status: SETTLEMENT_RESULT_STATUSES.REJECTED,
      reason,
      duplicate: false,
      rideId,
      settlement: null,
      adjustments: EMPTY,
      netRevenueMinorUnits: null,
      ...extra,
    });
  }

  function settle(input) {
    assertLive();
    inspectPlainRecord(input, 'terminal', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, TERMINAL_INPUT_KEY_SET, 'terminal');
    requireFields(input, ['rideId', 'state', 'tick', 'passengerAboard'], 'terminal');
    const rideId = readId(input.rideId, 'terminal.rideId');
    const tick = readNonNegativeSafeInteger(input.tick, 'terminal.tick', ERROR_REASON.INVALID_TICK);
    const { state, reason } = readTerminalStateReason(input.state, input.reason, 'terminal');
    const passengerAboard = readBoolean(
      input.passengerAboard,
      'terminal.passengerAboard',
      ERROR_REASON.INVALID_PASSENGER_FLAG,
    );
    const requestId = readOptionalId(
      input.requestId,
      'terminal.requestId',
      LIMITS.maxRequestIdCodeUnits,
    );
    const taxiId = readOptionalId(input.taxiId, 'terminal.taxiId', LIMITS.maxIdCodeUnits);
    const explicitVehicleKind = readTerminalVehicleKind(input);

    if (explicitVehicleKind === 'CIVILIAN') {
      counters.civiliansRejected += 1;
      return rejectedResult(SETTLEMENT_REASONS.CIVILIAN_REJECTED, rideId, {
        settlementId: null,
        vehicleKind: 'CIVILIAN',
      });
    }

    const existing = settlements.get(rideId) ?? null;
    const key = settlementKeyFor(rideId);
    if (existing !== null || idempotency.has(key)) {
      counters.duplicates += 1;
      return duplicateResult(existing, rideId, state, reason, passengerAboard);
    }

    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'terminal.tick: precedes last settled tick');
    }

    if (state === RIDE_STATES.FAILED && reason === RIDE_FAILURE_REASONS.SCENARIO_RESET) {
      counters.skippedScenarioReset += 1;
      lastTick = tick;
      return deepFreeze({
        version: ECONOMY_LEDGER_VERSION,
        schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
        units: ECONOMY_LEDGER_UNITS,
        status: SETTLEMENT_RESULT_STATUSES.SKIPPED,
        reason: SETTLEMENT_REASONS.SCENARIO_RESET,
        duplicate: false,
        rideId,
        settlementId: null,
        settlement: null,
        adjustments: EMPTY,
        netRevenueMinorUnits: null,
      });
    }

    const rawQuote = tariffPort.quoteFor(rideId);
    if (rawQuote === null || rawQuote === undefined) {
      counters.rejectedMissingQuote += 1;
      return rejectedResult(SETTLEMENT_REASONS.QUOTE_MISSING, rideId, {
        settlementId: null,
      });
    }
    const quote = validateQuoteForSettlement(rawQuote, rideId);

    let cause;
    let quantityMinorUnits;
    let refundMinorUnits;
    if (state === RIDE_STATES.COMPLETED) {
      cause = SETTLEMENT_CAUSES.COMPLETED;
      quantityMinorUnits = quote.fareMinorUnits;
      refundMinorUnits = 0;
    } else if (state === RIDE_STATES.FAILED) {
      cause = SETTLEMENT_CAUSES.FAILED;
      quantityMinorUnits = quote.fareMinorUnits;
      refundMinorUnits = quote.fareMinorUnits;
    } else if (passengerAboard) {
      cause = SETTLEMENT_CAUSES.CANCELLED_WITH_PASSENGER;
      quantityMinorUnits = quote.serviceFeeMinorUnits;
      refundMinorUnits = 0;
    } else {
      cause = SETTLEMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER;
      quantityMinorUnits = quote.fareMinorUnits;
      refundMinorUnits = quote.fareMinorUnits;
    }
    const revenueMinorUnits = quantityMinorUnits - refundMinorUnits;
    if (!Number.isSafeInteger(revenueMinorUnits) || revenueMinorUnits < 0) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'settlement: invalid revenue amount');
    }

    const nextTotals = cloneTotals(totals);
    nextTotals.settledRides += 1;
    if (state === RIDE_STATES.COMPLETED) nextTotals.completedRides += 1;
    else if (state === RIDE_STATES.FAILED) nextTotals.failedRides += 1;
    else {
      nextTotals.cancelledRides += 1;
      if (passengerAboard) nextTotals.cancelledWithPassengerRides += 1;
      else nextTotals.cancelledWithoutPassengerRides += 1;
    }
    nextTotals.grossRevenueMinorUnits += quantityMinorUnits;
    nextTotals.refundMinorUnits += refundMinorUnits;
    nextTotals.revenueMinorUnits += revenueMinorUnits;
    for (const totalKey of TOTALS_KEYS) {
      if (totalKey === 'adjustmentMinorUnits') continue;
      if (!Number.isSafeInteger(nextTotals[totalKey]) || nextTotals[totalKey] > MAX_MINOR
        || nextTotals[totalKey] < 0) {
        fail(ERROR_REASON.AMOUNT_OVERFLOW, `totals.${totalKey}: exceeds minor-unit bounds`);
      }
    }

    const settlementId = settlementIdFor(rideId);
    const settlementSequence = nextSequence;
    const settlementEntry = deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      kind: 'SETTLEMENT',
      sequence: settlementSequence,
      settlementId,
      idempotencyKey: key,
      quoteId: quote.quoteId,
      rideId,
      requestId: requestId ?? quote.requestId,
      taxiId: taxiId ?? quote.taxiId,
      terminalState: state,
      terminalReason: state === RIDE_STATES.COMPLETED ? null : reason,
      cause,
      passengerAboard,
      tick,
      currency: ECONOMY_CURRENCY,
      currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
      pricingVersion: quote.pricingVersion,
      acceptedTariff: quote.acceptedTariff,
      fareMinorUnits: quote.fareMinorUnits,
      serviceFeeMinorUnits: quote.serviceFeeMinorUnits,
      amountReceivedMinorUnits: quantityMinorUnits,
      refundMinorUnits,
      revenueMinorUnits,
    });
    let refundAdjustment = null;
    let adjustmentSequence = settlementSequence + 1;
    if (refundMinorUnits > 0) {
      const adjustmentId = refundAdjustmentIdFor(rideId);
      if (adjustmentsById.has(adjustmentId)) {
        fail(ERROR_REASON.ADJUSTMENT_ID_CONFLICT, 'refund adjustment id already exists');
      }
      refundAdjustment = deepFreeze({
        version: ECONOMY_LEDGER_VERSION,
        schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
        units: ECONOMY_LEDGER_UNITS,
        kind: 'ADJUSTMENT',
        sequence: adjustmentSequence,
        adjustmentId,
        adjustmentKind: ADJUSTMENT_KINDS.REFUND,
        settlementId,
        rideId,
        tick,
        currency: ECONOMY_CURRENCY,
        currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
        pricingVersion: quote.pricingVersion,
        amountMinorUnits: -refundMinorUnits,
        cause: state === RIDE_STATES.FAILED
          ? ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND
          : ADJUSTMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER_REFUND,
        automatic: true,
      });
      adjustmentSequence += 1;
    }

    totals = nextTotals;
    addSettlement(settlementEntry);
    if (refundAdjustment) addAdjustment(refundAdjustment);
    addIdempotencyKey(key, rideId, settlementId);
    nextSequence = adjustmentSequence;
    lastTick = tick;

    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      status: SETTLEMENT_RESULT_STATUSES.SETTLED,
      reason: null,
      duplicate: false,
      conflict: false,
      rideId,
      settlementId,
      idempotencyKey: key,
      settlement: settlementEntry,
      adjustments: refundAdjustment ? freezeArray([refundAdjustment]) : EMPTY,
      netRevenueMinorUnits: revenueMinorUnits,
    });
  }

  function applyAdjustment(input) {
    assertLive();
    inspectPlainRecord(input, 'adjustment', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, ADJUSTMENT_INPUT_KEY_SET, 'adjustment');
    requireFields(input, ADJUSTMENT_INPUT_KEYS, 'adjustment');
    const adjustmentId = readId(
      input.adjustmentId,
      'adjustment.adjustmentId',
      LIMITS.maxAdjustmentIdCodeUnits,
    );
    const rideId = readId(input.rideId, 'adjustment.rideId');
    const amountMinorUnits = readSignedMinor(input.amountMinorUnits, 'adjustment.amountMinorUnits');
    const cause = input.cause;
    if (typeof cause !== 'string' || !ADJUSTMENT_CAUSE_SET.has(cause)) {
      fail(
        ERROR_REASON.INVALID_ADJUSTMENT_CAUSE,
        'adjustment.cause: unknown adjustment cause',
      );
    }
    if (REFUND_CAUSE_SET.has(cause)) {
      fail(
        ERROR_REASON.INVALID_ADJUSTMENT_CAUSE,
        'adjustment.cause: automatic refund causes are ledger-owned',
      );
    }
    const tick = readNonNegativeSafeInteger(input.tick, 'adjustment.tick', ERROR_REASON.INVALID_TICK);

    const existing = adjustmentsById.get(adjustmentId);
    if (existing) {
      const same = existing.adjustmentKind === ADJUSTMENT_KINDS.ADJUSTMENT
        && existing.rideId === rideId
        && existing.amountMinorUnits === amountMinorUnits
        && existing.cause === cause
        && existing.tick === tick;
      if (!same) {
        fail(ERROR_REASON.ADJUSTMENT_ID_CONFLICT, 'adjustment.adjustmentId: conflicting reuse');
      }
      counters.adjustmentsDuplicated += 1;
      return deepFreeze({
        version: ECONOMY_LEDGER_VERSION,
        schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
        units: ECONOMY_LEDGER_UNITS,
        status: SETTLEMENT_RESULT_STATUSES.DUPLICATE,
        reason: SETTLEMENT_REASONS.DUPLICATE,
        duplicate: true,
        adjustmentId,
        rideId,
        settlementId: existing.settlementId,
        adjustment: existing,
        netRevenueMinorUnits: settlementNet.has(rideId) ? settlementNet.get(rideId) : null,
      });
    }

    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'adjustment.tick: precedes last settled tick');
    }

    const settlement = settlements.get(rideId) ?? null;
    if (settlement === null) {
      counters.rejectedSettlementNotFound += 1;
      return deepFreeze({
        version: ECONOMY_LEDGER_VERSION,
        schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
        units: ECONOMY_LEDGER_UNITS,
        status: SETTLEMENT_RESULT_STATUSES.REJECTED,
        reason: SETTLEMENT_REASONS.SETTLEMENT_NOT_FOUND,
        duplicate: false,
        adjustmentId,
        rideId,
        settlementId: settlementIdFor(rideId),
        adjustment: null,
        netRevenueMinorUnits: null,
      });
    }
    const currentNet = settlementNet.get(rideId);
    const nextNet = currentNet + amountMinorUnits;
    if (!Number.isSafeInteger(nextNet) || nextNet < 0 || nextNet > MAX_MINOR) {
      counters.rejectedAdjustmentExceeds += 1;
      return deepFreeze({
        version: ECONOMY_LEDGER_VERSION,
        schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
        units: ECONOMY_LEDGER_UNITS,
        status: SETTLEMENT_RESULT_STATUSES.REJECTED,
        reason: SETTLEMENT_REASONS.ADJUSTMENT_EXCEEDS_COLLECTED,
        duplicate: false,
        adjustmentId,
        rideId,
        settlementId: settlement.settlementId,
        adjustment: null,
        netRevenueMinorUnits: currentNet,
      });
    }
    const nextTotals = cloneTotals(totals);
    nextTotals.adjustmentMinorUnits += amountMinorUnits;
    nextTotals.revenueMinorUnits += amountMinorUnits;
    if (!Number.isSafeInteger(nextTotals.adjustmentMinorUnits)
      || Math.abs(nextTotals.adjustmentMinorUnits) > MAX_MINOR
      || !Number.isSafeInteger(nextTotals.revenueMinorUnits)
      || nextTotals.revenueMinorUnits < 0 || nextTotals.revenueMinorUnits > MAX_MINOR) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'totals: adjustment exceeds safe bounds');
    }
    const adjustment = deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      kind: 'ADJUSTMENT',
      sequence: nextSequence,
      adjustmentId,
      adjustmentKind: ADJUSTMENT_KINDS.ADJUSTMENT,
      settlementId: settlement.settlementId,
      rideId,
      tick,
      currency: ECONOMY_CURRENCY,
      currencyMinorUnitsPerMajor: ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
      pricingVersion: settlement.pricingVersion,
      amountMinorUnits,
      cause,
      automatic: false,
    });
    nextSequence += 1;
    totals = nextTotals;
    addAdjustment(adjustment);
    settlementNet.set(rideId, nextNet);
    counters.adjustmentsApplied += 1;
    lastTick = tick;

    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      status: SETTLEMENT_RESULT_STATUSES.ADJUSTED,
      reason: null,
      duplicate: false,
      adjustmentId,
      rideId,
      settlementId: settlement.settlementId,
      adjustment,
      netRevenueMinorUnits: nextNet,
    });
  }

  function getSettlement(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    return settlements.get(rideId) ?? null;
  }

  function settlementsList() {
    assertLive();
    const out = [];
    for (const rideId of settlementOrder) {
      const entry = settlements.get(rideId);
      if (entry) out.push(entry);
    }
    return freezeArray(out);
  }

  function adjustmentsList() {
    assertLive();
    const out = [];
    for (const adjustmentId of adjustmentOrder) {
      const entry = adjustmentsById.get(adjustmentId);
      if (entry) out.push(entry);
    }
    return freezeArray(out);
  }

  function adjustmentsFor(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    return adjustmentsForInternal(rideId);
  }

  function settlementReadModel(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    const settlement = settlements.get(rideId);
    if (!settlement) return null;
    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      settlement,
      adjustments: adjustmentsForInternal(rideId),
      netRevenueMinorUnits: settlementNet.get(rideId) ?? settlement.revenueMinorUnits,
    });
  }

  function totalsRead() {
    assertLive();
    return totalsReadModel(totals);
  }

  function stats() {
    const base = {
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      tickHz: ECONOMY_LEDGER_TICK_HZ,
      historyScans: 0,
      disposed,
      tick: disposed ? 0 : lastTick,
      sequence: disposed ? 0 : nextSequence,
      retainedSettlements: disposed ? 0 : settlements.size,
      retainedAdjustments: disposed ? 0 : adjustmentsById.size,
      retainedIdempotencyKeys: disposed ? 0 : idempotency.size,
      maxSettlements,
      maxAdjustments,
      maxIdempotencyKeys,
      counters: Object.freeze(disposed ? createCounters() : cloneCounters(counters)),
    };
    return deepFreeze(base);
  }

  function tick() {
    assertLive();
    return lastTick;
  }

  function snapshot() {
    assertLive();
    const liveSettlements = settlementsList();
    const netRevenue = [];
    for (const rideId of settlementOrder) {
      if (!settlements.has(rideId)) continue;
      netRevenue.push(deepFreeze({
        rideId,
        netRevenueMinorUnits: settlementNet.get(rideId) ?? 0,
      }));
    }
    return deepFreeze({
      version: ECONOMY_LEDGER_VERSION,
      schemaVersion: ECONOMY_LEDGER_SCHEMA_VERSION,
      units: ECONOMY_LEDGER_UNITS,
      tick: lastTick,
      sequence: nextSequence,
      settlements: liveSettlements,
      adjustments: adjustmentsList(),
      idempotencyKeys: freezeArray(idempotencyOrder),
      netRevenue: freezeArray(netRevenue),
      totals: cloneTotals(totals),
      counters: cloneCounters(counters),
    });
  }

  function isFreshState() {
    if (settlements.size !== 0 || settlementOrder.length !== 0 || settlementNet.size !== 0) return false;
    if (adjustmentsById.size !== 0 || adjustmentsByRide.size !== 0 || adjustmentOrder.length !== 0) {
      return false;
    }
    if (idempotency.size !== 0 || idempotencyOrder.length !== 0) return false;
    if (nextSequence !== 1 || lastTick !== initialTick) return false;
    if (totals.revenueMinorUnits !== 0 || totals.settledRides !== 0) return false;
    for (const key of TOTALS_KEYS) {
      if (totals[key] !== 0) return false;
    }
    for (const key of COUNTER_KEYS) {
      if (counters[key] !== 0) return false;
    }
    return true;
  }

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: settlement ledger is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapshotInput.version !== ECONOMY_LEDGER_VERSION
      || snapshotInput.schemaVersion !== ECONOMY_LEDGER_SCHEMA_VERSION
      || snapshotInput.units !== ECONOMY_LEDGER_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version or units');
    }
    const nextTick = readNonNegativeSafeInteger(
      snapshotInput.tick,
      'snapshot.tick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const nextSnapSequence = readPositiveSafeInteger(
      snapshotInput.sequence,
      'snapshot.sequence',
      ERROR_REASON.SNAPSHOT_INVALID,
    );

    if (!Array.isArray(snapshotInput.settlements)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.settlements: expected an array');
    }
    if (snapshotInput.settlements.length > maxSettlements) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.settlements: exceeds capacity ${maxSettlements}`);
    }
    const nextSettlements = new Map();
    const nextSettlementOrder = [];
    const nextSettlementNet = new Map();
    const usedSequences = new Set();
    for (let index = 0; index < snapshotInput.settlements.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.settlements, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.settlements[${index}]: sparse array`);
      }
      const entry = snapshotValidation(
        () => validateSettlementSnapshot(
          snapshotInput.settlements[index],
          `snapshot.settlements[${index}]`,
          nextTick,
          nextSnapSequence,
        ),
        `snapshot.settlements[${index}]`,
      );
      if (nextSettlements.has(entry.rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.settlements[${index}]: duplicate rideId`);
      }
      if (usedSequences.has(entry.sequence)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.settlements[${index}]: duplicate sequence`);
      }
      usedSequences.add(entry.sequence);
      nextSettlements.set(entry.rideId, entry);
      nextSettlementOrder.push(entry.rideId);
      nextSettlementNet.set(entry.rideId, entry.revenueMinorUnits);
    }

    if (!Array.isArray(snapshotInput.adjustments)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.adjustments: expected an array');
    }
    if (snapshotInput.adjustments.length > maxAdjustments) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments: exceeds capacity ${maxAdjustments}`);
    }
    const nextAdjustmentsById = new Map();
    const nextAdjustmentsByRide = new Map();
    const nextAdjustmentOrder = [];
    for (let index = 0; index < snapshotInput.adjustments.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.adjustments, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: sparse array`);
      }
      const entry = snapshotValidation(
        () => validateAdjustmentSnapshot(
          snapshotInput.adjustments[index],
          `snapshot.adjustments[${index}]`,
          nextTick,
          nextSnapSequence,
          nextSettlements,
        ),
        `snapshot.adjustments[${index}]`,
      );
      if (nextAdjustmentsById.has(entry.adjustmentId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: duplicate adjustmentId`);
      }
      if (usedSequences.has(entry.sequence)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: duplicate sequence`);
      }
      usedSequences.add(entry.sequence);
      nextAdjustmentsById.set(entry.adjustmentId, entry);
      nextAdjustmentOrder.push(entry.adjustmentId);
      if (nextSettlements.has(entry.rideId)) {
        let list = nextAdjustmentsByRide.get(entry.rideId);
        if (!list) {
          list = [];
          nextAdjustmentsByRide.set(entry.rideId, list);
        }
        list.push(entry);
      }
    }

    if (!Array.isArray(snapshotInput.idempotencyKeys)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.idempotencyKeys: expected an array');
    }
    if (snapshotInput.idempotencyKeys.length > maxIdempotencyKeys) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys: exceeds capacity ${maxIdempotencyKeys}`);
    }
    const nextIdempotency = new Map();
    const nextIdempotencyOrder = [];
    for (let index = 0; index < snapshotInput.idempotencyKeys.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.idempotencyKeys, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: sparse array`);
      }
      const key = snapshotInput.idempotencyKeys[index];
      if (typeof key !== 'string' || !key.startsWith('ride-settled:')) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: invalid key`);
      }
      const rideId = key.slice('ride-settled:'.length);
      try {
        readId(rideId, `snapshot.idempotencyKeys[${index}]`);
      } catch {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: invalid ride identity`);
      }
      if (nextIdempotency.has(key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys[${index}]: duplicate key`);
      }
      nextIdempotency.set(key, Object.freeze({ rideId, settlementId: settlementIdFor(rideId) }));
      nextIdempotencyOrder.push(key);
    }
    for (const rideId of nextSettlements.keys()) {
      if (!nextIdempotency.has(settlementKeyFor(rideId))) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotencyKeys: missing key for ${rideId}`);
      }
    }

    if (!Array.isArray(snapshotInput.netRevenue)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.netRevenue: expected an array');
    }
    if (snapshotInput.netRevenue.length !== nextSettlementOrder.length) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.netRevenue: must match live settlements');
    }
    const seenNetRides = new Set();
    for (let index = 0; index < snapshotInput.netRevenue.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.netRevenue, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.netRevenue[${index}]: sparse array`);
      }
      const raw = snapshotInput.netRevenue[index];
      snapshotValidation(() => {
        inspectPlainRecord(raw, `snapshot.netRevenue[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
        checkAllowedKeys(raw, NET_REVENUE_KEY_SET, `snapshot.netRevenue[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
        requireFields(raw, NET_REVENUE_KEYS, `snapshot.netRevenue[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
        return true;
      }, `snapshot.netRevenue[${index}]`);
      const rideId = readBoundedString(
        raw.rideId,
        `snapshot.netRevenue[${index}].rideId`,
        LIMITS.maxRideIdCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (!nextSettlements.has(rideId) || seenNetRides.has(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.netRevenue[${index}].rideId: unknown or duplicate`);
      }
      seenNetRides.add(rideId);
      nextSettlementNet.set(
        rideId,
        readMinorNonNegative(
          raw.netRevenueMinorUnits,
          `snapshot.netRevenue[${index}].netRevenueMinorUnits`,
          ERROR_REASON.SNAPSHOT_INVALID,
        ),
      );
    }

    const nextTotals = snapshotValidation(
      () => validateTotalsSnapshot(snapshotInput.totals),
      'snapshot.totals',
    );
    if (nextTotals.settledRides < nextSettlements.size
      || nextTotals.completedRides < 0
      || nextTotals.settledRides < nextTotals.completedRides
        + nextTotals.failedRides + nextTotals.cancelledRides) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: below retained settlements');
    }
    let retainedCompleted = 0;
    let retainedFailed = 0;
    let retainedCancelled = 0;
    let retainedGross = 0;
    let retainedRefund = 0;
    for (const entry of nextSettlements.values()) {
      if (entry.terminalState === RIDE_STATES.COMPLETED) retainedCompleted += 1;
      else if (entry.terminalState === RIDE_STATES.FAILED) retainedFailed += 1;
      else retainedCancelled += 1;
      retainedGross += entry.amountReceivedMinorUnits;
      retainedRefund += entry.refundMinorUnits;
    }
    if (nextTotals.completedRides < retainedCompleted
      || nextTotals.failedRides < retainedFailed
      || nextTotals.cancelledRides < retainedCancelled
      || nextTotals.grossRevenueMinorUnits < retainedGross
      || nextTotals.refundMinorUnits < retainedRefund) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals: below retained settlement sums');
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
    if (nextSnapSequence <= Math.max(0, ...usedSequences)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.sequence: must exceed all entry sequences');
    }

    settlements = nextSettlements;
    settlementOrder = nextSettlementOrder;
    settlementNet = nextSettlementNet;
    adjustmentsById = nextAdjustmentsById;
    adjustmentsByRide = nextAdjustmentsByRide;
    adjustmentOrder = nextAdjustmentOrder;
    idempotency = nextIdempotency;
    idempotencyOrder = nextIdempotencyOrder;
    totals = nextTotals;
    counters = nextCounters;
    lastTick = nextTick;
    nextSequence = nextSnapSequence;
    return deepFreeze({
      restored: true,
      tick: lastTick,
      settlements: settlements.size,
      adjustments: adjustmentsById.size,
      revenueMinorUnits: totals.revenueMinorUnits,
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
    const clearedSettlements = settlements.size;
    const clearedAdjustments = adjustmentsById.size;
    const clearedIdempotencyKeys = idempotency.size;
    settlements = new Map();
    settlementOrder = [];
    settlementNet = new Map();
    adjustmentsById = new Map();
    adjustmentsByRide = new Map();
    adjustmentOrder = [];
    idempotency = new Map();
    idempotencyOrder = [];
    totals = createTotals();
    lastTick = startTick;
    nextSequence = 1;
    if (!preserveStats) counters = createCounters();
    return deepFreeze({
      fullReset: true,
      tick: startTick,
      clearedSettlements,
      clearedAdjustments,
      clearedIdempotencyKeys,
      preserveStats,
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  const api = {
    settle,
    applyAdjustment,
    getSettlement,
    settlement: getSettlement,
    settlements: settlementsList,
    adjustments: adjustmentsList,
    adjustmentsFor,
    settlementReadModel,
    totals: totalsRead,
    stats,
    tick,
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
