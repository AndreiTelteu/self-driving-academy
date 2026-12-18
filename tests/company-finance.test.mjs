/**
 * Deterministic tests for PBI 326: separate company finance ledger with
 * immutable per-ride cost entries, versioned cost schedules/lines, explicit
 * signed adjustments, monthly fixed costs, profit/cash/uncovered loss, separate
 * company investments, bounded FIFO capacity, verified snapshot/restore,
 * structural zero XP/profile/economy writes and no forbidden runtime APIs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COMPANY_ADJUSTMENT_CAUSES,
  COMPANY_COST_CATEGORIES,
  COMPANY_COST_CATEGORY_LIST,
  COMPANY_COST_SCHEDULE_VERSION,
  COMPANY_FINANCE_CURRENCY,
  COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR,
  COMPANY_FINANCE_DEFAULTS,
  COMPANY_FINANCE_ERROR_REASONS,
  COMPANY_FINANCE_LIMITS,
  COMPANY_FINANCE_SCHEMA_VERSION,
  COMPANY_FINANCE_TICK_HZ,
  COMPANY_FINANCE_UNITS,
  COMPANY_FINANCE_VERSION,
  COMPANY_FIXED_CATEGORIES,
  COMPANY_FIXED_CATEGORY_LIST,
  COMPANY_INVESTMENT_KINDS,
  COMPANY_INVESTMENT_MODEL_VERSION,
  COMPANY_PER_RIDE_CATEGORIES,
  COMPANY_PER_RIDE_CATEGORY_LIST,
  COMPANY_RESULT_REASONS,
  COMPANY_RESULT_STATUSES,
  COMPANY_ROUNDING_MODES,
  COMPANY_SCHEDULE_STATUSES,
  COMPANY_SIDE_EFFECTS,
  DEFAULT_COMPANY_COST_SCHEDULE,
  DEFAULT_COMPANY_COST_SCHEDULES,
  CompanyFinanceError,
  adjustmentKeyFor,
  companyCostSchedulesEqual,
  createCompanyCostSchedule,
  createCompanyFinance,
  createCompanyFinanceLedger,
  fixedCostEntryIdFor,
  fixedCostLineIdFor,
  investmentKeyFor,
  rideCostEntryIdFor,
  rideCostKeyFor,
  rideCostLineIdFor,
  serviceNotDeliveredAdjustmentIdFor,
} from '../src/sim/company-finance.js';
import {
  ECONOMY_DAY_TICKS,
  ECONOMY_MONTH_TICKS,
  ECONOMY_MONTH_SECONDS,
  ECONOMY_DAY_SECONDS,
} from '../src/sim/economy-clock.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
} from '../src/sim/ride-fsm.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const SMALL_CLOCK = Object.freeze({ daySeconds: 1, daysPerMonth: 2 });
const SMALL_MONTH = 240; // 2 days

function expectCompanyError(fn, reason, includes) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CompanyFinanceError, `expected CompanyFinanceError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(COMPANY_FINANCE_ERROR_REASONS).includes(caught.reason));
  if (includes !== undefined) assert.ok(caught.message.includes(includes), caught.message);
  return caught;
}

function completedInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'COMPLETED',
    passengerAboard: true,
    revenueMinorUnits: 300_000,
    plannedDistanceM: 2500,
    incidentCount: 0,
    settlementId: `ride-settlement:${rideId}`,
    pricingVersion: 'tariffs-sda-v1',
    ...overrides,
  };
}

function cancelNoPassengerInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'CANCELLED',
    terminalReason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED,
    passengerAboard: false,
    revenueMinorUnits: 0,
    plannedDistanceM: 1000,
    incidentCount: 0,
    settlementId: `ride-settlement:${rideId}`,
    ...overrides,
  };
}

function failedInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'FAILED',
    terminalReason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
    passengerAboard: true,
    revenueMinorUnits: 0,
    plannedDistanceM: 1000,
    incidentCount: 0,
    settlementId: `ride-settlement:${rideId}`,
    ...overrides,
  };
}

function cancellationWithPassengerInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'CANCELLED',
    terminalReason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    passengerAboard: true,
    revenueMinorUnits: 0,
    plannedDistanceM: 1000,
    incidentCount: 0,
    settlementId: `ride-settlement:${rideId}`,
    ...overrides,
  };
}

function businessFingerprint(ledger) {
  const snap = ledger.snapshot();
  return canonicalJSON({
    tick: snap.tick,
    months: snap.months,
    entries: snap.entries,
    entryNetAdjustments: snap.entryNetAdjustments,
    adjustments: snap.adjustments,
    investments: snap.investments,
    idempotency: snap.idempotency,
    totals: snap.totals,
    evictedThroughMonthIndex: snap.evictedThroughMonthIndex,
  });
}

function buildRichLedger() {
  const ledger = createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK });
  // Month 0: fixed costs, passenger-less cancellation with automatic service
  // reversal, explicit signed refund, and an investment.
  ledger.applyFixedCosts({ tick: 0 });
  ledger.recordRideCost(cancelNoPassengerInput('rich-cancel', 10));
  ledger.applyAdjustment({
    adjustmentId: 'rich-adj',
    rideId: 'rich-cancel',
    amountMinorUnits: -1000,
    cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 20,
    lineId: rideCostLineIdFor('rich-cancel', COMPANY_PER_RIDE_CATEGORIES.ENERGY),
  });
  ledger.recordInvestment({
    investmentId: 'rich-inv',
    amountMinorUnits: 10_000,
    tick: 30,
    kind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
    referenceId: 'offer:compact',
  });
  // Month 1: completed ride + fixed costs.
  ledger.recordRideCost(completedInput('rich-completed', 300, {
    revenueMinorUnits: 400_000,
    plannedDistanceM: 4000,
    incidentCount: 1,
  }));
  ledger.applyFixedCosts({ tick: 310 });
  // Month 2: failed ride.
  ledger.recordRideCost(failedInput('rich-failed', 600));
  return ledger;
}

/* -------------------------------------------------------------------------- */
/* Constants, defaults and option validation                                  */
/* -------------------------------------------------------------------------- */

test('constants, closed vocabularies, defaults and option validation', () => {
  assert.equal(COMPANY_FINANCE_VERSION, '326-company-finance-v1');
  assert.equal(COMPANY_FINANCE_SCHEMA_VERSION, 1);
  assert.equal(COMPANY_FINANCE_UNITS, 'SI');
  assert.equal(COMPANY_FINANCE_TICK_HZ, 120);
  assert.equal(COMPANY_FINANCE_CURRENCY, 'SDA');
  assert.equal(COMPANY_FINANCE_CURRENCY_MINOR_UNITS_PER_MAJOR, 100);
  assert.equal(COMPANY_INVESTMENT_MODEL_VERSION, 'company-investment-v1');
  assert.equal(COMPANY_COST_SCHEDULE_VERSION, 'costs-sda-v1');
  assert.equal(ECONOMY_MONTH_SECONDS, ECONOMY_DAY_SECONDS * 30);
  assert.equal(ECONOMY_MONTH_TICKS, 4_320_000);
  assert.equal(ECONOMY_DAY_TICKS, 144_000);
  assert.equal(typeof createCompanyFinance, 'function');
  assert.equal(createCompanyFinance, createCompanyFinanceLedger);

  assert.deepEqual(COMPANY_PER_RIDE_CATEGORY_LIST, [
    'ENERGY', 'MAINTENANCE', 'INCIDENT', 'SERVICE',
  ]);
  assert.deepEqual(COMPANY_FIXED_CATEGORY_LIST, ['INSURANCE', 'SALARIES', 'LICENSES']);
  assert.deepEqual(COMPANY_COST_CATEGORY_LIST, [
    'ENERGY', 'MAINTENANCE', 'INCIDENT', 'SERVICE', 'INSURANCE', 'SALARIES', 'LICENSES',
  ]);
  assert.equal(COMPANY_COST_CATEGORIES.ENERGY, 'ENERGY');
  assert.equal(COMPANY_FIXED_CATEGORIES.INSURANCE, 'INSURANCE');
  assert.equal(COMPANY_PER_RIDE_CATEGORIES.INCIDENT, 'INCIDENT');
  assert.equal(COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED, 'SERVICE_NOT_DELIVERED');
  assert.equal(COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND, 'EXPLICIT_REFUND');
  assert.equal(COMPANY_RESULT_STATUSES.RECORDED, 'RECORDED');
  assert.equal(COMPANY_RESULT_REASONS.DUPLICATE, 'DUPLICATE');
  assert.equal(COMPANY_RESULT_REASONS.PERIOD_EVICTED, 'PERIOD_EVICTED');
  assert.equal(COMPANY_SIDE_EFFECTS.xpWrites, 0);
  assert.equal(COMPANY_SIDE_EFFECTS.profileWrites, 0);
  assert.equal(COMPANY_SIDE_EFFECTS.levelWrites, 0);
  assert.equal(COMPANY_SIDE_EFFECTS.economyWrites, 0);
  assert.ok(Object.isFrozen(COMPANY_SIDE_EFFECTS));
  assert.ok(Object.isFrozen(COMPANY_FINANCE_DEFAULTS));

  assert.equal(COMPANY_FINANCE_DEFAULTS.initialCashMinorUnits, 5_000_000);
  assert.equal(COMPANY_FINANCE_DEFAULTS.maxMonths, 24);
  assert.equal(COMPANY_FINANCE_DEFAULTS.maxEntries, 4096);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxMonths, 24);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxEntries, 4096);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxAdjustments, 4096);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxInvestments, 4096);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxIdempotencyKeys, 8192);
  assert.equal(COMPANY_FINANCE_LIMITS.hardMaxSchedules, 256);

  // Authored provisional calibration, explicitly versioned and frozen.
  assert.ok(Object.isFrozen(DEFAULT_COMPANY_COST_SCHEDULE));
  assert.ok(Object.isFrozen(DEFAULT_COMPANY_COST_SCHEDULES));
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULES.length, 1);
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.costScheduleVersion, 'costs-sda-v1');
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.currency, 'SDA');
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.roundingMode, COMPANY_ROUNDING_MODES.HALF_UP);
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.energyRateMinorUnitsPerKm, 6_000); // 60 SDA/km
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.maintenanceRateMinorUnitsPerKm, 4_500); // 45 SDA/km
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.incidentRateMinorUnitsPerIncident, 250_000); // 2,500 SDA
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.serviceRateMinorUnitsPerRide, 4_000); // 40 SDA
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.insuranceMonthlyMinorUnits, 120_000); // 1,200 SDA
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.salariesMonthlyMinorUnits, 240_000); // 2,400 SDA
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.licensesMonthlyMinorUnits, 40_000); // 400 SDA
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.energyCostModelVersion, 'energy-cost-v1');
  assert.equal(DEFAULT_COMPANY_COST_SCHEDULE.serviceCostModelVersion, 'service-cost-v1');
  const normalizedDefault = createCompanyCostSchedule(DEFAULT_COMPANY_COST_SCHEDULE);
  assert.equal(companyCostSchedulesEqual(normalizedDefault, DEFAULT_COMPANY_COST_SCHEDULE), true);
  assert.equal(
    companyCostSchedulesEqual(DEFAULT_COMPANY_COST_SCHEDULE, {
      ...DEFAULT_COMPANY_COST_SCHEDULE,
      energyRateMinorUnitsPerKm: 1,
    }),
    false,
  );
  assert.equal(companyCostSchedulesEqual(null, DEFAULT_COMPANY_COST_SCHEDULE), false);

  assert.equal(rideCostEntryIdFor('ride-1'), 'company-cost-entry:ride-1');
  assert.equal(rideCostKeyFor('ride-1'), 'company-cost:ride-1');
  assert.equal(rideCostLineIdFor('ride-1', 'ENERGY'), 'company-cost-line:ride-1:ENERGY');
  assert.equal(serviceNotDeliveredAdjustmentIdFor('ride-1'), 'service-not-delivered:ride-1');
  assert.equal(adjustmentKeyFor('adj-1'), 'company-adjustment:adj-1');
  assert.equal(investmentKeyFor('inv-1'), 'company-investment:inv-1');
  assert.equal(fixedCostEntryIdFor('month:m'), 'company-fixed:month:m');
  assert.equal(fixedCostLineIdFor('month:m', 'INSURANCE'), 'company-fixed-line:month:m:INSURANCE');

  // Fresh ledger has a real starting balance and structurally zero counters.
  const ledger = createCompanyFinanceLedger();
  const stats = ledger.stats();
  assert.equal(stats.historyScans, 0);
  assert.equal(stats.xpWrites, 0);
  assert.equal(stats.economyWrites, 0);
  assert.equal(stats.investmentWrites, 0);
  assert.equal(stats.tick, 0);
  assert.equal(stats.retainedMonths, 0);
  assert.equal(stats.retainedEntries, 0);
  assert.equal(stats.retainedAdjustments, 0);
  assert.equal(stats.retainedInvestments, 0);
  assert.equal(stats.retainedIdempotencyKeys, 0);
  assert.equal(stats.activeCostScheduleVersion, 'costs-sda-v1');
  assert.equal(stats.sideEffects.xpWrites, 0);
  const totals = ledger.totals();
  assert.equal(totals.state, 'AVAILABLE');
  assert.equal(totals.revenueMinorUnits, 0);
  assert.equal(totals.grossCostMinorUnits, 0);
  assert.equal(totals.netCostMinorUnits, 0);
  assert.equal(totals.profitMinorUnits, 0);
  assert.equal(totals.initialCashMinorUnits, 5_000_000);
  assert.equal(totals.cashBeforeInvestmentMinorUnits, 5_000_000);
  assert.equal(totals.cashMinorUnits, 5_000_000);
  assert.equal(totals.uncoveredLossMinorUnits, 0);
  assert.equal(totals.investmentWrites, 0);
  assert.equal(totals.historyScans, 0);
  assert.equal(totals.xpWrites, 0);
  assert.equal(totals.economyWrites, 0);
  assert.equal(ledger.readMonth(0).state, 'NO_DATA');
  assert.equal(ledger.readMonth(0).profitMinorUnits, null);
  assert.equal(ledger.getMonth(0), null);
  assert.equal(ledger.months().length, 0);
  assert.equal(ledger.entries().length, 0);
  assert.equal(ledger.adjustments().length, 0);
  assert.equal(ledger.investments().length, 0);
  assert.equal(ledger.readModel().months.length, 1);
  assert.equal(ledger.readModel().months[0].state, 'NO_DATA');
  assert.equal(ledger.readModel().currentMonth.state, 'NO_DATA');
  assert.equal(ledger.readModel().historyScans, 0);

  // Invalid options fail closed.
  expectCompanyError(() => createCompanyFinanceLedger({ unknown: true }), COMPANY_FINANCE_ERROR_REASONS.INVALID_OPTIONS);
  expectCompanyError(() => createCompanyFinanceLedger(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_OPTIONS);
  expectCompanyError(() => createCompanyFinanceLedger({ maxSchedules: 0 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxSchedules: 257 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxMonths: 0 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxMonths: 25 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxEntries: 0 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxEntries: 4097 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxAdjustments: 4097 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxInvestments: 4097 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ maxIdempotencyKeys: 8193 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_LIMIT);
  expectCompanyError(() => createCompanyFinanceLedger({ initialCashMinorUnits: -1 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_CASH);
  expectCompanyError(() => createCompanyFinanceLedger({ initialCashMinorUnits: 1.5 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_CASH);
  expectCompanyError(() => createCompanyFinanceLedger({ tick: -1 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_TICK);
  expectCompanyError(
    () => createCompanyFinanceLedger({ epochStartTick: 100, tick: 50 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_TICK,
  );
  expectCompanyError(
    () => createCompanyFinanceLedger({ clockConfig: { tickHz: 60 } }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_CLOCK_CONFIG,
  );
  expectCompanyError(() => createCompanyFinanceLedger({ costSchedules: [] }), COMPANY_FINANCE_ERROR_REASONS.INVALID_OPTIONS);
  expectCompanyError(
    () => createCompanyFinanceLedger({ costSchedules: [DEFAULT_COMPANY_COST_SCHEDULE, {
      ...DEFAULT_COMPANY_COST_SCHEDULE,
      energyRateMinorUnitsPerKm: 1,
    }] }),
    COMPANY_FINANCE_ERROR_REASONS.SCHEDULE_VERSION_CONFLICT,
  );
  expectCompanyError(
    () => createCompanyFinanceLedger({ activeCostScheduleVersion: 'missing' }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
  expectCompanyError(
    () => createCompanyFinanceLedger({
      costSchedules: [
        DEFAULT_COMPANY_COST_SCHEDULE,
        { ...DEFAULT_COMPANY_COST_SCHEDULE, costScheduleVersion: 'extra' },
      ],
      maxSchedules: 1,
    }),
    COMPANY_FINANCE_ERROR_REASONS.SCHEDULE_LIMIT,
  );
});

test('cost schedule validation and closed rounding modes are deterministic', () => {
  expectCompanyError(() => createCompanyCostSchedule(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_SCHEDULE);
  expectCompanyError(() => createCompanyCostSchedule([]), COMPANY_FINANCE_ERROR_REASONS.INVALID_SCHEDULE);
  expectCompanyError(
    () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, unknown: true }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectCompanyError(
    () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, currency: 'EUR' }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_CURRENCY,
  );
  expectCompanyError(
    () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, roundingMode: 'BANKERS' }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_ROUNDING_MODE,
  );
  for (const field of [
    'energyRateMinorUnitsPerKm',
    'maintenanceRateMinorUnitsPerKm',
    'incidentRateMinorUnitsPerIncident',
    'serviceRateMinorUnitsPerRide',
    'insuranceMonthlyMinorUnits',
    'salariesMonthlyMinorUnits',
    'licensesMonthlyMinorUnits',
  ]) {
    expectCompanyError(
      () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, [field]: -1 }),
      COMPANY_FINANCE_ERROR_REASONS.INVALID_RATE,
      field,
    );
    expectCompanyError(
      () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, [field]: 1.5 }),
      COMPANY_FINANCE_ERROR_REASONS.INVALID_RATE,
      field,
    );
  }
  expectCompanyError(
    () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, costScheduleVersion: '' }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_SCHEDULE_VERSION,
  );
  expectCompanyError(
    () => createCompanyCostSchedule({ ...DEFAULT_COMPANY_COST_SCHEDULE, energyCostModelVersion: '' }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_COST_MODEL_VERSION,
  );

  // Per-term distance rounding with exact BigInt half-up/half-even/ceil/floor.
  const baseSchedule = {
    costScheduleVersion: 'round-v1',
    currency: 'SDA',
    energyRateMinorUnitsPerKm: 1,
    energyCostModelVersion: 'energy-round-v1',
    maintenanceRateMinorUnitsPerKm: 0,
    maintenanceCostModelVersion: 'maintenance-round-v1',
    incidentRateMinorUnitsPerIncident: 0,
    incidentCostModelVersion: 'incident-round-v1',
    serviceRateMinorUnitsPerRide: 0,
    serviceCostModelVersion: 'service-round-v1',
    insuranceMonthlyMinorUnits: 0,
    insuranceCostModelVersion: 'insurance-round-v1',
    salariesMonthlyMinorUnits: 0,
    salariesCostModelVersion: 'salaries-round-v1',
    licensesMonthlyMinorUnits: 0,
    licensesCostModelVersion: 'licenses-round-v1',
  };
  const expected = [
    [COMPANY_ROUNDING_MODES.HALF_UP, 500, 1],
    [COMPANY_ROUNDING_MODES.HALF_EVEN, 500, 0],
    [COMPANY_ROUNDING_MODES.CEIL, 500, 1],
    [COMPANY_ROUNDING_MODES.FLOOR, 500, 0],
    [COMPANY_ROUNDING_MODES.HALF_UP, 1500, 2],
    [COMPANY_ROUNDING_MODES.HALF_EVEN, 1500, 2],
    [COMPANY_ROUNDING_MODES.HALF_UP, 2500, 3],
    [COMPANY_ROUNDING_MODES.HALF_EVEN, 2500, 2],
  ];
  let index = 0;
  for (const [roundingMode, distanceM, energyAmount] of expected) {
    const schedule = createCompanyCostSchedule({
      ...baseSchedule,
      costScheduleVersion: `round-${roundingMode.toLowerCase()}-${index}`,
      roundingMode,
    });
    const ledger = createCompanyFinanceLedger({
      costSchedules: [schedule],
      activeCostScheduleVersion: schedule.costScheduleVersion,
    });
    const result = ledger.recordRideCost(completedInput(`round-${index}`, 10, {
      plannedDistanceM: distanceM,
      revenueMinorUnits: 0,
    }));
    assert.equal(result.status, COMPANY_RESULT_STATUSES.RECORDED);
    assert.equal(result.entry.lines[0].amountMinorUnits, energyAmount, `${roundingMode} @ ${distanceM} m`);
    index += 1;
  }
});

/* -------------------------------------------------------------------------- */
/* Per-ride cost entries, duplicates and immutability                         */
/* -------------------------------------------------------------------------- */

test('ride cost entry stores four immutable versioned lines and copies revenue read-only', () => {
  const ledger = createCompanyFinanceLedger();
  const input = completedInput('ride-1', 100, {
    revenueMinorUnits: 500_000,
    plannedDistanceM: 2500,
    incidentCount: 1,
    settlementId: 'ride-settlement:ride-1',
    pricingVersion: 'tariffs-sda-v1',
  });
  const result = ledger.recordRideCost(input);
  assert.equal(result.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(result.reason, null);
  assert.equal(result.duplicate, false);
  assert.equal(result.conflict, false);
  assert.equal(result.historyScans, 0);
  assert.equal(result.xpWrites, 0);
  assert.equal(result.economyWrites, 0);
  assert.equal(result.investmentWrites, 0);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.entry));

  const entry = result.entry;
  assert.ok(Object.isFrozen(entry));
  assert.equal(entry.kind, 'RIDE_COST_ENTRY');
  assert.equal(entry.entryId, rideCostEntryIdFor('ride-1'));
  assert.equal(entry.idempotencyKey, rideCostKeyFor('ride-1'));
  assert.equal(entry.rideId, 'ride-1');
  assert.equal(entry.settlementId, 'ride-settlement:ride-1');
  assert.equal(entry.pricingVersion, 'tariffs-sda-v1');
  assert.equal(entry.terminalState, 'COMPLETED');
  assert.equal(entry.terminalReason, null);
  assert.equal(entry.passengerAboard, true);
  assert.equal(entry.revenueMinorUnits, 500_000);
  assert.equal(entry.tick, 100);
  assert.equal(entry.currency, 'SDA');
  assert.equal(entry.currencyMinorUnitsPerMajor, 100);
  assert.equal(entry.costScheduleVersion, 'costs-sda-v1');
  assert.equal(entry.plannedDistanceM, 2500);
  assert.equal(entry.plannedDistanceMm, 2_500_000);
  assert.equal(entry.incidentCount, 1);
  assert.equal(entry.grossCostMinorUnits, 280_250);
  assert.equal(entry.monthPeriodId, 'month:economy-clock-v1:120hz:1200s:30d:e0:m0');
  assert.ok(Object.isFrozen(entry.lines));
  assert.equal(entry.lines.length, 4);
  for (const line of entry.lines) assert.ok(Object.isFrozen(line));

  assert.deepEqual(entry.lines.map((line) => line.category), [
    'ENERGY', 'MAINTENANCE', 'INCIDENT', 'SERVICE',
  ]);
  assert.deepEqual(entry.lines.map((line) => line.amountMinorUnits), [
    15_000, 11_250, 250_000, 4_000,
  ]);
  assert.deepEqual(entry.lines.map((line) => line.costModelVersion), [
    'energy-cost-v1', 'maintenance-cost-v1', 'incident-cost-v1', 'service-cost-v1',
  ]);
  assert.deepEqual(entry.lines.map((line) => line.lineId), [
    rideCostLineIdFor('ride-1', 'ENERGY'),
    rideCostLineIdFor('ride-1', 'MAINTENANCE'),
    rideCostLineIdFor('ride-1', 'INCIDENT'),
    rideCostLineIdFor('ride-1', 'SERVICE'),
  ]);
  assert.deepEqual(entry.lines.map((line) => line.unit), ['km', 'km', 'incident', 'ride']);
  assert.deepEqual(entry.lines.map((line) => line.quantity), [2.5, 2.5, 1, 1]);
  assert.deepEqual(entry.lines.map((line) => line.rateMinorUnits), [6_000, 4_500, 250_000, 4_000]);

  assert.equal(result.revenueMinorUnits, 500_000);
  assert.equal(result.grossCostMinorUnits, 280_250);
  assert.equal(result.netCostMinorUnits, 280_250);
  assert.equal(result.profitMinorUnits, 219_750);
  assert.equal(result.adjustments.length, 0);

  const read = ledger.entryReadModel('ride-1');
  assert.ok(Object.isFrozen(read));
  assert.equal(read.entry, entry);
  assert.equal(read.adjustmentMinorUnits, 0);
  assert.equal(read.netCostMinorUnits, 280_250);
  assert.equal(read.profitMinorUnits, 219_750);
  assert.equal(read.profitIsNegative, false);
  assert.equal(read.historyScans, 0);
  assert.equal(ledger.getEntry('ride-1'), entry);
  assert.equal(ledger.entry('ride-1'), entry);
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.entries()[0], entry);

  const totals = ledger.totals();
  assert.equal(totals.terminalRides, 1);
  assert.equal(totals.completedRides, 1);
  assert.equal(totals.failedRides, 0);
  assert.equal(totals.cancelledRides, 0);
  assert.equal(totals.revenueMinorUnits, 500_000);
  assert.equal(totals.energyCostMinorUnits, 15_000);
  assert.equal(totals.maintenanceCostMinorUnits, 11_250);
  assert.equal(totals.incidentCostMinorUnits, 250_000);
  assert.equal(totals.serviceCostMinorUnits, 4_000);
  assert.equal(totals.grossCostMinorUnits, 280_250);
  assert.equal(totals.netCostMinorUnits, 280_250);
  assert.equal(totals.profitMinorUnits, 219_750);
  assert.equal(totals.profitIsNegative, false);
  assert.equal(totals.cashBeforeInvestmentMinorUnits, 5_219_750);
  assert.equal(totals.cashMinorUnits, 5_219_750);
  assert.equal(totals.uncoveredLossMinorUnits, 0);
  assert.equal(totals.investmentWrites, 0);

  const month = ledger.readMonth(100);
  assert.equal(month.state, 'AVAILABLE');
  assert.equal(month.reportTick, 100);
  assert.equal(month.partial, true);
  assert.equal(month.completeness, 'PARTIAL');
  assert.equal(month.comparableAsFullMonth, false);
  assert.equal(month.terminalRides, 1);
  assert.equal(month.revenueMinorUnits, 500_000);
  assert.equal(month.grossCostMinorUnits, 280_250);
  assert.equal(month.netCostMinorUnits, 280_250);
  assert.equal(month.profitMinorUnits, 219_750);
  assert.equal(month.fixedCostsApplied, false);
  assert.equal(month.historyScans, 0);
  assert.ok(Object.isFrozen(month));

  // Revenue is copied read-only: mutating the caller's input changes nothing.
  input.revenueMinorUnits = 1;
  input.plannedDistanceM = 9999;
  assert.equal(ledger.getEntry('ride-1').revenueMinorUnits, 500_000);
  assert.equal(ledger.getEntry('ride-1').plannedDistanceM, 2500);
  assert.throws(() => {
    ledger.getEntry('ride-1').revenueMinorUnits = 1;
  }, TypeError);
});

test('duplicate ride delivery returns closed DUPLICATE and changes no business state', () => {
  const ledger = createCompanyFinanceLedger();
  const input = completedInput('dup-ride', 100, {
    revenueMinorUnits: 300_000,
    plannedDistanceM: 2500,
    incidentCount: 0,
  });
  const first = ledger.recordRideCost(input);
  assert.equal(first.status, COMPANY_RESULT_STATUSES.RECORDED);
  const before = businessFingerprint(ledger);
  const totalsBefore = canonicalJSON(ledger.totals());
  const monthBefore = canonicalJSON(ledger.readMonth(100));
  const tickBefore = ledger.tick();

  const duplicate = ledger.recordRideCost({ ...input, tick: 150 });
  assert.equal(duplicate.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, COMPANY_RESULT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.conflict, false);
  assert.equal(duplicate.entry, first.entry);
  assert.equal(duplicate.adjustments.length, 0);
  assert.equal(duplicate.netCostMinorUnits, first.netCostMinorUnits);
  assert.equal(duplicate.profitMinorUnits, first.profitMinorUnits);
  assert.equal(businessFingerprint(ledger), before);
  assert.equal(canonicalJSON(ledger.totals()), totalsBefore);
  assert.equal(canonicalJSON(ledger.readMonth(100)), monthBefore);
  assert.equal(ledger.tick(), tickBefore);
  assert.equal(ledger.stats().counters.entryDuplicates, 1);

  // Conflicting redelivery still returns DUPLICATE with a conflict flag.
  const conflict = ledger.recordRideCost({
    ...input,
    tick: 160,
    revenueMinorUnits: 999_999,
    plannedDistanceM: 5000,
  });
  assert.equal(conflict.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(conflict.reason, COMPANY_RESULT_REASONS.DUPLICATE);
  assert.equal(conflict.duplicate, true);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.entry, first.entry);
  assert.equal(businessFingerprint(ledger), before);
  assert.equal(ledger.totals().profitMinorUnits, first.profitMinorUnits);
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.stats().counters.entryDuplicates, 2);

  // An older-tick redelivery is still recognized as duplicate before freshness.
  const oldReplay = ledger.recordRideCost({ ...input, tick: 10 });
  assert.equal(oldReplay.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(oldReplay.duplicate, true);
  assert.equal(businessFingerprint(ledger), before);
  assert.equal(ledger.tick(), tickBefore);
});

/* -------------------------------------------------------------------------- */
/* Cancellation, adjustments and signed history                              */
/* -------------------------------------------------------------------------- */

test('cancellation without passenger keeps gross entry plus signed SERVICE_NOT_DELIVERED adjustment', () => {
  const ledger = createCompanyFinanceLedger();
  const result = ledger.recordRideCost(cancelNoPassengerInput('cancel-1', 100));
  assert.equal(result.status, COMPANY_RESULT_STATUSES.RECORDED);
  const entry = result.entry;
  const lines = entry.lines;
  assert.equal(entry.terminalState, 'CANCELLED');
  assert.equal(entry.terminalReason, RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED);
  assert.equal(entry.passengerAboard, false);
  assert.equal(entry.grossCostMinorUnits, 14_500);
  assert.deepEqual(lines.map((line) => line.amountMinorUnits), [6_000, 4_500, 0, 4_000]);
  assert.equal(entry.lines[3].category, 'SERVICE');
  assert.equal(entry.lines[3].amountMinorUnits, 4_000);

  assert.equal(result.adjustments.length, 1);
  const adjustment = result.adjustments[0];
  assert.ok(Object.isFrozen(adjustment));
  assert.equal(adjustment.adjustmentId, serviceNotDeliveredAdjustmentIdFor('cancel-1'));
  assert.equal(adjustment.idempotencyKey, adjustmentKeyFor(adjustment.adjustmentId));
  assert.equal(adjustment.entryId, entry.entryId);
  assert.equal(adjustment.rideId, 'cancel-1');
  assert.equal(adjustment.lineId, rideCostLineIdFor('cancel-1', 'SERVICE'));
  assert.equal(adjustment.category, 'SERVICE');
  assert.equal(adjustment.cause, COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED);
  assert.equal(adjustment.amountMinorUnits, -4_000);
  assert.equal(adjustment.automatic, true);
  assert.equal(adjustment.tick, 100);
  assert.equal(adjustment.costScheduleVersion, 'costs-sda-v1');
  assert.equal(adjustment.costModelVersion, 'service-cost-v1');
  assert.equal(adjustment.historyScans, undefined);
  // Gross entry history is untouched: only netCost reflects the adjustment.
  assert.equal(entry.grossCostMinorUnits, 14_500);
  assert.equal(result.grossCostMinorUnits, 14_500);
  assert.equal(result.netCostMinorUnits, 10_500);
  assert.equal(result.profitMinorUnits, -10_500);
  const read = ledger.entryReadModel('cancel-1');
  assert.equal(read.grossCostMinorUnits, 14_500);
  assert.equal(read.adjustmentMinorUnits, -4_000);
  assert.equal(read.netCostMinorUnits, 10_500);
  assert.equal(read.profitMinorUnits, -10_500);
  assert.equal(read.profitIsNegative, true);
  assert.deepEqual(read.adjustments, [adjustment]);
  assert.equal(ledger.adjustmentsFor('cancel-1').length, 1);
  assert.equal(ledger.getAdjustment(adjustment.adjustmentId), adjustment);

  // Duplicate cancellation returns the existing entry and adjustment once.
  const before = businessFingerprint(ledger);
  const dup = ledger.recordRideCost(cancelNoPassengerInput('cancel-1', 120));
  assert.equal(dup.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(dup.entry, entry);
  assert.equal(dup.adjustments.length, 1);
  assert.equal(dup.adjustments[0], adjustment);
  assert.equal(dup.netCostMinorUnits, 10_500);
  assert.equal(businessFingerprint(ledger), before);
  assert.equal(ledger.totals().grossCostMinorUnits, 14_500);
  assert.equal(ledger.totals().adjustmentMinorUnits, -4_000);
  assert.equal(ledger.totals().netCostMinorUnits, 10_500);
  assert.equal(ledger.totals().profitMinorUnits, -10_500);

  // Cancellation with passenger and failed rides keep gross costs only.
  const withPassenger = ledger.recordRideCost(cancellationWithPassengerInput('cancel-2', 200));
  assert.equal(withPassenger.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(withPassenger.adjustments.length, 0);
  assert.equal(withPassenger.entry.grossCostMinorUnits, 14_500);
  assert.equal(withPassenger.netCostMinorUnits, 14_500);
  const failed = ledger.recordRideCost(failedInput('fail-1', 300));
  assert.equal(failed.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(failed.adjustments.length, 0);
  assert.equal(failed.entry.terminalState, 'FAILED');
  assert.equal(failed.entry.grossCostMinorUnits, 14_500);
  assert.equal(failed.netCostMinorUnits, 14_500);
  assert.equal(ledger.totals().terminalRides, 3);
  assert.equal(ledger.totals().completedRides, 0);
  assert.equal(ledger.totals().failedRides, 1);
  assert.equal(ledger.totals().cancelledRides, 2);
});

test('explicit signed adjustments link to the original entry, never rewrite it and refuse invalid over-adjustments', () => {
  const ledger = createCompanyFinanceLedger();
  const recorded = ledger.recordRideCost(cancelNoPassengerInput('adj-ride', 100));
  const entry = recorded.entry;
  const entryBefore = canonicalJSON(entry);
  const autoAdjustment = recorded.adjustments[0];

  const refund = ledger.applyAdjustment({
    adjustmentId: 'adj-refund',
    rideId: 'adj-ride',
    amountMinorUnits: -1_000,
    cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 150,
    lineId: rideCostLineIdFor('adj-ride', 'ENERGY'),
  });
  assert.equal(refund.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(refund.reason, null);
  assert.equal(refund.historyScans, 0);
  assert.equal(refund.adjustment.adjustmentId, 'adj-refund');
  assert.equal(refund.adjustment.entryId, entry.entryId);
  assert.equal(refund.adjustment.rideId, 'adj-ride');
  assert.equal(refund.adjustment.lineId, rideCostLineIdFor('adj-ride', 'ENERGY'));
  assert.equal(refund.adjustment.category, 'ENERGY');
  assert.equal(refund.adjustment.cause, COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND);
  assert.equal(refund.adjustment.amountMinorUnits, -1_000);
  assert.equal(refund.adjustment.automatic, false);
  assert.equal(refund.adjustment.costScheduleVersion, 'costs-sda-v1');
  assert.equal(refund.adjustment.costModelVersion, 'energy-cost-v1');
  assert.equal(refund.adjustment.tick, 150);
  assert.equal(refund.netCostMinorUnits, 9_500);
  assert.equal(refund.profitMinorUnits, -9_500);
  assert.ok(Object.isFrozen(refund.adjustment));

  // Entry remains immutable; read model accumulates signed adjustments.
  assert.equal(canonicalJSON(ledger.getEntry('adj-ride')), entryBefore);
  const read = ledger.entryReadModel('adj-ride');
  assert.equal(read.adjustmentMinorUnits, -5_000);
  assert.equal(read.netCostMinorUnits, 9_500);
  assert.equal(read.profitMinorUnits, -9_500);
  assert.deepEqual(read.adjustments, [autoAdjustment, refund.adjustment]);
  assert.equal(ledger.adjustments().length, 2);

  // Positive cost correction increases cost; entry-level link (no line).
  const correction = ledger.applyAdjustment({
    adjustmentId: 'adj-correct',
    rideId: 'adj-ride',
    amountMinorUnits: 500,
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: 160,
  });
  assert.equal(correction.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(correction.adjustment.lineId, null);
  assert.equal(correction.adjustment.category, null);
  assert.equal(correction.adjustment.costModelVersion, null);
  assert.equal(correction.netCostMinorUnits, 10_000);
  assert.equal(ledger.entryReadModel('adj-ride').adjustmentMinorUnits, -4_500);

  // Exact replay is DUPLICATE; conflicting reuse throws a closed error.
  const beforeDup = businessFingerprint(ledger);
  const dup = ledger.applyAdjustment({
    adjustmentId: 'adj-refund',
    rideId: 'adj-ride',
    amountMinorUnits: -1_000,
    cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 150,
    lineId: rideCostLineIdFor('adj-ride', 'ENERGY'),
  });
  assert.equal(dup.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(dup.reason, COMPANY_RESULT_REASONS.DUPLICATE);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.adjustment, refund.adjustment);
  assert.equal(businessFingerprint(ledger), beforeDup);
  assert.equal(ledger.stats().counters.adjustmentDuplicates, 1);
  expectCompanyError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-refund',
      rideId: 'adj-ride',
      amountMinorUnits: -999,
      cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
      tick: 150,
      lineId: rideCostLineIdFor('adj-ride', 'ENERGY'),
    }),
    COMPANY_FINANCE_ERROR_REASONS.ADJUSTMENT_ID_CONFLICT,
  );
  assert.equal(businessFingerprint(ledger), beforeDup);

  // Negative adjustment cannot reduce an entry's net cost below zero.
  const rejectBefore = businessFingerprint(ledger);
  const exceeds = ledger.applyAdjustment({
    adjustmentId: 'adj-too-big',
    rideId: 'adj-ride',
    amountMinorUnits: -(entry.grossCostMinorUnits + 10_000),
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: 170,
  });
  assert.equal(exceeds.status, COMPANY_RESULT_STATUSES.REJECTED);
  assert.equal(exceeds.reason, COMPANY_RESULT_REASONS.ADJUSTMENT_EXCEEDS_COST);
  assert.equal(exceeds.adjustment, null);
  assert.equal(businessFingerprint(ledger), rejectBefore);
  assert.equal(ledger.stats().counters.rejectedAdjustmentExceedsCost, 1);

  const missingEntry = ledger.applyAdjustment({
    adjustmentId: 'adj-missing',
    rideId: 'no-such-ride',
    amountMinorUnits: -100,
    cause: COMPANY_ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
    tick: 180,
  });
  assert.equal(missingEntry.status, COMPANY_RESULT_STATUSES.REJECTED);
  assert.equal(missingEntry.reason, COMPANY_RESULT_REASONS.ENTRY_NOT_FOUND);
  assert.equal(missingEntry.adjustment, null);
  assert.equal(ledger.stats().counters.rejectedEntryNotFound, 1);
  assert.equal(businessFingerprint(ledger), rejectBefore);

  expectCompanyError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-reserved',
      rideId: 'adj-ride',
      amountMinorUnits: -100,
      cause: COMPANY_ADJUSTMENT_CAUSES.SERVICE_NOT_DELIVERED,
      tick: 190,
    }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_ADJUSTMENT_CAUSE,
  );
  expectCompanyError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-bad-line',
      rideId: 'adj-ride',
      amountMinorUnits: -100,
      cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
      tick: 190,
      lineId: 'company-cost-line:adj-ride:UNKNOWN',
    }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_LINE,
  );
  expectCompanyError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-bad-refund',
      rideId: 'adj-ride',
      amountMinorUnits: 100,
      cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
      tick: 190,
    }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
});

test('adjustments recorded in a later month do not rewrite the original month bucket', () => {
  const ledger = createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK });
  const ride = ledger.recordRideCost(completedInput('month-origin', 10, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(ride.status, COMPANY_RESULT_STATUSES.RECORDED);
  const originalMonth = canonicalJSON(ledger.snapshot().months[0]);
  const originalRead = canonicalJSON(ledger.getMonth(10));
  assert.equal(ledger.months().length, 1);

  const adjustment = ledger.applyAdjustment({
    adjustmentId: 'late-credit',
    rideId: 'month-origin',
    amountMinorUnits: -1000,
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: SMALL_MONTH + 20,
  });
  assert.equal(adjustment.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(adjustment.monthPeriodId, 'month:economy-clock-v1:120hz:1s:2d:e0:m1');
  assert.equal(canonicalJSON(ledger.snapshot().months[0]), originalMonth);
  assert.equal(canonicalJSON(ledger.getMonth(10)), originalRead);
  assert.equal(ledger.getMonth(10).netCostMinorUnits, 14_500);
  assert.equal(ledger.getMonth(10).profitMinorUnits, 85_500);

  const laterMonth = ledger.readMonth(SMALL_MONTH + 20);
  assert.equal(laterMonth.state, 'AVAILABLE');
  assert.equal(laterMonth.terminalRides, 0);
  assert.equal(laterMonth.revenueMinorUnits, 0);
  assert.equal(laterMonth.adjustmentMinorUnits, -1000);
  assert.equal(laterMonth.adjustmentCount, 1);
  assert.equal(laterMonth.grossCostMinorUnits, 0);
  assert.equal(laterMonth.netCostMinorUnits, -1000);
  assert.equal(laterMonth.profitMinorUnits, 1000);
  assert.equal(laterMonth.profitIsNegative, false);
  assert.equal(laterMonth.fixedCostsApplied, false);
  assert.equal(ledger.months().length, 2);
  assert.equal(ledger.totals().adjustmentMinorUnits, -1000);
  assert.equal(ledger.totals().netCostMinorUnits, 13_500);
  assert.equal(ledger.totals().profitMinorUnits, 86_500);
  assert.equal(ledger.entryReadModel('month-origin').netCostMinorUnits, 13_500);
});

/* -------------------------------------------------------------------------- */
/* Monthly fixed costs and NO_DATA vs real negative-profit buckets            */
/* -------------------------------------------------------------------------- */

test('monthly fixed costs apply once per month and a zero-ride month is AVAILABLE negative profit', () => {
  const ledger = createCompanyFinanceLedger();
  const applied = ledger.applyFixedCosts({ tick: 100 });
  assert.equal(applied.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(applied.reason, null);
  assert.equal(applied.duplicate, false);
  assert.equal(applied.historyScans, 0);
  assert.equal(applied.monthPeriodId, 'month:economy-clock-v1:120hz:1200s:30d:e0:m0');
  assert.equal(applied.fixedCostEntryId, fixedCostEntryIdFor(applied.monthPeriodId));
  assert.equal(applied.grossFixedCostMinorUnits, 400_000);
  assert.equal(applied.fixedCostLines.length, 3);
  assert.deepEqual(applied.fixedCostLines.map((line) => line.category), [
    'INSURANCE', 'SALARIES', 'LICENSES',
  ]);
  assert.deepEqual(applied.fixedCostLines.map((line) => line.amountMinorUnits), [
    120_000, 240_000, 40_000,
  ]);
  assert.deepEqual(applied.fixedCostLines.map((line) => line.costModelVersion), [
    'insurance-cost-v1', 'salaries-cost-v1', 'licenses-cost-v1',
  ]);
  assert.ok(Object.isFrozen(applied.fixedCostEntry));
  assert.ok(Object.isFrozen(applied.fixedCostEntry.lines));

  const month = ledger.readMonth(100);
  assert.equal(month.state, 'AVAILABLE');
  assert.equal(month.reason, null);
  assert.equal(month.terminalRides, 0);
  assert.equal(month.completedRides, 0);
  assert.equal(month.failedRides, 0);
  assert.equal(month.cancelledRides, 0);
  assert.equal(month.revenueMinorUnits, 0);
  assert.equal(month.insuranceCostMinorUnits, 120_000);
  assert.equal(month.salariesCostMinorUnits, 240_000);
  assert.equal(month.licensesCostMinorUnits, 40_000);
  assert.equal(month.grossFixedCostMinorUnits, 400_000);
  assert.equal(month.grossCostMinorUnits, 400_000);
  assert.equal(month.adjustmentMinorUnits, 0);
  assert.equal(month.netCostMinorUnits, 400_000);
  assert.equal(month.profitMinorUnits, -400_000);
  assert.equal(month.profitIsNegative, true);
  assert.equal(month.fixedCostsApplied, true);
  assert.equal(month.fixedCostApplications, 1);
  assert.equal(month.fixedCostsAppliedTick, 100);
  assert.equal(month.fixedCostLines.length, 3);
  assert.equal(month.eventCount, 1);
  assert.equal(month.historyScans, 0);
  assert.ok(month.fixedCostLines.every((line) => Object.isFrozen(line)));

  // Second delivery in the same simulated month is a no-op DUPLICATE.
  const before = businessFingerprint(ledger);
  const totalsBefore = canonicalJSON(ledger.totals());
  const duplicate = ledger.applyFixedCosts({ tick: 200 });
  assert.equal(duplicate.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, COMPANY_RESULT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.conflict, false);
  assert.equal(duplicate.monthPeriodId, applied.monthPeriodId);
  assert.equal(duplicate.fixedCostEntry.fixedCostEntryId, applied.fixedCostEntryId);
  assert.equal(duplicate.grossFixedCostMinorUnits, 400_000);
  assert.equal(businessFingerprint(ledger), before);
  assert.equal(canonicalJSON(ledger.totals()), totalsBefore);
  assert.equal(ledger.tick(), 100);
  assert.equal(ledger.stats().counters.fixedMonthsDuplicated, 1);

  // A never-applied/missing month stays NO_DATA with null financial values.
  const missing = ledger.readMonth(ECONOMY_MONTH_TICKS);
  assert.equal(missing.state, 'NO_DATA');
  assert.equal(missing.reason, 'NO_DATA');
  assert.equal(missing.monthNumber, 2);
  assert.equal(missing.profitMinorUnits, null);
  assert.equal(missing.revenueMinorUnits, null);
  assert.equal(missing.terminalRides, null);
  assert.equal(missing.fixedCostsApplied, null);
  assert.equal(missing.fixedCostLines, null);
  assert.equal(ledger.getMonth(ECONOMY_MONTH_TICKS), null);
  const history = ledger.monthHistory({ window: 12, endTick: ECONOMY_MONTH_TICKS });
  assert.equal(history.entries.length, 2);
  assert.equal(history.entries[0].state, 'AVAILABLE');
  assert.equal(history.entries[1].state, 'NO_DATA');
  assert.equal(history.presentCount, 1);
  assert.equal(history.noDataCount, 1);

  // Next simulated month applies fixed costs exactly once more.
  const nextMonth = ledger.applyFixedCosts({ tick: ECONOMY_MONTH_TICKS + 50 });
  assert.equal(nextMonth.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(nextMonth.monthPeriodId, 'month:economy-clock-v1:120hz:1200s:30d:e0:m1');
  assert.equal(nextMonth.grossFixedCostMinorUnits, 400_000);
  assert.equal(ledger.months().length, 2);
  assert.equal(ledger.readMonth(ECONOMY_MONTH_TICKS + 50).profitMinorUnits, -400_000);
  assert.equal(ledger.totals().fixedCostApplications, 2);
  assert.equal(ledger.totals().grossFixedCostMinorUnits, 800_000);
  assert.equal(ledger.totals().profitMinorUnits, -800_000);
  assert.equal(ledger.stats().counters.fixedMonthsApplied, 2);

  // Rides and fixed costs in the same month combine in one real bucket.
  const ride = ledger.recordRideCost(completedInput('combined', ECONOMY_MONTH_TICKS + 60, {
    revenueMinorUnits: 500_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(ride.status, COMPANY_RESULT_STATUSES.RECORDED);
  const combined = ledger.readMonth(ECONOMY_MONTH_TICKS + 60);
  assert.equal(combined.state, 'AVAILABLE');
  assert.equal(combined.terminalRides, 1);
  assert.equal(combined.revenueMinorUnits, 500_000);
  assert.equal(combined.grossPerRideCostMinorUnits, 14_500);
  assert.equal(combined.grossFixedCostMinorUnits, 400_000);
  assert.equal(combined.grossCostMinorUnits, 414_500);
  assert.equal(combined.profitMinorUnits, 500_000 - 414_500);
  assert.equal(combined.fixedCostsApplied, true);
});

/* -------------------------------------------------------------------------- */
/* Cash, uncovered loss and separate investments                              */
/* -------------------------------------------------------------------------- */

test('cash clamps at zero while uncovered loss is reported separately and never clamped away', () => {
  const ledger = createCompanyFinanceLedger({ initialCashMinorUnits: 10_000 });
  const applied = ledger.applyFixedCosts({ tick: 100 });
  assert.equal(applied.status, COMPANY_RESULT_STATUSES.APPLIED);
  let totals = ledger.totals();
  assert.equal(totals.revenueMinorUnits, 0);
  assert.equal(totals.grossCostMinorUnits, 400_000);
  assert.equal(totals.netCostMinorUnits, 400_000);
  assert.equal(totals.profitMinorUnits, -400_000);
  assert.equal(totals.profitIsNegative, true);
  assert.equal(totals.initialCashMinorUnits, 10_000);
  assert.equal(totals.cashBeforeInvestmentMinorUnits, 0);
  assert.equal(totals.cashMinorUnits, 0);
  assert.equal(totals.uncoveredLossMinorUnits, 390_000); // -(10,000 - 400,000)
  assert.equal(ledger.readMonth(100).profitMinorUnits, -400_000);
  assert.equal(ledger.readMonth(100).profitIsNegative, true);

  // No cash is available for an investment while cash is floored at zero.
  const refusedInvestment = ledger.recordInvestment({
    investmentId: 'no-cash-inv',
    amountMinorUnits: 1,
    tick: 150,
  });
  assert.equal(refusedInvestment.status, COMPANY_RESULT_STATUSES.REJECTED);
  assert.equal(refusedInvestment.reason, COMPANY_RESULT_REASONS.INSUFFICIENT_CASH);
  assert.equal(refusedInvestment.availableCashMinorUnits, 0);
  assert.equal(ledger.totals().investmentWrites, 0);
  assert.equal(ledger.investments().length, 0);

  // A profitable ride can restore positive cash and clear uncovered loss.
  const ride = ledger.recordRideCost(completedInput('recovery', 200, {
    revenueMinorUnits: 1_000_000,
    plannedDistanceM: 0,
    incidentCount: 0,
  }));
  assert.equal(ride.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(ride.entry.grossCostMinorUnits, 4_000);
  totals = ledger.totals();
  assert.equal(totals.revenueMinorUnits, 1_000_000);
  assert.equal(totals.grossCostMinorUnits, 404_000);
  assert.equal(totals.profitMinorUnits, 596_000);
  assert.equal(totals.cashBeforeInvestmentMinorUnits, 606_000);
  assert.equal(totals.cashMinorUnits, 606_000);
  assert.equal(totals.uncoveredLossMinorUnits, 0);
  assert.equal(totals.profitIsNegative, false);
});

test('investments are separate versioned cash outflows that never reduce operating profit', () => {
  const ledger = createCompanyFinanceLedger();
  const ride = ledger.recordRideCost(completedInput('inv-ride', 100, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 2500,
    incidentCount: 1,
  }));
  assert.equal(ride.status, COMPANY_RESULT_STATUSES.RECORDED);
  const profitBefore = ledger.totals().profitMinorUnits;
  assert.equal(profitBefore, -180_250);
  assert.equal(ledger.totals().cashMinorUnits, 4_819_750);
  assert.equal(ledger.totals().investmentWrites, 0);

  const investmentResult = ledger.recordInvestment({
    investmentId: 'inv-1',
    amountMinorUnits: 100_000,
    tick: 200,
    kind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
    referenceId: 'offer:compact-1',
    investmentModelVersion: 'company-investment-v1',
  });
  assert.equal(investmentResult.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(investmentResult.reason, null);
  assert.equal(investmentResult.duplicate, false);
  assert.equal(investmentResult.investmentWrites, 1);
  assert.equal(investmentResult.historyScans, 0);
  assert.equal(investmentResult.xpWrites, 0);
  assert.equal(investmentResult.economyWrites, 0);
  const investment = investmentResult.investment;
  assert.ok(Object.isFrozen(investment));
  assert.equal(investment.kind, 'COMPANY_INVESTMENT');
  assert.equal(investment.investmentId, 'inv-1');
  assert.equal(investment.idempotencyKey, investmentKeyFor('inv-1'));
  assert.equal(investment.amountMinorUnits, 100_000);
  assert.equal(investment.investmentModelVersion, 'company-investment-v1');
  assert.equal(investment.investmentKind, COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE);
  assert.equal(investment.referenceId, 'offer:compact-1');
  assert.equal(investment.tick, 200);
  assert.equal(investment.monthPeriodId, 'month:economy-clock-v1:120hz:1200s:30d:e0:m0');
  assert.equal(ledger.getInvestment('inv-1'), investment);
  assert.deepEqual(ledger.investments(), [investment]);

  // Investments do not touch revenue, operating costs, net cost or profit.
  const totals = ledger.totals();
  assert.equal(totals.revenueMinorUnits, 100_000);
  assert.equal(totals.energyCostMinorUnits, 15_000);
  assert.equal(totals.maintenanceCostMinorUnits, 11_250);
  assert.equal(totals.incidentCostMinorUnits, 250_000);
  assert.equal(totals.serviceCostMinorUnits, 4_000);
  assert.equal(totals.grossCostMinorUnits, 280_250);
  assert.equal(totals.adjustmentMinorUnits, 0);
  assert.equal(totals.netCostMinorUnits, 280_250);
  assert.equal(totals.profitMinorUnits, profitBefore);
  assert.equal(totals.profitIsNegative, true);
  assert.equal(totals.investmentsMinorUnits, 100_000);
  assert.equal(totals.cashBeforeInvestmentMinorUnits, 4_819_750);
  assert.equal(totals.cashMinorUnits, 4_719_750);
  assert.equal(totals.uncoveredLossMinorUnits, 0);
  assert.equal(totals.investmentWrites, 1);
  assert.equal(ledger.stats().counters.investmentWrites, 1);
  assert.equal(ledger.entryReadModel('inv-ride').profitMinorUnits, profitBefore);
  const month = ledger.readMonth(200);
  assert.equal(month.state, 'AVAILABLE');
  assert.equal(month.investmentsMinorUnits, 100_000);
  assert.equal(month.investmentCount, 1);
  assert.equal(month.grossCostMinorUnits, 280_250);
  assert.equal(month.netCostMinorUnits, 280_250);
  assert.equal(month.profitMinorUnits, profitBefore);

  // Exact duplicate is an idempotent no-op; conflicting id reuse is refused.
  const beforeDup = businessFingerprint(ledger);
  const duplicate = ledger.recordInvestment({
    investmentId: 'inv-1',
    amountMinorUnits: 100_000,
    tick: 210,
    kind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
    referenceId: 'offer:compact-1',
    investmentModelVersion: 'company-investment-v1',
  });
  assert.equal(duplicate.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, COMPANY_RESULT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.investment, investment);
  assert.equal(businessFingerprint(ledger), beforeDup);
  assert.equal(ledger.totals().investmentWrites, 1);
  assert.equal(ledger.totals().cashMinorUnits, 4_719_750);
  assert.equal(ledger.stats().counters.investmentDuplicates, 1);
  expectCompanyError(
    () => ledger.recordInvestment({
      investmentId: 'inv-1',
      amountMinorUnits: 1,
      tick: 220,
    }),
    COMPANY_FINANCE_ERROR_REASONS.INVESTMENT_ID_CONFLICT,
  );
  assert.equal(businessFingerprint(ledger), beforeDup);

  // Insufficient cash is refused without partial deduction or write counter.
  const tooBig = ledger.recordInvestment({
    investmentId: 'inv-too-big',
    amountMinorUnits: 4_719_751,
    tick: 230,
  });
  assert.equal(tooBig.status, COMPANY_RESULT_STATUSES.REJECTED);
  assert.equal(tooBig.reason, COMPANY_RESULT_REASONS.INSUFFICIENT_CASH);
  assert.equal(tooBig.investment, null);
  assert.equal(tooBig.availableCashMinorUnits, 4_719_750);
  assert.equal(businessFingerprint(ledger), beforeDup);
  assert.equal(ledger.totals().investmentWrites, 1);
  assert.equal(ledger.stats().counters.rejectedInsufficientCash, 1);

  // Custom model version/kind is retained on the investment entry.
  const custom = ledger.recordInvestment({
    investmentId: 'inv-upgrade',
    amountMinorUnits: 1_000,
    tick: 240,
    kind: COMPANY_INVESTMENT_KINDS.COST_UPGRADE,
    referenceId: 'upgrade:energy-1',
    investmentModelVersion: 'company-investment-v2',
  });
  assert.equal(custom.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(custom.investment.investmentModelVersion, 'company-investment-v2');
  assert.equal(custom.investment.investmentKind, COMPANY_INVESTMENT_KINDS.COST_UPGRADE);
  assert.equal(ledger.totals().investmentWrites, 2);
  assert.equal(ledger.totals().profitMinorUnits, profitBefore);
});

/* -------------------------------------------------------------------------- */
/* Cost schedule versioning and immutable history                             */
/* -------------------------------------------------------------------------- */

test('cost schedule versions preserve historical entries and fixed line versions', () => {
  const ledger = createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK });
  const first = ledger.recordRideCost(completedInput('v1-ride', 10, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  const fixedV1 = ledger.applyFixedCosts({ tick: 20 });
  const firstEntryBefore = canonicalJSON(first.entry);
  const fixedBefore = canonicalJSON(ledger.snapshot().months[0]);

  const v2 = {
    ...DEFAULT_COMPANY_COST_SCHEDULE,
    costScheduleVersion: 'costs-sda-v2',
    energyRateMinorUnitsPerKm: 7_000,
    energyCostModelVersion: 'energy-cost-v2',
    serviceRateMinorUnitsPerRide: 5_000,
    serviceCostModelVersion: 'service-cost-v2',
    insuranceMonthlyMinorUnits: 130_000,
    insuranceCostModelVersion: 'insurance-cost-v2',
  };
  const registered = ledger.registerCostSchedule(v2);
  assert.equal(registered.status, COMPANY_SCHEDULE_STATUSES.REGISTERED);
  assert.equal(registered.duplicate, false);
  assert.equal(registered.schedule.costScheduleVersion, 'costs-sda-v2');
  assert.equal(ledger.schedules().length, 2);
  assert.equal(ledger.activeCostScheduleVersion(), 'costs-sda-v1');
  const existing = ledger.registerCostSchedule(v2);
  assert.equal(existing.status, COMPANY_SCHEDULE_STATUSES.EXISTING);
  assert.equal(existing.duplicate, true);
  expectCompanyError(
    () => ledger.registerCostSchedule({ ...v2, energyRateMinorUnitsPerKm: 1 }),
    COMPANY_FINANCE_ERROR_REASONS.SCHEDULE_VERSION_CONFLICT,
  );
  expectCompanyError(
    () => ledger.setActiveCostSchedule('missing-version'),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
  expectCompanyError(
    () => ledger.schedule('missing-version'),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );

  const active = ledger.setActiveCostSchedule('costs-sda-v2');
  assert.equal(active.activeCostScheduleVersion, 'costs-sda-v2');
  assert.equal(ledger.activeCostScheduleVersion(), 'costs-sda-v2');
  assert.equal(ledger.schedule().costScheduleVersion, 'costs-sda-v2');

  // Existing history is untouched by registering/activating a new schedule.
  assert.equal(canonicalJSON(ledger.getEntry('v1-ride')), firstEntryBefore);
  assert.equal(canonicalJSON(ledger.snapshot().months[0]), fixedBefore);

  const second = ledger.recordRideCost(completedInput('v2-ride', SMALL_MONTH + 5, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(second.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(second.entry.costScheduleVersion, 'costs-sda-v2');
  assert.equal(second.entry.lines[0].costModelVersion, 'energy-cost-v2');
  assert.equal(second.entry.lines[0].amountMinorUnits, 7_000);
  assert.equal(second.entry.lines[1].costModelVersion, 'maintenance-cost-v1');
  assert.equal(second.entry.lines[1].amountMinorUnits, 4_500);
  assert.equal(second.entry.lines[3].costModelVersion, 'service-cost-v2');
  assert.equal(second.entry.lines[3].amountMinorUnits, 5_000);
  assert.equal(second.entry.monthPeriodId, 'month:economy-clock-v1:120hz:1s:2d:e0:m1');

  // Re-delivering the old ride after the model change is still DUPLICATE.
  const beforeReplay = canonicalJSON(ledger.getEntry('v1-ride'));
  const replay = ledger.recordRideCost(completedInput('v1-ride', 50, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(replay.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(replay.conflict, false);
  assert.equal(replay.entry, first.entry);
  assert.equal(canonicalJSON(ledger.getEntry('v1-ride')), beforeReplay);

  // Fixed costs for the next month use the active v2 schedule without
  // rewriting the already-applied v1 fixed lines in month 0.
  const fixedV2 = ledger.applyFixedCosts({ tick: SMALL_MONTH + 10 });
  assert.equal(fixedV2.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(fixedV2.fixedCostEntry.costScheduleVersion, 'costs-sda-v2');
  assert.equal(fixedV2.fixedCostLines[0].costModelVersion, 'insurance-cost-v2');
  assert.equal(fixedV2.fixedCostLines[0].amountMinorUnits, 130_000);
  assert.equal(fixedV2.fixedCostLines[1].costModelVersion, 'salaries-cost-v1');
  assert.equal(fixedV2.fixedCostLines[1].amountMinorUnits, 240_000);
  assert.equal(fixedV2.grossFixedCostMinorUnits, 410_000);
  assert.equal(canonicalJSON(ledger.snapshot().months[0]), fixedBefore);
  assert.equal(ledger.getMonth(SMALL_MONTH + 10).insuranceCostMinorUnits, 130_000);
  assert.equal(ledger.getMonth(SMALL_MONTH + 10).fixedCostsAppliedTick, SMALL_MONTH + 10);

  // Snapshot/restore retains schedules and active version.
  const snap = ledger.snapshot();
  const restored = createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK });
  assert.equal(restored.restore(snap).restored, true);
  assert.equal(restored.activeCostScheduleVersion(), 'costs-sda-v2');
  assert.equal(restored.schedules().length, 2);
  assert.equal(canonicalJSON(restored.snapshot()), canonicalJSON(snap));
});

/* -------------------------------------------------------------------------- */
/* Capacity, eviction and history windows                                     */
/* -------------------------------------------------------------------------- */

test('bounded FIFO month history evicts oldest months while cumulative totals survive', () => {
  const ledger = createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK, maxMonths: 2 });
  ledger.applyFixedCosts({ tick: 10 });
  ledger.recordRideCost(completedInput('m0-ride', 20, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  ledger.recordRideCost(completedInput('m1-ride', SMALL_MONTH + 10, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(ledger.months().length, 2);
  assert.deepEqual(ledger.months().map((month) => month.monthIndex), [0, 1]);

  ledger.recordRideCost(completedInput('m2-ride', 2 * SMALL_MONTH + 10, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(ledger.months().length, 2);
  assert.deepEqual(ledger.months().map((month) => month.monthIndex), [1, 2]);
  assert.equal(ledger.getMonth(10), null);
  assert.equal(ledger.readMonth(10).state, 'NO_DATA');
  assert.equal(ledger.readMonth(10).profitMinorUnits, null);
  assert.equal(ledger.snapshot().evictedThroughMonthIndex, 0);
  assert.equal(ledger.stats().counters.monthsEvicted, 1);
  assert.equal(ledger.stats().lastEviction.kind, 'MONTH');
  assert.equal(ledger.stats().lastEviction.reason, 'CAPACITY');
  assert.equal(ledger.stats().lastEviction.periodIndex, 0);
  // Cumulative totals include the evicted month.
  assert.equal(ledger.totals().revenueMinorUnits, 300_000);
  assert.equal(ledger.totals().terminalRides, 3);
  assert.equal(ledger.totals().grossFixedCostMinorUnits, 400_000);
  assert.equal(ledger.totals().profitMinorUnits, 300_000 - 400_000 - 43_500);
  assert.equal(ledger.stats().retainedMonths, 2);

  // Month history fills missing/evicted slots with NO_DATA and elapsed only.
  const history = ledger.monthHistory({ window: 12, endTick: 2 * SMALL_MONTH + 10 });
  assert.equal(history.entries.length, 3);
  assert.deepEqual(history.entries.map((entry) => entry.state), ['NO_DATA', 'AVAILABLE', 'AVAILABLE']);
  assert.equal(history.presentCount, 2);
  assert.equal(history.noDataCount, 1);
  assert.equal(history.totalElapsedPeriods, 3);
  assert.equal(history.startIndex, 0);
  assert.equal(history.endIndex, 2);
  assert.equal(history.historyScans, 0);
  const shortHistory = ledger.monthHistory({ window: 1, endTick: 2 * SMALL_MONTH + 10 });
  assert.equal(shortHistory.entries.length, 1);
  assert.equal(shortHistory.entries[0].monthIndex, 2);
  assert.equal(ledger.snapshot().months[0].monthIndex, 1);
  assert.equal(ledger.snapshot().months[0].revenueMinorUnits, 100_000);
  assert.equal(ledger.snapshot().months[0].completedRides, 1);

  expectCompanyError(
    () => ledger.monthHistory({ window: 0 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_HISTORY_WINDOW,
  );
  expectCompanyError(
    () => ledger.monthHistory({ window: 25 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_HISTORY_WINDOW,
  );
  expectCompanyError(
    () => ledger.readModel({ months: 25 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_HISTORY_WINDOW,
  );
  expectCompanyError(
    () => ledger.monthHistory({ extra: true }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );
});

test('bounded FIFO entry, adjustment, investment and idempotency registries evict with counters', () => {
  const ledger = createCompanyFinanceLedger({
    maxEntries: 1,
    maxAdjustments: 1,
    maxInvestments: 1,
    maxIdempotencyKeys: 5,
    clockConfig: SMALL_CLOCK,
  });
  const r1 = ledger.recordRideCost(completedInput('reg-1', 10, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  const r2 = ledger.recordRideCost(completedInput('reg-2', 20, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(r1.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(r2.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.getEntry('reg-1'), null);
  assert.equal(ledger.getEntry('reg-2'), r2.entry);
  assert.equal(ledger.stats().counters.entriesEvicted, 1);
  assert.equal(ledger.totals().terminalRides, 2);
  assert.equal(ledger.totals().revenueMinorUnits, 200_000);

  // The evicted entry is still recognized as a duplicate while its key lives.
  const beforeDup = businessFingerprint(ledger);
  const dupEvicted = ledger.recordRideCost(completedInput('reg-1', 30, {
    revenueMinorUnits: 100_000,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(dupEvicted.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(dupEvicted.duplicate, true);
  assert.equal(dupEvicted.entry, null);
  assert.equal(dupEvicted.conflict, false);
  assert.equal(businessFingerprint(ledger), beforeDup);
  const conflictEvicted = ledger.recordRideCost(completedInput('reg-1', 40, {
    revenueMinorUnits: 1,
    plannedDistanceM: 1000,
    incidentCount: 0,
  }));
  assert.equal(conflictEvicted.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(conflictEvicted.conflict, true);
  assert.equal(conflictEvicted.entry, null);
  assert.equal(businessFingerprint(ledger), beforeDup);

  // Adjustments are bounded independently; entry cumulative net adjustments
  // survive adjustment record eviction.
  const adj1 = ledger.applyAdjustment({
    adjustmentId: 'reg-adj-1',
    rideId: 'reg-2',
    amountMinorUnits: -100,
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: 50,
  });
  const adj2 = ledger.applyAdjustment({
    adjustmentId: 'reg-adj-2',
    rideId: 'reg-2',
    amountMinorUnits: -200,
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: 60,
  });
  assert.equal(adj1.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(adj2.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(ledger.adjustments().length, 1);
  assert.equal(ledger.getAdjustment('reg-adj-1'), null);
  assert.equal(ledger.getAdjustment('reg-adj-2'), adj2.adjustment);
  assert.equal(ledger.stats().counters.adjustmentsEvicted, 1);
  assert.equal(ledger.entryReadModel('reg-2').adjustmentMinorUnits, -300);
  assert.equal(ledger.entryReadModel('reg-2').netCostMinorUnits, 14_200);
  assert.equal(ledger.adjustmentsFor('reg-2').length, 1);
  const dupAdj = ledger.applyAdjustment({
    adjustmentId: 'reg-adj-1',
    rideId: 'reg-2',
    amountMinorUnits: -100,
    cause: COMPANY_ADJUSTMENT_CAUSES.COST_CORRECTION,
    tick: 50,
  });
  assert.equal(dupAdj.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(dupAdj.adjustment, null);
  assert.equal(ledger.entryReadModel('reg-2').adjustmentMinorUnits, -300);

  // Investments are bounded independently from operating costs.
  const inv1 = ledger.recordInvestment({
    investmentId: 'reg-inv-1',
    amountMinorUnits: 1000,
    tick: 70,
  });
  const inv2 = ledger.recordInvestment({
    investmentId: 'reg-inv-2',
    amountMinorUnits: 2000,
    tick: 80,
  });
  assert.equal(inv1.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(inv2.status, COMPANY_RESULT_STATUSES.APPLIED);
  assert.equal(ledger.investments().length, 1);
  assert.equal(ledger.getInvestment('reg-inv-1'), null);
  assert.equal(ledger.getInvestment('reg-inv-2'), inv2.investment);
  assert.equal(ledger.stats().counters.investmentsEvicted, 1);
  assert.equal(ledger.totals().investmentsMinorUnits, 3000);
  assert.equal(ledger.totals().investmentWrites, 2);
  assert.equal(ledger.totals().profitMinorUnits, 200_000 - 29_000 + 300);
  const dupInv = ledger.recordInvestment({
    investmentId: 'reg-inv-1',
    amountMinorUnits: 1000,
    tick: 70,
  });
  assert.equal(dupInv.status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(dupInv.investment, null);
  assert.equal(ledger.totals().investmentWrites, 2);

  assert.ok(ledger.stats().counters.idempotencyKeysEvicted > 0);
  assert.equal(ledger.snapshot().historyScans, 0);
  assert.equal(ledger.snapshot().counters.investmentWrites, 2);

  // Evicted-registry states still round-trip through verified snapshots.
  const snap = ledger.snapshot();
  const restored = createCompanyFinanceLedger({
    maxEntries: 1,
    maxAdjustments: 1,
    maxInvestments: 1,
    maxIdempotencyKeys: 5,
    clockConfig: SMALL_CLOCK,
  });
  assert.equal(restored.restore(snap).restored, true);
  assert.equal(canonicalJSON(restored.snapshot()), canonicalJSON(snap));
  assert.equal(restored.totals().profitMinorUnits, ledger.totals().profitMinorUnits);
});

/* -------------------------------------------------------------------------- */
/* Input validation, closed errors, reset and dispose                         */
/* -------------------------------------------------------------------------- */

test('invalid ride, adjustment, fixed cost and investment inputs fail closed with closed reasons', () => {
  const ledger = createCompanyFinanceLedger();
  expectCompanyError(() => ledger.recordRideCost(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_INPUT);
  expectCompanyError(() => ledger.recordRideCost([]), COMPANY_FINANCE_ERROR_REASONS.INVALID_INPUT);
  expectCompanyError(
    () => ledger.recordRideCost({ ...completedInput('bad', 10), extra: true }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectCompanyError(
    () => ledger.recordRideCost({ rideId: 'bad' }),
    COMPANY_FINANCE_ERROR_REASONS.MISSING_FIELD,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('', 10)),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_ID,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad\u0001id', 10)),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_ID,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', -1)),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_TICK,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { terminalState: 'TO_PICKUP' })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_STATE,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { terminalReason: 'TAXI_BLOCKED' })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_REASON,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, {
      terminalState: 'FAILED',
      terminalReason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED,
    })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_REASON,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { passengerAboard: 'yes' })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_PASSENGER_FLAG,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { revenueMinorUnits: -1 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { revenueMinorUnits: 1.5 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { currency: 'EUR' })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_CURRENCY,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { currencyMinorUnitsPerMajor: 99 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_CURRENCY,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { plannedDistanceM: -1 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { plannedDistanceM: NaN })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { plannedDistanceM: 1_000_001 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { incidentCount: -1 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_INCIDENT_COUNT,
  );
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('bad', 10, { incidentCount: 1.5 })),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_INCIDENT_COUNT,
  );

  // Monotonic tick enforcement.
  ledger.recordRideCost(completedInput('ok', 100, { plannedDistanceM: 0, incidentCount: 0 }));
  expectCompanyError(
    () => ledger.recordRideCost(completedInput('stale', 99, { plannedDistanceM: 0, incidentCount: 0 })),
    COMPANY_FINANCE_ERROR_REASONS.STALE_TICK,
  );
  expectCompanyError(() => ledger.setTick(-1), COMPANY_FINANCE_ERROR_REASONS.INVALID_TICK);
  expectCompanyError(() => ledger.setTick(50), COMPANY_FINANCE_ERROR_REASONS.STALE_TICK);
  expectCompanyError(() => ledger.advanceTo(50), COMPANY_FINANCE_ERROR_REASONS.STALE_TICK);
  assert.equal(ledger.setTick(101).tick, 101);
  assert.equal(ledger.tick(), 101);

  // Adjustment validation and stale tick.
  expectCompanyError(() => ledger.applyAdjustment(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_INPUT);
  expectCompanyError(
    () => ledger.applyAdjustment({ adjustmentId: 'a', rideId: 'ok', amountMinorUnits: 0, cause: 'COST_CORRECTION', tick: 110 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectCompanyError(
    () => ledger.applyAdjustment({ adjustmentId: 'a', rideId: 'ok', amountMinorUnits: -1, cause: 'NOPE', tick: 110 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_ADJUSTMENT_CAUSE,
  );
  expectCompanyError(
    () => ledger.applyAdjustment({ adjustmentId: 'a', rideId: 'ok', amountMinorUnits: -1, cause: 'COST_CORRECTION', tick: 50 }),
    COMPANY_FINANCE_ERROR_REASONS.STALE_TICK,
  );
  expectCompanyError(
    () => ledger.applyAdjustment({
      adjustmentId: 'a', rideId: 'ok', amountMinorUnits: -1, cause: 'COST_CORRECTION', tick: 110, extra: 1,
    }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );

  // Fixed cost validation and stale tick for a fresh month.
  expectCompanyError(() => ledger.applyFixedCosts(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_INPUT);
  expectCompanyError(() => ledger.applyFixedCosts({}), COMPANY_FINANCE_ERROR_REASONS.MISSING_FIELD);
  expectCompanyError(() => ledger.applyFixedCosts({ tick: -1 }), COMPANY_FINANCE_ERROR_REASONS.INVALID_TICK);
  expectCompanyError(
    () => ledger.applyFixedCosts({ tick: 110, extra: true }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );
  ledger.applyFixedCosts({ tick: ECONOMY_MONTH_TICKS + 10 });
  expectCompanyError(
    () => ledger.applyFixedCosts({ tick: 50 }),
    COMPANY_FINANCE_ERROR_REASONS.STALE_TICK,
  );

  // Investment validation and stale tick.
  expectCompanyError(() => ledger.recordInvestment(null), COMPANY_FINANCE_ERROR_REASONS.INVALID_INPUT);
  expectCompanyError(
    () => ledger.recordInvestment({ investmentId: 'i', amountMinorUnits: 0, tick: 110 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectCompanyError(
    () => ledger.recordInvestment({ investmentId: 'i', amountMinorUnits: -5, tick: 110 }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectCompanyError(
    () => ledger.recordInvestment({ investmentId: 'i', amountMinorUnits: 5, tick: 110, kind: 'NOPE' }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_INVESTMENT_KIND,
  );
  expectCompanyError(
    () => ledger.recordInvestment({
      investmentId: 'i', amountMinorUnits: 5, tick: 110, investmentModelVersion: '',
    }),
    COMPANY_FINANCE_ERROR_REASONS.INVALID_INVESTMENT_MODEL_VERSION,
  );
  expectCompanyError(
    () => ledger.recordInvestment({ investmentId: 'i', amountMinorUnits: 5, tick: 110, extra: 1 }),
    COMPANY_FINANCE_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectCompanyError(
    () => ledger.recordInvestment({ investmentId: 'i', amountMinorUnits: 5, tick: 10 }),
    COMPANY_FINANCE_ERROR_REASONS.STALE_TICK,
  );
});

/* -------------------------------------------------------------------------- */
/* Snapshot / restore, tamper rejection, reset, dispose and determinism       */
/* -------------------------------------------------------------------------- */

test('snapshot/restore round-trips rich ledger and keeps duplicates idempotent', () => {
  const ledger = buildRichLedger();
  const snapshot = ledger.snapshot();
  assert.ok(Object.isFrozen(snapshot));
  assert.equal(snapshot.historyScans, 0);
  assert.equal(snapshot.xpWrites, 0);
  assert.equal(snapshot.economyWrites, 0);
  assert.equal(snapshot.investmentWrites, 1);
  assert.equal(snapshot.sideEffects.xpWrites, 0);
  assert.equal(snapshot.months.length, 3);
  assert.equal(snapshot.entries.length, 3);
  assert.equal(snapshot.adjustments.length, 2);
  assert.equal(snapshot.investments.length, 1);
  assert.ok(Object.isFrozen(snapshot.months[0]));
  assert.ok(Object.isFrozen(snapshot.entries[0]));
  assert.ok(Object.isFrozen(snapshot.months[0].fixedCostLines[0]));
  const canonicalSnapshot = canonicalJSON(snapshot);
  const totalsBefore = ledger.totals();
  const readBefore = ledger.readModel();
  const historyBefore = ledger.monthHistory({ window: 12, endTick: ledger.tick() });

  // Restoring into a default fresh ledger adopts the snapshot calendar and
  // schedules; limits and initial cash match configured defaults.
  const restored = createCompanyFinanceLedger();
  const restoreResult = restored.restore(snapshot);
  assert.equal(restoreResult.restored, true);
  assert.equal(restoreResult.historyScans, 0);
  assert.equal(restoreResult.investmentWrites, 1);
  assert.equal(canonicalJSON(restored.snapshot()), canonicalSnapshot);
  assertCanonicalEqual(restored.totals(), totalsBefore);
  assertCanonicalEqual(restored.readModel(), readBefore);
  assertCanonicalEqual(
    restored.monthHistory({ window: 12, endTick: restored.tick() }),
    historyBefore,
  );
  assertCanonicalEqual(restored.entries(), ledger.entries());
  assertCanonicalEqual(restored.adjustments(), ledger.adjustments());
  assertCanonicalEqual(restored.investments(), ledger.investments());
  assert.equal(restored.stats().counters.entriesAccepted, ledger.stats().counters.entriesAccepted);
  assert.equal(restored.stats().historyScans, 0);

  // Restoring into a non-fresh ledger is refused.
  expectCompanyError(
    () => restored.restore(snapshot),
    COMPANY_FINANCE_ERROR_REASONS.RESTORE_NOT_EMPTY,
  );

  // Duplicate delivery after restore does not double costs, fixed costs,
  // adjustments or investments.
  const beforeDup = businessFingerprint(restored);
  assert.equal(restored.recordRideCost(cancelNoPassengerInput('rich-cancel', 10)).status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(restored.applyFixedCosts({ tick: 0 }).status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(restored.applyAdjustment({
    adjustmentId: 'rich-adj',
    rideId: 'rich-cancel',
    amountMinorUnits: -1000,
    cause: COMPANY_ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 20,
    lineId: rideCostLineIdFor('rich-cancel', COMPANY_PER_RIDE_CATEGORIES.ENERGY),
  }).status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(restored.recordInvestment({
    investmentId: 'rich-inv',
    amountMinorUnits: 10_000,
    tick: 30,
    kind: COMPANY_INVESTMENT_KINDS.VEHICLE_PURCHASE,
    referenceId: 'offer:compact',
  }).status, COMPANY_RESULT_STATUSES.DUPLICATE);
  assert.equal(businessFingerprint(restored), beforeDup);
  assert.equal(restored.totals().investmentWrites, 1);
  assert.equal(restored.totals().profitMinorUnits, totalsBefore.profitMinorUnits);
});

test('restore rejects tampered or inconsistent snapshots atomically', () => {
  const source = buildRichLedger();
  const base = source.snapshot();
  const tamper = (mutate) => {
    const copy = canonicalClone(base);
    mutate(copy);
    return copy;
  };
  const cases = [
    [null, COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.version = 'wrong'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.schemaVersion = 99; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.units = 'IMPERIAL'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.historyScans = 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.xpWrites = 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.economyWrites = 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.sideEffects.xpWrites = 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investmentWrites = 2; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.initialCashMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.limits.maxMonths = 2; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.calendar.clockConfig.tickHz = 60; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.calendar.epochStartTick = -1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.schedules[0].energyRateMinorUnitsPerKm += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.schedules.push(canonicalClone(s.schedules[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.activeCostScheduleVersion = 'missing'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.schedules = []; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.evictedThroughMonthIndex = -2; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.evictedThroughMonthIndex = 0; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].periodId = 'tampered'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].revenueMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].completedRides += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].adjustmentMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].fixedCostLines[0].amountMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[0].fixedCostsAppliedTick = -1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months[1].investmentsMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.months.push(canonicalClone(s.months[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { delete s.months; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries[0].lines[0].amountMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries[0].lines[0].costModelVersion = 'other'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries[0].revenueMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries[0].monthPeriodId = 'month:tampered'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries[0].entryId = 'tampered'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entries.push(canonicalClone(s.entries[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.entryNetAdjustments[0].adjustmentMinorUnits -= 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments[0].amountMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments[0].cause = 'NOPE'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments[0].automatic = false; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments[0].entryId = 'tampered'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments[1].tick = 5; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.adjustments.push(canonicalClone(s.adjustments[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investments[0].amountMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investments[0].investmentModelVersion = 'other'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investments[0].investmentKind = 'OTHER'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investments[0].monthPeriodId = 'month:tampered'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.investments.push(canonicalClone(s.investments[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.totals.revenueMinorUnits = 0; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.totals.adjustmentMinorUnits += 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.totals.investmentsMinorUnits = 0; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.counters.entriesAccepted = -1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.counters.unknownCounter = 1; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.counters.automaticAdjustments = 99; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.counters.investmentWrites = 0; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.idempotency[0].key = 'bogus'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.idempotency[0].record.category = 'NOPE'; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => {
      const rideRecord = s.idempotency.find((entry) => entry.record.category === 'RIDE_COST');
      rideRecord.record.fingerprint.revenueMinorUnits += 1;
    }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.idempotency.push(canonicalClone(s.idempotency[0])); }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.lastRefusal = { kind: 'NOPE', reason: 'DUPLICATE' }; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.lastEviction = { kind: 'MONTH', periodId: 'x', periodIndex: 0, reason: 'OTHER' }; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
    [tamper((s) => { s.unexpected = true; }), COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID],
  ];
  for (const [snapshot, expectedReason] of cases) {
    const fresh = createCompanyFinanceLedger();
    expectCompanyError(() => fresh.restore(snapshot), expectedReason);
    // Failed restore leaves the fresh ledger untouched and restorable.
    assert.equal(fresh.stats().tick, 0);
    assert.equal(fresh.stats().retainedMonths, 0);
    assert.equal(fresh.stats().retainedEntries, 0);
    assert.equal(fresh.totals().profitMinorUnits, 0);
    assert.equal(fresh.restore(base).restored, true);
  }

  // Restoring into a store configured with different bounds is refused.
  expectCompanyError(
    () => createCompanyFinanceLedger({ maxMonths: 2 }).restore(base),
    COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  expectCompanyError(
    () => createCompanyFinanceLedger({ initialCashMinorUnits: 1 }).restore(base),
    COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  expectCompanyError(
    () => createCompanyFinanceLedger({ clockConfig: SMALL_CLOCK, maxEntries: 2 }).restore(base),
    COMPANY_FINANCE_ERROR_REASONS.SNAPSHOT_INVALID,
  );
});

test('reset, preserveStats, dispose and deterministic replay', () => {
  const ledger = buildRichLedger();
  const statsBefore = ledger.stats();
  const snapshot = ledger.snapshot();

  const preserved = ledger.reset({ tick: 0, preserveStats: true });
  assert.equal(preserved.fullReset, true);
  assert.equal(preserved.tick, 0);
  assert.equal(preserved.preserveStats, true);
  assert.equal(preserved.clearedMonths, 3);
  assert.equal(preserved.clearedEntries, 3);
  assert.equal(preserved.clearedAdjustments, 2);
  assert.equal(preserved.clearedInvestments, 1);
  assert.equal(preserved.historyScans, 0);
  assert.equal(ledger.totals().revenueMinorUnits, 0);
  assert.equal(ledger.totals().profitMinorUnits, 0);
  assert.equal(ledger.totals().cashMinorUnits, 5_000_000);
  assert.equal(ledger.totals().investmentWrites, statsBefore.counters.investmentWrites);
  assert.equal(ledger.months().length, 0);
  assert.equal(ledger.entries().length, 0);
  assert.equal(ledger.adjustments().length, 0);
  assert.equal(ledger.investments().length, 0);
  assert.equal(ledger.tick(), 0);
  assert.equal(ledger.activeCostScheduleVersion(), 'costs-sda-v1');
  assert.equal(ledger.stats().counters.entriesAccepted, statsBefore.counters.entriesAccepted);

  const cleared = ledger.reset({ tick: 0 });
  assert.equal(cleared.preserveStats, false);
  assert.equal(ledger.stats().counters.entriesAccepted, 0);
  assert.equal(ledger.stats().counters.investmentWrites, 0);
  assert.equal(ledger.totals().investmentWrites, 0);
  assert.equal(ledger.snapshot().historyScans, 0);
  assert.equal(ledger.restore(snapshot).restored, true);
  assert.equal(canonicalJSON(ledger.snapshot()), canonicalJSON(snapshot));

  // Preserved idempotency is cleared by reset: recording the same ride works.
  const fresh = createCompanyFinanceLedger();
  fresh.recordRideCost(completedInput('reset-ride', 10, { plannedDistanceM: 0 }));
  fresh.reset({ tick: 0, preserveStats: true });
  const again = fresh.recordRideCost(completedInput('reset-ride', 20, { plannedDistanceM: 0 }));
  assert.equal(again.status, COMPANY_RESULT_STATUSES.RECORDED);
  assert.equal(fresh.totals().terminalRides, 1);

  // Dispose is idempotent and closes all live APIs while stats stays readable.
  const disposable = buildRichLedger();
  const disposalCounters = disposable.stats().counters;
  assert.equal(disposable.dispose().disposed, true);
  assert.equal(disposable.dispose().disposed, true);
  assert.equal(disposable.disposed, true);
  const disposedStats = disposable.stats();
  assert.equal(disposedStats.disposed, true);
  assert.equal(disposedStats.historyScans, 0);
  assert.equal(disposedStats.investmentWrites, 0);
  assert.equal(disposedStats.retainedEntries, 0);
  assert.equal(disposedStats.counters.entriesAccepted, 0);
  assert.notEqual(disposalCounters.entriesAccepted, 0);
  expectCompanyError(() => disposable.tick(), COMPANY_FINANCE_ERROR_REASONS.DISPOSED);
  expectCompanyError(() => disposable.snapshot(), COMPANY_FINANCE_ERROR_REASONS.DISPOSED);
  expectCompanyError(() => disposable.totals(), COMPANY_FINANCE_ERROR_REASONS.DISPOSED);
  expectCompanyError(() => disposable.entries(), COMPANY_FINANCE_ERROR_REASONS.DISPOSED);
  expectCompanyError(
    () => disposable.recordRideCost(completedInput('disposed', 10, { plannedDistanceM: 0 })),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );
  expectCompanyError(
    () => disposable.applyFixedCosts({ tick: 10 }),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );
  expectCompanyError(
    () => disposable.applyAdjustment({
      adjustmentId: 'x', rideId: 'y', amountMinorUnits: -1, cause: 'COST_CORRECTION', tick: 10,
    }),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );
  expectCompanyError(
    () => disposable.recordInvestment({ investmentId: 'x', amountMinorUnits: 1, tick: 10 }),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );
  expectCompanyError(
    () => disposable.setTick(10),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );
  expectCompanyError(
    () => disposable.registerCostSchedule(DEFAULT_COMPANY_COST_SCHEDULE),
    COMPANY_FINANCE_ERROR_REASONS.DISPOSED,
  );

  // Deterministic replay produces byte-identical snapshots and read models.
  assertDeterministic(() => buildRichLedger().snapshot(), 'company finance build');
  const a = buildRichLedger();
  const b = buildRichLedger();
  assert.equal(canonicalJSON(a.snapshot()), canonicalJSON(b.snapshot()));
  assertCanonicalEqual(a.readModel(), b.readModel());
  assertCanonicalEqual(a.totals(), b.totals());
  assertCanonicalEqual(a.entries(), b.entries());
  assertCanonicalEqual(a.adjustments(), b.adjustments());
  assertCanonicalEqual(a.investments(), b.investments());
  assertCanonicalEqual(
    a.monthHistory({ window: 12, endTick: a.tick() }),
    b.monthHistory({ window: 12, endTick: b.tick() }),
  );
  assert.equal(a.stats().historyScans, 0);
});

/* -------------------------------------------------------------------------- */
/* Structural separation and forbidden APIs                                   */
/* -------------------------------------------------------------------------- */

test('structural invariants: no forbidden runtime APIs, banned stores or XP/profile path', () => {
  const source = readFileSync(new URL('../src/sim/company-finance.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bDate\b/.test(source), false);
  assert.equal(/\bperformance\b/.test(source), false);
  assert.equal(/Math\.random/.test(source), false);
  assert.equal(/\bwindow\./.test(source), false);
  assert.equal(/\bdocument\./.test(source), false);
  assert.equal(/\blocalStorage\./.test(source), false);
  assert.equal(/\bfetch\s*\(/.test(source), false);
  assert.equal(/\bsetTimeout\b/.test(source), false);
  assert.equal(/\bsetInterval\b/.test(source), false);
  assert.equal(/\bTHREE\b/.test(source), false);
  assert.equal(/\bglobalThis\b/.test(source), false);
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]).sort();
  assert.deepEqual(imports, [
    './economy-clock.js',
    './economy-tariff.js',
    './ride-fsm.js',
  ]);
  for (const banned of [
    'economy-ledger',
    'reviews.js',
    'kpi.js',
    'progress.js',
    'profiles.js',
    'profile-store',
    'learning.js',
    'company-evolution',
  ]) {
    assert.equal(source.includes(banned), false, `must not import or reference ${banned}`);
  }
  assert.equal(/creditXp|grantXp|awardXp|writeProfile|levelUp|applyXp|xpDelta|xpGrant|PlayerProgress|createProgress/.test(source), false);

  // Negative profit with fixed costs has no path into XP, profile, level or
  // economy stores; ownership counters are structurally zero except company
  // investment writes.
  const ledger = createCompanyFinanceLedger();
  ledger.applyFixedCosts({ tick: 100 });
  ledger.recordRideCost(cancelNoPassengerInput('loss-ride', 200));
  const totals = ledger.totals();
  assert.equal(totals.profitMinorUnits, -410_500);
  assert.equal(totals.profitIsNegative, true);
  assert.equal(totals.uncoveredLossMinorUnits, 0);
  assert.equal(totals.investmentWrites, 0);
  assert.equal(totals.historyScans, 0);
  assert.equal(totals.xpWrites, 0);
  assert.equal(totals.economyWrites, 0);
  for (const value of Object.values(totals.sideEffects)) assert.equal(value, 0);
  assert.ok(Object.isFrozen(totals.sideEffects));

  for (const model of [
    ledger.stats(),
    ledger.snapshot(),
    ledger.readModel(),
    ledger.readMonth(200),
    ledger.entryReadModel('loss-ride'),
    ledger.monthHistory(),
  ]) {
    assert.equal(model.historyScans, 0);
    assert.equal(model.xpWrites, 0);
    assert.equal(model.economyWrites, 0);
    assert.equal(model.investmentWrites, 0);
    for (const value of Object.values(model.sideEffects ?? {})) assert.equal(value, 0);
  }
  assert.equal(ledger.stats().counters.investmentWrites, 0);
  assert.equal(ledger.snapshot().sideEffects.profileWrites, 0);
  assert.equal(ledger.snapshot().sideEffects.levelWrites, 0);
  assert.equal(ledger.snapshot().sideEffects.xpDebits, 0);
  assert.equal(ledger.snapshot().sideEffects.xpCredits, 0);
  // Balance after uncovered loss still reports profit negative and no XP keys.
  assert.equal(ledger.readMonth(200).profitMinorUnits, -410_500);
  assert.equal(ledger.readMonth(200).profitIsNegative, true);
  const snapshotKeys = Object.keys(ledger.snapshot());
  assert.equal(snapshotKeys.some((key) => /profileStore|xpLedger|playerLevel|progress/.test(key)), false);

  // Only accepted company investments increment investmentWrites.
  ledger.recordInvestment({ investmentId: 'owned-1', amountMinorUnits: 5000, tick: 300 });
  assert.equal(ledger.stats().investmentWrites, 1);
  assert.equal(ledger.stats().counters.investmentWrites, 1);
  assert.equal(ledger.stats().xpWrites, 0);
  assert.equal(ledger.stats().economyWrites, 0);
  ledger.recordInvestment({ investmentId: 'owned-1', amountMinorUnits: 5000, tick: 300 });
  ledger.recordInvestment({ investmentId: 'owned-big', amountMinorUnits: 9_999_999_999, tick: 301 });
  ledger.applyFixedCosts({ tick: 0 });
  assert.equal(ledger.stats().investmentWrites, 1);
  assert.equal(ledger.totals().profitMinorUnits, -410_500);
});
