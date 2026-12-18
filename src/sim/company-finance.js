/**
 * Separate deterministic company finance ledger: per-ride operating costs,
 * fixed monthly costs, signed adjustments, profit, cash, uncovered loss and
 * separate company investments (PBI 326).
 *
 * Invariants: pure CPU ES module; no renderer, DOM, wall clock, timers, network,
 * `Math.random`, `Date`/`performance.now`, settlement-ledger import, review
 * store, KPI store, PlayerProgress/XP or profile-store dependency. Revenue is
 * copied read-only from accepted revenue settlement facts supplied by the
 * caller; this ledger never writes the commercial settlement ledger, reviews,
 * KPI buckets or any XP/profile state. Negative profit therefore has no path to
 * XP, player level or a driving profile. Money is integer minor units in the
 * fictional currency `SDA` (100 minor units per major unit); the fixed tick rate
 * is 120 Hz and months follow the pure economy-clock calendar (30 simulated days
 * = 4,320,000 ticks by default).
 *
 * Per-ride cost entries are immutable and keyed idempotently by `rideId`:
 * exactly one entry per terminal ride with exactly four stable, versioned lines
 * (`ENERGY`, `MAINTENANCE`, `INCIDENT`, `SERVICE`). Each line stores the
 * category `costModelVersion` and schedule version that produced it; changing
 * the active cost schedule creates new versions for future entries and never
 * rewrites history. A duplicate delivery returns closed status `DUPLICATE`,
 * changes no cost/profit/revenue and does not advance the tick. Cost inputs are
 * explicit facts only (`plannedDistanceM` and `incidentCount`); no class or
 * driving-style multiplier is invented. Default `costs-sda-v1` calibration is
 * authored provisional data, not market-confirmed:
 * - ENERGY 60 SDA/km, MAINTENANCE 45 SDA/km, INCIDENT 2,500 SDA/incident,
 *   SERVICE 40 SDA/ride;
 * - monthly fixed INSURANCE 1,200 SDA, SALARIES 2,400 SDA, LICENSES 400 SDA;
 * - default initial cash 50,000 SDA (5,000,000 minor units).
 *
 * Cancellation without a passenger keeps the gross cost entry and adds an
 * explicit signed `SERVICE_NOT_DELIVERED` adjustment referencing the original
 * entry and SERVICE line; it never rewrites the gross line. Explicit refunds
 * and cost adjustments are separate signed entries referencing the original
 * entry, and cannot reduce an entry's net cost below zero. Fixed monthly
 * categories (`INSURANCE`, `SALARIES`, `LICENSES`) apply exactly once per
 * simulated month through an explicit monthly call; a zero-ride month with
 * fixed costs is a real `AVAILABLE` bucket with `terminalRides: 0` and negative
 * profit, while a missing/never-applied month stays `NO_DATA` with null values.
 *
 * Accounting: `netCost = grossCost + adjustments`; `profit = revenue - netCost`;
 * `cashBeforeInvestmentMinorUnits = max(0, initialCash + profit)`;
 * `cash = max(0, initialCash + profit - investments)`; negative operating cash
 * before the floor is reported separately as `uncoveredLossMinorUnits` instead
 * of being clamped away. Investments are separate immutable cash-outflow entries
 * with an investment model version; they are not an operating cost category,
 * do not reduce operating profit, refuse with `INSUFFICIENT_CASH` when cash
 * would go negative, and increment `investmentWrites` only when accepted.
 * Counters structurally report `historyScans: 0`, `xpWrites: 0`,
 * `economyWrites: 0` and `investmentWrites`; totals and months are incremental
 * without replaying or rescanning history. Registries are bounded FIFO with
 * closed `PERIOD_EVICTED`/`ENTRY_NOT_FOUND`/`ADJUSTMENT_EXCEEDS_COST`/
 * `INSUFFICIENT_CASH` refusals; snapshots are deep-frozen, versioned and
 * verified on restore, which rejects tampering/inconsistencies atomically.
 *
 * Contract: `createCompanyFinanceLedger(options)` (alias
 * `createCompanyFinance`) returns `recordRideCost`, `applyAdjustment`,
 * `applyFixedCosts` (alias `applyMonthlyFixedCosts`), `recordInvestment`,
 * `getEntry`, `entry`, `entries`, `entryReadModel`, `getAdjustment`,
 * `adjustments`, `adjustmentsFor`, `getInvestment`, `investments`, `getMonth`,
 * `readMonth`, `months`, `monthHistory`, `totals`, `readModel`, `setTick`,
 * `advanceTo`, `tick`, `registerCostSchedule`, `setActiveCostSchedule`,
 * `activeCostScheduleVersion`, `schedule`, `schedules`, `snapshot`, `restore`,
 * `reset`, `stats`, `dispose`. Pure identity helpers: `rideCostEntryIdFor`,
 * `rideCostKeyFor`, `rideCostLineIdFor`, `serviceNotDeliveredAdjustmentIdFor`,
 * `adjustmentKeyFor`, `fixedCostEntryIdFor`, `fixedCostLineIdFor`,
 * `investmentKeyFor`, `monthPeriodIdFor`. Pure schedule helpers:
 * `createCompanyCostSchedule`, `companyCostSchedulesEqual`.
 */

import {
  DEFAULT_ECONOMY_CLOCK_CONFIG,
  ECONOMY_CLOCK_TICK_HZ,
  createEconomyClockConfig,
  economyDateAtTick,
  economyMonthPeriodAtTick,
} from './economy-clock.js';
import {
  ECONOMY_CURRENCY,
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
} from './economy-tariff.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
  RIDE_STATES,
} from './ride-fsm.js';

export const COMPANY_FINANCE_VERSION = '326-company-finance-v1';
export const COMPANY_FINANCE_SCHEMA_VERSION = 1;
export const COMPANY_FINANCE_UNITS = 'SI';
export const COMPANY_FINANCE_TICK_HZ = ECONOMY_CLOCK_TICK_HZ;
export const COMPANY_FINANCE_CURRENCY = ECONOMY_CURRENCY;
export const COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR =
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR;
export const COMPANY_INVESTMENT_MODEL_VERSION = 'company-investment-v1';
export const COMPANY_COST_SCHEDULE_VERSION = 'costs-sda-v1';

/** Closed per-ride cost categories (exact line order stored on each entry). */
export const COMPANY_PER_RIDE_CATEGORIES = Object.freeze({
  ENERGY: 'ENERGY',
  MAINTENANCE: 'MAINTENANCE',
  INCIDENT: 'INCIDENT',
  SERVICE: 'SERVICE',
});
export const COMPANY_PER_RIDE_CATEGORY_LIST = Object.freeze([
  COMPANY_PER_RIDE_CATEGORIES.ENERGY,
  COMPANY_PER_RIDE_CATEGORIES.MAINTENANCE,
  COMPANY_PER_RIDE_CATEGORIES.INCIDENT,
  COMPANY_PER_RIDE_CATEGORIES.SERVICE,
]);
const PER_RIDE_CATEGORY_SET = new Set(COMPANY_PER_RIDE_CATEGORY_LIST);

/** Closed monthly fixed cost categories (exact line order when applied). */
export const COMPANY_FIXED_CATEGORIES = Object.freeze({
  INSURANCE: 'INSURANCE',
  SALARIES: 'SALARIES',
  LICENSES: 'LICENSES',
});
export const COMPANY_FIXED_CATEGORY_LIST = Object.freeze([
  COMPANY_FIXED_CATEGORIES.INSURANCE,
  COMPANY_FIXED_CATEGORIES.SALARIES,
  COMPANY_FIXED_CATEGORIES.LICENSES,
]);
const FIXED_CATEGORY_SET = new Set(COMPANY_FIXED_CATEGORY_LIST);

/** All seven operating cost categories (investment is never one of them). */
export const COMPANY_COST_CATEGORIES = Object.freeze({
  ...COMPANY_PER_RIDE_CATEGORIES,
  ...COMPANY_FIXED_CATEGORIES,
});
export const COMPANY_COST_CATEGORY_LIST = Object.freeze([
  ...COMPANY_PER_RIDE_CATEGORY_LIST,
  ...COMPANY_FIXED_CATEGORY_LIST,
]);

/** Closed signed cost adjustment causes. */
export const COMPANY_ADJUSTMENT_CAUSES = Object.freeze({
  SERVICE_NOT_DELIVERED: 'SERVICE_NOT_DELIVERED',
  EXPLICIT_REFUND: 'EXPLICIT_REFUND',
  COST_CORRECTION: 'COST_CORRECTION',
  GOODWILL_CREDIT: 'GOODWILL_CREDIT',
});
const ADJUSTMENT_CAUSE_SET = new Set(Object.values(COMPANY_ADJUSTMENT_CAUSES));
const MANUAL_ADJUSTMENT_CAUSE_SET = new Set([
  COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
  COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
  COMPANY_ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
]);

/** Closed separate investment kinds (never operating cost categories). */
export const COMPANY_INVESTMENT_KINDS = Object.freeze({
  GENERAL: 'GENERAL',
  VEHICLE_PURCHASE: 'VEHICLE_PURCHASE',
  COST_UPGRADE: 'COST_UPGRADE',
});
const INVESTMENT_KIND_SET = new Set(Object.values(COMPANY_INVESTMENT_KINDS));

/** Closed rounding modes declared by versioned cost schedules. */
export const COMPANY_ROUNDING_MODES = Object.freeze({
  HALF_UP: 'HALF_UP',
  HALF_EVEN: 'HALF_EVEN',
  CEIL: 'CEIL',
  FLOOR: 'FLOOR',
});
const ROUNDING_MODE_SET = new Set(Object.values(COMPANY_ROUNDING_MODES));

/** Closed result statuses for non-throwing ledger outcomes. */
export const COMPANY_RESULT_STATUSES = Object.freeze({
  RECORDED: 'RECORDED',
  APPLIED: 'APPLIED',
  DUPLICATE: 'DUPLICATE',
  REJECTED: 'REJECTED',
});

/** Closed non-throwing result reasons (duplicates and business refusals). */
export const COMPANY_RESULT_REASONS = Object.freeze({
  DUPLICATE: 'DUPLICATE',
  ENTRY_NOT_FOUND: 'ENTRY_NOT_FOUND',
  ADJUSTMENT_EXCEEDS_COST: 'ADJUSTMENT_EXCEEDS_COST',
  INSUFFICIENT_CASH: 'INSUFFICIENT_CASH',
  PERIOD_EVICTED: 'PERIOD_EVICTED',
});
const RESULT_REASON_SET = new Set(Object.values(COMPANY_RESULT_REASONS));

/** Closed schedule registration statuses. */
export const COMPANY_SCHEDULE_STATUSES = Object.freeze({
  REGISTERED: 'REGISTERED',
  EXISTING: 'EXISTING',
});

/** Structurally zero side effects on XP, profiles, levels, learning or economy. */
export const COMPANY_SIDE_EFFECTS = Object.freeze({
  historyScans: 0,
  xpWrites: 0,
  xpDebits: 0,
  xpCredits: 0,
  profileWrites: 0,
  levelWrites: 0,
  learningWrites: 0,
  economyWrites: 0,
});

/** Closed error reasons; thrown errors carry one of these codes. */
export const COMPANY_FINANCE_ERROR_REASONS = Object.freeze({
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
  INVALID_PASSENGER_FLAG: 'INVALID_PASSENGER_FLAG',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  AMOUNT_OVERFLOW: 'AMOUNT_OVERFLOW',
  INVALID_CURRENCY: 'INVALID_CURRENCY',
  INVALID_DISTANCE: 'INVALID_DISTANCE',
  INVALID_INCIDENT_COUNT: 'INVALID_INCIDENT_COUNT',
  INVALID_SCHEDULE: 'INVALID_SCHEDULE',
  INVALID_SCHEDULE_VERSION: 'INVALID_SCHEDULE_VERSION',
  INVALID_COST_MODEL_VERSION: 'INVALID_COST_MODEL_VERSION',
  INVALID_RATE: 'INVALID_RATE',
  INVALID_ROUNDING_MODE: 'INVALID_ROUNDING_MODE',
  SCHEDULE_VERSION_CONFLICT: 'SCHEDULE_VERSION_CONFLICT',
  SCHEDULE_LIMIT: 'SCHEDULE_LIMIT',
  UNKNOWN_SCHEDULE: 'UNKNOWN_SCHEDULE',
  INVALID_ADJUSTMENT_CAUSE: 'INVALID_ADJUSTMENT_CAUSE',
  ADJUSTMENT_ID_CONFLICT: 'ADJUSTMENT_ID_CONFLICT',
  INVESTMENT_ID_CONFLICT: 'INVESTMENT_ID_CONFLICT',
  INVALID_INVESTMENT_KIND: 'INVALID_INVESTMENT_KIND',
  INVALID_INVESTMENT_MODEL_VERSION: 'INVALID_INVESTMENT_MODEL_VERSION',
  INVALID_LINE: 'INVALID_LINE',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_CLOCK_CONFIG: 'INVALID_CLOCK_CONFIG',
  INVALID_CASH: 'INVALID_CASH',
  INVALID_HISTORY_WINDOW: 'INVALID_HISTORY_WINDOW',
  INVALID_LAST_RECORD: 'INVALID_LAST_RECORD',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  RESTORE_NOT_EMPTY: 'RESTORE_NOT_EMPTY',
  DISPOSED: 'DISPOSED',
});
const ERROR_REASON_SET = new Set(Object.values(COMPANY_FINANCE_ERROR_REASONS));

/** Bounds for schedules, registries, IDs, distances and money. */
export const COMPANY_FINANCE_LIMITS = Object.freeze({
  defaultMaxSchedules: 64,
  hardMaxSchedules: 256,
  defaultMaxMonths: 24,
  hardMaxMonths: 24,
  defaultMaxEntries: 4096,
  hardMaxEntries: 4096,
  defaultMaxAdjustments: 4096,
  hardMaxAdjustments: 4096,
  defaultMaxInvestments: 4096,
  hardMaxInvestments: 4096,
  defaultMaxIdempotencyKeys: 8192,
  hardMaxIdempotencyKeys: 8192,
  defaultMonthHistoryWindow: 12,
  maxMonthHistoryWindow: 24,
  maxIdCodeUnits: 512,
  maxGeneratedIdCodeUnits: 1024,
  maxPeriodIdCodeUnits: 2048,
  maxReferenceIdCodeUnits: 512,
  maxVersionCodeUnits: 128,
  maxDistanceM: 1_000_000,
  maxIncidentCount: 1_000_000,
  maxMinorUnits: 1_000_000_000_000_000,
});

export const COMPANY_FINANCE_DEFAULTS = Object.freeze({
  initialCashMinorUnits: 5_000_000,
  activeCostScheduleVersion: COMPANY_COST_SCHEDULE_VERSION,
  maxSchedules: COMPANY_FINANCE_LIMITS.defaultMaxSchedules,
  maxMonths: COMPANY_FINANCE_LIMITS.defaultMaxMonths,
  maxEntries: COMPANY_FINANCE_LIMITS.defaultMaxEntries,
  maxAdjustments: COMPANY_FINANCE_LIMITS.defaultMaxAdjustments,
  maxInvestments: COMPANY_FINANCE_LIMITS.defaultMaxInvestments,
  maxIdempotencyKeys: COMPANY_FINANCE_LIMITS.defaultMaxIdempotencyKeys,
  tick: 0,
  epochStartTick: 0,
  epochIndex: 0,
  investmentModelVersion: COMPANY_INVESTMENT_MODEL_VERSION,
});

export class CompanyFinanceError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'CompanyFinanceError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = COMPANY_FINANCE_ERROR_REASONS;
const LIMITS = COMPANY_FINANCE_LIMITS;
const MAX_MINOR = LIMITS.maxMinorUnits;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMPTY = Object.freeze([]);

const RIDE_TERMINAL_STATE_SET = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.FAILED,
  RIDE_STATES.CANCELLED,
]);
const FAILURE_REASON_SET = new Set(Object.values(RIDE_FAILURE_REASONS));
const CANCELLATION_REASON_SET = new Set(Object.values(RIDE_CANCELLATION_REASONS));

/* -------------------------------------------------------------------------- */
/* Closed key vocabularies                                                     */
/* -------------------------------------------------------------------------- */

const SCHEDULE_KEYS = Object.freeze([
  'costScheduleVersion',
  'currency',
  'roundingMode',
  'energyRateMinorUnitsPerKm',
  'energyCostModelVersion',
  'maintenanceRateMinorUnitsPerKm',
  'maintenanceCostModelVersion',
  'incidentRateMinorUnitsPerIncident',
  'incidentCostModelVersion',
  'serviceRateMinorUnitsPerRide',
  'serviceCostModelVersion',
  'insuranceMonthlyMinorUnits',
  'insuranceCostModelVersion',
  'salariesMonthlyMinorUnits',
  'salariesCostModelVersion',
  'licensesMonthlyMinorUnits',
  'licensesCostModelVersion',
]);
const SCHEDULE_KEY_SET = new Set(SCHEDULE_KEYS);

const OPTION_KEYS = Object.freeze([
  'costSchedules',
  'activeCostScheduleVersion',
  'initialCashMinorUnits',
  'clockConfig',
  'epochStartTick',
  'epochIndex',
  'tick',
  'maxSchedules',
  'maxMonths',
  'maxEntries',
  'maxAdjustments',
  'maxInvestments',
  'maxIdempotencyKeys',
]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const LINE_KEYS = Object.freeze([
  'lineId',
  'category',
  'costModelVersion',
  'quantity',
  'unit',
  'rateMinorUnits',
  'amountMinorUnits',
]);
const LINE_KEY_SET = new Set(LINE_KEYS);

const ENTRY_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'entryId',
  'idempotencyKey',
  'rideId',
  'settlementId',
  'pricingVersion',
  'terminalState',
  'terminalReason',
  'passengerAboard',
  'revenueMinorUnits',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'costScheduleVersion',
  'plannedDistanceM',
  'plannedDistanceMm',
  'incidentCount',
  'lines',
  'grossCostMinorUnits',
  'monthPeriodId',
]);
const ENTRY_KEY_SET = new Set(ENTRY_KEYS);

const ADJUSTMENT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'adjustmentId',
  'idempotencyKey',
  'entryId',
  'rideId',
  'lineId',
  'category',
  'cause',
  'amountMinorUnits',
  'automatic',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'costScheduleVersion',
  'costModelVersion',
]);
const ADJUSTMENT_KEY_SET = new Set(ADJUSTMENT_KEYS);

const INVESTMENT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'kind',
  'investmentId',
  'idempotencyKey',
  'tick',
  'currency',
  'currencyMinorUnitsPerMajor',
  'amountMinorUnits',
  'investmentModelVersion',
  'investmentKind',
  'referenceId',
  'monthPeriodId',
]);
const INVESTMENT_KEY_SET = new Set(INVESTMENT_KEYS);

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
  'cancelledWithoutPassengerRides',
  'energyCostMinorUnits',
  'maintenanceCostMinorUnits',
  'incidentCostMinorUnits',
  'serviceCostMinorUnits',
  'insuranceCostMinorUnits',
  'salariesCostMinorUnits',
  'licensesCostMinorUnits',
  'adjustmentMinorUnits',
  'adjustmentCount',
  'investmentsMinorUnits',
  'investmentCount',
  'fixedCostApplications',
  'fixedCostEntryId',
  'fixedCostsAppliedTick',
  'fixedCostScheduleVersion',
  'fixedCostLines',
]);
const BUCKET_SNAPSHOT_KEY_SET = new Set(BUCKET_SNAPSHOT_KEYS);

const TOTALS_ACC_KEYS = Object.freeze([
  'completedRides',
  'failedRides',
  'cancelledRides',
  'cancelledWithoutPassengerRides',
  'revenueMinorUnits',
  'energyCostMinorUnits',
  'maintenanceCostMinorUnits',
  'incidentCostMinorUnits',
  'serviceCostMinorUnits',
  'insuranceCostMinorUnits',
  'salariesCostMinorUnits',
  'licensesCostMinorUnits',
  'adjustmentMinorUnits',
  'investmentsMinorUnits',
  'adjustmentCount',
  'fixedCostApplications',
]);
const TOTALS_ACC_KEY_SET = new Set(TOTALS_ACC_KEYS);

const PER_RIDE_COST_ACC_KEYS = Object.freeze([
  'energyCostMinorUnits',
  'maintenanceCostMinorUnits',
  'incidentCostMinorUnits',
  'serviceCostMinorUnits',
]);
const FIXED_COST_ACC_KEYS = Object.freeze([
  'insuranceCostMinorUnits',
  'salariesCostMinorUnits',
  'licensesCostMinorUnits',
]);
const ALL_COST_ACC_KEYS = Object.freeze([
  ...PER_RIDE_COST_ACC_KEYS,
  ...FIXED_COST_ACC_KEYS,
]);
const RIDE_COUNT_ACC_KEYS = Object.freeze([
  'completedRides',
  'failedRides',
  'cancelledRides',
  'cancelledWithoutPassengerRides',
]);
const NON_NEGATIVE_TOTALS_KEYS = Object.freeze([
  ...RIDE_COUNT_ACC_KEYS,
  'revenueMinorUnits',
  ...ALL_COST_ACC_KEYS,
  'investmentsMinorUnits',
  'adjustmentCount',
  'fixedCostApplications',
]);

const COUNTER_KEYS = Object.freeze([
  'entriesAccepted',
  'entryDuplicates',
  'entriesRejected',
  'entriesEvicted',
  'adjustmentsAccepted',
  'automaticAdjustments',
  'adjustmentDuplicates',
  'adjustmentsRejected',
  'adjustmentsEvicted',
  'fixedMonthsApplied',
  'fixedMonthsDuplicated',
  'fixedMonthsRejected',
  'monthsCreated',
  'monthsEvicted',
  'investmentWrites',
  'investmentDuplicates',
  'investmentsRejected',
  'investmentsEvicted',
  'idempotencyKeysEvicted',
  'rejectedEntryNotFound',
  'rejectedAdjustmentExceedsCost',
  'rejectedInsufficientCash',
  'rejectedPeriodEvicted',
]);
const COUNTER_KEY_SET = new Set(COUNTER_KEYS);

const SNAPSHOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'units',
  'tickHz',
  'currency',
  'currencyMinorUnitsPerMajor',
  'initialCashMinorUnits',
  'tick',
  'calendar',
  'schedules',
  'activeCostScheduleVersion',
  'limits',
  'months',
  'entries',
  'entryNetAdjustments',
  'adjustments',
  'investments',
  'idempotency',
  'evictedThroughMonthIndex',
  'totals',
  'counters',
  'lastRefusal',
  'lastEviction',
  'historyScans',
  'xpWrites',
  'economyWrites',
  'investmentWrites',
  'sideEffects',
]);
const SNAPSHOT_KEY_SET = new Set(SNAPSHOT_KEYS);

const RIDE_COST_INPUT_KEYS = Object.freeze([
  'rideId',
  'tick',
  'state',
  'terminalState',
  'reason',
  'terminalReason',
  'passengerAboard',
  'revenueMinorUnits',
  'settlementId',
  'pricingVersion',
  'plannedDistanceM',
  'incidentCount',
  'currency',
  'currencyMinorUnitsPerMajor',
]);
const RIDE_COST_INPUT_KEY_SET = new Set(RIDE_COST_INPUT_KEYS);

const ADJUSTMENT_INPUT_KEYS = Object.freeze([
  'adjustmentId',
  'rideId',
  'amountMinorUnits',
  'cause',
  'tick',
  'lineId',
]);
const ADJUSTMENT_INPUT_KEY_SET = new Set(ADJUSTMENT_INPUT_KEYS);

const FIXED_COST_INPUT_KEYS = Object.freeze(['tick']);
const FIXED_COST_INPUT_KEY_SET = new Set(FIXED_COST_INPUT_KEYS);

const INVESTMENT_INPUT_KEYS = Object.freeze([
  'investmentId',
  'amountMinorUnits',
  'tick',
  'investmentModelVersion',
  'kind',
  'referenceId',
]);
const INVESTMENT_INPUT_KEY_SET = new Set(INVESTMENT_INPUT_KEYS);

const RESET_OPTION_KEYS = Object.freeze(['tick', 'preserveStats']);
const RESET_OPTION_KEY_SET = new Set(RESET_OPTION_KEYS);
const HISTORY_OPTION_KEYS = Object.freeze(['window', 'endTick']);
const HISTORY_OPTION_KEY_SET = new Set(HISTORY_OPTION_KEYS);
const READ_MODEL_OPTION_KEYS = Object.freeze(['months', 'tick']);
const READ_MODEL_OPTION_KEY_SET = new Set(READ_MODEL_OPTION_KEYS);

const RIDE_COST_IDEMPOTENCY_FINGERPRINT_KEYS = Object.freeze([
  'rideId',
  'terminalState',
  'terminalReason',
  'passengerAboard',
  'revenueMinorUnits',
  'plannedDistanceMm',
  'incidentCount',
  'settlementId',
  'pricingVersion',
]);
const RIDE_COST_IDEMPOTENCY_FINGERPRINT_KEY_SET = new Set(
  RIDE_COST_IDEMPOTENCY_FINGERPRINT_KEYS,
);

/* -------------------------------------------------------------------------- */
/* Authored provisional default cost schedule                                 */
/* -------------------------------------------------------------------------- */

/**
 * Authored provisional V1 calibration (PBI 326). These values are explicit
 * versioned proposals from ECONOMY.md §8.3, not market-confirmed rates. A
 * recalibration is a new `costScheduleVersion`; existing entries keep their
 * stored line versions and amounts.
 */
export const DEFAULT_COMPANY_COST_SCHEDULE = Object.freeze({
  costScheduleVersion: COMPANY_COST_SCHEDULE_VERSION,
  currency: COMPANY_FINANCE_CURRENCY,
  roundingMode: COMPANY_ROUNDING_MODES.HALF_UP,
  energyRateMinorUnitsPerKm: 6_000,
  energyCostModelVersion: 'energy-cost-v1',
  maintenanceRateMinorUnitsPerKm: 4_500,
  maintenanceCostModelVersion: 'maintenance-cost-v1',
  incidentRateMinorUnitsPerIncident: 250_000,
  incidentCostModelVersion: 'incident-cost-v1',
  serviceRateMinorUnitsPerRide: 4_000,
  serviceCostModelVersion: 'service-cost-v1',
  insuranceMonthlyMinorUnits: 120_000,
  insuranceCostModelVersion: 'insurance-cost-v1',
  salariesMonthlyMinorUnits: 240_000,
  salariesCostModelVersion: 'salaries-cost-v1',
  licensesMonthlyMinorUnits: 40_000,
  licensesCostModelVersion: 'licenses-cost-v1',
});

export const DEFAULT_COMPANY_COST_SCHEDULES = Object.freeze([
  DEFAULT_COMPANY_COST_SCHEDULE,
]);

export const DEFAULT_INVESTMENT_MODEL_VERSION = COMPANY_INVESTMENT_MODEL_VERSION;

/* -------------------------------------------------------------------------- */
/* Generic validation helpers                                                  */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  if (!ERROR_REASON_SET.has(reason)) {
    throw new Error(`unknown CompanyFinanceError reason ${reason}`);
  }
  throw new CompanyFinanceError(message, reason, details);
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

function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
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

function readId(value, path, maxLength = LIMITS.maxIdCodeUnits) {
  return readBoundedString(value, path, maxLength, ERROR_REASON.INVALID_ID);
}

function readOptionalId(value, path, maxLength = LIMITS.maxIdCodeUnits, reason = ERROR_REASON.INVALID_ID) {
  if (value === undefined || value === null) return null;
  return readBoundedString(value, path, maxLength, reason);
}

function readBoolean(value, path, reason = ERROR_REASON.INVALID_INPUT) {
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

function readSignedMinor(value, path, reason = ERROR_REASON.INVALID_AMOUNT, allowZero = false) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail(reason, `${path}: expected an integer minor-unit amount`);
  }
  if (!allowZero && value === 0) {
    fail(reason, `${path}: expected a non-zero signed minor-unit amount`);
  }
  if (Math.abs(value) > MAX_MINOR) {
    fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  }
  return value;
}

function readFiniteNonNegative(value, path, reason = ERROR_REASON.INVALID_INPUT, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    fail(reason, `${path}: expected a finite non-negative number within bounds`);
  }
  return value;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  if (!Object.isFrozen(value)) Object.freeze(value);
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
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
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
    if (error instanceof CompanyFinanceError) {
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
/* Schedule builders and exact deterministic cost calculations                */
/* -------------------------------------------------------------------------- */

function readRate(value, path, reason = ERROR_REASON.INVALID_RATE) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative integer minor-unit rate`);
  }
  if (value > MAX_MINOR) {
    fail(reason, `${path}: exceeds ${MAX_MINOR} minor units`);
  }
  return value;
}

function readCostModelVersion(value, path, reason = ERROR_REASON.INVALID_COST_MODEL_VERSION) {
  return readBoundedString(value, path, LIMITS.maxVersionCodeUnits, reason);
}

/**
 * Validate and normalize a versioned cost schedule. All rates are explicit
 * integer minor units; unknown fields, non-SDA currency, unknown rounding modes,
 * negative rates and non-versioned model identifiers are rejected.
 */
export function createCompanyCostSchedule(input) {
  inspectPlainRecord(input, 'schedule', ERROR_REASON.INVALID_SCHEDULE);
  checkAllowedKeys(input, SCHEDULE_KEY_SET, 'schedule');
  requireFields(input, [
    'costScheduleVersion',
    'energyRateMinorUnitsPerKm',
    'energyCostModelVersion',
    'maintenanceRateMinorUnitsPerKm',
    'maintenanceCostModelVersion',
    'incidentRateMinorUnitsPerIncident',
    'incidentCostModelVersion',
    'serviceRateMinorUnitsPerRide',
    'serviceCostModelVersion',
    'insuranceMonthlyMinorUnits',
    'insuranceCostModelVersion',
    'salariesMonthlyMinorUnits',
    'salariesCostModelVersion',
    'licensesMonthlyMinorUnits',
    'licensesCostModelVersion',
  ], 'schedule', ERROR_REASON.INVALID_SCHEDULE);
  const costScheduleVersion = readBoundedString(
    input.costScheduleVersion,
    'schedule.costScheduleVersion',
    LIMITS.maxVersionCodeUnits,
    ERROR_REASON.INVALID_SCHEDULE_VERSION,
  );
  let currency = COMPANY_FINANCE_CURRENCY;
  if (hasOwn(input, 'currency')) {
    if (input.currency !== COMPANY_FINANCE_CURRENCY) {
      fail(
        ERROR_REASON.INVALID_CURRENCY,
        `schedule.currency: only ${COMPANY_FINANCE_CURRENCY} is supported`,
      );
    }
    currency = input.currency;
  }
  let roundingMode = COMPANY_ROUNDING_MODES.HALF_UP;
  if (hasOwn(input, 'roundingMode')) {
    if (typeof input.roundingMode !== 'string' || !ROUNDING_MODE_SET.has(input.roundingMode)) {
      fail(ERROR_REASON.INVALID_ROUNDING_MODE, 'schedule.roundingMode: unknown rounding mode');
    }
    roundingMode = input.roundingMode;
  }
  return deepFreeze({
    costScheduleVersion,
    currency,
    roundingMode,
    energyRateMinorUnitsPerKm: readRate(
      input.energyRateMinorUnitsPerKm,
      'schedule.energyRateMinorUnitsPerKm',
    ),
    energyCostModelVersion: readCostModelVersion(
      input.energyCostModelVersion,
      'schedule.energyCostModelVersion',
    ),
    maintenanceRateMinorUnitsPerKm: readRate(
      input.maintenanceRateMinorUnitsPerKm,
      'schedule.maintenanceRateMinorUnitsPerKm',
    ),
    maintenanceCostModelVersion: readCostModelVersion(
      input.maintenanceCostModelVersion,
      'schedule.maintenanceCostModelVersion',
    ),
    incidentRateMinorUnitsPerIncident: readRate(
      input.incidentRateMinorUnitsPerIncident,
      'schedule.incidentRateMinorUnitsPerIncident',
    ),
    incidentCostModelVersion: readCostModelVersion(
      input.incidentCostModelVersion,
      'schedule.incidentCostModelVersion',
    ),
    serviceRateMinorUnitsPerRide: readRate(
      input.serviceRateMinorUnitsPerRide,
      'schedule.serviceRateMinorUnitsPerRide',
    ),
    serviceCostModelVersion: readCostModelVersion(
      input.serviceCostModelVersion,
      'schedule.serviceCostModelVersion',
    ),
    insuranceMonthlyMinorUnits: readRate(
      input.insuranceMonthlyMinorUnits,
      'schedule.insuranceMonthlyMinorUnits',
    ),
    insuranceCostModelVersion: readCostModelVersion(
      input.insuranceCostModelVersion,
      'schedule.insuranceCostModelVersion',
    ),
    salariesMonthlyMinorUnits: readRate(
      input.salariesMonthlyMinorUnits,
      'schedule.salariesMonthlyMinorUnits',
    ),
    salariesCostModelVersion: readCostModelVersion(
      input.salariesCostModelVersion,
      'schedule.salariesCostModelVersion',
    ),
    licensesMonthlyMinorUnits: readRate(
      input.licensesMonthlyMinorUnits,
      'schedule.licensesMonthlyMinorUnits',
    ),
    licensesCostModelVersion: readCostModelVersion(
      input.licensesCostModelVersion,
      'schedule.licensesCostModelVersion',
    ),
  });
}

/** Whether two normalized cost schedules are identical in every field. */
export function companyCostSchedulesEqual(left, right) {
  if (!left || !right) return false;
  for (const key of SCHEDULE_KEYS) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function roundRatio(numerator, denominator, mode) {
  if (denominator <= 0n) fail(ERROR_REASON.INVALID_INPUT, 'rounding: invalid denominator');
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  switch (mode) {
    case COMPANY_ROUNDING_MODES.FLOOR:
      return quotient;
    case COMPANY_ROUNDING_MODES.CEIL:
      return quotient + 1n;
    case COMPANY_ROUNDING_MODES.HALF_UP:
      return remainder * 2n >= denominator ? quotient + 1n : quotient;
    case COMPANY_ROUNDING_MODES.HALF_EVEN: {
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
  if (value < 0n || value > BigInt(MAX_MINOR) || value > BigInt(MAX_SAFE)) {
    fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}: exceeds safe minor-unit bounds`);
  }
  return Number(value);
}

function normalizeDistanceInput(value, path = 'plannedDistanceM', reason = ERROR_REASON.INVALID_DISTANCE) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(reason, `${path}: expected a finite non-negative number`);
  }
  if (value > LIMITS.maxDistanceM) {
    fail(reason, `${path}: exceeds ${LIMITS.maxDistanceM} m`);
  }
  const metres = value === 0 ? 0 : value;
  const millimetres = Math.round(metres * 1000);
  if (!Number.isSafeInteger(millimetres) || millimetres < 0) {
    fail(reason, `${path}: cannot be quantized to safe millimetres`);
  }
  return { metres, millimetres };
}

function readIncidentCount(value, path = 'incidentCount', reason = ERROR_REASON.INVALID_INCIDENT_COUNT) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, `${path}: expected a non-negative integer incident count`);
  }
  if (value > LIMITS.maxIncidentCount) {
    fail(reason, `${path}: exceeds ${LIMITS.maxIncidentCount} incidents`);
  }
  return value;
}

function buildDistanceLine({
  rideId,
  category,
  costModelVersion,
  rateMinorUnits,
  distanceMm,
  roundingMode,
}) {
  const amount = bigToMinor(
    roundRatio(BigInt(rateMinorUnits) * BigInt(distanceMm), 1_000_000n, roundingMode),
    `${category}CostMinorUnits`,
  );
  return deepFreeze({
    lineId: rideCostLineIdFor(rideId, category),
    category,
    costModelVersion,
    quantity: distanceMm / 1_000_000,
    unit: 'km',
    rateMinorUnits,
    amountMinorUnits: amount,
  });
}

function computeRideCostLines(schedule, {
  rideId,
  plannedDistanceMm,
  incidentCount,
}) {
  const energy = buildDistanceLine({
    rideId,
    category: COMPANY_PER_RIDE_CATEGORIES.ENERGY,
    costModelVersion: schedule.energyCostModelVersion,
    rateMinorUnits: schedule.energyRateMinorUnitsPerKm,
    distanceMm: plannedDistanceMm,
    roundingMode: schedule.roundingMode,
  });
  const maintenance = buildDistanceLine({
    rideId,
    category: COMPANY_PER_RIDE_CATEGORIES.MAINTENANCE,
    costModelVersion: schedule.maintenanceCostModelVersion,
    rateMinorUnits: schedule.maintenanceRateMinorUnitsPerKm,
    distanceMm: plannedDistanceMm,
    roundingMode: schedule.roundingMode,
  });
  const incidentAmount = bigToMinor(
    BigInt(schedule.incidentRateMinorUnitsPerIncident) * BigInt(incidentCount),
    'incidentCostMinorUnits',
  );
  const incident = deepFreeze({
    lineId: rideCostLineIdFor(rideId, COMPANY_PER_RIDE_CATEGORIES.INCIDENT),
    category: COMPANY_PER_RIDE_CATEGORIES.INCIDENT,
    costModelVersion: schedule.incidentCostModelVersion,
    quantity: incidentCount,
    unit: 'incident',
    rateMinorUnits: schedule.incidentRateMinorUnitsPerIncident,
    amountMinorUnits: incidentAmount,
  });
  const serviceAmount = bigToMinor(
    BigInt(schedule.serviceRateMinorUnitsPerRide),
    'serviceCostMinorUnits',
  );
  const service = deepFreeze({
    lineId: rideCostLineIdFor(rideId, COMPANY_PER_RIDE_CATEGORIES.SERVICE),
    category: COMPANY_PER_RIDE_CATEGORIES.SERVICE,
    costModelVersion: schedule.serviceCostModelVersion,
    quantity: 1,
    unit: 'ride',
    rateMinorUnits: schedule.serviceRateMinorUnitsPerRide,
    amountMinorUnits: serviceAmount,
  });
  const lines = freezeArray([energy, maintenance, incident, service]);
  let gross = 0;
  for (const line of lines) gross += line.amountMinorUnits;
  if (!Number.isSafeInteger(gross) || gross > MAX_MINOR) {
    fail(ERROR_REASON.AMOUNT_OVERFLOW, 'ride cost lines: gross cost exceeds minor-unit bounds');
  }
  return lines;
}

function computeFixedCostLines(schedule, periodId) {
  const entries = [
    [
      COMPANY_FIXED_CATEGORIES.INSURANCE,
      schedule.insuranceMonthlyMinorUnits,
      schedule.insuranceCostModelVersion,
    ],
    [
      COMPANY_FIXED_CATEGORIES.SALARIES,
      schedule.salariesMonthlyMinorUnits,
      schedule.salariesCostModelVersion,
    ],
    [
      COMPANY_FIXED_CATEGORIES.LICENSES,
      schedule.licensesMonthlyMinorUnits,
      schedule.licensesCostModelVersion,
    ],
  ];
  const lines = [];
  let gross = 0;
  for (const [category, amount, costModelVersion] of entries) {
    const line = deepFreeze({
      lineId: fixedCostLineIdFor(periodId, category),
      category,
      costModelVersion,
      quantity: 1,
      unit: 'month',
      rateMinorUnits: amount,
      amountMinorUnits: amount,
    });
    lines.push(line);
    gross += amount;
  }
  if (!Number.isSafeInteger(gross) || gross > MAX_MINOR) {
    fail(ERROR_REASON.AMOUNT_OVERFLOW, 'fixed cost lines: gross cost exceeds minor-unit bounds');
  }
  return freezeArray(lines);
}

/* -------------------------------------------------------------------------- */
/* Stable identities                                                          */
/* -------------------------------------------------------------------------- */

/** Stable immutable per-ride cost entry identity. */
export function rideCostEntryIdFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `company-cost-entry:${rideId}`;
}

/** Stable idempotency key for terminal per-ride cost ingestion. */
export function rideCostKeyFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `company-cost:${rideId}`;
}

/** Stable per-category line identity inside a ride cost entry. */
export function rideCostLineIdFor(rideIdInput, categoryInput) {
  const rideId = readId(rideIdInput, 'rideId');
  if (typeof categoryInput !== 'string' || !PER_RIDE_CATEGORY_SET.has(categoryInput)) {
    fail(ERROR_REASON.INVALID_LINE, 'category: expected a closed per-ride cost category');
  }
  return `company-cost-line:${rideId}:${categoryInput}`;
}

/** Stable adjustment identity for passenger-less cancellation service reversal. */
export function serviceNotDeliveredAdjustmentIdFor(rideIdInput) {
  const rideId = readId(rideIdInput, 'rideId');
  return `service-not-delivered:${rideId}`;
}

/** Stable idempotency key for an explicit cost adjustment. */
export function adjustmentKeyFor(adjustmentIdInput) {
  const adjustmentId = readBoundedString(
    adjustmentIdInput,
    'adjustmentId',
    LIMITS.maxGeneratedIdCodeUnits,
    ERROR_REASON.INVALID_ID,
  );
  return `company-adjustment:${adjustmentId}`;
}

/** Stable monthly fixed cost entry identity. */
export function fixedCostEntryIdFor(periodIdInput) {
  const periodId = readBoundedString(
    periodIdInput,
    'periodId',
    LIMITS.maxPeriodIdCodeUnits,
    ERROR_REASON.INVALID_ID,
  );
  return `company-fixed:${periodId}`;
}

/** Stable fixed-category line identity inside a simulated month. */
export function fixedCostLineIdFor(periodIdInput, categoryInput) {
  const periodId = readBoundedString(
    periodIdInput,
    'periodId',
    LIMITS.maxPeriodIdCodeUnits,
    ERROR_REASON.INVALID_ID,
  );
  if (typeof categoryInput !== 'string' || !FIXED_CATEGORY_SET.has(categoryInput)) {
    fail(ERROR_REASON.INVALID_LINE, 'category: expected a closed fixed cost category');
  }
  return `company-fixed-line:${periodId}:${categoryInput}`;
}

/** Stable idempotency key for a separate company investment. */
export function investmentKeyFor(investmentIdInput) {
  const investmentId = readId(investmentIdInput, 'investmentId');
  return `company-investment:${investmentId}`;
}

/** Stable period identity matching the economy-clock month descriptor. */
export function monthPeriodIdFor(period) {
  if (!isPlainObject(period)) {
    fail(ERROR_REASON.INVALID_INPUT, 'period: expected a month period descriptor');
  }
  if (typeof period.configId !== 'string' || period.configId.length === 0
    || !Number.isSafeInteger(period.epochIndex) || period.epochIndex < 0
    || !Number.isSafeInteger(period.periodIndex) || period.periodIndex < 0) {
    fail(ERROR_REASON.INVALID_INPUT, 'period: invalid month period identity');
  }
  return `month:${period.configId}:e${period.epochIndex}:m${period.periodIndex}`;
}

/* -------------------------------------------------------------------------- */
/* Period and counter helpers                                                 */
/* -------------------------------------------------------------------------- */

function monthPeriodFor(tick, clockConfig, epochStartTick, epochIndex) {
  const raw = economyMonthPeriodAtTick(tick, {
    config: clockConfig,
    epochStartTick,
    epochIndex,
  });
  // Month descriptors are canonical at the month start so a bucket's calendar
  // metadata never depends on which tick inside the month produced it.
  const periodIndex = raw.periodIndex;
  const dayIndex = periodIndex * clockConfig.daysPerMonth;
  return {
    periodId: monthPeriodIdFor(raw),
    kind: raw.kind,
    configId: raw.configId,
    economyClockVersion: raw.economyClockVersion,
    epochIndex: raw.epochIndex,
    periodIndex,
    startTick: raw.startTick,
    endTick: raw.endTick,
    durationTicks: raw.durationTicks,
    dayTicks: clockConfig.dayTicks,
    monthTicks: clockConfig.monthTicks,
    daysPerMonth: clockConfig.daysPerMonth,
    dayIndex,
    monthIndex: periodIndex,
    day: 1,
    month: periodIndex + 1,
    dayOfMonth: 1,
    dayNumber: dayIndex + 1,
    monthNumber: periodIndex + 1,
  };
}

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

function createTotalsAcc() {
  return {
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    cancelledWithoutPassengerRides: 0,
    revenueMinorUnits: 0,
    energyCostMinorUnits: 0,
    maintenanceCostMinorUnits: 0,
    incidentCostMinorUnits: 0,
    serviceCostMinorUnits: 0,
    insuranceCostMinorUnits: 0,
    salariesCostMinorUnits: 0,
    licensesCostMinorUnits: 0,
    adjustmentMinorUnits: 0,
    investmentsMinorUnits: 0,
    adjustmentCount: 0,
    fixedCostApplications: 0,
  };
}

function cloneTotalsAcc(source) {
  const out = {};
  for (const key of TOTALS_ACC_KEYS) out[key] = source[key];
  return out;
}

function sumCostCategories(source) {
  let perRide = 0;
  for (const key of PER_RIDE_COST_ACC_KEYS) perRide += source[key];
  let fixed = 0;
  for (const key of FIXED_COST_ACC_KEYS) fixed += source[key];
  return { perRide, fixed, gross: perRide + fixed };
}

function computeFinancials(acc, initialCashMinorUnits) {
  const gross = sumCostCategories(acc);
  const netCostMinorUnits = gross.gross + acc.adjustmentMinorUnits;
  const profitMinorUnits = acc.revenueMinorUnits - netCostMinorUnits;
  const operatingCash = initialCashMinorUnits + profitMinorUnits;
  const cashBeforeInvestmentMinorUnits = Math.max(0, operatingCash);
  const uncoveredLossMinorUnits = Math.max(0, -operatingCash);
  const cashMinorUnits = Math.max(0, operatingCash - acc.investmentsMinorUnits);
  return {
    grossPerRideCostMinorUnits: gross.perRide,
    grossFixedCostMinorUnits: gross.fixed,
    grossCostMinorUnits: gross.gross,
    netCostMinorUnits,
    profitMinorUnits,
    profitIsNegative: profitMinorUnits < 0,
    cashBeforeInvestmentMinorUnits,
    uncoveredLossMinorUnits,
    cashMinorUnits,
  };
}

function createBucket(period) {
  return {
    periodId: period.periodId,
    kind: 'MONTH',
    configId: period.configId,
    economyClockVersion: period.economyClockVersion,
    epochIndex: period.epochIndex,
    periodIndex: period.periodIndex,
    startTick: period.startTick,
    endTick: period.endTick,
    durationTicks: period.durationTicks,
    dayTicks: period.dayTicks,
    monthTicks: period.monthTicks,
    daysPerMonth: period.daysPerMonth,
    dayIndex: period.dayIndex,
    monthIndex: period.monthIndex,
    day: period.day,
    month: period.month,
    dayOfMonth: period.dayOfMonth,
    dayNumber: period.dayNumber,
    monthNumber: period.monthNumber,
    currency: COMPANY_FINANCE_CURRENCY,
    currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
    revenueMinorUnits: 0,
    completedRides: 0,
    failedRides: 0,
    cancelledRides: 0,
    cancelledWithoutPassengerRides: 0,
    energyCostMinorUnits: 0,
    maintenanceCostMinorUnits: 0,
    incidentCostMinorUnits: 0,
    serviceCostMinorUnits: 0,
    insuranceCostMinorUnits: 0,
    salariesCostMinorUnits: 0,
    licensesCostMinorUnits: 0,
    adjustmentMinorUnits: 0,
    adjustmentCount: 0,
    investmentsMinorUnits: 0,
    investmentCount: 0,
    fixedCostApplications: 0,
    fixedCostEntryId: null,
    fixedCostsAppliedTick: null,
    fixedCostScheduleVersion: null,
    fixedCostLines: [],
  };
}

function serializeBucket(bucket) {
  const out = {};
  for (const key of BUCKET_SNAPSHOT_KEYS) {
    if (key === 'fixedCostLines') {
      out.fixedCostLines = bucket.fixedCostLines.map((line) => ({ ...line }));
    } else {
      out[key] = bucket[key];
    }
  }
  return out;
}

function completenessFieldsFor(source, reportTick) {
  const observedTicks = Math.max(
    0,
    Math.min(reportTick, source.endTick) - source.startTick,
  );
  const partial = reportTick < source.endTick;
  return {
    completeness: partial ? 'PARTIAL' : 'COMPLETE',
    partial,
    comparableAsFullMonth: !partial,
    observedTicks,
    observedSeconds: observedTicks / COMPANY_FINANCE_TICK_HZ,
    observedDays: observedTicks / source.dayTicks,
    dayTicks: source.dayTicks,
    monthTicks: source.monthTicks,
    daysPerMonth: source.daysPerMonth,
    monthDays: source.daysPerMonth,
    monthSeconds: source.monthTicks / COMPANY_FINANCE_TICK_HZ,
  };
}

function periodMetadataFrom(source) {
  return {
    periodId: source.periodId,
    kind: 'MONTH',
    economyClockVersion: source.economyClockVersion,
    configId: source.configId,
    epochIndex: source.epochIndex,
    periodIndex: source.periodIndex,
    startTick: source.startTick,
    endTick: source.endTick,
    durationTicks: source.durationTicks,
    dayTicks: source.dayTicks,
    monthTicks: source.monthTicks,
    daysPerMonth: source.daysPerMonth,
    dayIndex: source.dayIndex,
    monthIndex: source.monthIndex,
    day: source.day,
    month: source.month,
    dayOfMonth: source.dayOfMonth,
    dayNumber: source.dayNumber,
    monthNumber: source.monthNumber,
    currency: COMPANY_FINANCE_CURRENCY,
    currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
  };
}

/* -------------------------------------------------------------------------- */
/* Company finance ledger factory                                             */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure deterministic company finance ledger. Options:
 * `costSchedules` (non-empty versioned schedule array), `activeCostScheduleVersion`,
 * `initialCashMinorUnits`, `clockConfig`, `epochStartTick`, `epochIndex`, `tick`,
 * `maxSchedules`, `maxMonths`, `maxEntries`, `maxAdjustments`,
 * `maxInvestments`, `maxIdempotencyKeys`.
 */
export function createCompanyFinanceLedger(optionsInput = {}) {
  const options = optionsInput === undefined ? {} : optionsInput;
  inspectPlainRecord(options, 'options', ERROR_REASON.INVALID_OPTIONS);
  checkAllowedKeys(options, OPTION_KEY_SET, 'options', ERROR_REASON.INVALID_OPTIONS);
  const hasOption = (key) => hasOwn(options, key);

  let initialConfig;
  if (hasOption('clockConfig')) {
    try {
      initialConfig = createEconomyClockConfig(options.clockConfig);
    } catch (error) {
      fail(ERROR_REASON.INVALID_CLOCK_CONFIG, `options.clockConfig: ${error.message}`);
    }
  } else {
    initialConfig = DEFAULT_ECONOMY_CLOCK_CONFIG;
  }
  const initialEpochStartTick = hasOption('epochStartTick')
    ? readNonNegativeSafeInteger(options.epochStartTick, 'options.epochStartTick', ERROR_REASON.INVALID_TICK)
    : COMPANY_FINANCE_DEFAULTS.epochStartTick;
  const initialEpochIndex = hasOption('epochIndex')
    ? readNonNegativeSafeInteger(options.epochIndex, 'options.epochIndex', ERROR_REASON.INVALID_TICK)
    : COMPANY_FINANCE_DEFAULTS.epochIndex;
  const initialTick = hasOption('tick')
    ? readNonNegativeSafeInteger(options.tick, 'options.tick', ERROR_REASON.INVALID_TICK)
    : initialEpochStartTick;
  if (initialTick < initialEpochStartTick) {
    fail(ERROR_REASON.INVALID_TICK, 'options.tick: precedes epochStartTick');
  }

  const maxSchedules = hasOption('maxSchedules')
    ? readPositiveSafeInteger(options.maxSchedules, 'options.maxSchedules', ERROR_REASON.INVALID_LIMIT)
    : COMPANY_FINANCE_DEFAULTS.maxSchedules;
  if (maxSchedules > LIMITS.hardMaxSchedules) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxSchedules: maximum is ${LIMITS.hardMaxSchedules}`);
  }
  const maxMonths = hasOption('maxMonths')
    ? readPositiveSafeInteger(options.maxMonths, 'options.maxMonths', ERROR_REASON.INVALID_LIMIT)
    : COMPANY_FINANCE_DEFAULTS.maxMonths;
  if (maxMonths > LIMITS.hardMaxMonths) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxMonths: maximum is ${LIMITS.hardMaxMonths}`);
  }
  const maxEntries = hasOption('maxEntries')
    ? readPositiveSafeInteger(options.maxEntries, 'options.maxEntries', ERROR_REASON.INVALID_LIMIT)
    : COMPANY_FINANCE_DEFAULTS.maxEntries;
  if (maxEntries > LIMITS.hardMaxEntries) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxEntries: maximum is ${LIMITS.hardMaxEntries}`);
  }
  const maxAdjustments = hasOption('maxAdjustments')
    ? readPositiveSafeInteger(options.maxAdjustments, 'options.maxAdjustments', ERROR_REASON.INVALID_LIMIT)
    : COMPANY_FINANCE_DEFAULTS.maxAdjustments;
  if (maxAdjustments > LIMITS.hardMaxAdjustments) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxAdjustments: maximum is ${LIMITS.hardMaxAdjustments}`);
  }
  const maxInvestments = hasOption('maxInvestments')
    ? readPositiveSafeInteger(options.maxInvestments, 'options.maxInvestments', ERROR_REASON.INVALID_LIMIT)
    : COMPANY_FINANCE_DEFAULTS.maxInvestments;
  if (maxInvestments > LIMITS.hardMaxInvestments) {
    fail(ERROR_REASON.INVALID_LIMIT, `options.maxInvestments: maximum is ${LIMITS.hardMaxInvestments}`);
  }
  const maxIdempotencyKeys = hasOption('maxIdempotencyKeys')
    ? readPositiveSafeInteger(
      options.maxIdempotencyKeys,
      'options.maxIdempotencyKeys',
      ERROR_REASON.INVALID_LIMIT,
    )
    : COMPANY_FINANCE_DEFAULTS.maxIdempotencyKeys;
  if (maxIdempotencyKeys > LIMITS.hardMaxIdempotencyKeys) {
    fail(
      ERROR_REASON.INVALID_LIMIT,
      `options.maxIdempotencyKeys: maximum is ${LIMITS.hardMaxIdempotencyKeys}`,
    );
  }
  const initialCashMinorUnits = hasOption('initialCashMinorUnits')
    ? readMinorNonNegative(
      options.initialCashMinorUnits,
      'options.initialCashMinorUnits',
      ERROR_REASON.INVALID_CASH,
    )
    : COMPANY_FINANCE_DEFAULTS.initialCashMinorUnits;

  let initialSchedules;
  if (hasOption('costSchedules')) {
    if (!Array.isArray(options.costSchedules) || options.costSchedules.length === 0) {
      fail(ERROR_REASON.INVALID_OPTIONS, 'options.costSchedules: expected a non-empty array');
    }
    if (options.costSchedules.length > maxSchedules) {
      fail(ERROR_REASON.SCHEDULE_LIMIT, 'options.costSchedules: exceeds schedule capacity');
    }
    initialSchedules = [];
    const seen = new Map();
    for (let index = 0; index < options.costSchedules.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(options.costSchedules, index)) {
        fail(ERROR_REASON.INVALID_SCHEDULE, `options.costSchedules[${index}]: sparse array`);
      }
      const schedule = createCompanyCostSchedule(options.costSchedules[index]);
      const existing = seen.get(schedule.costScheduleVersion);
      if (existing) {
        if (companyCostSchedulesEqual(existing, schedule)) continue;
        fail(
          ERROR_REASON.SCHEDULE_VERSION_CONFLICT,
          `options.costSchedules: conflicting duplicate costScheduleVersion ${schedule.costScheduleVersion}`,
        );
      }
      seen.set(schedule.costScheduleVersion, schedule);
      initialSchedules.push(schedule);
    }
  } else {
    initialSchedules = [createCompanyCostSchedule(DEFAULT_COMPANY_COST_SCHEDULE)];
  }
  const initialScheduleMap = new Map(initialSchedules.map((item) => [item.costScheduleVersion, item]));
  let initialActive;
  if (hasOption('activeCostScheduleVersion')) {
    const version = readBoundedString(
      options.activeCostScheduleVersion,
      'options.activeCostScheduleVersion',
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.INVALID_SCHEDULE_VERSION,
    );
    if (!initialScheduleMap.has(version)) {
      fail(ERROR_REASON.UNKNOWN_SCHEDULE, `options.activeCostScheduleVersion: unknown schedule ${version}`);
    }
    initialActive = version;
  } else if (initialScheduleMap.has(DEFAULT_COMPANY_COST_SCHEDULE.costScheduleVersion)) {
    initialActive = DEFAULT_COMPANY_COST_SCHEDULE.costScheduleVersion;
  } else {
    initialActive = initialSchedules[0].costScheduleVersion;
  }

  const limitsSnapshot = Object.freeze({
    maxSchedules,
    maxMonths,
    maxEntries,
    maxAdjustments,
    maxInvestments,
    maxIdempotencyKeys,
  });

  let config = initialConfig;
  let epochStartTick = initialEpochStartTick;
  let epochIndex = initialEpochIndex;
  let tickVar = initialTick;
  let scheduleMap = new Map(initialScheduleMap);
  let scheduleList = initialSchedules.slice();
  let activeCostScheduleVersion = initialActive;
  let monthBuckets = new Map();
  let monthOrder = [];
  let entriesByRide = new Map();
  let entryOrder = [];
  let entryNetAdjustments = new Map();
  let adjustmentsById = new Map();
  let adjustmentsByRide = new Map();
  let adjustmentOrder = [];
  let investmentsById = new Map();
  let investmentOrder = [];
  let idempotency = new Map();
  let idempotencyOrder = [];
  let evictedThroughMonthIndex = -1;
  let totalsAcc = createTotalsAcc();
  let counters = createCounters();
  let lastRefusal = null;
  let lastEviction = null;
  let disposed = false;

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Company finance ledger disposed');
  }

  function ownershipFields() {
    return {
      historyScans: 0,
      xpWrites: 0,
      economyWrites: 0,
      investmentWrites: disposed ? 0 : counters.investmentWrites,
      sideEffects: COMPANY_SIDE_EFFECTS,
    };
  }

  function baseFields(kind) {
    return {
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      tickHz: COMPANY_FINANCE_TICK_HZ,
      kind,
    };
  }

  function recordBaseFields(kind) {
    return {
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      kind,
    };
  }

  function calendarOptions() {
    return { config, epochStartTick, epochIndex };
  }

  function monthPeriodAt(tickInput) {
    const tick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
    if (tick < epochStartTick) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes epochStartTick');
    }
    try {
      return monthPeriodFor(tick, config, epochStartTick, epochIndex);
    } catch (error) {
      fail(ERROR_REASON.INVALID_TICK, `tick: ${error.message}`);
    }
  }

  function slotMonthPeriod(index) {
    const startTick = epochStartTick + index * config.monthTicks;
    if (!Number.isSafeInteger(startTick)) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'month period start tick exceeds safe integer bounds');
    }
    return monthPeriodFor(startTick, config, epochStartTick, epochIndex);
  }

  function resolveQueryTick(input) {
    if (input === undefined) return tickVar;
    const value = readNonNegativeSafeInteger(input, 'tick', ERROR_REASON.INVALID_TICK);
    if (value < epochStartTick) fail(ERROR_REASON.STALE_TICK, 'tick: precedes epochStartTick');
    return value;
  }

  function setLastRefusal(kind, reason, extra = {}) {
    lastRefusal = deepFreeze({ kind, reason, ...extra });
  }

  /* ---- Idempotency / registry helpers ---- */

  function addIdempotency(key, record) {
    if (!idempotency.has(key)) {
      idempotencyOrder.push(key);
    }
    idempotency.set(key, deepFreeze(record));
    while (idempotencyOrder.length > maxIdempotencyKeys) {
      const evicted = idempotencyOrder.shift();
      idempotency.delete(evicted);
      counters.idempotencyKeysEvicted += 1;
    }
  }

  function adjustmentsForInternal(rideId) {
    const list = adjustmentsByRide.get(rideId);
    return list && list.length > 0 ? freezeArray(list) : EMPTY;
  }

  function addAdjustmentRecord(adjustment) {
    adjustmentsById.set(adjustment.adjustmentId, adjustment);
    adjustmentOrder.push(adjustment.adjustmentId);
    let list = adjustmentsByRide.get(adjustment.rideId);
    if (!list) {
      list = [];
      adjustmentsByRide.set(adjustment.rideId, list);
    }
    list.push(adjustment);
    while (adjustmentOrder.length > maxAdjustments) {
      const evictedId = adjustmentOrder.shift();
      const evicted = adjustmentsById.get(evictedId);
      adjustmentsById.delete(evictedId);
      if (evicted) {
        const rideList = adjustmentsByRide.get(evicted.rideId);
        if (rideList) {
          const index = rideList.findIndex((item) => item.adjustmentId === evictedId);
          if (index >= 0) rideList.splice(index, 1);
          if (rideList.length === 0) adjustmentsByRide.delete(evicted.rideId);
        }
      }
      counters.adjustmentsEvicted += 1;
    }
  }

  function addEntryRecord(entry) {
    entriesByRide.set(entry.rideId, entry);
    entryOrder.push(entry.rideId);
    entryNetAdjustments.set(entry.rideId, 0);
    while (entryOrder.length > maxEntries) {
      const evictedRideId = entryOrder.shift();
      entriesByRide.delete(evictedRideId);
      entryNetAdjustments.delete(evictedRideId);
      adjustmentsByRide.delete(evictedRideId);
      counters.entriesEvicted += 1;
    }
  }

  function addInvestmentRecord(investment) {
    investmentsById.set(investment.investmentId, investment);
    investmentOrder.push(investment.investmentId);
    while (investmentOrder.length > maxInvestments) {
      const evictedId = investmentOrder.shift();
      investmentsById.delete(evictedId);
      counters.investmentsEvicted += 1;
    }
  }

  function createMonthBucket(period) {
    const bucket = createBucket(period);
    monthBuckets.set(period.periodId, bucket);
    monthOrder.push(period.periodId);
    monthOrder.sort((left, right) => {
      const a = monthBuckets.get(left);
      const b = monthBuckets.get(right);
      if (!a || !b) return 0;
      if (a.startTick !== b.startTick) return a.startTick - b.startTick;
      return a.periodId < b.periodId ? -1 : a.periodId > b.periodId ? 1 : 0;
    });
    counters.monthsCreated += 1;
    return bucket;
  }

  function enforceMonthCapacity() {
    while (monthOrder.length > maxMonths) {
      const periodId = monthOrder.shift();
      const bucket = monthBuckets.get(periodId);
      monthBuckets.delete(periodId);
      if (bucket) {
        if (bucket.periodIndex > evictedThroughMonthIndex) {
          evictedThroughMonthIndex = bucket.periodIndex;
        }
        lastEviction = deepFreeze({
          kind: 'MONTH',
          periodId,
          periodIndex: bucket.periodIndex,
          reason: 'CAPACITY',
        });
      }
      counters.monthsEvicted += 1;
    }
  }

  function ensureMonthBucket(period) {
    const existing = monthBuckets.get(period.periodId);
    if (existing) return existing;
    return createMonthBucket(period);
  }

  function checkNonNegativeTotalOverflow(field, nextValue, path) {
    if (!Number.isSafeInteger(nextValue) || nextValue < 0 || nextValue > MAX_MINOR) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}.${field}: exceeds minor-unit bounds`);
    }
  }

  function checkSignedTotalOverflow(field, nextValue, path) {
    if (!Number.isSafeInteger(nextValue) || Math.abs(nextValue) > MAX_MINOR) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, `${path}.${field}: exceeds signed minor-unit bounds`);
    }
  }

  function assertFinancialTotalsIntegrity(source, path = 'totals') {
    for (const key of TOTALS_ACC_KEYS) {
      if (key === 'adjustmentMinorUnits') {
        checkSignedTotalOverflow(key, source[key], path);
      } else {
        checkNonNegativeTotalOverflow(key, source[key], path);
      }
    }
    if (source.cancelledWithoutPassengerRides > source.cancelledRides) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cancelledWithoutPassengerRides: exceeds cancelledRides`);
    }
  }

  /* ---- Event normalization ---- */

  function conflictFingerprintForEntry(entry) {
    return {
      rideId: entry.rideId,
      terminalState: entry.terminalState,
      terminalReason: entry.terminalReason,
      passengerAboard: entry.passengerAboard,
      revenueMinorUnits: entry.revenueMinorUnits,
      plannedDistanceMm: entry.plannedDistanceMm,
      incidentCount: entry.incidentCount,
      settlementId: entry.settlementId,
      pricingVersion: entry.pricingVersion,
    };
  }

  function readStateReason(record, path) {
    const hasState = hasOwn(record, 'terminalState');
    const hasShortState = hasOwn(record, 'state');
    if (!hasState && !hasShortState) {
      fail(ERROR_REASON.MISSING_FIELD, `${path}.state: is required`);
    }
    if (hasState && hasShortState && record.terminalState !== record.state) {
      fail(ERROR_REASON.INVALID_STATE, `${path}: terminalState and state disagree`);
    }
    const state = hasState ? record.terminalState : record.state;
    if (typeof state !== 'string' || !RIDE_TERMINAL_STATE_SET.has(state)) {
      fail(ERROR_REASON.INVALID_STATE, `${path}.state: expected COMPLETED, FAILED or CANCELLED`);
    }
    const hasReason = hasOwn(record, 'terminalReason');
    const hasShortReason = hasOwn(record, 'reason');
    if (hasReason && hasShortReason && record.terminalReason !== record.reason) {
      fail(ERROR_REASON.INVALID_REASON, `${path}: terminalReason and reason disagree`);
    }
    const rawReason = hasReason ? record.terminalReason : hasShortReason ? record.reason : null;
    if (state === RIDE_STATES.COMPLETED) {
      if (rawReason !== null && rawReason !== undefined) {
        fail(ERROR_REASON.INVALID_REASON, `${path}.reason: COMPLETED must not carry a reason`);
      }
      return { state, reason: null };
    }
    const reasonSet = state === RIDE_STATES.FAILED
      ? FAILURE_REASON_SET
      : CANCELLATION_REASON_SET;
    if (typeof rawReason !== 'string' || !reasonSet.has(rawReason)) {
      fail(ERROR_REASON.INVALID_REASON, `${path}.reason: expected a closed ${state} reason`);
    }
    return { state, reason: rawReason };
  }

  function normalizeRideCostInput(input) {
    inspectPlainRecord(input, 'rideCost', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, RIDE_COST_INPUT_KEY_SET, 'rideCost');
    requireFields(input, [
      'rideId',
      'tick',
      'passengerAboard',
      'revenueMinorUnits',
      'plannedDistanceM',
    ], 'rideCost');
    const rideId = readId(input.rideId, 'rideCost.rideId');
    const tick = readNonNegativeSafeInteger(input.tick, 'rideCost.tick', ERROR_REASON.INVALID_TICK);
    const { state, reason } = readStateReason(input, 'rideCost');
    const passengerAboard = readBoolean(
      input.passengerAboard,
      'rideCost.passengerAboard',
      ERROR_REASON.INVALID_PASSENGER_FLAG,
    );
    const revenueMinorUnits = readMinorNonNegative(
      input.revenueMinorUnits,
      'rideCost.revenueMinorUnits',
    );
    if (hasOwn(input, 'currency') && input.currency !== COMPANY_FINANCE_CURRENCY) {
      fail(ERROR_REASON.INVALID_CURRENCY, `rideCost.currency: expected ${COMPANY_FINANCE_CURRENCY}`);
    }
    if (hasOwn(input, 'currencyMinorUnitsPerMajor')
      && input.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(
        ERROR_REASON.INVALID_CURRENCY,
        `rideCost.currencyMinorUnitsPerMajor: expected ${COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR}`,
      );
    }
    const settlementId = hasOwn(input, 'settlementId')
      ? readBoundedString(
        input.settlementId,
        'rideCost.settlementId',
        LIMITS.maxGeneratedIdCodeUnits,
        ERROR_REASON.INVALID_ID,
      )
      : `ride-settlement:${rideId}`;
    let pricingVersion = null;
    if (hasOwn(input, 'pricingVersion') && input.pricingVersion !== null) {
      pricingVersion = readBoundedString(
        input.pricingVersion,
        'rideCost.pricingVersion',
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.INVALID_SCHEDULE_VERSION,
      );
    }
    const distance = normalizeDistanceInput(input.plannedDistanceM, 'rideCost.plannedDistanceM');
    let incidentCount = 0;
    if (hasOwn(input, 'incidentCount') && input.incidentCount !== null) {
      incidentCount = readIncidentCount(input.incidentCount, 'rideCost.incidentCount');
    }
    const plannedDistanceMm = distance.millimetres;
    const plannedDistanceM = distance.metres;
    return {
      rideId,
      tick,
      terminalState: state,
      terminalReason: reason,
      passengerAboard,
      revenueMinorUnits,
      settlementId,
      pricingVersion,
      plannedDistanceM,
      plannedDistanceMm,
      incidentCount,
      fingerprint: {
        rideId,
        terminalState: state,
        terminalReason: reason,
        passengerAboard,
        revenueMinorUnits,
        plannedDistanceMm,
        incidentCount,
        settlementId,
        pricingVersion,
      },
    };
  }

  function normalizeAdjustmentInput(input) {
    inspectPlainRecord(input, 'adjustment', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, ADJUSTMENT_INPUT_KEY_SET, 'adjustment');
    requireFields(input, [
      'adjustmentId',
      'rideId',
      'amountMinorUnits',
      'cause',
      'tick',
    ], 'adjustment');
    const adjustmentId = readId(input.adjustmentId, 'adjustment.adjustmentId');
    const rideId = readId(input.rideId, 'adjustment.rideId');
    const amountMinorUnits = readSignedMinor(input.amountMinorUnits, 'adjustment.amountMinorUnits');
    const cause = input.cause;
    if (typeof cause !== 'string' || !ADJUSTMENT_CAUSE_SET.has(cause)) {
      fail(ERROR_REASON.INVALID_ADJUSTMENT_CAUSE, 'adjustment.cause: unknown adjustment cause');
    }
    if (cause === COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED) {
      fail(
        ERROR_REASON.INVALID_ADJUSTMENT_CAUSE,
        'adjustment.cause: SERVICE_NOT_DELIVERED is ledger-owned for passenger-less cancellations',
      );
    }
    if (cause === COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND && amountMinorUnits > 0) {
      fail(ERROR_REASON.INVALID_AMOUNT, 'adjustment.amountMinorUnits: an explicit refund must be negative');
    }
    const tick = readNonNegativeSafeInteger(input.tick, 'adjustment.tick', ERROR_REASON.INVALID_TICK);
    const lineId = hasOwn(input, 'lineId')
      ? readOptionalId(input.lineId, 'adjustment.lineId', LIMITS.maxGeneratedIdCodeUnits)
      : null;
    return {
      adjustmentId,
      rideId,
      entryId: rideCostEntryIdFor(rideId),
      amountMinorUnits,
      cause,
      tick,
      lineId,
      fingerprint: {
        adjustmentId,
        rideId,
        entryId: rideCostEntryIdFor(rideId),
        lineId,
        cause,
        amountMinorUnits,
        automatic: false,
        tick,
      },
    };
  }

  function normalizeFixedCostInput(input) {
    inspectPlainRecord(input, 'fixedCost', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, FIXED_COST_INPUT_KEY_SET, 'fixedCost');
    requireFields(input, ['tick'], 'fixedCost');
    const tick = readNonNegativeSafeInteger(input.tick, 'fixedCost.tick', ERROR_REASON.INVALID_TICK);
    return { tick };
  }

  function normalizeInvestmentInput(input) {
    inspectPlainRecord(input, 'investment', ERROR_REASON.INVALID_INPUT);
    checkAllowedKeys(input, INVESTMENT_INPUT_KEY_SET, 'investment');
    requireFields(input, ['investmentId', 'amountMinorUnits', 'tick'], 'investment');
    const investmentId = readId(input.investmentId, 'investment.investmentId');
    const amountMinorUnits = readMinorNonNegative(
      input.amountMinorUnits,
      'investment.amountMinorUnits',
    );
    if (amountMinorUnits === 0) {
      fail(ERROR_REASON.INVALID_AMOUNT, 'investment.amountMinorUnits: must be positive');
    }
    const tick = readNonNegativeSafeInteger(input.tick, 'investment.tick', ERROR_REASON.INVALID_TICK);
    let investmentModelVersion = COMPANY_INVESTMENT_MODEL_VERSION;
    if (hasOwn(input, 'investmentModelVersion')) {
      investmentModelVersion = readBoundedString(
        input.investmentModelVersion,
        'investment.investmentModelVersion',
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.INVALID_INVESTMENT_MODEL_VERSION,
      );
    }
    let kind = COMPANY_INVESTMENT_KINDS.GENERAL;
    if (hasOwn(input, 'kind')) {
      if (typeof input.kind !== 'string' || !INVESTMENT_KIND_SET.has(input.kind)) {
        fail(ERROR_REASON.INVALID_INVESTMENT_KIND, 'investment.kind: unknown investment kind');
      }
      kind = input.kind;
    }
    const referenceId = hasOwn(input, 'referenceId')
      ? readOptionalId(input.referenceId, 'investment.referenceId', LIMITS.maxReferenceIdCodeUnits)
      : null;
    return {
      investmentId,
      amountMinorUnits,
      tick,
      investmentModelVersion,
      kind,
      referenceId,
      fingerprint: {
        investmentId,
        amountMinorUnits,
        investmentModelVersion,
        investmentKind: kind,
        referenceId,
      },
    };
  }

  /* ---- Snapshot shape helpers ---- */

  function isFreshState() {
    if (monthBuckets.size !== 0 || monthOrder.length !== 0) return false;
    if (entriesByRide.size !== 0 || entryOrder.length !== 0 || entryNetAdjustments.size !== 0) {
      return false;
    }
    if (adjustmentsById.size !== 0 || adjustmentsByRide.size !== 0 || adjustmentOrder.length !== 0) {
      return false;
    }
    if (investmentsById.size !== 0 || investmentOrder.length !== 0) return false;
    if (idempotency.size !== 0 || idempotencyOrder.length !== 0) return false;
    if (evictedThroughMonthIndex !== -1) return false;
    if (lastRefusal !== null || lastEviction !== null) return false;
    if (tickVar !== initialTick) return false;
    if (config.configId !== initialConfig.configId
      || config.clockVersion !== initialConfig.clockVersion
      || epochStartTick !== initialEpochStartTick
      || epochIndex !== initialEpochIndex) {
      return false;
    }
    if (scheduleList.length !== initialSchedules.length
      || activeCostScheduleVersion !== initialActive) {
      return false;
    }
    for (let index = 0; index < scheduleList.length; index += 1) {
      if (!companyCostSchedulesEqual(scheduleList[index], initialSchedules[index])) return false;
    }
    for (const key of TOTALS_ACC_KEYS) {
      if (totalsAcc[key] !== 0) return false;
    }
    for (const key of COUNTER_KEYS) {
      if (counters[key] !== 0) return false;
    }
    return true;
  }

  function serializeIdempotency() {
    const out = [];
    for (const key of idempotencyOrder) {
      const record = idempotency.get(key);
      if (record) out.push({ key, record });
    }
    return out;
  }

  function snapshot() {
    assertLive();
    const months = [];
    for (const periodId of monthOrder) {
      const bucket = monthBuckets.get(periodId);
      if (bucket) months.push(serializeBucket(bucket));
    }
    const entries = [];
    for (const rideId of entryOrder) {
      const entry = entriesByRide.get(rideId);
      if (entry) entries.push(entry);
    }
    const netAdjustments = [];
    for (const rideId of entryOrder) {
      if (!entriesByRide.has(rideId)) continue;
      netAdjustments.push({
        rideId,
        adjustmentMinorUnits: entryNetAdjustments.get(rideId) ?? 0,
      });
    }
    const adjustments = [];
    for (const adjustmentId of adjustmentOrder) {
      const adjustment = adjustmentsById.get(adjustmentId);
      if (adjustment) adjustments.push(adjustment);
    }
    const investments = [];
    for (const investmentId of investmentOrder) {
      const investment = investmentsById.get(investmentId);
      if (investment) investments.push(investment);
    }
    return deepFreeze({
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      tickHz: COMPANY_FINANCE_TICK_HZ,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      initialCashMinorUnits,
      tick: tickVar,
      calendar: {
        clockConfig: config,
        epochStartTick,
        epochIndex,
      },
      schedules: freezeArray(scheduleList),
      activeCostScheduleVersion,
      limits: limitsSnapshot,
      months: freezeArray(months),
      entries: freezeArray(entries),
      entryNetAdjustments: freezeArray(netAdjustments),
      adjustments: freezeArray(adjustments),
      investments: freezeArray(investments),
      idempotency: freezeArray(serializeIdempotency()),
      evictedThroughMonthIndex,
      totals: deepFreeze(cloneTotalsAcc(totalsAcc)),
      counters: deepFreeze(cloneCounters(counters)),
      lastRefusal,
      lastEviction,
      ...ownershipFields(),
    });
  }

  /* ---- Snapshot validation helpers ---- */

  function snapshotSchedule(raw, path) {
    try {
      return createCompanyCostSchedule(raw);
    } catch (error) {
      if (error instanceof CompanyFinanceError) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid schedule (${error.reason})`);
      }
      throw error;
    }
  }

  function snapshotClockConfig(raw, path) {
    try {
      return createEconomyClockConfig(raw);
    } catch (error) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid clock config (${error.message})`);
    }
  }

  function validateSnapshotLine(raw, path, expected) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, LINE_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, LINE_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (typeof raw.lineId !== 'string' || typeof raw.category !== 'string'
      || typeof raw.costModelVersion !== 'string' || typeof raw.unit !== 'string'
      || typeof raw.quantity !== 'number' || !Number.isFinite(raw.quantity)
      || typeof raw.rateMinorUnits !== 'number' || !Number.isSafeInteger(raw.rateMinorUnits)
      || typeof raw.amountMinorUnits !== 'number' || !Number.isSafeInteger(raw.amountMinorUnits)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: invalid line fields`);
    }
    const normalized = {
      lineId: raw.lineId,
      category: raw.category,
      costModelVersion: raw.costModelVersion,
      quantity: raw.quantity,
      unit: raw.unit,
      rateMinorUnits: raw.rateMinorUnits,
      amountMinorUnits: raw.amountMinorUnits,
    };
    if (expected && !plainEqual(normalized, expected)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: line does not match schedule/facts`);
    }
    return deepFreeze(normalized);
  }

  function validateSnapshotEntry(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, ENTRY_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, ENTRY_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_FINANCE_VERSION
      || raw.schemaVersion !== COMPANY_FINANCE_SCHEMA_VERSION
      || raw.units !== COMPANY_FINANCE_UNITS
      || raw.kind !== 'RIDE_COST_ENTRY') {
      fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported ride cost entry version`);
    }
    const rideId = readId(raw.rideId, `${path}.rideId`);
    if (raw.entryId !== rideCostEntryIdFor(rideId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.entryId: mismatch`);
    }
    if (raw.idempotencyKey !== rideCostKeyFor(rideId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.idempotencyKey: mismatch`);
    }
    const settlementId = readBoundedString(
      raw.settlementId,
      `${path}.settlementId`,
      LIMITS.maxGeneratedIdCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    let pricingVersion = null;
    if (raw.pricingVersion !== null) {
      pricingVersion = readBoundedString(
        raw.pricingVersion,
        `${path}.pricingVersion`,
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    const { state, reason } = snapshotValidation(
      () => readStateReason(raw, path),
      path,
    );
    if (typeof raw.passengerAboard !== 'boolean') {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.passengerAboard: expected a boolean`);
    }
    const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tick > ctx.tick) fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
    if (tick < ctx.epochStartTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: precedes epochStartTick`);
    }
    if (raw.currency !== COMPANY_FINANCE_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
    }
    const costScheduleVersion = readBoundedString(
      raw.costScheduleVersion,
      `${path}.costScheduleVersion`,
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const schedule = ctx.scheduleMap.get(costScheduleVersion);
    if (!schedule) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costScheduleVersion: schedule is not present`);
    }
    const distance = normalizeDistanceInput(
      raw.plannedDistanceM,
      `${path}.plannedDistanceM`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (raw.plannedDistanceMm !== distance.millimetres) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.plannedDistanceMm: mismatch`);
    }
    const incidentCount = readIncidentCount(
      raw.incidentCount,
      `${path}.incidentCount`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const revenueMinorUnits = readMinorNonNegative(
      raw.revenueMinorUnits,
      `${path}.revenueMinorUnits`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!Array.isArray(raw.lines) || raw.lines.length !== 4) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.lines: expected exactly four lines`);
    }
    const expectedLines = computeRideCostLines(schedule, {
      rideId,
      plannedDistanceMm: distance.millimetres,
      incidentCount,
    });
    for (let index = 0; index < 4; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.lines, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.lines[${index}]: sparse array`);
      }
      validateSnapshotLine(
        raw.lines[index],
        `${path}.lines[${index}]`,
        expectedLines[index],
      );
    }
    let gross = 0;
    for (const line of expectedLines) gross += line.amountMinorUnits;
    if (raw.grossCostMinorUnits !== gross) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.grossCostMinorUnits: mismatch`);
    }
    const expectedMonth = snapshotValidation(() => {
      try {
        return monthPeriodFor(tick, ctx.config, ctx.epochStartTick, ctx.epochIndex);
      } catch (error) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: invalid month period`);
      }
    }, path);
    if (raw.monthPeriodId !== expectedMonth.periodId) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.monthPeriodId: mismatch`);
    }
    return deepFreeze({
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      kind: 'RIDE_COST_ENTRY',
      entryId: raw.entryId,
      idempotencyKey: raw.idempotencyKey,
      rideId,
      settlementId,
      pricingVersion,
      terminalState: state,
      terminalReason: reason,
      passengerAboard: raw.passengerAboard,
      revenueMinorUnits,
      tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      costScheduleVersion,
      plannedDistanceM: distance.metres,
      plannedDistanceMm: distance.millimetres,
      incidentCount,
      lines: expectedLines,
      grossCostMinorUnits: gross,
      monthPeriodId: raw.monthPeriodId,
    });
  }

  function validateSnapshotAdjustment(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, ADJUSTMENT_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, ADJUSTMENT_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_FINANCE_VERSION
      || raw.schemaVersion !== COMPANY_FINANCE_SCHEMA_VERSION
      || raw.units !== COMPANY_FINANCE_UNITS
      || raw.kind !== 'COST_ADJUSTMENT') {
      fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported adjustment version`);
    }
    const adjustmentId = readBoundedString(
      raw.adjustmentId,
      `${path}.adjustmentId`,
      LIMITS.maxGeneratedIdCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (raw.idempotencyKey !== adjustmentKeyFor(adjustmentId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.idempotencyKey: mismatch`);
    }
    const rideId = readId(raw.rideId, `${path}.rideId`);
    if (raw.entryId !== rideCostEntryIdFor(rideId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.entryId: mismatch`);
    }
    const lineId = raw.lineId === null
      ? null
      : readBoundedString(raw.lineId, `${path}.lineId`, LIMITS.maxGeneratedIdCodeUnits, ERROR_REASON.SNAPSHOT_INVALID);
    let category = null;
    if (raw.category !== null) {
      if (typeof raw.category !== 'string' || !PER_RIDE_CATEGORY_SET.has(raw.category)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.category: invalid category`);
      }
      category = raw.category;
    }
    if (typeof raw.cause !== 'string' || !ADJUSTMENT_CAUSE_SET.has(raw.cause)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: invalid adjustment cause`);
    }
    const cause = raw.cause;
    const automatic = raw.automatic;
    if (typeof automatic !== 'boolean') {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.automatic: expected a boolean`);
    }
    const amountMinorUnits = readSignedMinor(
      raw.amountMinorUnits,
      `${path}.amountMinorUnits`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tick > ctx.tick) fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
    if (tick < ctx.epochStartTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: precedes epochStartTick`);
    }
    if (raw.currency !== COMPANY_FINANCE_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
    }
    const costScheduleVersion = readBoundedString(
      raw.costScheduleVersion,
      `${path}.costScheduleVersion`,
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!ctx.scheduleMap.has(costScheduleVersion)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costScheduleVersion: schedule is not present`);
    }
    let costModelVersion = null;
    if (raw.costModelVersion !== null) {
      costModelVersion = readCostModelVersion(
        raw.costModelVersion,
        `${path}.costModelVersion`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    const entry = ctx.entriesByRide.get(rideId) ?? null;
    if (automatic) {
      if (cause !== COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: automatic adjustment must be SERVICE_NOT_DELIVERED`);
      }
      if (adjustmentId !== serviceNotDeliveredAdjustmentIdFor(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.adjustmentId: mismatch for automatic adjustment`);
      }
      const expectedLineId = rideCostLineIdFor(rideId, COMPANY_PER_RIDE_CATEGORIES.SERVICE);
      if (lineId !== expectedLineId || category !== COMPANY_PER_RIDE_CATEGORIES.SERVICE) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: automatic adjustment must reference SERVICE line`);
      }
      if (amountMinorUnits >= 0) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.amountMinorUnits: automatic adjustment must be negative`);
      }
      if (entry) {
        const serviceLine = entry.lines[3];
        if (amountMinorUnits !== -serviceLine.amountMinorUnits) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.amountMinorUnits: mismatch with SERVICE line`);
        }
        if (tick !== entry.tick) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: automatic adjustment must share entry tick`);
        }
        if (costScheduleVersion !== entry.costScheduleVersion
          || costModelVersion !== serviceLine.costModelVersion) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: automatic adjustment version mismatch`);
        }
      } else {
        const schedule = ctx.scheduleMap.get(costScheduleVersion);
        if (costModelVersion !== schedule.serviceCostModelVersion) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costModelVersion: mismatch with schedule`);
        }
      }
    } else {
      if (cause === COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cause: SERVICE_NOT_DELIVERED is automatic only`);
      }
      if (cause === COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND && amountMinorUnits > 0) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.amountMinorUnits: refund must be negative`);
      }
      if (entry) {
        if (tick < entry.tick) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: precedes entry tick`);
        }
        if (costScheduleVersion !== entry.costScheduleVersion) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costScheduleVersion: mismatch with entry`);
        }
        if (lineId !== null) {
          const line = entry.lines.find((item) => item.lineId === lineId);
          if (!line || line.category !== category) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.lineId: unknown line or category mismatch`);
          }
          if (costModelVersion !== line.costModelVersion) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costModelVersion: mismatch with line`);
          }
        } else if (category !== null || costModelVersion !== null) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: entry-level adjustment cannot name a line/category`);
        }
      } else {
        if (lineId === null) {
          if (category !== null || costModelVersion !== null) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: entry-level adjustment cannot name a line/category`);
          }
        } else {
          let matchingCategory = null;
          for (const candidate of COMPANY_PER_RIDE_CATEGORY_LIST) {
            if (lineId === rideCostLineIdFor(rideId, candidate)) {
              matchingCategory = candidate;
              break;
            }
          }
          if (matchingCategory === null || category !== matchingCategory) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.lineId: invalid line for adjustment category`);
          }
          const schedule = ctx.scheduleMap.get(costScheduleVersion);
          const expectedModelVersion = {
            ENERGY: schedule.energyCostModelVersion,
            MAINTENANCE: schedule.maintenanceCostModelVersion,
            INCIDENT: schedule.incidentCostModelVersion,
            SERVICE: schedule.serviceCostModelVersion,
          }[category];
          if (costModelVersion !== expectedModelVersion) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costModelVersion: mismatch with schedule`);
          }
        }
      }
    }
    return deepFreeze({
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      kind: 'COST_ADJUSTMENT',
      adjustmentId,
      idempotencyKey: raw.idempotencyKey,
      entryId: raw.entryId,
      rideId,
      lineId,
      category,
      cause,
      amountMinorUnits,
      automatic,
      tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      costScheduleVersion,
      costModelVersion,
    });
  }

  function validateSnapshotInvestment(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, INVESTMENT_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, INVESTMENT_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.version !== COMPANY_FINANCE_VERSION
      || raw.schemaVersion !== COMPANY_FINANCE_SCHEMA_VERSION
      || raw.units !== COMPANY_FINANCE_UNITS
      || raw.kind !== 'COMPANY_INVESTMENT') {
      fail(ERROR_REASON.SNAPSHOT_VERSION, `${path}: unsupported investment version`);
    }
    const investmentId = readId(raw.investmentId, `${path}.investmentId`);
    if (raw.idempotencyKey !== investmentKeyFor(investmentId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.idempotencyKey: mismatch`);
    }
    const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
    if (tick > ctx.tick) fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
    if (tick < ctx.epochStartTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: precedes epochStartTick`);
    }
    if (raw.currency !== COMPANY_FINANCE_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
    }
    const amountMinorUnits = readMinorNonNegative(
      raw.amountMinorUnits,
      `${path}.amountMinorUnits`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (amountMinorUnits === 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.amountMinorUnits: must be positive`);
    }
    const investmentModelVersion = readBoundedString(
      raw.investmentModelVersion,
      `${path}.investmentModelVersion`,
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (typeof raw.investmentKind !== 'string' || !INVESTMENT_KIND_SET.has(raw.investmentKind)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.investmentKind: invalid investment kind`);
    }
    const referenceId = raw.referenceId === null
      ? null
      : readBoundedString(
        raw.referenceId,
        `${path}.referenceId`,
        LIMITS.maxReferenceIdCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    const expectedMonth = snapshotValidation(() => {
      try {
        return monthPeriodFor(tick, ctx.config, ctx.epochStartTick, ctx.epochIndex);
      } catch (error) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: invalid month period`);
      }
    }, path);
    if (raw.monthPeriodId !== expectedMonth.periodId) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.monthPeriodId: mismatch`);
    }
    return deepFreeze({
      version: COMPANY_FINANCE_VERSION,
      schemaVersion: COMPANY_FINANCE_SCHEMA_VERSION,
      units: COMPANY_FINANCE_UNITS,
      kind: 'COMPANY_INVESTMENT',
      investmentId,
      idempotencyKey: raw.idempotencyKey,
      tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      amountMinorUnits,
      investmentModelVersion,
      investmentKind: raw.investmentKind,
      referenceId,
      monthPeriodId: raw.monthPeriodId,
    });
  }

  function validateSnapshotBucket(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, BUCKET_SNAPSHOT_KEY_SET, path, ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, BUCKET_SNAPSHOT_KEYS, path, ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.kind !== 'MONTH') {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.kind: expected MONTH`);
    }
    if (raw.currency !== COMPANY_FINANCE_CURRENCY
      || raw.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.currency: expected SDA`);
    }
    const configId = readBoundedString(raw.configId, `${path}.configId`, 512, ERROR_REASON.SNAPSHOT_INVALID);
    const clockVersion = readBoundedString(
      raw.economyClockVersion,
      `${path}.economyClockVersion`,
      512,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const epochIndexValue = readNonNegativeSafeInteger(
      raw.epochIndex,
      `${path}.epochIndex`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const periodIndex = readNonNegativeSafeInteger(
      raw.periodIndex,
      `${path}.periodIndex`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const expectedPeriod = snapshotValidation(() => {
      try {
        const startTick = ctx.epochStartTick + periodIndex * ctx.config.monthTicks;
        if (!Number.isSafeInteger(startTick)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.periodIndex: period start tick overflows`);
        }
        return monthPeriodFor(startTick, ctx.config, ctx.epochStartTick, ctx.epochIndex);
      } catch (error) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.periodIndex: invalid period`);
      }
    }, path);
    if (configId !== ctx.config.configId
      || clockVersion !== ctx.config.clockVersion
      || epochIndexValue !== ctx.epochIndex
      || raw.periodId !== expectedPeriod.periodId
      || raw.startTick !== expectedPeriod.startTick
      || raw.endTick !== expectedPeriod.endTick
      || raw.durationTicks !== expectedPeriod.durationTicks
      || raw.dayTicks !== expectedPeriod.dayTicks
      || raw.monthTicks !== expectedPeriod.monthTicks
      || raw.daysPerMonth !== expectedPeriod.daysPerMonth
      || raw.dayIndex !== expectedPeriod.dayIndex
      || raw.monthIndex !== expectedPeriod.monthIndex
      || raw.day !== expectedPeriod.day
      || raw.month !== expectedPeriod.month
      || raw.dayOfMonth !== expectedPeriod.dayOfMonth
      || raw.dayNumber !== expectedPeriod.dayNumber
      || raw.monthNumber !== expectedPeriod.monthNumber) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: month metadata mismatch`);
    }
    if (periodIndex <= ctx.evictedThroughMonthIndex) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.periodIndex: at or below evicted watermark`);
    }
    const readCount = (field) => readNonNegativeSafeInteger(
      raw[field],
      `${path}.${field}`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const readMoney = (field) => readMinorNonNegative(
      raw[field],
      `${path}.${field}`,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const revenueMinorUnits = readMoney('revenueMinorUnits');
    const completedRides = readCount('completedRides');
    const failedRides = readCount('failedRides');
    const cancelledRides = readCount('cancelledRides');
    const cancelledWithoutPassengerRides = readCount('cancelledWithoutPassengerRides');
    if (cancelledWithoutPassengerRides > cancelledRides) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.cancelledWithoutPassengerRides: exceeds cancelledRides`);
    }
    const energy = readMoney('energyCostMinorUnits');
    const maintenance = readMoney('maintenanceCostMinorUnits');
    const incident = readMoney('incidentCostMinorUnits');
    const service = readMoney('serviceCostMinorUnits');
    const insurance = readMoney('insuranceCostMinorUnits');
    const salaries = readMoney('salariesCostMinorUnits');
    const licenses = readMoney('licensesCostMinorUnits');
    const adjustmentMinorUnits = readSignedMinor(
      raw.adjustmentMinorUnits,
      `${path}.adjustmentMinorUnits`,
      ERROR_REASON.SNAPSHOT_INVALID,
      true,
    );
    const adjustmentCount = readCount('adjustmentCount');
    const investmentsMinorUnits = readMoney('investmentsMinorUnits');
    const investmentCount = readCount('investmentCount');
    const fixedCostApplications = raw.fixedCostApplications;
    if (fixedCostApplications !== 0 && fixedCostApplications !== 1) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostApplications: expected 0 or 1`);
    }
    let fixedCostEntryId = null;
    let fixedCostsAppliedTick = null;
    let fixedCostScheduleVersion = null;
    let fixedCostLines = [];
    if (fixedCostApplications === 0) {
      if (raw.fixedCostEntryId !== null
        || raw.fixedCostsAppliedTick !== null
        || raw.fixedCostScheduleVersion !== null
        || !Array.isArray(raw.fixedCostLines)
        || raw.fixedCostLines.length !== 0
        || insurance !== 0 || salaries !== 0 || licenses !== 0) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: fixed cost metadata mismatch for unapplied month`);
      }
    } else {
      fixedCostEntryId = readBoundedString(
        raw.fixedCostEntryId,
        `${path}.fixedCostEntryId`,
        LIMITS.maxPeriodIdCodeUnits + 32,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (fixedCostEntryId !== fixedCostEntryIdFor(raw.periodId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostEntryId: mismatch`);
      }
      fixedCostsAppliedTick = readNonNegativeSafeInteger(
        raw.fixedCostsAppliedTick,
        `${path}.fixedCostsAppliedTick`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (fixedCostsAppliedTick > ctx.tick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostsAppliedTick: after snapshot tick`);
      }
      if (fixedCostsAppliedTick < raw.startTick || fixedCostsAppliedTick >= raw.endTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostsAppliedTick: outside month period`);
      }
      fixedCostScheduleVersion = readBoundedString(
        raw.fixedCostScheduleVersion,
        `${path}.fixedCostScheduleVersion`,
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const fixedSchedule = ctx.scheduleMap.get(fixedCostScheduleVersion);
      if (!fixedSchedule) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostScheduleVersion: schedule is not present`);
      }
      const expectedLines = computeFixedCostLines(fixedSchedule, raw.periodId);
      if (!Array.isArray(raw.fixedCostLines) || raw.fixedCostLines.length !== 3) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostLines: expected three lines`);
      }
      for (let index = 0; index < 3; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(raw.fixedCostLines, index)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostLines[${index}]: sparse array`);
        }
        fixedCostLines.push(validateSnapshotLine(
          raw.fixedCostLines[index],
          `${path}.fixedCostLines[${index}]`,
          expectedLines[index],
        ));
      }
      if (insurance !== expectedLines[0].amountMinorUnits
        || salaries !== expectedLines[1].amountMinorUnits
        || licenses !== expectedLines[2].amountMinorUnits) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: fixed category totals mismatch fixed lines`);
      }
    }
    return {
      periodId: expectedPeriod.periodId,
      kind: 'MONTH',
      configId: expectedPeriod.configId,
      economyClockVersion: expectedPeriod.economyClockVersion,
      epochIndex: expectedPeriod.epochIndex,
      periodIndex: expectedPeriod.periodIndex,
      startTick: expectedPeriod.startTick,
      endTick: expectedPeriod.endTick,
      durationTicks: expectedPeriod.durationTicks,
      dayTicks: expectedPeriod.dayTicks,
      monthTicks: expectedPeriod.monthTicks,
      daysPerMonth: expectedPeriod.daysPerMonth,
      dayIndex: expectedPeriod.dayIndex,
      monthIndex: expectedPeriod.monthIndex,
      day: expectedPeriod.day,
      month: expectedPeriod.month,
      dayOfMonth: expectedPeriod.dayOfMonth,
      dayNumber: expectedPeriod.dayNumber,
      monthNumber: expectedPeriod.monthNumber,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      revenueMinorUnits,
      completedRides,
      failedRides,
      cancelledRides,
      cancelledWithoutPassengerRides,
      energyCostMinorUnits: energy,
      maintenanceCostMinorUnits: maintenance,
      incidentCostMinorUnits: incident,
      serviceCostMinorUnits: service,
      insuranceCostMinorUnits: insurance,
      salariesCostMinorUnits: salaries,
      licensesCostMinorUnits: licenses,
      adjustmentMinorUnits,
      adjustmentCount,
      investmentsMinorUnits,
      investmentCount,
      fixedCostApplications,
      fixedCostEntryId,
      fixedCostsAppliedTick,
      fixedCostScheduleVersion,
      fixedCostLines,
    };
  }

  function validateSnapshotTotals(raw) {
    inspectPlainRecord(raw, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(raw, TOTALS_ACC_KEY_SET, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(raw, TOTALS_ACC_KEYS, 'snapshot.totals', ERROR_REASON.SNAPSHOT_INVALID);
    const out = createTotalsAcc();
    for (const key of TOTALS_ACC_KEYS) {
      if (key === 'adjustmentMinorUnits') {
        out[key] = readSignedMinor(
          raw[key],
          `snapshot.totals.${key}`,
          ERROR_REASON.SNAPSHOT_INVALID,
          true,
        );
      } else {
        out[key] = readMinorNonNegative(
          raw[key],
          `snapshot.totals.${key}`,
          ERROR_REASON.SNAPSHOT_INVALID,
        );
      }
    }
    if (out.cancelledWithoutPassengerRides > out.cancelledRides) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.cancelledWithoutPassengerRides: exceeds cancelledRides');
    }
    return out;
  }

  function validateSnapshotIdempotencyRecord(raw, path, ctx) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    const category = raw.category;
    if (category === 'RIDE_COST') {
      checkAllowedKeys(
        raw,
        new Set(['category', 'rideId', 'entryId', 'fingerprint']),
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(raw, ['category', 'rideId', 'entryId', 'fingerprint'], path, ERROR_REASON.SNAPSHOT_INVALID);
      const rideId = readId(raw.rideId, `${path}.rideId`);
      if (raw.entryId !== rideCostEntryIdFor(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.entryId: mismatch`);
      }
      const fingerprint = raw.fingerprint;
      inspectPlainRecord(fingerprint, `${path}.fingerprint`, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        fingerprint,
        RIDE_COST_IDEMPOTENCY_FINGERPRINT_KEY_SET,
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        fingerprint,
        RIDE_COST_IDEMPOTENCY_FINGERPRINT_KEYS,
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (fingerprint.rideId !== rideId) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.rideId: mismatch`);
      }
      const { state, reason } = snapshotValidation(
        () => readStateReason(fingerprint, `${path}.fingerprint`),
        `${path}.fingerprint`,
      );
      if (fingerprint.terminalState !== state || fingerprint.terminalReason !== reason) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint: state/reason mismatch`);
      }
      if (typeof fingerprint.passengerAboard !== 'boolean') {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.passengerAboard: expected a boolean`);
      }
      const normalizedFingerprint = {
        rideId,
        terminalState: state,
        terminalReason: reason,
        passengerAboard: fingerprint.passengerAboard,
        revenueMinorUnits: readMinorNonNegative(
          fingerprint.revenueMinorUnits,
          `${path}.fingerprint.revenueMinorUnits`,
          ERROR_REASON.SNAPSHOT_INVALID,
        ),
        plannedDistanceMm: readNonNegativeSafeInteger(
          fingerprint.plannedDistanceMm,
          `${path}.fingerprint.plannedDistanceMm`,
          ERROR_REASON.SNAPSHOT_INVALID,
        ),
        incidentCount: readIncidentCount(
          fingerprint.incidentCount,
          `${path}.fingerprint.incidentCount`,
          ERROR_REASON.SNAPSHOT_INVALID,
        ),
        settlementId: readBoundedString(
          fingerprint.settlementId,
          `${path}.fingerprint.settlementId`,
          LIMITS.maxGeneratedIdCodeUnits,
          ERROR_REASON.SNAPSHOT_INVALID,
        ),
        pricingVersion: fingerprint.pricingVersion === null
          ? null
          : readBoundedString(
            fingerprint.pricingVersion,
            `${path}.fingerprint.pricingVersion`,
            LIMITS.maxVersionCodeUnits,
            ERROR_REASON.SNAPSHOT_INVALID,
          ),
      };
      const entry = ctx.entriesByRide.get(rideId) ?? null;
      if (entry && !plainEqual(conflictFingerprintForEntry(entry), normalizedFingerprint)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint: mismatch with retained entry`);
      }
      return deepFreeze({
        category: 'RIDE_COST',
        rideId,
        entryId: raw.entryId,
        fingerprint: normalizedFingerprint,
      });
    }
    if (category === 'FIXED_COST') {
      checkAllowedKeys(
        raw,
        new Set([
          'category', 'periodId', 'fixedCostEntryId', 'tick', 'costScheduleVersion',
          'grossCostMinorUnits',
        ]),
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        raw,
        ['category', 'periodId', 'fixedCostEntryId', 'tick', 'costScheduleVersion', 'grossCostMinorUnits'],
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const periodId = readBoundedString(
        raw.periodId,
        `${path}.periodId`,
        LIMITS.maxPeriodIdCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (!periodId.startsWith('month:')) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.periodId: expected a month period identity`);
      }
      if (raw.fixedCostEntryId !== fixedCostEntryIdFor(periodId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fixedCostEntryId: mismatch`);
      }
      const tick = readNonNegativeSafeInteger(raw.tick, `${path}.tick`, ERROR_REASON.SNAPSHOT_INVALID);
      if (tick > ctx.tick) fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.tick: after snapshot tick`);
      const costScheduleVersion = readBoundedString(
        raw.costScheduleVersion,
        `${path}.costScheduleVersion`,
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (!ctx.scheduleMap.has(costScheduleVersion)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.costScheduleVersion: schedule is not present`);
      }
      const grossCostMinorUnits = readMinorNonNegative(
        raw.grossCostMinorUnits,
        `${path}.grossCostMinorUnits`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const bucket = ctx.monthBuckets.get(periodId) ?? null;
      if (bucket) {
        if (bucket.fixedCostApplications !== 1
          || bucket.fixedCostEntryId !== raw.fixedCostEntryId
          || bucket.fixedCostsAppliedTick !== tick
          || bucket.fixedCostScheduleVersion !== costScheduleVersion) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: mismatch with retained month bucket`);
        }
        let gross = 0;
        for (const line of bucket.fixedCostLines) gross += line.amountMinorUnits;
        if (gross !== grossCostMinorUnits) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.grossCostMinorUnits: mismatch with fixed lines`);
        }
      }
      return deepFreeze({
        category: 'FIXED_COST',
        periodId,
        fixedCostEntryId: raw.fixedCostEntryId,
        tick,
        costScheduleVersion,
        grossCostMinorUnits,
      });
    }
    if (category === 'ADJUSTMENT') {
      checkAllowedKeys(
        raw,
        new Set(['category', 'adjustmentId', 'rideId', 'entryId', 'fingerprint']),
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        raw,
        ['category', 'adjustmentId', 'rideId', 'entryId', 'fingerprint'],
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const adjustmentId = readBoundedString(
        raw.adjustmentId,
        `${path}.adjustmentId`,
        LIMITS.maxGeneratedIdCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const rideId = readId(raw.rideId, `${path}.rideId`);
      if (raw.entryId !== rideCostEntryIdFor(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.entryId: mismatch`);
      }
      const fp = raw.fingerprint;
      inspectPlainRecord(fp, `${path}.fingerprint`, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        fp,
        new Set([
          'adjustmentId', 'rideId', 'entryId', 'lineId', 'cause', 'amountMinorUnits',
          'automatic', 'tick',
        ]),
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        fp,
        ['adjustmentId', 'rideId', 'entryId', 'lineId', 'cause', 'amountMinorUnits', 'automatic', 'tick'],
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (fp.adjustmentId !== adjustmentId || fp.rideId !== rideId || fp.entryId !== raw.entryId) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint: identity mismatch`);
      }
      const lineId = fp.lineId === null
        ? null
        : readBoundedString(
          fp.lineId,
          `${path}.fingerprint.lineId`,
          LIMITS.maxGeneratedIdCodeUnits,
          ERROR_REASON.SNAPSHOT_INVALID,
        );
      if (typeof fp.cause !== 'string' || !ADJUSTMENT_CAUSE_SET.has(fp.cause)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.cause: invalid cause`);
      }
      const amountMinorUnits = readSignedMinor(
        fp.amountMinorUnits,
        `${path}.fingerprint.amountMinorUnits`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (typeof fp.automatic !== 'boolean') {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.automatic: expected boolean`);
      }
      const tick = readNonNegativeSafeInteger(
        fp.tick,
        `${path}.fingerprint.tick`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (tick > ctx.tick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.tick: after snapshot tick`);
      }
      if (fp.automatic && fp.cause !== COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.cause: automatic mismatch`);
      }
      if (!fp.automatic && fp.cause === COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.cause: automatic cause without automatic flag`);
      }
      const normalizedFp = {
        adjustmentId,
        rideId,
        entryId: raw.entryId,
        lineId,
        cause: fp.cause,
        amountMinorUnits,
        automatic: fp.automatic,
        tick,
      };
      const existingAdjustment = ctx.adjustmentsById.get(adjustmentId) ?? null;
      if (existingAdjustment) {
        const adjFp = {
          adjustmentId: existingAdjustment.adjustmentId,
          rideId: existingAdjustment.rideId,
          entryId: existingAdjustment.entryId,
          lineId: existingAdjustment.lineId,
          cause: existingAdjustment.cause,
          amountMinorUnits: existingAdjustment.amountMinorUnits,
          automatic: existingAdjustment.automatic,
          tick: existingAdjustment.tick,
        };
        if (!plainEqual(adjFp, normalizedFp)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint: mismatch with retained adjustment`);
        }
      }
      return deepFreeze({
        category: 'ADJUSTMENT',
        adjustmentId,
        rideId,
        entryId: raw.entryId,
        fingerprint: normalizedFp,
      });
    }
    if (category === 'INVESTMENT') {
      checkAllowedKeys(
        raw,
        new Set(['category', 'investmentId', 'fingerprint']),
        path,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(raw, ['category', 'investmentId', 'fingerprint'], path, ERROR_REASON.SNAPSHOT_INVALID);
      const investmentId = readId(raw.investmentId, `${path}.investmentId`);
      const fp = raw.fingerprint;
      inspectPlainRecord(fp, `${path}.fingerprint`, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        fp,
        new Set([
          'investmentId', 'amountMinorUnits', 'investmentModelVersion',
          'investmentKind', 'referenceId',
        ]),
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        fp,
        [
          'investmentId', 'amountMinorUnits', 'investmentModelVersion',
          'investmentKind', 'referenceId',
        ],
        `${path}.fingerprint`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (fp.investmentId !== investmentId) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.investmentId: mismatch`);
      }
      const amountMinorUnits = readMinorNonNegative(
        fp.amountMinorUnits,
        `${path}.fingerprint.amountMinorUnits`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (amountMinorUnits === 0) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.amountMinorUnits: must be positive`);
      }
      const investmentModelVersion = readBoundedString(
        fp.investmentModelVersion,
        `${path}.fingerprint.investmentModelVersion`,
        LIMITS.maxVersionCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (typeof fp.investmentKind !== 'string' || !INVESTMENT_KIND_SET.has(fp.investmentKind)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint.investmentKind: invalid kind`);
      }
      const referenceId = fp.referenceId === null
        ? null
        : readBoundedString(
          fp.referenceId,
          `${path}.fingerprint.referenceId`,
          LIMITS.maxReferenceIdCodeUnits,
          ERROR_REASON.SNAPSHOT_INVALID,
        );
      const normalizedFp = {
        investmentId,
        amountMinorUnits,
        investmentModelVersion,
        investmentKind: fp.investmentKind,
        referenceId,
      };
      const existingInvestment = ctx.investmentsById.get(investmentId) ?? null;
      if (existingInvestment) {
        const invFp = {
          investmentId: existingInvestment.investmentId,
          amountMinorUnits: existingInvestment.amountMinorUnits,
          investmentModelVersion: existingInvestment.investmentModelVersion,
          investmentKind: existingInvestment.investmentKind,
          referenceId: existingInvestment.referenceId,
        };
        if (!plainEqual(invFp, normalizedFp)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.fingerprint: mismatch with retained investment`);
        }
      }
      return deepFreeze({
        category: 'INVESTMENT',
        investmentId,
        fingerprint: normalizedFp,
      });
    }
    fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.category: unknown idempotency record category`);
  }

  function validateSnapshotLastRefusal(raw) {
    if (raw === null) return null;
    inspectPlainRecord(raw, 'snapshot.lastRefusal', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(
      raw,
      new Set(['kind', 'reason', 'rideId', 'adjustmentId', 'investmentId', 'monthPeriodId', 'tick']),
      'snapshot.lastRefusal',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    requireFields(raw, ['kind', 'reason'], 'snapshot.lastRefusal', ERROR_REASON.SNAPSHOT_INVALID);
    if (!['RIDE_COST', 'ADJUSTMENT', 'FIXED_COST', 'INVESTMENT'].includes(raw.kind)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastRefusal.kind: unknown kind');
    }
    if (typeof raw.reason !== 'string' || !RESULT_REASON_SET.has(raw.reason)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastRefusal.reason: unknown reason');
    }
    const out = { kind: raw.kind, reason: raw.reason };
    for (const key of ['rideId', 'adjustmentId', 'investmentId', 'monthPeriodId']) {
      if (hasOwn(raw, key)) {
        out[key] = readBoundedString(
          raw[key],
          `snapshot.lastRefusal.${key}`,
          LIMITS.maxGeneratedIdCodeUnits,
          ERROR_REASON.SNAPSHOT_INVALID,
        );
      }
    }
    if (hasOwn(raw, 'tick')) {
      out.tick = readNonNegativeSafeInteger(
        raw.tick,
        'snapshot.lastRefusal.tick',
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    return deepFreeze(out);
  }

  function validateSnapshotLastEviction(raw) {
    if (raw === null) return null;
    inspectPlainRecord(raw, 'snapshot.lastEviction', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(
      raw,
      new Set(['kind', 'periodId', 'periodIndex', 'reason']),
      'snapshot.lastEviction',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    requireFields(raw, ['kind', 'periodId', 'periodIndex', 'reason'], 'snapshot.lastEviction', ERROR_REASON.SNAPSHOT_INVALID);
    if (raw.kind !== 'MONTH' || raw.reason !== 'CAPACITY') {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.lastEviction: invalid eviction record');
    }
    return deepFreeze({
      kind: 'MONTH',
      periodId: readBoundedString(
        raw.periodId,
        'snapshot.lastEviction.periodId',
        LIMITS.maxPeriodIdCodeUnits,
        ERROR_REASON.SNAPSHOT_INVALID,
      ),
      periodIndex: readNonNegativeSafeInteger(
        raw.periodIndex,
        'snapshot.lastEviction.periodIndex',
        ERROR_REASON.SNAPSHOT_INVALID,
      ),
      reason: 'CAPACITY',
    });
  }

  /* ---- Restore ---- */

  function restore(snapshotInput) {
    assertLive();
    if (!isFreshState()) {
      fail(ERROR_REASON.RESTORE_NOT_EMPTY, 'restore: company finance ledger is not fresh');
    }
    inspectPlainRecord(snapshotInput, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapshotInput, SNAPSHOT_KEY_SET, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapshotInput, SNAPSHOT_KEYS, 'snapshot', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapshotInput.version !== COMPANY_FINANCE_VERSION
      || snapshotInput.schemaVersion !== COMPANY_FINANCE_SCHEMA_VERSION
      || snapshotInput.units !== COMPANY_FINANCE_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'snapshot: unsupported version, schema or units');
    }
    if (snapshotInput.tickHz !== COMPANY_FINANCE_TICK_HZ) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.tickHz: expected 120');
    }
    if (snapshotInput.currency !== COMPANY_FINANCE_CURRENCY
      || snapshotInput.currencyMinorUnitsPerMajor !== COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.currency: expected SDA');
    }
    if (snapshotInput.historyScans !== 0
      || snapshotInput.xpWrites !== 0
      || snapshotInput.economyWrites !== 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot: structural zero counters tampered');
    }
    if (!isPlainObject(snapshotInput.sideEffects)
      || !plainEqual(snapshotInput.sideEffects, COMPANY_SIDE_EFFECTS)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.sideEffects: structural zero side effects tampered');
    }
    const nextInitialCash = readMinorNonNegative(
      snapshotInput.initialCashMinorUnits,
      'snapshot.initialCashMinorUnits',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (nextInitialCash !== initialCashMinorUnits) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.initialCashMinorUnits: does not match ledger configuration');
    }
    const snapLimits = snapshotInput.limits;
    inspectPlainRecord(snapLimits, 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapLimits, new Set(Object.keys(limitsSnapshot)), 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapLimits, Object.keys(limitsSnapshot), 'snapshot.limits', ERROR_REASON.SNAPSHOT_INVALID);
    if (snapLimits.maxSchedules !== maxSchedules
      || snapLimits.maxMonths !== maxMonths
      || snapLimits.maxEntries !== maxEntries
      || snapLimits.maxAdjustments !== maxAdjustments
      || snapLimits.maxInvestments !== maxInvestments
      || snapLimits.maxIdempotencyKeys !== maxIdempotencyKeys) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.limits: does not match ledger configuration');
    }
    const snapCalendar = snapshotInput.calendar;
    inspectPlainRecord(snapCalendar, 'snapshot.calendar', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(
      snapCalendar,
      new Set(['clockConfig', 'epochStartTick', 'epochIndex']),
      'snapshot.calendar',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    requireFields(
      snapCalendar,
      ['clockConfig', 'epochStartTick', 'epochIndex'],
      'snapshot.calendar',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const nextConfig = snapshotClockConfig(snapCalendar.clockConfig, 'snapshot.calendar.clockConfig');
    const nextEpochStartTick = readNonNegativeSafeInteger(
      snapCalendar.epochStartTick,
      'snapshot.calendar.epochStartTick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const nextEpochIndex = readNonNegativeSafeInteger(
      snapCalendar.epochIndex,
      'snapshot.calendar.epochIndex',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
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
      const schedule = snapshotSchedule(snapshotInput.schedules[index], `snapshot.schedules[${index}]`);
      if (nextScheduleMap.has(schedule.costScheduleVersion)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.schedules[${index}]: duplicate costScheduleVersion`);
      }
      nextScheduleMap.set(schedule.costScheduleVersion, schedule);
      nextSchedules.push(schedule);
    }
    const nextActive = readBoundedString(
      snapshotInput.activeCostScheduleVersion,
      'snapshot.activeCostScheduleVersion',
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (!nextScheduleMap.has(nextActive)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.activeCostScheduleVersion: unknown schedule');
    }
    const nextTick = readNonNegativeSafeInteger(
      snapshotInput.tick,
      'snapshot.tick',
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (nextTick < nextEpochStartTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.tick: precedes snapshot epochStartTick');
    }
    const nextEvictedThrough = snapshotInput.evictedThroughMonthIndex;
    if (typeof nextEvictedThrough !== 'number' || !Number.isSafeInteger(nextEvictedThrough)
      || nextEvictedThrough < -1) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.evictedThroughMonthIndex: expected an integer >= -1');
    }

    const ctx = {
      config: nextConfig,
      epochStartTick: nextEpochStartTick,
      epochIndex: nextEpochIndex,
      tick: nextTick,
      scheduleMap: nextScheduleMap,
      evictedThroughMonthIndex: nextEvictedThrough,
      entriesByRide: new Map(),
      adjustmentsById: new Map(),
      monthBuckets: new Map(),
      investmentsById: new Map(),
    };

    if (!Array.isArray(snapshotInput.months)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.months: expected an array');
    }
    if (snapshotInput.months.length > maxMonths) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months: exceeds capacity ${maxMonths}`);
    }
    const nextMonthList = [];
    let previousMonthIndex = -1;
    for (let index = 0; index < snapshotInput.months.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.months, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months[${index}]: sparse array`);
      }
      const bucket = snapshotValidation(
        () => validateSnapshotBucket(snapshotInput.months[index], `snapshot.months[${index}]`, ctx),
        `snapshot.months[${index}]`,
      );
      if (ctx.monthBuckets.has(bucket.periodId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months[${index}]: duplicate periodId`);
      }
      if (bucket.periodIndex <= previousMonthIndex) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months[${index}]: periods must be sorted ascending`);
      }
      previousMonthIndex = bucket.periodIndex;
      ctx.monthBuckets.set(bucket.periodId, bucket);
      nextMonthList.push(bucket);
    }

    if (!Array.isArray(snapshotInput.entries)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.entries: expected an array');
    }
    if (snapshotInput.entries.length > maxEntries) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entries: exceeds capacity ${maxEntries}`);
    }
    const nextEntriesByRide = new Map();
    const nextEntryOrder = [];
    let previousEntryTick = -1;
    for (let index = 0; index < snapshotInput.entries.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.entries, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entries[${index}]: sparse array`);
      }
      const entry = snapshotValidation(
        () => validateSnapshotEntry(snapshotInput.entries[index], `snapshot.entries[${index}]`, ctx),
        `snapshot.entries[${index}]`,
      );
      if (nextEntriesByRide.has(entry.rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entries[${index}]: duplicate rideId`);
      }
      if (entry.tick < previousEntryTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entries[${index}]: ticks must be non-decreasing`);
      }
      previousEntryTick = entry.tick;
      nextEntriesByRide.set(entry.rideId, entry);
      nextEntryOrder.push(entry.rideId);
    }
    ctx.entriesByRide = nextEntriesByRide;

    if (!Array.isArray(snapshotInput.entryNetAdjustments)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.entryNetAdjustments: expected an array');
    }
    if (snapshotInput.entryNetAdjustments.length !== nextEntryOrder.length) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.entryNetAdjustments: must match live entries');
    }
    const nextEntryNetAdjustments = new Map();
    for (let index = 0; index < snapshotInput.entryNetAdjustments.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.entryNetAdjustments, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entryNetAdjustments[${index}]: sparse array`);
      }
      const raw = snapshotInput.entryNetAdjustments[index];
      inspectPlainRecord(raw, `snapshot.entryNetAdjustments[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        raw,
        new Set(['rideId', 'adjustmentMinorUnits']),
        `snapshot.entryNetAdjustments[${index}]`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(
        raw,
        ['rideId', 'adjustmentMinorUnits'],
        `snapshot.entryNetAdjustments[${index}]`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const rideId = readId(raw.rideId, `snapshot.entryNetAdjustments[${index}].rideId`);
      const entry = nextEntriesByRide.get(rideId);
      if (!entry || nextEntryNetAdjustments.has(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entryNetAdjustments[${index}].rideId: unknown or duplicate`);
      }
      const adjustmentMinorUnits = readSignedMinor(
        raw.adjustmentMinorUnits,
        `snapshot.entryNetAdjustments[${index}].adjustmentMinorUnits`,
        ERROR_REASON.SNAPSHOT_INVALID,
        true,
      );
      const netCost = entry.grossCostMinorUnits + adjustmentMinorUnits;
      if (!Number.isSafeInteger(netCost) || netCost < 0 || netCost > MAX_MINOR) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entryNetAdjustments[${index}]: net cost out of bounds`);
      }
      nextEntryNetAdjustments.set(rideId, adjustmentMinorUnits);
    }
    for (const rideId of nextEntryOrder) {
      if (!nextEntryNetAdjustments.has(rideId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entryNetAdjustments: missing ride ${rideId}`);
      }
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
    let previousAdjustmentTick = -1;
    for (let index = 0; index < snapshotInput.adjustments.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.adjustments, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: sparse array`);
      }
      const adjustment = snapshotValidation(
        () => validateSnapshotAdjustment(snapshotInput.adjustments[index], `snapshot.adjustments[${index}]`, ctx),
        `snapshot.adjustments[${index}]`,
      );
      if (nextAdjustmentsById.has(adjustment.adjustmentId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: duplicate adjustmentId`);
      }
      if (adjustment.tick < previousAdjustmentTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.adjustments[${index}]: ticks must be non-decreasing`);
      }
      previousAdjustmentTick = adjustment.tick;
      nextAdjustmentsById.set(adjustment.adjustmentId, adjustment);
      nextAdjustmentOrder.push(adjustment.adjustmentId);
      let list = nextAdjustmentsByRide.get(adjustment.rideId);
      if (!list) {
        list = [];
        nextAdjustmentsByRide.set(adjustment.rideId, list);
      }
      list.push(adjustment);
    }
    ctx.adjustmentsById = nextAdjustmentsById;

    if (!Array.isArray(snapshotInput.investments)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.investments: expected an array');
    }
    if (snapshotInput.investments.length > maxInvestments) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.investments: exceeds capacity ${maxInvestments}`);
    }
    const nextInvestmentsById = new Map();
    const nextInvestmentOrder = [];
    let previousInvestmentTick = -1;
    for (let index = 0; index < snapshotInput.investments.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.investments, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.investments[${index}]: sparse array`);
      }
      const investment = snapshotValidation(
        () => validateSnapshotInvestment(snapshotInput.investments[index], `snapshot.investments[${index}]`, ctx),
        `snapshot.investments[${index}]`,
      );
      if (nextInvestmentsById.has(investment.investmentId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.investments[${index}]: duplicate investmentId`);
      }
      if (investment.tick < previousInvestmentTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.investments[${index}]: ticks must be non-decreasing`);
      }
      previousInvestmentTick = investment.tick;
      nextInvestmentsById.set(investment.investmentId, investment);
      nextInvestmentOrder.push(investment.investmentId);
    }
    ctx.investmentsById = nextInvestmentsById;

    if (!Array.isArray(snapshotInput.idempotency)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.idempotency: expected an array');
    }
    if (snapshotInput.idempotency.length > maxIdempotencyKeys) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotency: exceeds capacity ${maxIdempotencyKeys}`);
    }
    const nextIdempotency = new Map();
    const nextIdempotencyOrder = [];
    for (let index = 0; index < snapshotInput.idempotency.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(snapshotInput.idempotency, index)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotency[${index}]: sparse array`);
      }
      const raw = snapshotInput.idempotency[index];
      inspectPlainRecord(raw, `snapshot.idempotency[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
      checkAllowedKeys(
        raw,
        new Set(['key', 'record']),
        `snapshot.idempotency[${index}]`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      requireFields(raw, ['key', 'record'], `snapshot.idempotency[${index}]`, ERROR_REASON.SNAPSHOT_INVALID);
      const key = readBoundedString(
        raw.key,
        `snapshot.idempotency[${index}].key`,
        LIMITS.maxPeriodIdCodeUnits + 64,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      const record = snapshotValidation(
        () => validateSnapshotIdempotencyRecord(raw.record, `snapshot.idempotency[${index}].record`, ctx),
        `snapshot.idempotency[${index}].record`,
      );
      let expectedKey;
      if (record.category === 'RIDE_COST') {
        expectedKey = rideCostKeyFor(record.rideId);
      } else if (record.category === 'FIXED_COST') {
        expectedKey = `company-fixed:${record.periodId}`;
      } else if (record.category === 'ADJUSTMENT') {
        expectedKey = adjustmentKeyFor(record.adjustmentId);
      } else {
        expectedKey = investmentKeyFor(record.investmentId);
      }
      if (key !== expectedKey) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotency[${index}].key: mismatch with record`);
      }
      if (nextIdempotency.has(key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.idempotency[${index}]: duplicate key`);
      }
      nextIdempotency.set(key, record);
      nextIdempotencyOrder.push(key);
    }

    const nextTotals = snapshotValidation(
      () => validateSnapshotTotals(snapshotInput.totals),
      'snapshot.totals',
    );
    const snapCounters = snapshotInput.counters;
    inspectPlainRecord(snapCounters, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    checkAllowedKeys(snapCounters, COUNTER_KEY_SET, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    requireFields(snapCounters, COUNTER_KEYS, 'snapshot.counters', ERROR_REASON.SNAPSHOT_INVALID);
    const nextCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      nextCounters[key] = readNonNegativeSafeInteger(
        snapCounters[key],
        `snapshot.counters.${key}`,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
    }
    if (nextCounters.automaticAdjustments > nextCounters.adjustmentsAccepted) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.counters.automaticAdjustments: exceeds adjustmentsAccepted');
    }
    if (snapshotInput.investmentWrites !== nextCounters.investmentWrites) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.investmentWrites: mismatch with counters');
    }

    const nextLastRefusal = snapshotValidation(
      () => validateSnapshotLastRefusal(snapshotInput.lastRefusal),
      'snapshot.lastRefusal',
    );
    const nextLastEviction = snapshotValidation(
      () => validateSnapshotLastEviction(snapshotInput.lastEviction),
      'snapshot.lastEviction',
    );

    // Retained vs cumulative consistency checks (incremental totals cannot be
    // smaller than retained non-negative buckets/records).
    const retained = {
      completedRides: 0,
      failedRides: 0,
      cancelledRides: 0,
      cancelledWithoutPassengerRides: 0,
      revenueMinorUnits: 0,
      energyCostMinorUnits: 0,
      maintenanceCostMinorUnits: 0,
      incidentCostMinorUnits: 0,
      serviceCostMinorUnits: 0,
      insuranceCostMinorUnits: 0,
      salariesCostMinorUnits: 0,
      licensesCostMinorUnits: 0,
      investmentsMinorUnits: 0,
      adjustmentCount: 0,
      fixedCostApplications: 0,
    };
    let retainedInvestmentCount = 0;
    for (const bucket of nextMonthList) {
      for (const key of Object.keys(retained)) retained[key] += bucket[key];
      retainedInvestmentCount += bucket.investmentCount;
    }
    if (nextCounters.entriesAccepted < nextEntryOrder.length
      || nextCounters.adjustmentsAccepted < nextAdjustmentOrder.length
      || nextCounters.investmentWrites < nextInvestmentOrder.length
      || nextCounters.monthsCreated < nextMonthList.length
      || nextCounters.fixedMonthsApplied < retained.fixedCostApplications
      || nextCounters.investmentWrites < retainedInvestmentCount) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.counters: below retained record counts');
    }
    for (const key of Object.keys(retained)) {
      if (nextTotals[key] < retained[key]) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.totals.${key}: below retained month buckets`);
      }
    }

    // Retained record counts by month cannot exceed month bucket counters.
    const retainedEntrySumsByMonth = new Map();
    const retainedEntryTotalSums = {
      completedRides: 0,
      failedRides: 0,
      cancelledRides: 0,
      cancelledWithoutPassengerRides: 0,
      revenueMinorUnits: 0,
      energyCostMinorUnits: 0,
      maintenanceCostMinorUnits: 0,
      incidentCostMinorUnits: 0,
      serviceCostMinorUnits: 0,
    };
    for (const entry of nextEntriesByRide.values()) {
      let sums = retainedEntrySumsByMonth.get(entry.monthPeriodId);
      if (!sums) {
        sums = {
          completedRides: 0,
          failedRides: 0,
          cancelledRides: 0,
          cancelledWithoutPassengerRides: 0,
          revenueMinorUnits: 0,
          energyCostMinorUnits: 0,
          maintenanceCostMinorUnits: 0,
          incidentCostMinorUnits: 0,
          serviceCostMinorUnits: 0,
        };
        retainedEntrySumsByMonth.set(entry.monthPeriodId, sums);
      }
      if (entry.terminalState === RIDE_STATES.COMPLETED) {
        sums.completedRides += 1;
        retainedEntryTotalSums.completedRides += 1;
      } else if (entry.terminalState === RIDE_STATES.FAILED) {
        sums.failedRides += 1;
        retainedEntryTotalSums.failedRides += 1;
      } else {
        sums.cancelledRides += 1;
        retainedEntryTotalSums.cancelledRides += 1;
        if (!entry.passengerAboard) {
          sums.cancelledWithoutPassengerRides += 1;
          retainedEntryTotalSums.cancelledWithoutPassengerRides += 1;
        }
      }
      sums.revenueMinorUnits += entry.revenueMinorUnits;
      retainedEntryTotalSums.revenueMinorUnits += entry.revenueMinorUnits;
      const categorySums = [
        ['energyCostMinorUnits', entry.lines[0].amountMinorUnits],
        ['maintenanceCostMinorUnits', entry.lines[1].amountMinorUnits],
        ['incidentCostMinorUnits', entry.lines[2].amountMinorUnits],
        ['serviceCostMinorUnits', entry.lines[3].amountMinorUnits],
      ];
      for (const [key, amount] of categorySums) {
        sums[key] += amount;
        retainedEntryTotalSums[key] += amount;
      }
    }
    const entriesEvictedClean = nextCounters.entriesEvicted === 0;
    for (const [periodId, sums] of retainedEntrySumsByMonth) {
      const bucket = ctx.monthBuckets.get(periodId);
      if (!bucket) continue;
      for (const key of Object.keys(sums)) {
        if (bucket[key] < sums[key]) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months: ${key} below retained entries`);
        }
      }
    }
    if (entriesEvictedClean) {
      for (const bucket of nextMonthList) {
        const sums = retainedEntrySumsByMonth.get(bucket.periodId) ?? {
          completedRides: 0,
          failedRides: 0,
          cancelledRides: 0,
          cancelledWithoutPassengerRides: 0,
          revenueMinorUnits: 0,
          energyCostMinorUnits: 0,
          maintenanceCostMinorUnits: 0,
          incidentCostMinorUnits: 0,
          serviceCostMinorUnits: 0,
        };
        for (const key of Object.keys(sums)) {
          if (bucket[key] !== sums[key]) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.months.${key}: mismatch with retained entries`);
          }
        }
      }
      const totalsEntryKeys = [
        'completedRides', 'failedRides', 'cancelledRides',
        'cancelledWithoutPassengerRides', 'revenueMinorUnits',
        'energyCostMinorUnits', 'maintenanceCostMinorUnits',
        'incidentCostMinorUnits', 'serviceCostMinorUnits',
      ];
      for (const key of totalsEntryKeys) {
        if (nextTotals[key] !== retainedEntryTotalSums[key]) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.totals.${key}: mismatch with retained entries`);
        }
      }
    }

    const retainedAdjustmentSumsByMonth = new Map();
    const retainedAdjustmentByRide = new Map();
    let retainedAdjustmentTotal = 0;
    for (const adjustment of nextAdjustmentsById.values()) {
      const expectedMonth = snapshotValidation(
        () => monthPeriodFor(adjustment.tick, ctx.config, ctx.epochStartTick, ctx.epochIndex),
        'snapshot.adjustments',
      );
      let monthEntry = retainedAdjustmentSumsByMonth.get(expectedMonth.periodId);
      if (!monthEntry) {
        monthEntry = { count: 0, amountMinorUnits: 0 };
        retainedAdjustmentSumsByMonth.set(expectedMonth.periodId, monthEntry);
      }
      monthEntry.count += 1;
      monthEntry.amountMinorUnits += adjustment.amountMinorUnits;
      retainedAdjustmentByRide.set(
        adjustment.rideId,
        (retainedAdjustmentByRide.get(adjustment.rideId) ?? 0) + adjustment.amountMinorUnits,
      );
      retainedAdjustmentTotal += adjustment.amountMinorUnits;
    }
    const adjustmentsEvictedClean = nextCounters.adjustmentsEvicted === 0;
    for (const [periodId, sums] of retainedAdjustmentSumsByMonth) {
      const bucket = ctx.monthBuckets.get(periodId);
      if (bucket && bucket.adjustmentCount < sums.count) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.months: adjustment count below retained adjustments');
      }
    }
    if (adjustmentsEvictedClean) {
      for (const bucket of nextMonthList) {
        const sums = retainedAdjustmentSumsByMonth.get(bucket.periodId) ?? { count: 0, amountMinorUnits: 0 };
        if (bucket.adjustmentCount !== sums.count
          || bucket.adjustmentMinorUnits !== sums.amountMinorUnits) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.months: adjustment totals mismatch with retained adjustments');
        }
      }
      if (nextTotals.adjustmentMinorUnits !== retainedAdjustmentTotal) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.adjustmentMinorUnits: mismatch with retained adjustments');
      }
      let retainedAdjustmentCount = 0;
      for (const sums of retainedAdjustmentSumsByMonth.values()) retainedAdjustmentCount += sums.count;
      if (nextTotals.adjustmentCount !== retainedAdjustmentCount) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.adjustmentCount: mismatch with retained adjustments');
      }
      for (const rideId of nextEntryOrder) {
        const expected = retainedAdjustmentByRide.get(rideId) ?? 0;
        if (nextEntryNetAdjustments.get(rideId) !== expected) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.entryNetAdjustments.${rideId}: mismatch with retained adjustments`);
        }
      }
    }

    const retainedInvestmentsByMonth = new Map();
    let retainedInvestmentTotal = 0;
    let retainedInvestmentRecords = 0;
    for (const investment of nextInvestmentsById.values()) {
      let entry = retainedInvestmentsByMonth.get(investment.monthPeriodId);
      if (!entry) {
        entry = { count: 0, amountMinorUnits: 0 };
        retainedInvestmentsByMonth.set(investment.monthPeriodId, entry);
      }
      entry.count += 1;
      entry.amountMinorUnits += investment.amountMinorUnits;
      retainedInvestmentTotal += investment.amountMinorUnits;
      retainedInvestmentRecords += 1;
    }
    const investmentsEvictedClean = nextCounters.investmentsEvicted === 0;
    for (const [periodId, sums] of retainedInvestmentsByMonth) {
      const bucket = ctx.monthBuckets.get(periodId);
      if (bucket && (bucket.investmentCount < sums.count
        || bucket.investmentsMinorUnits < sums.amountMinorUnits)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.months: investments below retained investments');
      }
    }
    if (investmentsEvictedClean) {
      for (const bucket of nextMonthList) {
        const sums = retainedInvestmentsByMonth.get(bucket.periodId) ?? { count: 0, amountMinorUnits: 0 };
        if (bucket.investmentCount !== sums.count
          || bucket.investmentsMinorUnits !== sums.amountMinorUnits) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.months: investments mismatch with retained investments');
        }
      }
      if (nextTotals.investmentsMinorUnits !== retainedInvestmentTotal
        || nextCounters.investmentWrites !== retainedInvestmentRecords) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.totals.investmentsMinorUnits: mismatch with retained investments');
      }
    }
    if (nextCounters.fixedMonthsApplied === retained.fixedCostApplications) {
      for (const key of FIXED_COST_ACC_KEYS) {
        let sum = 0;
        for (const bucket of nextMonthList) sum += bucket[key];
        if (nextTotals[key] !== sum) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.totals.${key}: mismatch with retained fixed costs`);
        }
      }
    }

    // Atomic commit after every check passed.
    config = nextConfig;
    epochStartTick = nextEpochStartTick;
    epochIndex = nextEpochIndex;
    tickVar = nextTick;
    scheduleMap = nextScheduleMap;
    scheduleList = nextSchedules;
    activeCostScheduleVersion = nextActive;
    monthBuckets = ctx.monthBuckets;
    monthOrder = nextMonthList.map((bucket) => bucket.periodId);
    entriesByRide = nextEntriesByRide;
    entryOrder = nextEntryOrder;
    entryNetAdjustments = nextEntryNetAdjustments;
    adjustmentsById = nextAdjustmentsById;
    adjustmentsByRide = nextAdjustmentsByRide;
    adjustmentOrder = nextAdjustmentOrder;
    investmentsById = nextInvestmentsById;
    investmentOrder = nextInvestmentOrder;
    idempotency = nextIdempotency;
    idempotencyOrder = nextIdempotencyOrder;
    evictedThroughMonthIndex = nextEvictedThrough;
    totalsAcc = nextTotals;
    counters = nextCounters;
    lastRefusal = nextLastRefusal;
    lastEviction = nextLastEviction;
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_RESTORE_RESULT'),
      restored: true,
      tick: tickVar,
      months: monthBuckets.size,
      entries: entriesByRide.size,
      adjustments: adjustmentsById.size,
      investments: investmentsById.size,
      idempotencyKeys: idempotency.size,
      revenueMinorUnits: totalsAcc.revenueMinorUnits,
      ...ownershipFields(),
    });
  }

  /* ---- Monthly fixed costs ---- */

  function buildFixedCostEntry(bucket) {
    if (!bucket || bucket.fixedCostApplications !== 1) return null;
    let gross = 0;
    for (const line of bucket.fixedCostLines) gross += line.amountMinorUnits;
    return deepFreeze({
      ...baseFields('MONTHLY_FIXED_COST'),
      fixedCostEntryId: bucket.fixedCostEntryId,
      monthPeriodId: bucket.periodId,
      tick: bucket.fixedCostsAppliedTick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      costScheduleVersion: bucket.fixedCostScheduleVersion,
      lines: freezeArray(bucket.fixedCostLines),
      grossCostMinorUnits: gross,
    });
  }

  function fixedCostDuplicateResult(period, existingBucket) {
    counters.fixedMonthsDuplicated += 1;
    const fixedCostEntry = buildFixedCostEntry(existingBucket);
    return deepFreeze({
      ...baseFields('COMPANY_FIXED_COST_RESULT'),
      status: COMPANY_RESULT_STATUSES.DUPLICATE,
      reason: COMPANY_RESULT_REASONS.DUPLICATE,
      duplicate: true,
      conflict: false,
      monthPeriodId: period.periodId,
      tick: fixedCostEntry ? fixedCostEntry.tick : null,
      fixedCostEntryId: fixedCostEntryIdFor(period.periodId),
      fixedCostEntry,
      fixedCostLines: fixedCostEntry ? fixedCostEntry.lines : EMPTY,
      grossFixedCostMinorUnits: fixedCostEntry ? fixedCostEntry.grossCostMinorUnits : null,
      ...ownershipFields(),
    });
  }

  function applyFixedCosts(input) {
    assertLive();
    const norm = normalizeFixedCostInput(input);
    const period = monthPeriodAt(norm.tick);
    const fixedKey = `company-fixed:${period.periodId}`;
    const existingBucket = monthBuckets.get(period.periodId) ?? null;
    const existingIdem = idempotency.get(fixedKey) ?? null;
    if ((existingBucket && existingBucket.fixedCostApplications > 0) || existingIdem) {
      return fixedCostDuplicateResult(period, existingBucket);
    }
    if (norm.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'fixedCost.tick: precedes current authoritative tick');
    }
    if (period.periodIndex <= evictedThroughMonthIndex) {
      counters.fixedMonthsRejected += 1;
      counters.rejectedPeriodEvicted += 1;
      setLastRefusal('FIXED_COST', COMPANY_RESULT_REASONS.PERIOD_EVICTED, {
        monthPeriodId: period.periodId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_FIXED_COST_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.PERIOD_EVICTED,
        duplicate: false,
        conflict: false,
        monthPeriodId: period.periodId,
        tick: norm.tick,
        fixedCostEntryId: null,
        fixedCostEntry: null,
        fixedCostLines: EMPTY,
        grossFixedCostMinorUnits: null,
        ...ownershipFields(),
      });
    }
    const schedule = scheduleMap.get(activeCostScheduleVersion);
    const lines = computeFixedCostLines(schedule, period.periodId);
    let gross = 0;
    for (const line of lines) gross += line.amountMinorUnits;

    const nextTotals = cloneTotalsAcc(totalsAcc);
    nextTotals.insuranceCostMinorUnits += lines[0].amountMinorUnits;
    nextTotals.salariesCostMinorUnits += lines[1].amountMinorUnits;
    nextTotals.licensesCostMinorUnits += lines[2].amountMinorUnits;
    nextTotals.fixedCostApplications += 1;
    assertFinancialTotalsIntegrity(nextTotals, 'totals');

    const bucket = ensureMonthBucket(period);
    bucket.insuranceCostMinorUnits += lines[0].amountMinorUnits;
    bucket.salariesCostMinorUnits += lines[1].amountMinorUnits;
    bucket.licensesCostMinorUnits += lines[2].amountMinorUnits;
    bucket.fixedCostApplications = 1;
    bucket.fixedCostEntryId = fixedCostEntryIdFor(period.periodId);
    bucket.fixedCostsAppliedTick = norm.tick;
    bucket.fixedCostScheduleVersion = schedule.costScheduleVersion;
    bucket.fixedCostLines = lines.slice();
    totalsAcc = nextTotals;
    const fixedCostEntry = buildFixedCostEntry(bucket);
    addIdempotency(fixedKey, {
      category: 'FIXED_COST',
      periodId: period.periodId,
      fixedCostEntryId: bucket.fixedCostEntryId,
      tick: norm.tick,
      costScheduleVersion: schedule.costScheduleVersion,
      grossCostMinorUnits: gross,
    });
    counters.fixedMonthsApplied += 1;
    tickVar = norm.tick;
    enforceMonthCapacity();
    return deepFreeze({
      ...baseFields('COMPANY_FIXED_COST_RESULT'),
      status: COMPANY_RESULT_STATUSES.APPLIED,
      reason: null,
      duplicate: false,
      conflict: false,
      monthPeriodId: period.periodId,
      tick: norm.tick,
      fixedCostEntryId: fixedCostEntry.fixedCostEntryId,
      fixedCostEntry,
      fixedCostLines: fixedCostEntry.lines,
      grossFixedCostMinorUnits: gross,
      ...ownershipFields(),
    });
  }

  /* ---- Per-ride cost entries ---- */

  function rideCostDuplicates(norm) {
    const existingEntry = entriesByRide.get(norm.rideId) ?? null;
    const existingIdem = idempotency.get(rideCostKeyFor(norm.rideId)) ?? null;
    const storedFingerprint = existingEntry
      ? conflictFingerprintForEntry(existingEntry)
      : existingIdem && existingIdem.category === 'RIDE_COST'
        ? existingIdem.fingerprint
        : null;
    const conflict = storedFingerprint !== null
      && !plainEqual(storedFingerprint, norm.fingerprint);
    counters.entryDuplicates += 1;
    let netCost = null;
    let profit = null;
    if (existingEntry) {
      const adj = entryNetAdjustments.get(existingEntry.rideId) ?? 0;
      netCost = existingEntry.grossCostMinorUnits + adj;
      profit = existingEntry.revenueMinorUnits - netCost;
    }
    return deepFreeze({
      ...baseFields('COMPANY_RIDE_COST_RESULT'),
      status: COMPANY_RESULT_STATUSES.DUPLICATE,
      reason: COMPANY_RESULT_REASONS.DUPLICATE,
      duplicate: true,
      conflict,
      rideId: norm.rideId,
      entryId: rideCostEntryIdFor(norm.rideId),
      idempotencyKey: rideCostKeyFor(norm.rideId),
      tick: existingEntry ? existingEntry.tick : null,
      monthPeriodId: existingEntry ? existingEntry.monthPeriodId : null,
      entry: existingEntry,
      adjustments: existingEntry ? adjustmentsForInternal(norm.rideId) : EMPTY,
      revenueMinorUnits: existingEntry ? existingEntry.revenueMinorUnits : null,
      grossCostMinorUnits: existingEntry ? existingEntry.grossCostMinorUnits : null,
      netCostMinorUnits: netCost,
      profitMinorUnits: profit,
      ...ownershipFields(),
    });
  }

  function recordRideCost(input) {
    assertLive();
    const norm = normalizeRideCostInput(input);
    const entryKey = rideCostKeyFor(norm.rideId);
    if (entriesByRide.has(norm.rideId) || idempotency.has(entryKey)) {
      return rideCostDuplicates(norm);
    }
    if (norm.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'rideCost.tick: precedes current authoritative tick');
    }
    const period = monthPeriodAt(norm.tick);
    if (period.periodIndex <= evictedThroughMonthIndex) {
      counters.entriesRejected += 1;
      counters.rejectedPeriodEvicted += 1;
      setLastRefusal('RIDE_COST', COMPANY_RESULT_REASONS.PERIOD_EVICTED, {
        rideId: norm.rideId,
        monthPeriodId: period.periodId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_RIDE_COST_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.PERIOD_EVICTED,
        duplicate: false,
        conflict: false,
        rideId: norm.rideId,
        entryId: rideCostEntryIdFor(norm.rideId),
        idempotencyKey: entryKey,
        tick: norm.tick,
        monthPeriodId: period.periodId,
        entry: null,
        adjustments: EMPTY,
        revenueMinorUnits: null,
        grossCostMinorUnits: null,
        netCostMinorUnits: null,
        profitMinorUnits: null,
        ...ownershipFields(),
      });
    }
    const schedule = scheduleMap.get(activeCostScheduleVersion);
    const lines = computeRideCostLines(schedule, {
      rideId: norm.rideId,
      plannedDistanceMm: norm.plannedDistanceMm,
      incidentCount: norm.incidentCount,
    });
    let gross = 0;
    for (const line of lines) gross += line.amountMinorUnits;
    const entry = deepFreeze({
      ...recordBaseFields('RIDE_COST_ENTRY'),
      entryId: rideCostEntryIdFor(norm.rideId),
      idempotencyKey: entryKey,
      rideId: norm.rideId,
      settlementId: norm.settlementId,
      pricingVersion: norm.pricingVersion,
      terminalState: norm.terminalState,
      terminalReason: norm.terminalReason,
      passengerAboard: norm.passengerAboard,
      revenueMinorUnits: norm.revenueMinorUnits,
      tick: norm.tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      costScheduleVersion: schedule.costScheduleVersion,
      plannedDistanceM: norm.plannedDistanceM,
      plannedDistanceMm: norm.plannedDistanceMm,
      incidentCount: norm.incidentCount,
      lines,
      grossCostMinorUnits: gross,
      monthPeriodId: period.periodId,
    });

    let autoAdjustment = null;
    let autoAdjustmentAmount = 0;
    if (norm.terminalState === RIDE_STATES.CANCELLED && norm.passengerAboard === false) {
      const serviceLine = lines[3];
      if (serviceLine.amountMinorUnits > 0) {
        const adjustmentId = serviceNotDeliveredAdjustmentIdFor(norm.rideId);
        const adjKey = adjustmentKeyFor(adjustmentId);
        if (adjustmentsById.has(adjustmentId) || idempotency.has(adjKey)) {
          fail(ERROR_REASON.ADJUSTMENT_ID_CONFLICT, 'automatic SERVICE_NOT_DELIVERED adjustment id collision');
        }
        autoAdjustmentAmount = -serviceLine.amountMinorUnits;
        autoAdjustment = deepFreeze({
          ...recordBaseFields('COST_ADJUSTMENT'),
          adjustmentId,
          idempotencyKey: adjKey,
          entryId: entry.entryId,
          rideId: norm.rideId,
          lineId: serviceLine.lineId,
          category: COMPANY_PER_RIDE_CATEGORIES.SERVICE,
          cause: COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED,
          amountMinorUnits: autoAdjustmentAmount,
          automatic: true,
          tick: norm.tick,
          currency: COMPANY_FINANCE_CURRENCY,
          currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
          costScheduleVersion: schedule.costScheduleVersion,
          costModelVersion: serviceLine.costModelVersion,
        });
      }
    }

    // Validate cumulative overflow atomically before committing.
    const nextTotals = cloneTotalsAcc(totalsAcc);
    if (norm.terminalState === RIDE_STATES.COMPLETED) nextTotals.completedRides += 1;
    else if (norm.terminalState === RIDE_STATES.FAILED) nextTotals.failedRides += 1;
    else {
      nextTotals.cancelledRides += 1;
      if (!norm.passengerAboard) nextTotals.cancelledWithoutPassengerRides += 1;
    }
    nextTotals.revenueMinorUnits += norm.revenueMinorUnits;
    nextTotals.energyCostMinorUnits += lines[0].amountMinorUnits;
    nextTotals.maintenanceCostMinorUnits += lines[1].amountMinorUnits;
    nextTotals.incidentCostMinorUnits += lines[2].amountMinorUnits;
    nextTotals.serviceCostMinorUnits += lines[3].amountMinorUnits;
    if (autoAdjustment) {
      nextTotals.adjustmentMinorUnits += autoAdjustmentAmount;
      nextTotals.adjustmentCount += 1;
    }
    assertFinancialTotalsIntegrity(nextTotals, 'totals');

    const bucket = ensureMonthBucket(period);
    bucket.revenueMinorUnits += norm.revenueMinorUnits;
    if (norm.terminalState === RIDE_STATES.COMPLETED) bucket.completedRides += 1;
    else if (norm.terminalState === RIDE_STATES.FAILED) bucket.failedRides += 1;
    else {
      bucket.cancelledRides += 1;
      if (!norm.passengerAboard) bucket.cancelledWithoutPassengerRides += 1;
    }
    bucket.energyCostMinorUnits += lines[0].amountMinorUnits;
    bucket.maintenanceCostMinorUnits += lines[1].amountMinorUnits;
    bucket.incidentCostMinorUnits += lines[2].amountMinorUnits;
    bucket.serviceCostMinorUnits += lines[3].amountMinorUnits;
    if (autoAdjustment) {
      bucket.adjustmentMinorUnits += autoAdjustmentAmount;
      bucket.adjustmentCount += 1;
    }
    totalsAcc = nextTotals;

    addEntryRecord(entry);
    addIdempotency(entryKey, {
      category: 'RIDE_COST',
      rideId: norm.rideId,
      entryId: entry.entryId,
      fingerprint: norm.fingerprint,
    });
    if (autoAdjustment) {
      entryNetAdjustments.set(norm.rideId, autoAdjustmentAmount);
      addAdjustmentRecord(autoAdjustment);
      addIdempotency(autoAdjustment.idempotencyKey, {
        category: 'ADJUSTMENT',
        adjustmentId: autoAdjustment.adjustmentId,
        rideId: norm.rideId,
        entryId: entry.entryId,
        fingerprint: {
          adjustmentId: autoAdjustment.adjustmentId,
          rideId: norm.rideId,
          entryId: entry.entryId,
          lineId: autoAdjustment.lineId,
          cause: autoAdjustment.cause,
          amountMinorUnits: autoAdjustment.amountMinorUnits,
          automatic: true,
          tick: autoAdjustment.tick,
        },
      });
      counters.adjustmentsAccepted += 1;
      counters.automaticAdjustments += 1;
    }
    counters.entriesAccepted += 1;
    tickVar = norm.tick;
    enforceMonthCapacity();

    const netCost = gross + (autoAdjustment ? autoAdjustmentAmount : 0);
    return deepFreeze({
      ...baseFields('COMPANY_RIDE_COST_RESULT'),
      status: COMPANY_RESULT_STATUSES.RECORDED,
      reason: null,
      duplicate: false,
      conflict: false,
      rideId: norm.rideId,
      entryId: entry.entryId,
      idempotencyKey: entryKey,
      tick: norm.tick,
      monthPeriodId: period.periodId,
      entry,
      adjustments: autoAdjustment ? freezeArray([autoAdjustment]) : EMPTY,
      revenueMinorUnits: norm.revenueMinorUnits,
      grossCostMinorUnits: gross,
      netCostMinorUnits: netCost,
      profitMinorUnits: norm.revenueMinorUnits - netCost,
      ...ownershipFields(),
    });
  }

  /* ---- Explicit signed adjustments ---- */

  function adjustmentFingerprintFromRecord(record) {
    return {
      adjustmentId: record.adjustmentId,
      rideId: record.rideId,
      entryId: record.entryId,
      lineId: record.lineId,
      cause: record.cause,
      amountMinorUnits: record.amountMinorUnits,
      automatic: record.automatic,
      tick: record.tick,
    };
  }

  function applyAdjustment(input) {
    assertLive();
    const norm = normalizeAdjustmentInput(input);
    const key = adjustmentKeyFor(norm.adjustmentId);
    const existingAdjustment = adjustmentsById.get(norm.adjustmentId) ?? null;
    const existingIdem = idempotency.get(key) ?? null;
    if (existingAdjustment || existingIdem) {
      const storedFingerprint = existingAdjustment
        ? adjustmentFingerprintFromRecord(existingAdjustment)
        : existingIdem && existingIdem.category === 'ADJUSTMENT'
          ? existingIdem.fingerprint
          : null;
      if (storedFingerprint === null || !plainEqual(storedFingerprint, norm.fingerprint)) {
        fail(ERROR_REASON.ADJUSTMENT_ID_CONFLICT, 'adjustment.adjustmentId: conflicting reuse');
      }
      counters.adjustmentDuplicates += 1;
      const entry = entriesByRide.get(norm.rideId) ?? null;
      let netCost = null;
      let profit = null;
      if (entry) {
        netCost = entry.grossCostMinorUnits + (entryNetAdjustments.get(entry.rideId) ?? 0);
        profit = entry.revenueMinorUnits - netCost;
      }
      return deepFreeze({
        ...baseFields('COMPANY_ADJUSTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.DUPLICATE,
        reason: COMPANY_RESULT_REASONS.DUPLICATE,
        duplicate: true,
        conflict: false,
        adjustmentId: norm.adjustmentId,
        entryId: norm.entryId,
        rideId: norm.rideId,
        tick: existingAdjustment ? existingAdjustment.tick : null,
        adjustment: existingAdjustment,
        netCostMinorUnits: netCost,
        profitMinorUnits: profit,
        ...ownershipFields(),
      });
    }
    if (norm.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'adjustment.tick: precedes current authoritative tick');
    }
    const entry = entriesByRide.get(norm.rideId) ?? null;
    if (!entry) {
      counters.adjustmentsRejected += 1;
      counters.rejectedEntryNotFound += 1;
      setLastRefusal('ADJUSTMENT', COMPANY_RESULT_REASONS.ENTRY_NOT_FOUND, {
        rideId: norm.rideId,
        adjustmentId: norm.adjustmentId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_ADJUSTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.ENTRY_NOT_FOUND,
        duplicate: false,
        conflict: false,
        adjustmentId: norm.adjustmentId,
        entryId: norm.entryId,
        rideId: norm.rideId,
        tick: norm.tick,
        adjustment: null,
        netCostMinorUnits: null,
        profitMinorUnits: null,
        ...ownershipFields(),
      });
    }
    let line = null;
    if (norm.lineId !== null) {
      line = entry.lines.find((item) => item.lineId === norm.lineId) ?? null;
      if (!line) {
        fail(ERROR_REASON.INVALID_LINE, 'adjustment.lineId: unknown line on the original entry');
      }
    }
    const currentEntryAdj = entryNetAdjustments.get(norm.rideId) ?? 0;
    const nextEntryAdj = currentEntryAdj + norm.amountMinorUnits;
    if (!Number.isSafeInteger(nextEntryAdj)
      || entry.grossCostMinorUnits + nextEntryAdj < 0) {
      counters.adjustmentsRejected += 1;
      counters.rejectedAdjustmentExceedsCost += 1;
      setLastRefusal('ADJUSTMENT', COMPANY_RESULT_REASONS.ADJUSTMENT_EXCEEDS_COST, {
        rideId: norm.rideId,
        adjustmentId: norm.adjustmentId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_ADJUSTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.ADJUSTMENT_EXCEEDS_COST,
        duplicate: false,
        conflict: false,
        adjustmentId: norm.adjustmentId,
        entryId: norm.entryId,
        rideId: norm.rideId,
        tick: norm.tick,
        adjustment: null,
        netCostMinorUnits: entry.grossCostMinorUnits + currentEntryAdj,
        profitMinorUnits: entry.revenueMinorUnits - (entry.grossCostMinorUnits + currentEntryAdj),
        ...ownershipFields(),
      });
    }
    if (entry.grossCostMinorUnits + nextEntryAdj > MAX_MINOR) {
      fail(ERROR_REASON.AMOUNT_OVERFLOW, 'adjustment: entry net cost exceeds minor-unit bounds');
    }
    const period = monthPeriodAt(norm.tick);
    if (period.periodIndex <= evictedThroughMonthIndex) {
      counters.adjustmentsRejected += 1;
      counters.rejectedPeriodEvicted += 1;
      setLastRefusal('ADJUSTMENT', COMPANY_RESULT_REASONS.PERIOD_EVICTED, {
        rideId: norm.rideId,
        adjustmentId: norm.adjustmentId,
        monthPeriodId: period.periodId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_ADJUSTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.PERIOD_EVICTED,
        duplicate: false,
        conflict: false,
        adjustmentId: norm.adjustmentId,
        entryId: norm.entryId,
        rideId: norm.rideId,
        tick: norm.tick,
        adjustment: null,
        netCostMinorUnits: null,
        profitMinorUnits: null,
        ...ownershipFields(),
      });
    }
    const nextTotals = cloneTotalsAcc(totalsAcc);
    nextTotals.adjustmentMinorUnits += norm.amountMinorUnits;
    nextTotals.adjustmentCount += 1;
    assertFinancialTotalsIntegrity(nextTotals, 'totals');

    const adjustment = deepFreeze({
      ...recordBaseFields('COST_ADJUSTMENT'),
      adjustmentId: norm.adjustmentId,
      idempotencyKey: key,
      entryId: entry.entryId,
      rideId: norm.rideId,
      lineId: line ? line.lineId : null,
      category: line ? line.category : null,
      cause: norm.cause,
      amountMinorUnits: norm.amountMinorUnits,
      automatic: false,
      tick: norm.tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      costScheduleVersion: entry.costScheduleVersion,
      costModelVersion: line ? line.costModelVersion : null,
    });
    const bucket = ensureMonthBucket(period);
    bucket.adjustmentMinorUnits += norm.amountMinorUnits;
    bucket.adjustmentCount += 1;
    totalsAcc = nextTotals;
    entryNetAdjustments.set(norm.rideId, nextEntryAdj);
    addAdjustmentRecord(adjustment);
    addIdempotency(key, {
      category: 'ADJUSTMENT',
      adjustmentId: adjustment.adjustmentId,
      rideId: adjustment.rideId,
      entryId: adjustment.entryId,
      fingerprint: adjustmentFingerprintFromRecord(adjustment),
    });
    counters.adjustmentsAccepted += 1;
    tickVar = norm.tick;
    enforceMonthCapacity();
    const netCost = entry.grossCostMinorUnits + nextEntryAdj;
    return deepFreeze({
      ...baseFields('COMPANY_ADJUSTMENT_RESULT'),
      status: COMPANY_RESULT_STATUSES.APPLIED,
      reason: null,
      duplicate: false,
      conflict: false,
      adjustmentId: adjustment.adjustmentId,
      entryId: entry.entryId,
      rideId: norm.rideId,
      tick: norm.tick,
      monthPeriodId: period.periodId,
      adjustment,
      entryNetCostMinorUnits: netCost,
      netCostMinorUnits: netCost,
      profitMinorUnits: entry.revenueMinorUnits - netCost,
      ...ownershipFields(),
    });
  }

  /* ---- Separate company investments ---- */

  function investmentFingerprintFromEntry(entry) {
    return {
      investmentId: entry.investmentId,
      amountMinorUnits: entry.amountMinorUnits,
      investmentModelVersion: entry.investmentModelVersion,
      investmentKind: entry.investmentKind,
      referenceId: entry.referenceId,
    };
  }

  function recordInvestment(input) {
    assertLive();
    const norm = normalizeInvestmentInput(input);
    const key = investmentKeyFor(norm.investmentId);
    const existingInvestment = investmentsById.get(norm.investmentId) ?? null;
    const existingIdem = idempotency.get(key) ?? null;
    if (existingInvestment || existingIdem) {
      const storedFingerprint = existingInvestment
        ? investmentFingerprintFromEntry(existingInvestment)
        : existingIdem && existingIdem.category === 'INVESTMENT'
          ? existingIdem.fingerprint
          : null;
      if (storedFingerprint === null || !plainEqual(storedFingerprint, norm.fingerprint)) {
        fail(ERROR_REASON.INVESTMENT_ID_CONFLICT, 'investment.investmentId: conflicting reuse');
      }
      counters.investmentDuplicates += 1;
      return deepFreeze({
        ...baseFields('COMPANY_INVESTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.DUPLICATE,
        reason: COMPANY_RESULT_REASONS.DUPLICATE,
        duplicate: true,
        conflict: false,
        investmentId: norm.investmentId,
        tick: existingInvestment ? existingInvestment.tick : null,
        investment: existingInvestment,
        amountMinorUnits: existingInvestment ? existingInvestment.amountMinorUnits : null,
        monthPeriodId: existingInvestment ? existingInvestment.monthPeriodId : null,
        ...ownershipFields(),
      });
    }
    if (norm.tick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'investment.tick: precedes current authoritative tick');
    }
    const period = monthPeriodAt(norm.tick);
    if (period.periodIndex <= evictedThroughMonthIndex) {
      counters.investmentsRejected += 1;
      counters.rejectedPeriodEvicted += 1;
      setLastRefusal('INVESTMENT', COMPANY_RESULT_REASONS.PERIOD_EVICTED, {
        investmentId: norm.investmentId,
        monthPeriodId: period.periodId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_INVESTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.PERIOD_EVICTED,
        duplicate: false,
        conflict: false,
        investmentId: norm.investmentId,
        tick: norm.tick,
        investment: null,
        amountMinorUnits: norm.amountMinorUnits,
        monthPeriodId: period.periodId,
        availableCashMinorUnits: null,
        ...ownershipFields(),
      });
    }
    const financials = computeFinancials(totalsAcc, initialCashMinorUnits);
    const availableCash = financials.cashMinorUnits;
    if (norm.amountMinorUnits > availableCash) {
      counters.investmentsRejected += 1;
      counters.rejectedInsufficientCash += 1;
      setLastRefusal('INVESTMENT', COMPANY_RESULT_REASONS.INSUFFICIENT_CASH, {
        investmentId: norm.investmentId,
        tick: norm.tick,
      });
      return deepFreeze({
        ...baseFields('COMPANY_INVESTMENT_RESULT'),
        status: COMPANY_RESULT_STATUSES.REJECTED,
        reason: COMPANY_RESULT_REASONS.INSUFFICIENT_CASH,
        duplicate: false,
        conflict: false,
        investmentId: norm.investmentId,
        tick: norm.tick,
        investment: null,
        amountMinorUnits: norm.amountMinorUnits,
        monthPeriodId: period.periodId,
        availableCashMinorUnits: availableCash,
        ...ownershipFields(),
      });
    }
    const nextTotals = cloneTotalsAcc(totalsAcc);
    nextTotals.investmentsMinorUnits += norm.amountMinorUnits;
    checkNonNegativeTotalOverflow('investmentsMinorUnits', nextTotals.investmentsMinorUnits, 'totals');
    const investment = deepFreeze({
      ...recordBaseFields('COMPANY_INVESTMENT'),
      investmentId: norm.investmentId,
      idempotencyKey: key,
      tick: norm.tick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      amountMinorUnits: norm.amountMinorUnits,
      investmentModelVersion: norm.investmentModelVersion,
      investmentKind: norm.kind,
      referenceId: norm.referenceId,
      monthPeriodId: period.periodId,
    });
    const bucket = ensureMonthBucket(period);
    bucket.investmentsMinorUnits += norm.amountMinorUnits;
    bucket.investmentCount += 1;
    totalsAcc = nextTotals;
    addInvestmentRecord(investment);
    addIdempotency(key, {
      category: 'INVESTMENT',
      investmentId: investment.investmentId,
      fingerprint: investmentFingerprintFromEntry(investment),
    });
    counters.investmentWrites += 1;
    tickVar = norm.tick;
    enforceMonthCapacity();
    return deepFreeze({
      ...baseFields('COMPANY_INVESTMENT_RESULT'),
      status: COMPANY_RESULT_STATUSES.APPLIED,
      reason: null,
      duplicate: false,
      conflict: false,
      investmentId: investment.investmentId,
      tick: norm.tick,
      monthPeriodId: period.periodId,
      investment,
      amountMinorUnits: investment.amountMinorUnits,
      investmentModelVersion: investment.investmentModelVersion,
      investmentsMinorUnits: totalsAcc.investmentsMinorUnits,
      ...ownershipFields(),
    });
  }

  /* ---- Schedule registry ---- */

  function registerCostSchedule(scheduleInput) {
    assertLive();
    const schedule = createCompanyCostSchedule(scheduleInput);
    const existing = scheduleMap.get(schedule.costScheduleVersion);
    if (existing) {
      if (companyCostSchedulesEqual(existing, schedule)) {
        return deepFreeze({
          ...baseFields('COMPANY_COST_SCHEDULE_RESULT'),
          status: COMPANY_SCHEDULE_STATUSES.EXISTING,
          duplicate: true,
          schedule: existing,
        });
      }
      fail(
        ERROR_REASON.SCHEDULE_VERSION_CONFLICT,
        `registerCostSchedule: costScheduleVersion ${schedule.costScheduleVersion} already exists with different data`,
      );
    }
    if (scheduleList.length >= maxSchedules) {
      fail(ERROR_REASON.SCHEDULE_LIMIT, `registerCostSchedule: schedule capacity ${maxSchedules} reached`);
    }
    scheduleMap.set(schedule.costScheduleVersion, schedule);
    scheduleList.push(schedule);
    return deepFreeze({
      ...baseFields('COMPANY_COST_SCHEDULE_RESULT'),
      status: COMPANY_SCHEDULE_STATUSES.REGISTERED,
      duplicate: false,
      schedule,
    });
  }

  function readSchedule(versionInput, path = 'costScheduleVersion') {
    const version = readBoundedString(
      versionInput,
      path,
      LIMITS.maxVersionCodeUnits,
      ERROR_REASON.INVALID_SCHEDULE_VERSION,
    );
    const schedule = scheduleMap.get(version);
    if (!schedule) {
      fail(ERROR_REASON.UNKNOWN_SCHEDULE, `${path}: unknown cost schedule ${version}`);
    }
    return schedule;
  }

  function setActiveCostSchedule(versionInput) {
    assertLive();
    const schedule = readSchedule(versionInput, 'setActiveCostSchedule');
    activeCostScheduleVersion = schedule.costScheduleVersion;
    return deepFreeze({
      ...baseFields('COMPANY_COST_SCHEDULE_RESULT'),
      activeCostScheduleVersion,
      schedule,
    });
  }

  function activeCostScheduleVersionRead() {
    assertLive();
    return activeCostScheduleVersion;
  }

  function schedule(versionInput) {
    assertLive();
    if (versionInput === undefined) {
      return scheduleMap.get(activeCostScheduleVersion);
    }
    return readSchedule(versionInput, 'schedule');
  }

  function schedules() {
    assertLive();
    return freezeArray(scheduleList);
  }

  /* ---- Tick and read models ---- */

  function setTick(tickInput) {
    assertLive();
    const nextTick = readNonNegativeSafeInteger(tickInput, 'tick', ERROR_REASON.INVALID_TICK);
    if (nextTick < epochStartTick) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes epochStartTick');
    }
    if (nextTick < tickVar) {
      fail(ERROR_REASON.STALE_TICK, 'tick: precedes current authoritative tick');
    }
    tickVar = nextTick;
    const period = monthPeriodAt(tickVar);
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_TICK_RESULT'),
      tick: tickVar,
      epochIndex,
      epochStartTick,
      monthPeriodId: period.periodId,
      date: economyDateAtTick(tickVar, calendarOptions()),
      ...ownershipFields(),
    });
  }

  function tick() {
    assertLive();
    return tickVar;
  }

  function buildMonthReadModel(bucket, reportTick) {
    const gross = sumCostCategories(bucket);
    const netCostMinorUnits = gross.gross + bucket.adjustmentMinorUnits;
    const profitMinorUnits = bucket.revenueMinorUnits - netCostMinorUnits;
    const terminalRides = bucket.completedRides + bucket.failedRides + bucket.cancelledRides;
    const eventCount = terminalRides
      + bucket.adjustmentCount
      + bucket.fixedCostApplications
      + bucket.investmentCount;
    const fixedCostsApplied = bucket.fixedCostApplications === 1;
    return deepFreeze({
      ...baseFields('COMPANY_MONTH_BUCKET'),
      periodKind: 'MONTH',
      state: 'AVAILABLE',
      reason: null,
      ...periodMetadataFrom(bucket),
      ...completenessFieldsFor(bucket, reportTick),
      reportTick,
      terminalRides,
      completedRides: bucket.completedRides,
      failedRides: bucket.failedRides,
      cancelledRides: bucket.cancelledRides,
      cancelledWithoutPassengerRides: bucket.cancelledWithoutPassengerRides,
      revenueMinorUnits: bucket.revenueMinorUnits,
      energyCostMinorUnits: bucket.energyCostMinorUnits,
      maintenanceCostMinorUnits: bucket.maintenanceCostMinorUnits,
      incidentCostMinorUnits: bucket.incidentCostMinorUnits,
      serviceCostMinorUnits: bucket.serviceCostMinorUnits,
      insuranceCostMinorUnits: bucket.insuranceCostMinorUnits,
      salariesCostMinorUnits: bucket.salariesCostMinorUnits,
      licensesCostMinorUnits: bucket.licensesCostMinorUnits,
      grossPerRideCostMinorUnits: gross.perRide,
      grossFixedCostMinorUnits: gross.fixed,
      grossCostMinorUnits: gross.gross,
      adjustmentMinorUnits: bucket.adjustmentMinorUnits,
      adjustmentCount: bucket.adjustmentCount,
      netCostMinorUnits,
      profitMinorUnits,
      profitIsNegative: profitMinorUnits < 0,
      investmentsMinorUnits: bucket.investmentsMinorUnits,
      investmentCount: bucket.investmentCount,
      fixedCostApplications: bucket.fixedCostApplications,
      fixedCostsApplied,
      fixedCostEntryId: bucket.fixedCostEntryId,
      fixedCostsAppliedTick: bucket.fixedCostsAppliedTick,
      fixedCostScheduleVersion: bucket.fixedCostScheduleVersion,
      fixedCostLines: freezeArray(bucket.fixedCostLines),
      eventCount,
      ...ownershipFields(),
    });
  }

  function buildMonthNoDataReadModel(period, reportTick) {
    return deepFreeze({
      ...baseFields('COMPANY_MONTH_BUCKET'),
      periodKind: 'MONTH',
      state: 'NO_DATA',
      reason: 'NO_DATA',
      ...periodMetadataFrom(period),
      ...completenessFieldsFor(period, reportTick),
      reportTick,
      terminalRides: null,
      completedRides: null,
      failedRides: null,
      cancelledRides: null,
      cancelledWithoutPassengerRides: null,
      revenueMinorUnits: null,
      energyCostMinorUnits: null,
      maintenanceCostMinorUnits: null,
      incidentCostMinorUnits: null,
      serviceCostMinorUnits: null,
      insuranceCostMinorUnits: null,
      salariesCostMinorUnits: null,
      licensesCostMinorUnits: null,
      grossPerRideCostMinorUnits: null,
      grossFixedCostMinorUnits: null,
      grossCostMinorUnits: null,
      adjustmentMinorUnits: null,
      adjustmentCount: null,
      netCostMinorUnits: null,
      profitMinorUnits: null,
      profitIsNegative: null,
      investmentsMinorUnits: null,
      investmentCount: null,
      fixedCostApplications: null,
      fixedCostsApplied: null,
      fixedCostEntryId: null,
      fixedCostsAppliedTick: null,
      fixedCostScheduleVersion: null,
      fixedCostLines: null,
      eventCount: 0,
      ...ownershipFields(),
    });
  }

  function readMonthAt(tickInput) {
    assertLive();
    const reportTick = resolveQueryTick(tickInput);
    const period = monthPeriodAt(reportTick);
    const bucket = monthBuckets.get(period.periodId) ?? null;
    return bucket
      ? buildMonthReadModel(bucket, reportTick)
      : buildMonthNoDataReadModel(period, reportTick);
  }

  function getMonth(tickInput) {
    assertLive();
    const reportTick = resolveQueryTick(tickInput);
    const period = monthPeriodAt(reportTick);
    const bucket = monthBuckets.get(period.periodId) ?? null;
    return bucket ? buildMonthReadModel(bucket, reportTick) : null;
  }

  function months() {
    assertLive();
    const out = [];
    for (const periodId of monthOrder) {
      const bucket = monthBuckets.get(periodId);
      if (bucket) out.push(buildMonthReadModel(bucket, tickVar));
    }
    return freezeArray(out);
  }

  function buildMonthHistory(optionsInput) {
    assertLive();
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'monthHistory options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(
      options,
      HISTORY_OPTION_KEY_SET,
      'monthHistory options',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    let window = LIMITS.defaultMonthHistoryWindow;
    if (hasOwn(options, 'window')) {
      window = readPositiveSafeInteger(
        options.window,
        'monthHistory.window',
        ERROR_REASON.INVALID_HISTORY_WINDOW,
      );
      if (window > LIMITS.maxMonthHistoryWindow) {
        fail(
          ERROR_REASON.INVALID_HISTORY_WINDOW,
          `monthHistory.window: maximum is ${LIMITS.maxMonthHistoryWindow}`,
        );
      }
    }
    const endTick = hasOwn(options, 'endTick')
      ? resolveQueryTick(options.endTick)
      : tickVar;
    const currentPeriod = monthPeriodAt(endTick);
    const totalElapsedPeriods = currentPeriod.periodIndex + 1;
    const slots = Math.min(window, totalElapsedPeriods);
    const startIndex = currentPeriod.periodIndex - slots + 1;
    const entries = [];
    let presentCount = 0;
    for (let index = startIndex; index <= currentPeriod.periodIndex; index += 1) {
      const period = slotMonthPeriod(index);
      const bucket = monthBuckets.get(period.periodId) ?? null;
      if (bucket) {
        presentCount += 1;
        entries.push(buildMonthReadModel(bucket, endTick));
      } else {
        entries.push(buildMonthNoDataReadModel(period, endTick));
      }
    }
    return deepFreeze({
      ...baseFields('COMPANY_MONTH_HISTORY'),
      periodKind: 'MONTH',
      window,
      endTick,
      reportTick: endTick,
      economyClockVersion: config.clockVersion,
      configId: config.configId,
      epochIndex,
      epochStartTick,
      totalElapsedPeriods,
      startIndex,
      endIndex: currentPeriod.periodIndex,
      presentCount,
      noDataCount: entries.length - presentCount,
      entries: freezeArray(entries),
      ...ownershipFields(),
    });
  }

  function totals() {
    assertLive();
    const financials = computeFinancials(totalsAcc, initialCashMinorUnits);
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_TOTALS'),
      state: 'AVAILABLE',
      reason: null,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      tick: tickVar,
      terminalRides: totalsAcc.completedRides + totalsAcc.failedRides + totalsAcc.cancelledRides,
      completedRides: totalsAcc.completedRides,
      failedRides: totalsAcc.failedRides,
      cancelledRides: totalsAcc.cancelledRides,
      cancelledWithoutPassengerRides: totalsAcc.cancelledWithoutPassengerRides,
      revenueMinorUnits: totalsAcc.revenueMinorUnits,
      energyCostMinorUnits: totalsAcc.energyCostMinorUnits,
      maintenanceCostMinorUnits: totalsAcc.maintenanceCostMinorUnits,
      incidentCostMinorUnits: totalsAcc.incidentCostMinorUnits,
      serviceCostMinorUnits: totalsAcc.serviceCostMinorUnits,
      insuranceCostMinorUnits: totalsAcc.insuranceCostMinorUnits,
      salariesCostMinorUnits: totalsAcc.salariesCostMinorUnits,
      licensesCostMinorUnits: totalsAcc.licensesCostMinorUnits,
      grossPerRideCostMinorUnits: financials.grossPerRideCostMinorUnits,
      grossFixedCostMinorUnits: financials.grossFixedCostMinorUnits,
      grossCostMinorUnits: financials.grossCostMinorUnits,
      adjustmentMinorUnits: totalsAcc.adjustmentMinorUnits,
      adjustmentCount: totalsAcc.adjustmentCount,
      netCostMinorUnits: financials.netCostMinorUnits,
      profitMinorUnits: financials.profitMinorUnits,
      profitIsNegative: financials.profitIsNegative,
      initialCashMinorUnits,
      investmentsMinorUnits: totalsAcc.investmentsMinorUnits,
      cashBeforeInvestmentMinorUnits: financials.cashBeforeInvestmentMinorUnits,
      cashMinorUnits: financials.cashMinorUnits,
      uncoveredLossMinorUnits: financials.uncoveredLossMinorUnits,
      fixedCostApplications: totalsAcc.fixedCostApplications,
      activeCostScheduleVersion,
      investmentModelVersion: COMPANY_INVESTMENT_MODEL_VERSION,
      ...ownershipFields(),
    });
  }

  function readModel(optionsInput = {}) {
    assertLive();
    const options = optionsInput === undefined ? {} : optionsInput;
    inspectPlainRecord(options, 'readModel options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(
      options,
      READ_MODEL_OPTION_KEY_SET,
      'readModel options',
      ERROR_REASON.UNKNOWN_FIELD,
    );
    let monthsWindow = LIMITS.defaultMonthHistoryWindow;
    if (hasOwn(options, 'months')) {
      monthsWindow = readPositiveSafeInteger(
        options.months,
        'readModel.months',
        ERROR_REASON.INVALID_HISTORY_WINDOW,
      );
      if (monthsWindow > LIMITS.maxMonthHistoryWindow) {
        fail(
          ERROR_REASON.INVALID_HISTORY_WINDOW,
          `readModel.months: maximum is ${LIMITS.maxMonthHistoryWindow}`,
        );
      }
    }
    const reportTick = hasOwn(options, 'tick') ? resolveQueryTick(options.tick) : tickVar;
    const history = buildMonthHistory({ window: monthsWindow, endTick: reportTick });
    const currentMonth = readMonthAt(reportTick);
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_READ_MODEL'),
      tick: reportTick,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      economyClockVersion: config.clockVersion,
      configId: config.configId,
      epochIndex,
      epochStartTick,
      activeCostScheduleVersion,
      activeCostSchedule: scheduleMap.get(activeCostScheduleVersion),
      investmentModelVersion: COMPANY_INVESTMENT_MODEL_VERSION,
      currentMonth,
      months: history.entries,
      monthWindow: {
        window: history.window,
        startIndex: history.startIndex,
        endIndex: history.endIndex,
        totalElapsedPeriods: history.totalElapsedPeriods,
        presentCount: history.presentCount,
        noDataCount: history.noDataCount,
      },
      totals: totals(),
      ...ownershipFields(),
    });
  }

  /* ---- Entry / adjustment / investment reads ---- */

  function getEntry(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    return entriesByRide.get(rideId) ?? null;
  }

  function entries() {
    assertLive();
    const out = [];
    for (const rideId of entryOrder) {
      const entry = entriesByRide.get(rideId);
      if (entry) out.push(entry);
    }
    return freezeArray(out);
  }

  function entryReadModel(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    const entry = entriesByRide.get(rideId) ?? null;
    if (!entry) return null;
    const adjustmentMinorUnits = entryNetAdjustments.get(rideId) ?? 0;
    const netCostMinorUnits = entry.grossCostMinorUnits + adjustmentMinorUnits;
    const profitMinorUnits = entry.revenueMinorUnits - netCostMinorUnits;
    return deepFreeze({
      ...baseFields('COMPANY_COST_ENTRY_READ_MODEL'),
      entry,
      adjustments: adjustmentsForInternal(rideId),
      adjustmentMinorUnits,
      revenueMinorUnits: entry.revenueMinorUnits,
      grossCostMinorUnits: entry.grossCostMinorUnits,
      netCostMinorUnits,
      profitMinorUnits,
      profitIsNegative: profitMinorUnits < 0,
      monthPeriodId: entry.monthPeriodId,
      ...ownershipFields(),
    });
  }

  function getAdjustment(adjustmentIdInput) {
    assertLive();
    const adjustmentId = readBoundedString(
      adjustmentIdInput,
      'adjustmentId',
      LIMITS.maxGeneratedIdCodeUnits,
      ERROR_REASON.INVALID_ID,
    );
    return adjustmentsById.get(adjustmentId) ?? null;
  }

  function adjustments() {
    assertLive();
    const out = [];
    for (const adjustmentId of adjustmentOrder) {
      const adjustment = adjustmentsById.get(adjustmentId);
      if (adjustment) out.push(adjustment);
    }
    return freezeArray(out);
  }

  function adjustmentsFor(rideIdInput) {
    assertLive();
    const rideId = readId(rideIdInput, 'rideId');
    return adjustmentsForInternal(rideId);
  }

  function getInvestment(investmentIdInput) {
    assertLive();
    const investmentId = readId(investmentIdInput, 'investmentId');
    return investmentsById.get(investmentId) ?? null;
  }

  function investments() {
    assertLive();
    const out = [];
    for (const investmentId of investmentOrder) {
      const investment = investmentsById.get(investmentId);
      if (investment) out.push(investment);
    }
    return freezeArray(out);
  }

  /* ---- Reset, stats, dispose ---- */

  function reset(resetInput = {}) {
    assertLive();
    const input = resetInput === undefined ? {} : resetInput;
    inspectPlainRecord(input, 'reset options', ERROR_REASON.INVALID_OPTIONS);
    checkAllowedKeys(input, RESET_OPTION_KEY_SET, 'reset options', ERROR_REASON.UNKNOWN_FIELD);
    let startTick = initialEpochStartTick;
    if (hasOwn(input, 'tick')) {
      startTick = readNonNegativeSafeInteger(input.tick, 'reset.tick', ERROR_REASON.INVALID_TICK);
      if (startTick < initialEpochStartTick) {
        fail(ERROR_REASON.INVALID_TICK, 'reset.tick: precedes epochStartTick');
      }
    }
    let preserveStats = false;
    if (hasOwn(input, 'preserveStats')) {
      preserveStats = readBoolean(input.preserveStats, 'reset.preserveStats', ERROR_REASON.INVALID_INPUT);
    }
    const clearedMonths = monthBuckets.size;
    const clearedEntries = entriesByRide.size;
    const clearedAdjustments = adjustmentsById.size;
    const clearedInvestments = investmentsById.size;
    const clearedIdempotencyKeys = idempotency.size;
    config = initialConfig;
    epochStartTick = initialEpochStartTick;
    epochIndex = initialEpochIndex;
    tickVar = startTick;
    scheduleMap = new Map(initialScheduleMap);
    scheduleList = initialSchedules.slice();
    activeCostScheduleVersion = initialActive;
    monthBuckets = new Map();
    monthOrder = [];
    entriesByRide = new Map();
    entryOrder = [];
    entryNetAdjustments = new Map();
    adjustmentsById = new Map();
    adjustmentsByRide = new Map();
    adjustmentOrder = [];
    investmentsById = new Map();
    investmentOrder = [];
    idempotency = new Map();
    idempotencyOrder = [];
    evictedThroughMonthIndex = -1;
    totalsAcc = createTotalsAcc();
    lastRefusal = null;
    lastEviction = null;
    if (!preserveStats) counters = createCounters();
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_RESET_RESULT'),
      fullReset: true,
      tick: startTick,
      clearedMonths,
      clearedEntries,
      clearedAdjustments,
      clearedInvestments,
      clearedIdempotencyKeys,
      preserveStats,
      ...ownershipFields(),
    });
  }

  function stats() {
    return deepFreeze({
      ...baseFields('COMPANY_FINANCE_STATS'),
      disposed,
      tick: disposed ? 0 : tickVar,
      currency: COMPANY_FINANCE_CURRENCY,
      currencyMinorUnitsPerMajor: COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
      initialCashMinorUnits,
      economyClockVersion: disposed ? null : config.clockVersion,
      configId: disposed ? null : config.configId,
      epochStartTick: disposed ? null : epochStartTick,
      epochIndex: disposed ? null : epochIndex,
      activeCostScheduleVersion: disposed ? null : activeCostScheduleVersion,
      investmentModelVersion: COMPANY_INVESTMENT_MODEL_VERSION,
      retainedMonths: disposed ? 0 : monthBuckets.size,
      retainedEntries: disposed ? 0 : entriesByRide.size,
      retainedAdjustments: disposed ? 0 : adjustmentsById.size,
      retainedInvestments: disposed ? 0 : investmentsById.size,
      retainedIdempotencyKeys: disposed ? 0 : idempotency.size,
      maxSchedules,
      maxMonths,
      maxEntries,
      maxAdjustments,
      maxInvestments,
      maxIdempotencyKeys,
      evictedThroughMonthIndex: disposed ? -1 : evictedThroughMonthIndex,
      counters: deepFreeze(disposed ? createCounters() : cloneCounters(counters)),
      lastRefusal: disposed ? null : lastRefusal,
      lastEviction: disposed ? null : lastEviction,
      ...ownershipFields(),
    });
  }

  function dispose() {
    if (!disposed) disposed = true;
    return deepFreeze({ disposed: true });
  }

  const api = {
    recordRideCost,
    applyAdjustment,
    applyFixedCosts,
    applyMonthlyFixedCosts: applyFixedCosts,
    recordInvestment,
    getEntry,
    entry: getEntry,
    entries,
    entryReadModel,
    getAdjustment,
    adjustments,
    adjustmentsFor,
    getInvestment,
    investments,
    getMonth,
    readMonth: readMonthAt,
    months,
    monthHistory: buildMonthHistory,
    totals,
    readModel,
    setTick,
    advanceTo: setTick,
    tick,
    registerCostSchedule,
    setActiveCostSchedule,
    activeCostScheduleVersion: activeCostScheduleVersionRead,
    schedule,
    schedules,
    snapshot,
    restore,
    reset,
    stats,
    dispose,
  };
  Object.defineProperty(api, 'disposed', {
    get() { return disposed; },
    enumerable: true,
  });
  return Object.freeze(api);
}

/** Alias matching the module name `company-finance.js`. */
export const createCompanyFinance = createCompanyFinanceLedger;
