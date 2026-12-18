/**
 * Deterministic tests for PBI 323: versioned SDA tariff programs, frozen ride
 * quotes and the idempotent terminal commercial settlement ledger. Covers
 * integer minor-unit fixed-point pricing and closed rounding, planned-route
 * distance from real lane IDs, quote freezing across detours/waiting/new tariff
 * versions, civilian rejection before quoting, COMPLETED collection once,
 * FAILED/passenger-less CANCELLED zero net revenue with explicit full refund
 * adjustments, passenger CANCELLED service fee, SCENARIO_RESET skips,
 * duplicate deliveries that change nothing, signed adjustments, bounded FIFO
 * registries, incremental totals with zero history scans, snapshot/restore,
 * reset/dispose and deterministic replay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_TARIFF_SCHEDULE,
  DEFAULT_TARIFF_SCHEDULES,
  ECONOMY_CURRENCY,
  ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR,
  ECONOMY_TARIFF_DEFAULTS,
  ECONOMY_TARIFF_ERROR_REASONS,
  ECONOMY_TARIFF_LIMITS,
  ECONOMY_TARIFF_SCHEMA_VERSION,
  ECONOMY_TARIFF_TICK_HZ,
  ECONOMY_TARIFF_UNITS,
  ECONOMY_TARIFF_VERSION,
  TARIFF_QUOTE_REASONS,
  TARIFF_QUOTE_STATUSES,
  TARIFF_ROUNDING_MODES,
  TARIFF_RULES,
  TARIFF_SCHEDULE_STATUSES,
  TARIFF_VEHICLE_KINDS,
  EconomyTariffError,
  computeTariffFare,
  createTariffProgram,
  createTariffSchedule,
  plannedRouteDistanceM,
  tariffQuoteId,
  tariffSchedulesEqual,
} from '../src/sim/economy-tariff.js';
import {
  ADJUSTMENT_CAUSES,
  ADJUSTMENT_KINDS,
  ECONOMY_LEDGER_ERROR_REASONS,
  ECONOMY_LEDGER_LIMITS,
  ECONOMY_LEDGER_SCHEMA_VERSION,
  ECONOMY_LEDGER_TICK_HZ,
  ECONOMY_LEDGER_UNITS,
  ECONOMY_LEDGER_VERSION,
  SETTLEMENT_CAUSES,
  SETTLEMENT_REASONS,
  SETTLEMENT_RESULT_STATUSES,
  TERMINAL_SETTLEMENT_STATES,
  SettlementLedgerError,
  createSettlementLedger,
  refundAdjustmentIdFor,
  settlementIdFor,
  settlementKeyFor,
} from '../src/sim/economy-ledger.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
} from '../src/sim/ride-fsm.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function expectTariffError(fn, reason, includes) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof EconomyTariffError, `expected EconomyTariffError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(ECONOMY_TARIFF_ERROR_REASONS).includes(caught.reason));
  if (includes !== undefined) assert.ok(caught.message.includes(includes), caught.message);
  return caught;
}

function expectLedgerError(fn, reason, includes) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SettlementLedgerError, `expected SettlementLedgerError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(ECONOMY_LEDGER_ERROR_REASONS).includes(caught.reason));
  if (includes !== undefined) assert.ok(caught.message.includes(includes), caught.message);
  return caught;
}

function makeSchedule(overrides = {}) {
  return {
    pricingVersion: 'custom-v1',
    currency: 'SDA',
    roundingMode: 'HALF_UP',
    baseFareMinorUnits: 10_000,
    distanceRateMinorUnitsPerKm: 60_000,
    timeRateMinorUnitsPerMinute: 30_000,
    serviceFeeMinorUnits: 16_500,
    ...overrides,
  };
}

function quoteRide(program, rideId, tick, overrides = {}) {
  return program.quote({
    rideId,
    requestId: `request:${rideId}`,
    taxiId: `taxi:${rideId}`,
    vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
    tick,
    ...overrides,
  });
}

function completedInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    state: TERMINAL_SETTLEMENT_STATES.COMPLETED,
    reason: null,
    tick,
    passengerAboard: true,
    ...overrides,
  };
}

function failedInput(rideId, tick, reason = RIDE_FAILURE_REASONS.TAXI_BLOCKED, overrides = {}) {
  return {
    rideId,
    state: TERMINAL_SETTLEMENT_STATES.FAILED,
    reason,
    tick,
    passengerAboard: true,
    ...overrides,
  };
}

function cancelledInput(rideId, tick, passengerAboard, overrides = {}) {
  return {
    rideId,
    state: TERMINAL_SETTLEMENT_STATES.CANCELLED,
    reason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED,
    tick,
    passengerAboard,
    ...overrides,
  };
}

function businessState(ledger) {
  const snap = ledger.snapshot();
  return canonicalJSON({
    totals: ledger.totals(),
    settlements: snap.settlements,
    adjustments: snap.adjustments,
    idempotencyKeys: snap.idempotencyKeys,
    netRevenue: snap.netRevenue,
  });
}

/* -------------------------------------------------------------------------- */
/* Tariff constants, schedules and pricing                                    */
/* -------------------------------------------------------------------------- */

test('tariff module exposes fixed SDA minor-unit constants and versioned default schedule', () => {
  assert.equal(ECONOMY_TARIFF_VERSION, '323-economy-tariff-v1');
  assert.equal(ECONOMY_TARIFF_SCHEMA_VERSION, 1);
  assert.equal(ECONOMY_TARIFF_UNITS, 'SI');
  assert.equal(ECONOMY_TARIFF_TICK_HZ, 120);
  assert.equal(ECONOMY_CURRENCY, 'SDA');
  assert.equal(ECONOMY_CURRENCY_MINOR_UNITS_PER_MAJOR, 100);
  assert.equal(TARIFF_RULES.tickRateHz, 120);
  assert.equal(TARIFF_RULES.currency, 'SDA');
  assert.equal(TARIFF_RULES.distanceScaleMillimetresPerMetre, 1000);
  assert.equal(TARIFF_RULES.durationScaleMillisecondsPerSecond, 1000);
  assert.ok(TARIFF_RULES.formula.includes('baseFare'));
  assert.equal(ECONOMY_TARIFF_DEFAULTS.maxSchedules, 64);
  assert.equal(ECONOMY_TARIFF_DEFAULTS.maxQuotes, 4096);
  assert.equal(ECONOMY_TARIFF_LIMITS.maxQuotes, 4096);
  assert.equal(ECONOMY_TARIFF_LIMITS.hardMaxQuotes, 8192);
  assert.equal(ECONOMY_TARIFF_LIMITS.maxRouteLanes, 256);

  assert.ok(Object.isFrozen(DEFAULT_TARIFF_SCHEDULE));
  assert.ok(Object.isFrozen(DEFAULT_TARIFF_SCHEDULES));
  assert.equal(DEFAULT_TARIFF_SCHEDULES.length, 1);
  assert.equal(DEFAULT_TARIFF_SCHEDULE.pricingVersion, 'tariffs-sda-v1');
  assert.equal(DEFAULT_TARIFF_SCHEDULE.currency, 'SDA');
  assert.equal(DEFAULT_TARIFF_SCHEDULE.roundingMode, TARIFF_ROUNDING_MODES.HALF_UP);
  assert.equal(DEFAULT_TARIFF_SCHEDULE.baseFareMinorUnits, 12_000);
  assert.equal(DEFAULT_TARIFF_SCHEDULE.distanceRateMinorUnitsPerKm, 8_500);
  assert.equal(DEFAULT_TARIFF_SCHEDULE.timeRateMinorUnitsPerMinute, 5_500);
  assert.equal(DEFAULT_TARIFF_SCHEDULE.serviceFeeMinorUnits, 16_500);
  assert.ok(Number.isSafeInteger(DEFAULT_TARIFF_SCHEDULE.baseFareMinorUnits));
  assert.equal(tariffSchedulesEqual(createTariffSchedule(DEFAULT_TARIFF_SCHEDULE), DEFAULT_TARIFF_SCHEDULE), true);
  assert.equal(tariffSchedulesEqual(DEFAULT_TARIFF_SCHEDULE, makeSchedule({ pricingVersion: 'tariffs-sda-v1' })), false);
  assert.equal(tariffSchedulesEqual(null, DEFAULT_TARIFF_SCHEDULE), false);
  assert.equal(tariffQuoteId('ride-1'), 'ride-quote:ride-1');
});

test('schedule validation enforces closed fields, SDA currency, rounding modes and non-negative integer rates', () => {
  const normalized = createTariffSchedule({
    pricingVersion: 'compact-floor',
    baseFareMinorUnits: 0,
    distanceRateMinorUnitsPerKm: 1,
    timeRateMinorUnitsPerMinute: 0,
    serviceFeeMinorUnits: 0,
    roundingMode: 'FLOOR',
  });
  assert.deepEqual(canonicalClone(normalized), canonicalClone(makeSchedule({
    pricingVersion: 'compact-floor',
    roundingMode: 'FLOOR',
    baseFareMinorUnits: 0,
    distanceRateMinorUnitsPerKm: 1,
    timeRateMinorUnitsPerMinute: 0,
    serviceFeeMinorUnits: 0,
  })));
  assert.ok(Object.isFrozen(normalized));

  expectTariffError(() => createTariffSchedule(null), ECONOMY_TARIFF_ERROR_REASONS.INVALID_SCHEDULE);
  expectTariffError(() => createTariffSchedule([]), ECONOMY_TARIFF_ERROR_REASONS.INVALID_SCHEDULE);
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ unexpected: true })),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectTariffError(
    () => createTariffSchedule({ ...makeSchedule(), baseFareMinorUnits: undefined }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_SCHEDULE,
  );
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ pricingVersion: '' })),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_PRICING_VERSION,
  );
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ pricingVersion: 'x'.repeat(129) })),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_PRICING_VERSION,
  );
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ pricingVersion: 'bad\u0001id' })),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_PRICING_VERSION,
  );
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ currency: 'EUR' })),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_CURRENCY,
  );
  expectTariffError(
    () => createTariffSchedule(makeSchedule({ roundingMode: 'BANKERS' })),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_ROUNDING_MODE,
  );
  for (const field of [
    'baseFareMinorUnits',
    'distanceRateMinorUnitsPerKm',
    'timeRateMinorUnitsPerMinute',
    'serviceFeeMinorUnits',
  ]) {
    expectTariffError(
      () => createTariffSchedule(makeSchedule({ [field]: -1 })),
      ECONOMY_TARIFF_ERROR_REASONS.INVALID_RATE,
      field,
    );
    expectTariffError(
      () => createTariffSchedule(makeSchedule({ [field]: 1.5 })),
      ECONOMY_TARIFF_ERROR_REASONS.INVALID_RATE,
      field,
    );
    expectTariffError(
      () => createTariffSchedule(makeSchedule({ [field]: Number.MAX_SAFE_INTEGER })),
      ECONOMY_TARIFF_ERROR_REASONS.INVALID_RATE,
      field,
    );
  }
});

test('pricing formula uses exact fixed-point math and per-term closed rounding', () => {
  const schedule = makeSchedule();
  const fare = computeTariffFare(schedule, {
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
  });
  assert.ok(Object.isFrozen(fare));
  assert.equal(fare.pricingVersion, 'custom-v1');
  assert.equal(fare.currency, 'SDA');
  assert.equal(fare.currencyMinorUnitsPerMajor, 100);
  assert.equal(fare.roundingMode, 'HALF_UP');
  assert.equal(fare.plannedDistanceM, 2500);
  assert.equal(fare.plannedDistanceMm, 2_500_000);
  assert.equal(fare.referenceDurationSeconds, 120);
  assert.equal(fare.referenceDurationMs, 120_000);
  assert.equal(fare.baseFareMinorUnits, 10_000);
  assert.equal(fare.distanceChargeMinorUnits, 150_000);
  assert.equal(fare.timeChargeMinorUnits, 60_000);
  assert.equal(fare.fareMinorUnits, 220_000);
  assert.equal(fare.serviceFeeMinorUnits, 16_500);
  assert.equal(fare.fareMinorUnits, fare.baseFareMinorUnits + fare.distanceChargeMinorUnits + fare.timeChargeMinorUnits);

  const tieSchedule = (roundingMode) => makeSchedule({
    pricingVersion: `tie-${roundingMode.toLowerCase()}`,
    roundingMode,
    baseFareMinorUnits: 0,
    distanceRateMinorUnitsPerKm: 1,
    timeRateMinorUnitsPerMinute: 1,
    serviceFeeMinorUnits: 0,
  });
  const distanceFare = (roundingMode, plannedDistanceM) => computeTariffFare(
    tieSchedule(roundingMode),
    { plannedDistanceM, referenceDurationSeconds: 0 },
  ).distanceChargeMinorUnits;
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_UP, 500), 1);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_EVEN, 500), 0);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.CEIL, 500), 1);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.FLOOR, 500), 0);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_UP, 1500), 2);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_EVEN, 1500), 2);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_UP, 2500), 3);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.HALF_EVEN, 2500), 2);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.CEIL, 2500), 3);
  assert.equal(distanceFare(TARIFF_ROUNDING_MODES.FLOOR, 2500), 2);
  const timeCharge = (roundingMode, referenceDurationSeconds) => computeTariffFare(
    tieSchedule(roundingMode),
    { plannedDistanceM: 0, referenceDurationSeconds },
  ).timeChargeMinorUnits;
  assert.equal(timeCharge(TARIFF_ROUNDING_MODES.HALF_UP, 30), 1);
  assert.equal(timeCharge(TARIFF_ROUNDING_MODES.HALF_EVEN, 30), 0);
  assert.equal(timeCharge(TARIFF_ROUNDING_MODES.HALF_EVEN, 90), 2);
  assert.equal(timeCharge(TARIFF_ROUNDING_MODES.FLOOR, 90), 1);
  // Per-term rounding: 0.5 minor distance + 0.5 minor time rounds to 1 + 1.
  const combined = computeTariffFare(tieSchedule('HALF_UP'), {
    plannedDistanceM: 500,
    referenceDurationSeconds: 30,
  });
  assert.equal(combined.distanceChargeMinorUnits, 1);
  assert.equal(combined.timeChargeMinorUnits, 1);
  assert.equal(combined.fareMinorUnits, 2);
  assert.equal(computeTariffFare(schedule, { plannedDistanceM: 0, referenceDurationSeconds: 0 }).fareMinorUnits, 10_000);

  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: -1, referenceDurationSeconds: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: NaN, referenceDurationSeconds: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: Infinity, referenceDurationSeconds: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: 2_000_000, referenceDurationSeconds: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DISTANCE,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: 1, referenceDurationSeconds: -1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DURATION,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: 1, referenceDurationSeconds: Infinity }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_DURATION,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.MISSING_FIELD,
  );
  expectTariffError(
    () => computeTariffFare(schedule, { plannedDistanceM: 1, referenceDurationSeconds: 1, extra: 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectTariffError(
    () => computeTariffFare(makeSchedule({
      baseFareMinorUnits: ECONOMY_TARIFF_LIMITS.maxMinorUnits,
      distanceRateMinorUnitsPerKm: ECONOMY_TARIFF_LIMITS.maxMinorUnits,
    }), { plannedDistanceM: 1000, referenceDurationSeconds: 0 }),
    ECONOMY_TARIFF_ERROR_REASONS.FARE_OVERFLOW,
  );
});

test('tariff program versioning registers, activates and preserves immutable schedules', () => {
  const program = createTariffProgram({ maxSchedules: 2 });
  assert.equal(program.activePricingVersion(), 'tariffs-sda-v1');
  assert.equal(program.schedules().length, 1);
  assert.equal(program.schedule().pricingVersion, 'tariffs-sda-v1');
  assert.ok(Object.isFrozen(program.schedules()));

  const existing = program.registerSchedule(DEFAULT_TARIFF_SCHEDULE);
  assert.equal(existing.status, TARIFF_SCHEDULE_STATUSES.EXISTING);
  assert.equal(existing.duplicate, true);
  assert.equal(existing.schedule, program.schedule());
  expectTariffError(
    () => program.registerSchedule(makeSchedule({ pricingVersion: 'tariffs-sda-v1' })),
    ECONOMY_TARIFF_ERROR_REASONS.SCHEDULE_VERSION_CONFLICT,
  );

  const v2 = makeSchedule({
    pricingVersion: 'tariffs-sda-v2',
    baseFareMinorUnits: 20_000,
    distanceRateMinorUnitsPerKm: 12_000,
    timeRateMinorUnitsPerMinute: 9_000,
    serviceFeeMinorUnits: 22_000,
  });
  const registered = program.registerSchedule(v2);
  assert.equal(registered.status, TARIFF_SCHEDULE_STATUSES.REGISTERED);
  assert.equal(registered.duplicate, false);
  assert.equal(program.schedules().length, 2);
  assert.equal(program.activePricingVersion(), 'tariffs-sda-v1');
  assert.equal(program.schedule().pricingVersion, 'tariffs-sda-v1');
  assert.equal(program.schedule('tariffs-sda-v2').baseFareMinorUnits, 20_000);

  const activated = program.setActivePricingVersion('tariffs-sda-v2');
  assert.equal(activated.activePricingVersion, 'tariffs-sda-v2');
  assert.equal(activated.schedule.pricingVersion, 'tariffs-sda-v2');
  assert.equal(program.activePricingVersion(), 'tariffs-sda-v2');
  assert.equal(program.schedule().pricingVersion, 'tariffs-sda-v2');

  expectTariffError(
    () => program.registerSchedule(makeSchedule({ pricingVersion: 'tariffs-sda-v3' })),
    ECONOMY_TARIFF_ERROR_REASONS.SCHEDULE_LIMIT,
  );
  expectTariffError(
    () => program.setActivePricingVersion('missing-version'),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
  expectTariffError(
    () => program.schedule('missing-version'),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
  expectTariffError(
    () => createTariffProgram({ maxSchedules: 0 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_LIMIT,
  );
  expectTariffError(
    () => createTariffProgram({ maxQuotes: ECONOMY_TARIFF_LIMITS.hardMaxQuotes + 1 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_LIMIT,
  );
  expectTariffError(
    () => createTariffProgram({ unknown: true }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_OPTIONS,
  );
  expectTariffError(
    () => createTariffProgram({ schedules: [] }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_OPTIONS,
  );
  expectTariffError(
    () => createTariffProgram({ schedules: [DEFAULT_TARIFF_SCHEDULE, makeSchedule({ pricingVersion: 'tariffs-sda-v1' })] }),
    ECONOMY_TARIFF_ERROR_REASONS.SCHEDULE_VERSION_CONFLICT,
  );
  expectTariffError(
    () => createTariffProgram({ activePricingVersion: 'missing' }),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
});

/* -------------------------------------------------------------------------- */
/* Frozen quotes and civilians                                                 */
/* -------------------------------------------------------------------------- */

test('quote freezes fare at accept and survives detours, waiting and new tariff versions', () => {
  const program = createTariffProgram();
  const first = quoteRide(program, 'ride-1', 120);
  assert.equal(first.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(first.reason, null);
  assert.equal(first.duplicate, false);
  assert.ok(Object.isFrozen(first));
  const quote = first.quote;
  assert.ok(Object.isFrozen(quote));
  const expected = computeTariffFare(DEFAULT_TARIFF_SCHEDULE, {
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
  });
  assert.equal(quote.quoteId, 'ride-quote:ride-1');
  assert.equal(quote.rideId, 'ride-1');
  assert.equal(quote.requestId, 'request:ride-1');
  assert.equal(quote.taxiId, 'taxi:ride-1');
  assert.equal(quote.vehicleKind, 'TAXI');
  assert.equal(quote.currency, 'SDA');
  assert.equal(quote.pricingVersion, 'tariffs-sda-v1');
  assert.equal(quote.plannedDistanceM, 2500);
  assert.equal(quote.referenceDurationSeconds, 120);
  assert.equal(quote.baseFareMinorUnits, expected.baseFareMinorUnits);
  assert.equal(quote.distanceChargeMinorUnits, expected.distanceChargeMinorUnits);
  assert.equal(quote.timeChargeMinorUnits, expected.timeChargeMinorUnits);
  assert.equal(quote.fareMinorUnits, expected.fareMinorUnits);
  assert.equal(quote.serviceFeeMinorUnits, DEFAULT_TARIFF_SCHEDULE.serviceFeeMinorUnits);
  assert.equal(quote.tick, 120);
  assert.equal(quote.quotedAtTick, 120);
  assert.equal(program.hasQuote('ride-1'), true);
  assert.equal(program.quoteFor('ride-1'), quote);
  assert.equal(program.quotes().length, 1);
  assert.equal(program.tick(), 120);
  assert.equal(program.stats().counters.quotesCreated, 1);

  const v2 = makeSchedule({
    pricingVersion: 'tariffs-sda-v2',
    baseFareMinorUnits: 20_000,
    distanceRateMinorUnitsPerKm: 12_000,
    timeRateMinorUnitsPerMinute: 9_000,
    serviceFeeMinorUnits: 22_000,
  });
  program.registerSchedule(v2);
  program.setActivePricingVersion('tariffs-sda-v2');
  const requote = quoteRide(program, 'ride-1', 300, {
    plannedDistanceM: 9000,
    referenceDurationSeconds: 900,
    pricingVersion: 'tariffs-sda-v2',
  });
  assert.equal(requote.status, TARIFF_QUOTE_STATUSES.DUPLICATE);
  assert.equal(requote.reason, TARIFF_QUOTE_REASONS.RIDE_ALREADY_QUOTED);
  assert.equal(requote.duplicate, true);
  assert.equal(requote.quote, quote);
  assertCanonicalEqual(program.quoteFor('ride-1'), quote);
  assert.equal(program.quotes().length, 1);
  assert.equal(program.stats().counters.duplicateQuotes, 1);
  assert.equal(program.tick(), 120, 'duplicate quote must not advance tick');

  const second = quoteRide(program, 'ride-2', 300);
  assert.equal(second.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(second.quote.pricingVersion, 'tariffs-sda-v2');
  assert.equal(second.quote.serviceFeeMinorUnits, 22_000);
  assert.ok(second.quote.fareMinorUnits > quote.fareMinorUnits);
  assertCanonicalEqual(program.quoteFor('ride-1'), quote);

  const third = quoteRide(program, 'ride-3', 400, { pricingVersion: 'tariffs-sda-v1' });
  assert.equal(third.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(third.quote.pricingVersion, 'tariffs-sda-v1');
  assert.equal(third.quote.fareMinorUnits, quote.fareMinorUnits);

  const replayOlderTick = quoteRide(program, 'ride-1', 10, { plannedDistanceM: 1 });
  assert.equal(replayOlderTick.status, TARIFF_QUOTE_STATUSES.DUPLICATE);
  assert.equal(replayOlderTick.quote, quote);
  const replayUnknownVersion = quoteRide(program, 'ride-1', 500, {
    pricingVersion: 'unregistered-v99',
    plannedDistanceM: 999999,
  });
  assert.equal(replayUnknownVersion.status, TARIFF_QUOTE_STATUSES.DUPLICATE);
  assert.equal(replayUnknownVersion.quote, quote);
  expectTariffError(
    () => quoteRide(program, 'ride-4', 10),
    ECONOMY_TARIFF_ERROR_REASONS.STALE_TICK,
  );

  expectTariffError(
    () => quoteRide(program, 'ride-5', 500, { unexpected: true }),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectTariffError(
    () => quoteRide(program, 'ride-5', -1),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_TICK,
  );
  expectTariffError(
    () => quoteRide(program, 'ride-5', 500, { pricingVersion: 'unknown' }),
    ECONOMY_TARIFF_ERROR_REASONS.UNKNOWN_SCHEDULE,
  );
  expectTariffError(
    () => program.quote({ rideId: 'ride-6', vehicleKind: 'TAXI', tick: 500 }),
    ECONOMY_TARIFF_ERROR_REASONS.MISSING_FIELD,
  );
});

test('civilians are rejected before any quote is created', () => {
  const program = createTariffProgram();
  const rejected = program.quote({
    rideId: 'ride-civilian',
    vehicleKind: 'CIVILIAN',
    tick: 120,
    plannedDistanceM: 2000,
    referenceDurationSeconds: 100,
    driverKind: 'CIVILIAN',
  });
  assert.equal(rejected.status, TARIFF_QUOTE_STATUSES.REJECTED);
  assert.equal(rejected.reason, TARIFF_QUOTE_REASONS.CIVILIAN_REJECTED);
  assert.equal(rejected.duplicate, false);
  assert.equal(rejected.quote, null);
  assert.equal(rejected.rideId, 'ride-civilian');
  assert.ok(Object.isFrozen(rejected));
  assert.equal(program.hasQuote('ride-civilian'), false);
  assert.equal(program.quoteFor('ride-civilian'), null);
  assert.equal(program.quotes().length, 0);
  assert.equal(program.stats().counters.civiliansRejected, 1);
  assert.equal(program.stats().counters.quotesCreated, 0);
  assert.equal(program.tick(), 0);

  const aliasRejected = program.quote({
    rideId: 'ride-civilian-alias',
    driverKind: 'CIVILIAN',
    tick: 130,
  });
  assert.equal(aliasRejected.status, TARIFF_QUOTE_STATUSES.REJECTED);
  assert.equal(aliasRejected.reason, TARIFF_QUOTE_REASONS.CIVILIAN_REJECTED);
  assert.equal(program.stats().counters.civiliansRejected, 2);

  expectTariffError(
    () => program.quote({
      rideId: 'ride-conflict',
      vehicleKind: 'CIVILIAN',
      driverKind: 'TAXI',
      tick: 140,
    }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );
  expectTariffError(
    () => program.quote({ rideId: 'ride-missing-kind', tick: 140 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );
  expectTariffError(
    () => program.quote({ rideId: 'ride-bad-kind', vehicleKind: 'BUS', tick: 140 }),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );

  const taxi = quoteRide(program, 'ride-taxi', 150);
  assert.equal(taxi.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(program.quotes().length, 1);
  assert.equal(program.stats().counters.quotesCreated, 1);
  assert.equal(program.tick(), 150);
});

test('plannedRouteDistanceM sums real route lanes and rejects unusable routes', () => {
  const map = {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'tariff-fixture',
    units: 'SI',
    lanes: [
      {
        id: 'L0',
        access: ['CIVIL', 'TAXI'],
        category: 'urban',
        speedLimitMps: 10,
        points: [[0, 0, 0], [12, 0, 0]],
        leftNeighborId: null,
        rightNeighborId: null,
      },
      {
        id: 'L1',
        access: ['CIVIL', 'TAXI'],
        category: 'urban',
        speedLimitMps: 10,
        points: [[12, 0, 0], [32, 0, 0]],
        leftNeighborId: null,
        rightNeighborId: null,
      },
      {
        id: 'CIV',
        access: ['CIVIL'],
        category: 'urban',
        speedLimitMps: 10,
        points: [[0, 0, 20], [10, 0, 20]],
        leftNeighborId: null,
        rightNeighborId: null,
      },
    ],
    intersections: [],
    connections: [],
    serviceZones: [],
  };
  const graph = createLaneGraph(map);
  const distance = plannedRouteDistanceM({ path: ['L0', 'L1'], costSeconds: 4.2 }, graph);
  const expectedDistance = graph.lane('L0').lengthM + graph.lane('L1').lengthM;
  assert.ok(Math.abs(distance - expectedDistance) < 1e-9);
  assert.ok(distance > 30 && distance < 34);

  expectTariffError(
    () => plannedRouteDistanceM({ path: ['L0', 'MISSING'] }, graph),
    ECONOMY_TARIFF_ERROR_REASONS.ROUTE_LANE_MISSING,
  );
  expectTariffError(
    () => plannedRouteDistanceM({ path: ['L0', 'CIV'] }, graph),
    ECONOMY_TARIFF_ERROR_REASONS.ROUTE_LANE_NOT_TAXI,
  );
  expectTariffError(
    () => plannedRouteDistanceM({ path: [] }, graph),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_ROUTE,
  );
  expectTariffError(
    () => plannedRouteDistanceM({ path: Array.from({ length: 257 }, () => 'L0') }, graph),
    ECONOMY_TARIFF_ERROR_REASONS.ROUTE_TOO_LONG,
  );
  expectTariffError(
    () => plannedRouteDistanceM({ path: ['L0'] }, null),
    ECONOMY_TARIFF_ERROR_REASONS.INVALID_ROUTE,
  );
  const brokenGraph = {
    lane(id) {
      return { id, access: ['TAXI'], lengthM: 0 };
    },
  };
  expectTariffError(
    () => plannedRouteDistanceM({ path: ['X'] }, brokenGraph),
    ECONOMY_TARIFF_ERROR_REASONS.ROUTE_GEOMETRY_INVALID,
  );

  const program = createTariffProgram();
  const route = { path: ['L0', 'L1'], costSeconds: 4.2 };
  const quoted = quoteRide(program, 'ride-route', 120, {
    plannedDistanceM: distance,
    referenceDurationSeconds: route.costSeconds,
  });
  const direct = computeTariffFare(DEFAULT_TARIFF_SCHEDULE, {
    plannedDistanceM: distance,
    referenceDurationSeconds: route.costSeconds,
  });
  assert.equal(quoted.quote.fareMinorUnits, direct.fareMinorUnits);
  assert.equal(quoted.quote.plannedDistanceM, distance);
  assert.equal(quoted.quote.referenceDurationSeconds, 4.2);
});

test('tariff quotes are bounded FIFO and snapshot/restore/reset are verified', () => {
  const program = createTariffProgram({ maxQuotes: 2 });
  program.registerSchedule(makeSchedule({ pricingVersion: 'tariffs-sda-v2' }));
  program.setActivePricingVersion('tariffs-sda-v2');
  program.quote({
    rideId: 'ride-civ',
    vehicleKind: 'CIVILIAN',
    tick: 10,
  });
  const q1 = quoteRide(program, 'q1', 100, { pricingVersion: 'tariffs-sda-v1' });
  const q2 = quoteRide(program, 'q2', 110);
  assert.equal(q1.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(q2.status, TARIFF_QUOTE_STATUSES.QUOTED);
  const duplicate = quoteRide(program, 'q1', 120, { pricingVersion: 'tariffs-sda-v1' });
  assert.equal(duplicate.status, TARIFF_QUOTE_STATUSES.DUPLICATE);
  const snap = program.snapshot();
  assert.ok(Object.isFrozen(snap));
  assert.ok(Object.isFrozen(snap.schedules));
  assert.ok(Object.isFrozen(snap.quotes));
  assert.equal(snap.activePricingVersion, 'tariffs-sda-v2');
  assert.equal(snap.schedules.length, 2);
  assert.equal(snap.quotes.length, 2);
  assert.equal(snap.lastTick, 110);
  assert.equal(snap.counters.duplicateQuotes, 1);
  assert.equal(snap.counters.civiliansRejected, 1);
  const q3 = quoteRide(program, 'q3', 130);
  assert.equal(q3.status, TARIFF_QUOTE_STATUSES.QUOTED);
  assert.equal(program.quotes().length, 2);
  assert.equal(program.quotes()[0].rideId, 'q2');
  assert.equal(program.quotes()[1].rideId, 'q3');
  assert.equal(program.quoteFor('q1'), null);
  assert.equal(program.stats().counters.quotesEvicted, 1);

  const restoredProgram = createTariffProgram();
  const restored = restoredProgram.restore(snap);
  assert.equal(restored.restored, true);
  assert.equal(restored.tick, 110);
  assert.equal(restored.activePricingVersion, 'tariffs-sda-v2');
  assert.equal(restored.schedules, 2);
  assert.equal(restored.quotes, 2);
  assertCanonicalEqual(restoredProgram.snapshot(), snap);
  assertCanonicalEqual(restoredProgram.quoteFor('q1'), q1.quote);
  assertCanonicalEqual(restoredProgram.quoteFor('q2'), q2.quote);
  expectTariffError(
    () => restoredProgram.restore(snap),
    ECONOMY_TARIFF_ERROR_REASONS.RESTORE_NOT_EMPTY,
  );

  const badVersion = canonicalClone(snap);
  badVersion.version = 'other-version';
  expectTariffError(
    () => createTariffProgram().restore(badVersion),
    ECONOMY_TARIFF_ERROR_REASONS.SNAPSHOT_VERSION,
  );
  const badQuote = canonicalClone(snap);
  badQuote.quotes[0].fareMinorUnits += 1;
  expectTariffError(
    () => createTariffProgram().restore(badQuote),
    ECONOMY_TARIFF_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const badActive = canonicalClone(snap);
  badActive.activePricingVersion = 'missing';
  expectTariffError(
    () => createTariffProgram().restore(badActive),
    ECONOMY_TARIFF_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const badField = canonicalClone(snap);
  badField.unexpected = true;
  expectTariffError(
    () => createTariffProgram().restore(badField),
    ECONOMY_TARIFF_ERROR_REASONS.SNAPSHOT_INVALID,
  );

  const resetProgram = createTariffProgram();
  quoteRide(resetProgram, 'r1', 100);
  const resetResult = resetProgram.reset({ tick: 50 });
  assert.equal(resetResult.fullReset, true);
  assert.equal(resetResult.tick, 50);
  assert.equal(resetResult.clearedQuotes, 1);
  assert.equal(resetProgram.quotes().length, 0);
  assert.equal(resetProgram.activePricingVersion(), 'tariffs-sda-v1');
  assert.equal(resetProgram.schedules().length, 1);
  assert.equal(resetProgram.tick(), 50);
  expectTariffError(
    () => quoteRide(resetProgram, 'r2', 40),
    ECONOMY_TARIFF_ERROR_REASONS.STALE_TICK,
  );
  quoteRide(resetProgram, 'r2', 60);
  resetProgram.reset({ tick: 0, preserveStats: true });
  assert.equal(resetProgram.stats().counters.quotesCreated, 1);
  resetProgram.reset({ tick: 0 });
  assert.equal(resetProgram.stats().counters.quotesCreated, 0);

  assert.equal(resetProgram.dispose().disposed, true);
  assert.equal(resetProgram.dispose().disposed, true);
  assert.equal(resetProgram.disposed, true);
  expectTariffError(() => resetProgram.quotes(), ECONOMY_TARIFF_ERROR_REASONS.DISPOSED);
  assert.equal(resetProgram.stats().disposed, true);
});

/* -------------------------------------------------------------------------- */
/* Settlement ledger                                                          */
/* -------------------------------------------------------------------------- */

test('COMPLETED settlement collects the frozen fare once and duplicates change nothing', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const quoted = quoteRide(program, 'ride-1', 120);
  const fare = quoted.quote.fareMinorUnits;

  assert.equal(ECONOMY_LEDGER_VERSION, '323-economy-ledger-v1');
  assert.equal(ECONOMY_LEDGER_SCHEMA_VERSION, 1);
  assert.equal(ECONOMY_LEDGER_UNITS, 'SI');
  assert.equal(ECONOMY_LEDGER_TICK_HZ, 120);
  assert.equal(settlementIdFor('ride-1'), 'ride-settlement:ride-1');
  assert.equal(settlementKeyFor('ride-1'), 'ride-settled:ride-1');
  assert.equal(refundAdjustmentIdFor('ride-1'), 'ride-refund:ride-1');

  const settled = ledger.settle(completedInput('ride-1', 500, {
    requestId: 'request:ride-1',
    taxiId: 'taxi:ride-1',
  }));
  assert.equal(settled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(settled.reason, null);
  assert.equal(settled.duplicate, false);
  assert.equal(settled.conflict, false);
  assert.ok(Object.isFrozen(settled));
  const entry = settled.settlement;
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.acceptedTariff));
  assert.equal(entry.settlementId, 'ride-settlement:ride-1');
  assert.equal(entry.idempotencyKey, 'ride-settled:ride-1');
  assert.equal(entry.quoteId, 'ride-quote:ride-1');
  assert.equal(entry.rideId, 'ride-1');
  assert.equal(entry.requestId, 'request:ride-1');
  assert.equal(entry.taxiId, 'taxi:ride-1');
  assert.equal(entry.terminalState, 'COMPLETED');
  assert.equal(entry.terminalReason, null);
  assert.equal(entry.cause, SETTLEMENT_CAUSES.COMPLETED);
  assert.equal(entry.passengerAboard, true);
  assert.equal(entry.tick, 500);
  assert.equal(entry.currency, 'SDA');
  assert.equal(entry.currencyMinorUnitsPerMajor, 100);
  assert.equal(entry.pricingVersion, 'tariffs-sda-v1');
  assert.equal(entry.acceptedTariff.pricingVersion, 'tariffs-sda-v1');
  assert.equal(entry.acceptedTariff.plannedDistanceM, 2500);
  assert.equal(entry.acceptedTariff.referenceDurationSeconds, 120);
  assert.equal(entry.fareMinorUnits, fare);
  assert.equal(entry.serviceFeeMinorUnits, quoted.quote.serviceFeeMinorUnits);
  assert.equal(entry.amountReceivedMinorUnits, fare);
  assert.equal(entry.refundMinorUnits, 0);
  assert.equal(entry.revenueMinorUnits, fare);
  assert.equal(settled.adjustments.length, 0);
  assert.equal(settled.netRevenueMinorUnits, fare);
  assert.equal(ledger.getSettlement('ride-1'), entry);
  assert.equal(ledger.settlement('ride-1'), entry);
  assert.equal(ledger.settlements().length, 1);
  assert.equal(ledger.adjustments().length, 0);
  assert.equal(ledger.tick(), 500);

  const totals = ledger.totals();
  assert.ok(Object.isFrozen(totals));
  assert.equal(totals.version, ECONOMY_LEDGER_VERSION);
  assert.equal(totals.historyScans, 0);
  assert.equal(totals.currency, 'SDA');
  assert.equal(totals.currencyMinorUnitsPerMajor, 100);
  assert.equal(totals.terminalRides, 1);
  assert.equal(totals.settledRides, 1);
  assert.equal(totals.completedRides, 1);
  assert.equal(totals.failedRides, 0);
  assert.equal(totals.cancelledRides, 0);
  assert.equal(totals.grossRevenueMinorUnits, fare);
  assert.equal(totals.refundMinorUnits, 0);
  assert.equal(totals.adjustmentMinorUnits, 0);
  assert.equal(totals.revenueMinorUnits, fare);
  assert.equal(ledger.stats().historyScans, 0);

  const beforeDuplicate = businessState(ledger);
  const duplicate = ledger.settle(completedInput('ride-1', 600));
  assert.equal(duplicate.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, SETTLEMENT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.conflict, false);
  assert.equal(duplicate.settlement, entry);
  assert.equal(duplicate.settlementId, entry.settlementId);
  assert.equal(duplicate.netRevenueMinorUnits, fare);
  assert.equal(ledger.settlements().length, 1);
  assert.equal(ledger.adjustments().length, 0);
  assert.equal(ledger.tick(), 500);
  assert.equal(ledger.stats().counters.duplicates, 1);
  assert.equal(businessState(ledger), beforeDuplicate);

  const conflictingDuplicate = ledger.settle(failedInput('ride-1', 700, RIDE_FAILURE_REASONS.TAXI_BLOCKED, {
    passengerAboard: false,
  }));
  assert.equal(conflictingDuplicate.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(conflictingDuplicate.duplicate, true);
  assert.equal(conflictingDuplicate.conflict, true);
  assert.equal(conflictingDuplicate.settlement, entry);
  assert.equal(businessState(ledger), beforeDuplicate);

  const olderDuplicate = ledger.settle(completedInput('ride-1', 10));
  assert.equal(olderDuplicate.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(olderDuplicate.settlement, entry);
  assert.equal(businessState(ledger), beforeDuplicate);
});

test('FAILED and passenger-less CANCELLED produce zero revenue with explicit full refund adjustments', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const failedQuote = quoteRide(program, 'ride-fail', 100, {
    plannedDistanceM: 2000,
    referenceDurationSeconds: 100,
  });
  const cancelledQuote = quoteRide(program, 'ride-cancel', 110, {
    plannedDistanceM: 3000,
    referenceDurationSeconds: 180,
  });
  const fareFail = failedQuote.quote.fareMinorUnits;
  const fareCancel = cancelledQuote.quote.fareMinorUnits;

  const failed = ledger.settle(failedInput('ride-fail', 500, RIDE_FAILURE_REASONS.TAXI_BLOCKED));
  assert.equal(failed.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(failed.settlement.terminalState, 'FAILED');
  assert.equal(failed.settlement.terminalReason, 'TAXI_BLOCKED');
  assert.equal(failed.settlement.cause, SETTLEMENT_CAUSES.FAILED);
  assert.equal(failed.settlement.passengerAboard, true);
  assert.equal(failed.settlement.fareMinorUnits, fareFail);
  assert.equal(failed.settlement.amountReceivedMinorUnits, fareFail);
  assert.equal(failed.settlement.refundMinorUnits, fareFail);
  assert.equal(failed.settlement.revenueMinorUnits, 0);
  assert.equal(failed.netRevenueMinorUnits, 0);
  assert.equal(failed.adjustments.length, 1);
  const refund = failed.adjustments[0];
  assert.ok(Object.isFrozen(refund));
  assert.equal(refund.kind, 'ADJUSTMENT');
  assert.equal(refund.adjustmentKind, ADJUSTMENT_KINDS.REFUND);
  assert.equal(refund.adjustmentId, 'ride-refund:ride-fail');
  assert.equal(refund.settlementId, 'ride-settlement:ride-fail');
  assert.equal(refund.rideId, 'ride-fail');
  assert.equal(refund.amountMinorUnits, -fareFail);
  assert.equal(refund.cause, ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND);
  assert.equal(refund.automatic, true);
  assert.equal(refund.pricingVersion, 'tariffs-sda-v1');
  assert.equal(refund.tick, 500);
  assert.equal(ledger.adjustmentsFor('ride-fail').length, 1);
  assert.equal(ledger.adjustmentsFor('ride-fail')[0], refund);
  const model = ledger.settlementReadModel('ride-fail');
  assert.ok(Object.isFrozen(model));
  assert.equal(model.settlement, failed.settlement);
  assert.equal(model.netRevenueMinorUnits, 0);
  assert.equal(model.adjustments.length, 1);

  let totals = ledger.totals();
  assert.equal(totals.completedRides, 0);
  assert.equal(totals.failedRides, 1);
  assert.equal(totals.grossRevenueMinorUnits, fareFail);
  assert.equal(totals.refundMinorUnits, fareFail);
  assert.equal(totals.revenueMinorUnits, 0);

  const cancelled = ledger.settle(cancelledInput('ride-cancel', 560, false));
  assert.equal(cancelled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(cancelled.settlement.terminalState, 'CANCELLED');
  assert.equal(cancelled.settlement.terminalReason, RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED);
  assert.equal(cancelled.settlement.cause, SETTLEMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER);
  assert.equal(cancelled.settlement.passengerAboard, false);
  assert.equal(cancelled.settlement.amountReceivedMinorUnits, fareCancel);
  assert.equal(cancelled.settlement.refundMinorUnits, fareCancel);
  assert.equal(cancelled.settlement.revenueMinorUnits, 0);
  assert.equal(cancelled.netRevenueMinorUnits, 0);
  assert.equal(cancelled.adjustments.length, 1);
  assert.equal(cancelled.adjustments[0].amountMinorUnits, -fareCancel);
  assert.equal(cancelled.adjustments[0].cause, ADJUSTMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER_REFUND);
  assert.equal(cancelled.adjustments[0].adjustmentId, 'ride-refund:ride-cancel');

  totals = ledger.totals();
  assert.equal(totals.completedRides, 0);
  assert.equal(totals.failedRides, 1);
  assert.equal(totals.cancelledRides, 1);
  assert.equal(totals.cancelledWithoutPassengerRides, 1);
  assert.equal(totals.cancelledWithPassengerRides, 0);
  assert.equal(totals.grossRevenueMinorUnits, fareFail + fareCancel);
  assert.equal(totals.refundMinorUnits, fareFail + fareCancel);
  assert.equal(totals.revenueMinorUnits, 0);

  const before = businessState(ledger);
  const replay = ledger.settle(failedInput('ride-fail', 600));
  assert.equal(replay.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(replay.adjustments.length, 1);
  assert.equal(businessState(ledger), before);

  const noPassengerQuote = quoteRide(program, 'ride-fail-nop', 200);
  const failedNoPassenger = ledger.settle(failedInput(
    'ride-fail-nop',
    610,
    RIDE_FAILURE_REASONS.TAXI_DAMAGED,
    { passengerAboard: false },
  ));
  assert.equal(failedNoPassenger.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(failedNoPassenger.settlement.passengerAboard, false);
  assert.equal(failedNoPassenger.settlement.revenueMinorUnits, 0);
  assert.equal(failedNoPassenger.adjustments[0].amountMinorUnits, -noPassengerQuote.quote.fareMinorUnits);
  assert.equal(failedNoPassenger.adjustments[0].cause, ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND);
  assert.equal(ledger.totals().revenueMinorUnits, 0);

  const duplicateWithRefund = ledger.settle(failedInput('ride-fail', 700));
  assert.equal(duplicateWithRefund.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
});

test('cancelled ride with passenger collects only the frozen versioned service fee', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const quoted = quoteRide(program, 'ride-cw', 100, {
    plannedDistanceM: 4000,
    referenceDurationSeconds: 300,
  });
  const frozenFee = quoted.quote.serviceFeeMinorUnits;
  assert.equal(frozenFee, 16_500);

  program.registerSchedule(makeSchedule({
    pricingVersion: 'tariffs-sda-v2',
    baseFareMinorUnits: 20_000,
    distanceRateMinorUnitsPerKm: 12_000,
    timeRateMinorUnitsPerMinute: 9_000,
    serviceFeeMinorUnits: 99_900,
  }));
  program.setActivePricingVersion('tariffs-sda-v2');

  const settled = ledger.settle(cancelledInput(
    'ride-cw',
    500,
    true,
    { reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED },
  ));
  assert.equal(settled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(settled.settlement.terminalState, 'CANCELLED');
  assert.equal(settled.settlement.terminalReason, 'PASSENGER_CANCELLED');
  assert.equal(settled.settlement.cause, SETTLEMENT_CAUSES.CANCELLED_WITH_PASSENGER);
  assert.equal(settled.settlement.passengerAboard, true);
  assert.equal(settled.settlement.pricingVersion, 'tariffs-sda-v1');
  assert.equal(settled.settlement.fareMinorUnits, quoted.quote.fareMinorUnits);
  assert.equal(settled.settlement.serviceFeeMinorUnits, frozenFee);
  assert.equal(settled.settlement.amountReceivedMinorUnits, frozenFee);
  assert.equal(settled.settlement.refundMinorUnits, 0);
  assert.equal(settled.settlement.revenueMinorUnits, frozenFee);
  assert.equal(settled.adjustments.length, 0);
  assert.equal(settled.netRevenueMinorUnits, frozenFee);

  let totals = ledger.totals();
  assert.equal(totals.cancelledWithPassengerRides, 1);
  assert.equal(totals.cancelledWithoutPassengerRides, 0);
  assert.equal(totals.grossRevenueMinorUnits, frozenFee);
  assert.equal(totals.refundMinorUnits, 0);
  assert.equal(totals.revenueMinorUnits, frozenFee);

  const secondQuote = quoteRide(program, 'ride-cw2', 200, {
    plannedDistanceM: 4000,
    referenceDurationSeconds: 300,
  });
  assert.equal(secondQuote.quote.pricingVersion, 'tariffs-sda-v2');
  assert.equal(secondQuote.quote.serviceFeeMinorUnits, 99_900);
  const second = ledger.settle(cancelledInput(
    'ride-cw2',
    600,
    true,
    { reason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED },
  ));
  assert.equal(second.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(second.settlement.pricingVersion, 'tariffs-sda-v2');
  assert.equal(second.settlement.revenueMinorUnits, 99_900);
  totals = ledger.totals();
  assert.equal(totals.revenueMinorUnits, frozenFee + 99_900);
  assertCanonicalEqual(ledger.getSettlement('ride-cw'), settled.settlement);
  assert.equal(ledger.getSettlement('ride-cw').pricingVersion, 'tariffs-sda-v1');
  assert.equal(ledger.adjustments().length, 0);
});

test('civilians rejected, SCENARIO_RESET skipped and missing quote refused without ledger writes', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const zeroTotals = canonicalJSON(ledger.totals());
  const zeroBusiness = businessState(ledger);
  const zeroSnapshot = canonicalJSON(ledger.snapshot());

  const civilianQuote = program.quote({
    rideId: 'ride-civ',
    vehicleKind: 'CIVILIAN',
    tick: 100,
  });
  assert.equal(civilianQuote.status, TARIFF_QUOTE_STATUSES.REJECTED);
  assert.equal(program.quotes().length, 0);

  const civilian = ledger.settle(completedInput('ride-civ', 200, { vehicleKind: 'CIVILIAN' }));
  assert.equal(civilian.status, SETTLEMENT_RESULT_STATUSES.REJECTED);
  assert.equal(civilian.reason, SETTLEMENT_REASONS.CIVILIAN_REJECTED);
  assert.equal(civilian.duplicate, false);
  assert.equal(civilian.settlement, null);
  assert.equal(civilian.settlementId, null);
  assert.equal(civilian.vehicleKind, 'CIVILIAN');
  const civilianAlias = ledger.settle(completedInput('ride-civ', 200, { driverKind: 'CIVILIAN' }));
  assert.equal(civilianAlias.status, SETTLEMENT_RESULT_STATUSES.REJECTED);
  assert.equal(civilianAlias.reason, SETTLEMENT_REASONS.CIVILIAN_REJECTED);
  assert.equal(canonicalJSON(ledger.totals()), zeroTotals);
  assert.equal(businessState(ledger), zeroBusiness);
  assert.equal(ledger.stats().counters.civiliansRejected, 2);

  quoteRide(program, 'ride-reset', 210);
  const skip = ledger.settle(failedInput('ride-reset', 300, RIDE_FAILURE_REASONS.SCENARIO_RESET, {
    passengerAboard: false,
  }));
  assert.equal(skip.status, SETTLEMENT_RESULT_STATUSES.SKIPPED);
  assert.equal(skip.reason, SETTLEMENT_REASONS.SCENARIO_RESET);
  assert.equal(skip.duplicate, false);
  assert.equal(skip.settlement, null);
  assert.equal(skip.adjustments.length, 0);
  assert.equal(skip.netRevenueMinorUnits, null);
  assert.equal(canonicalJSON(ledger.totals()), zeroTotals);
  assert.equal(businessState(ledger), zeroBusiness);
  assert.equal(ledger.snapshot().idempotencyKeys.length, 0);
  assert.equal(ledger.getSettlement('ride-reset'), null);
  assert.equal(ledger.stats().counters.skippedScenarioReset, 1);
  assert.equal(ledger.tick(), 300);

  const missing = ledger.settle(failedInput('ride-noquote', 400, RIDE_FAILURE_REASONS.SERVICE_TIMEOUT));
  assert.equal(missing.status, SETTLEMENT_RESULT_STATUSES.REJECTED);
  assert.equal(missing.reason, SETTLEMENT_REASONS.QUOTE_MISSING);
  assert.equal(missing.settlement, null);
  assert.equal(canonicalJSON(ledger.totals()), zeroTotals);
  assert.equal(businessState(ledger), zeroBusiness);
  assert.equal(ledger.stats().counters.rejectedMissingQuote, 1);
  assert.notEqual(canonicalJSON(ledger.snapshot()), zeroSnapshot);

  const okQuote = quoteRide(program, 'ride-ok', 220);
  const ok = ledger.settle(completedInput('ride-ok', 310));
  assert.equal(ok.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  const afterOk = businessState(ledger);
  const okTotals = canonicalJSON(ledger.totals());
  quoteRide(program, 'ride-reset-2', 320);
  const skipAfterSettled = ledger.settle(failedInput(
    'ride-reset-2',
    330,
    RIDE_FAILURE_REASONS.SCENARIO_RESET,
  ));
  assert.equal(skipAfterSettled.status, SETTLEMENT_RESULT_STATUSES.SKIPPED);
  assert.equal(businessState(ledger), afterOk);
  assert.equal(canonicalJSON(ledger.totals()), okTotals);
  assert.equal(ledger.getSettlement('ride-ok').revenueMinorUnits, okQuote.quote.fareMinorUnits);
  assert.equal(ledger.settlements().length, 1);
  assert.equal(ledger.tick(), 330);
});

test('terminal settlement input validation, closed reasons and stale ticks are enforced', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  quoteRide(program, 'ride-v', 100);

  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', 200, { state: 'TO_PICKUP' })),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TERMINAL_STATE,
  );
  expectLedgerError(
    () => ledger.settle(failedInput('ride-v', 200, RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED)),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectLedgerError(
    () => ledger.settle(cancelledInput('ride-v', 200, false, { reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED })),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectLedgerError(
    () => ledger.settle({
      rideId: 'ride-v',
      state: 'FAILED',
      tick: 200,
      passengerAboard: true,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectLedgerError(
    () => ledger.settle({
      rideId: 'ride-v',
      state: 'COMPLETED',
      reason: 'TAXI_BLOCKED',
      tick: 200,
      passengerAboard: true,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectLedgerError(
    () => ledger.settle({
      rideId: 'ride-v',
      state: 'COMPLETED',
      reason: null,
      tick: 200,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.MISSING_FIELD,
  );
  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', 200, { passengerAboard: 'yes' })),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_PASSENGER_FLAG,
  );
  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', 200, { extra: 1 })),
    ECONOMY_LEDGER_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', -1)),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TICK,
  );
  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', 200, { vehicleKind: 'BUS' })),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );
  expectLedgerError(
    () => ledger.settle(completedInput('ride-v', 200, {
      vehicleKind: 'TAXI',
      driverKind: 'CIVILIAN',
    })),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );
  expectLedgerError(
    () => ledger.settle({ state: 'COMPLETED', reason: null, tick: 200, passengerAboard: true }),
    ECONOMY_LEDGER_ERROR_REASONS.MISSING_FIELD,
  );
  expectLedgerError(
    () => ledger.settle(null),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_INPUT,
  );

  const settled = ledger.settle(completedInput('ride-v', 500));
  assert.equal(settled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  quoteRide(program, 'ride-late', 450);
  expectLedgerError(
    () => ledger.settle(completedInput('ride-late', 499)),
    ECONOMY_LEDGER_ERROR_REASONS.STALE_TICK,
  );
  assert.equal(ledger.getSettlement('ride-late'), null);
  assert.equal(ledger.totals().settledRides, 1);
  const acceptedSameTick = ledger.settle(completedInput('ride-late', 500));
  assert.equal(acceptedSameTick.status, SETTLEMENT_RESULT_STATUSES.SETTLED);

  expectLedgerError(
    () => createSettlementLedger({}),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_TARIFF_PORT,
  );
  expectLedgerError(
    () => createSettlementLedger({ tariff: program, maxSettlements: 0 }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_LIMIT,
  );
  expectLedgerError(
    () => createSettlementLedger({
      tariff: program,
      maxSettlements: ECONOMY_LEDGER_LIMITS.hardMaxSettlements + 1,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_LIMIT,
  );
  expectLedgerError(
    () => createSettlementLedger({ tariff: program, unknown: true }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_OPTIONS,
  );

  const badQuotePort = {
    quoteFor() {
      return { rideId: 'ride-bad', vehicleKind: 'TAXI' };
    },
  };
  const badLedger = createSettlementLedger({ tariff: badQuotePort });
  expectLedgerError(
    () => badLedger.settle(completedInput('ride-bad', 100)),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_QUOTE,
  );
});

test('signed adjustments reference the original settlement and update totals incrementally', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const quoted = quoteRide(program, 'ride-adj', 100, {
    plannedDistanceM: 2500,
    referenceDurationSeconds: 120,
  });
  const fare = quoted.quote.fareMinorUnits;
  const settled = ledger.settle(completedInput('ride-adj', 500));
  assert.equal(settled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  const settlementBefore = canonicalJSON(settled.settlement);

  const positive = ledger.applyAdjustment({
    adjustmentId: 'adj-1',
    rideId: 'ride-adj',
    amountMinorUnits: 1000,
    cause: ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
    tick: 600,
  });
  assert.equal(positive.status, SETTLEMENT_RESULT_STATUSES.ADJUSTED);
  assert.equal(positive.reason, null);
  assert.equal(positive.duplicate, false);
  assert.equal(positive.adjustmentId, 'adj-1');
  assert.equal(positive.rideId, 'ride-adj');
  assert.equal(positive.settlementId, settlementIdFor('ride-adj'));
  assert.equal(positive.netRevenueMinorUnits, fare + 1000);
  assert.ok(Object.isFrozen(positive));
  const adjustment = positive.adjustment;
  assert.ok(Object.isFrozen(adjustment));
  assert.equal(adjustment.kind, 'ADJUSTMENT');
  assert.equal(adjustment.adjustmentKind, ADJUSTMENT_KINDS.ADJUSTMENT);
  assert.equal(adjustment.adjustmentId, 'adj-1');
  assert.equal(adjustment.settlementId, settlementIdFor('ride-adj'));
  assert.equal(adjustment.rideId, 'ride-adj');
  assert.equal(adjustment.amountMinorUnits, 1000);
  assert.equal(adjustment.cause, ADJUSTMENT_CAUSES.GOODWILL_CREDIT);
  assert.equal(adjustment.automatic, false);
  assert.equal(adjustment.tick, 600);
  assert.equal(adjustment.pricingVersion, 'tariffs-sda-v1');
  assert.equal(canonicalJSON(ledger.getSettlement('ride-adj')), settlementBefore);
  assert.equal(ledger.adjustmentsFor('ride-adj').length, 1);
  assert.equal(ledger.settlementReadModel('ride-adj').netRevenueMinorUnits, fare + 1000);
  let totals = ledger.totals();
  assert.equal(totals.grossRevenueMinorUnits, fare);
  assert.equal(totals.refundMinorUnits, 0);
  assert.equal(totals.adjustmentMinorUnits, 1000);
  assert.equal(totals.revenueMinorUnits, fare + 1000);
  assert.equal(ledger.tick(), 600);

  const duplicate = ledger.applyAdjustment({
    adjustmentId: 'adj-1',
    rideId: 'ride-adj',
    amountMinorUnits: 1000,
    cause: ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
    tick: 600,
  });
  assert.equal(duplicate.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, SETTLEMENT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.adjustment, adjustment);
  assert.equal(duplicate.netRevenueMinorUnits, fare + 1000);
  assert.equal(canonicalJSON(ledger.totals()), canonicalJSON(totals));
  assert.equal(ledger.stats().counters.adjustmentsDuplicated, 1);
  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-1',
      rideId: 'ride-adj',
      amountMinorUnits: 1001,
      cause: ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
      tick: 600,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.ADJUSTMENT_ID_CONFLICT,
  );

  program.registerSchedule(makeSchedule({ pricingVersion: 'tariffs-sda-v2', serviceFeeMinorUnits: 50_000 }));
  program.setActivePricingVersion('tariffs-sda-v2');
  const negative = ledger.applyAdjustment({
    adjustmentId: 'adj-2',
    rideId: 'ride-adj',
    amountMinorUnits: -500,
    cause: ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 610,
  });
  assert.equal(negative.status, SETTLEMENT_RESULT_STATUSES.ADJUSTED);
  assert.equal(negative.netRevenueMinorUnits, fare + 500);
  assert.equal(negative.adjustment.pricingVersion, 'tariffs-sda-v1');
  assert.equal(canonicalJSON(ledger.getSettlement('ride-adj')), settlementBefore);
  totals = ledger.totals();
  assert.equal(totals.adjustmentMinorUnits, 500);
  assert.equal(totals.revenueMinorUnits, fare + 500);

  const beforeExcess = businessState(ledger);
  const excess = ledger.applyAdjustment({
    adjustmentId: 'adj-3',
    rideId: 'ride-adj',
    amountMinorUnits: -(fare + 600),
    cause: ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 620,
  });
  assert.equal(excess.status, SETTLEMENT_RESULT_STATUSES.REJECTED);
  assert.equal(excess.reason, SETTLEMENT_REASONS.ADJUSTMENT_EXCEEDS_COLLECTED);
  assert.equal(excess.adjustment, null);
  assert.equal(excess.netRevenueMinorUnits, fare + 500);
  assert.equal(businessState(ledger), beforeExcess);
  assert.equal(ledger.stats().counters.rejectedAdjustmentExceeds, 1);

  const unknown = ledger.applyAdjustment({
    adjustmentId: 'adj-unknown',
    rideId: 'no-such-ride',
    amountMinorUnits: -1,
    cause: ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 630,
  });
  assert.equal(unknown.status, SETTLEMENT_RESULT_STATUSES.REJECTED);
  assert.equal(unknown.reason, SETTLEMENT_REASONS.SETTLEMENT_NOT_FOUND);
  assert.equal(unknown.adjustment, null);
  assert.equal(businessState(ledger), beforeExcess);
  assert.equal(ledger.stats().counters.rejectedSettlementNotFound, 1);

  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-stale',
      rideId: 'ride-adj',
      amountMinorUnits: 1,
      cause: ADJUSTMENT_CAUSES.SERVICE_RECOVERY,
      tick: 10,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.STALE_TICK,
  );
  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-manual-refund-cause',
      rideId: 'ride-adj',
      amountMinorUnits: -1,
      cause: ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND,
      tick: 640,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_ADJUSTMENT_CAUSE,
  );
  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-unknown-cause',
      rideId: 'ride-adj',
      amountMinorUnits: 1,
      cause: 'BONUS',
      tick: 640,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.INVALID_ADJUSTMENT_CAUSE,
  );
  for (const amount of [0, 1.5, NaN, Infinity, '10']) {
    expectLedgerError(
      () => ledger.applyAdjustment({
        adjustmentId: `adj-bad-${String(amount)}`,
        rideId: 'ride-adj',
        amountMinorUnits: amount,
        cause: ADJUSTMENT_CAUSES.PRICING_CORRECTION,
        tick: 640,
      }),
      ECONOMY_LEDGER_ERROR_REASONS.INVALID_AMOUNT,
    );
  }
  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-missing',
      rideId: 'ride-adj',
      amountMinorUnits: 1,
      cause: ADJUSTMENT_CAUSES.PRICING_CORRECTION,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.MISSING_FIELD,
  );
  expectLedgerError(
    () => ledger.applyAdjustment({
      adjustmentId: 'adj-extra',
      rideId: 'ride-adj',
      amountMinorUnits: 1,
      cause: ADJUSTMENT_CAUSES.PRICING_CORRECTION,
      tick: 640,
      extra: true,
    }),
    ECONOMY_LEDGER_ERROR_REASONS.UNKNOWN_FIELD,
  );
});

test('bounded FIFO registries evict history without corrupting incremental totals or duplicates', () => {
  const program = createTariffProgram({ maxQuotes: 10 });
  const ledger = createSettlementLedger({
    tariff: program,
    maxSettlements: 2,
    maxAdjustments: 2,
    maxIdempotencyKeys: 3,
  });
  const quotes = {};
  for (const rideId of ['r1', 'r2', 'r3', 'r4', 'r5']) {
    quotes[rideId] = quoteRide(program, rideId, 100, {
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
    }).quote;
  }
  const fare = quotes.r1.fareMinorUnits;
  assert.equal(ledger.settle(completedInput('r1', 100)).status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  ledger.applyAdjustment({
    adjustmentId: 'b-adj-1',
    rideId: 'r1',
    amountMinorUnits: 100,
    cause: ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
    tick: 101,
  });
  assert.equal(ledger.settle(completedInput('r2', 102)).status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  ledger.applyAdjustment({
    adjustmentId: 'b-adj-2',
    rideId: 'r2',
    amountMinorUnits: -50,
    cause: ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
    tick: 103,
  });
  ledger.applyAdjustment({
    adjustmentId: 'b-adj-3',
    rideId: 'r2',
    amountMinorUnits: 25,
    cause: ADJUSTMENT_CAUSES.SERVICE_RECOVERY,
    tick: 104,
  });
  assert.equal(ledger.adjustments().length, 2);
  assert.equal(ledger.adjustmentsFor('r2').length, 2);
  assert.equal(ledger.adjustmentsFor('r1').length, 0);
  assert.equal(ledger.settlementReadModel('r1').netRevenueMinorUnits, fare + 100);
  assert.equal(ledger.totals().adjustmentMinorUnits, 75);
  assert.equal(ledger.totals().revenueMinorUnits, fare * 2 + 75);

  assert.equal(ledger.settle(completedInput('r3', 105)).status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(ledger.getSettlement('r1'), null);
  assert.deepEqual(ledger.settlements().map((item) => item.rideId), ['r2', 'r3']);
  assert.equal(ledger.stats().counters.settlementsEvicted, 1);
  assert.equal(ledger.stats().counters.adjustmentsEvicted, 1);
  assert.equal(ledger.totals().completedRides, 3);
  assert.equal(ledger.totals().settledRides, 3);
  assert.equal(ledger.totals().revenueMinorUnits, fare * 3 + 75);
  assert.equal(ledger.snapshot().settlements.length, 2);

  const totalsBefore = canonicalJSON(ledger.totals());
  const snapshotBefore = businessState(ledger);
  const duplicateEvicted = ledger.settle(completedInput('r1', 106));
  assert.equal(duplicateEvicted.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicateEvicted.duplicate, true);
  assert.equal(duplicateEvicted.settlement, null);
  assert.equal(duplicateEvicted.settlementId, settlementIdFor('r1'));
  assert.equal(canonicalJSON(ledger.totals()), totalsBefore);
  assert.equal(businessState(ledger), snapshotBefore);

  assert.equal(ledger.settle(completedInput('r4', 107)).status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(ledger.stats().retainedIdempotencyKeys, 3);
  assert.equal(ledger.stats().counters.idempotencyKeysEvicted, 1);
  assert.deepEqual(ledger.settlements().map((item) => item.rideId), ['r3', 'r4']);
  const totalsBeforeR2 = businessState(ledger);
  const duplicateR2 = ledger.settle(completedInput('r2', 108));
  assert.equal(duplicateR2.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicateR2.settlement, null);
  assert.equal(businessState(ledger), totalsBeforeR2);

  assert.equal(ledger.settle(completedInput('r5', 109)).status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.deepEqual(ledger.settlements().map((item) => item.rideId), ['r4', 'r5']);
  assert.equal(ledger.stats().counters.settlementsEvicted, 3);
  assert.equal(ledger.stats().counters.idempotencyKeysEvicted, 2);
  assert.equal(ledger.totals().completedRides, 5);
  assert.equal(ledger.totals().revenueMinorUnits, fare * 5 + 75);
  const liveGet = ledger.settlementReadModel('r4');
  assert.equal(liveGet.netRevenueMinorUnits, fare);
  assert.equal(ledger.settlementReadModel('r1'), null);
  assert.equal(ledger.getSettlement('r5').revenueMinorUnits, fare);
});

test('snapshot/restore preserves settled history, idempotency and totals across reload', () => {
  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  const qComplete = quoteRide(program, 's-complete', 100, { plannedDistanceM: 2500, referenceDurationSeconds: 120 });
  quoteRide(program, 's-failed', 110, { plannedDistanceM: 2000, referenceDurationSeconds: 100 });
  quoteRide(program, 's-cancelled', 120, { plannedDistanceM: 1800, referenceDurationSeconds: 90 });
  quoteRide(program, 's-cancelled-passenger', 130, { plannedDistanceM: 3000, referenceDurationSeconds: 200 });

  const complete = ledger.settle(completedInput('s-complete', 500, { requestId: 'req-c', taxiId: 'taxi-c' }));
  assert.equal(complete.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  ledger.settle(failedInput('s-failed', 510, RIDE_FAILURE_REASONS.TAXI_BLOCKED));
  ledger.settle(cancelledInput('s-cancelled', 520, false));
  ledger.settle(cancelledInput('s-cancelled-passenger', 530, true, {
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
  }));
  ledger.applyAdjustment({
    adjustmentId: 's-adj',
    rideId: 's-complete',
    amountMinorUnits: 250,
    cause: ADJUSTMENT_CAUSES.GOODWILL_CREDIT,
    tick: 600,
  });
  ledger.settle(completedInput('s-complete', 610));
  quoteRide(program, 's-reset', 540);
  ledger.settle(failedInput('s-reset', 620, RIDE_FAILURE_REASONS.SCENARIO_RESET));

  const tariffSnap = program.snapshot();
  const ledgerSnap = ledger.snapshot();
  assert.ok(Object.isFrozen(ledgerSnap));
  assert.equal(ledgerSnap.settlements.length, 4);
  assert.equal(ledgerSnap.adjustments.length, 3);
  assert.equal(ledgerSnap.idempotencyKeys.length, 4);
  const roundTripped = canonicalClone(ledgerSnap);
  assertCanonicalEqual(roundTripped, ledgerSnap);
  const totalsBefore = canonicalJSON(ledger.totals());
  const statsBefore = canonicalJSON(ledger.stats());

  const freshProgram = createTariffProgram();
  assert.equal(freshProgram.restore(tariffSnap).restored, true);
  const freshLedger = createSettlementLedger({ tariff: freshProgram });
  const restored = freshLedger.restore(roundTripped);
  assert.equal(restored.restored, true);
  assert.equal(restored.tick, 620);
  assert.equal(restored.settlements, 4);
  assert.equal(restored.adjustments, 3);
  assert.equal(restored.revenueMinorUnits, ledger.totals().revenueMinorUnits);
  assertCanonicalEqual(freshLedger.snapshot(), ledgerSnap);
  assertCanonicalEqual(freshLedger.totals(), ledger.totals());
  assert.equal(canonicalJSON(freshLedger.stats()), statsBefore);
  assertCanonicalEqual(freshLedger.getSettlement('s-complete'), complete.settlement);
  assert.equal(freshLedger.settlementReadModel('s-complete').netRevenueMinorUnits, qComplete.quote.fareMinorUnits + 250);

  const afterRestoreDuplicate = freshLedger.settle(completedInput('s-complete', 700));
  assert.equal(afterRestoreDuplicate.status, SETTLEMENT_RESULT_STATUSES.DUPLICATE);
  assert.equal(afterRestoreDuplicate.duplicate, true);
  assert.equal(canonicalJSON(freshLedger.totals()), totalsBefore);

  const nextQuote = quoteRide(freshProgram, 's-after', 650, {
    plannedDistanceM: 1000,
    referenceDurationSeconds: 60,
  });
  const nextSettled = freshLedger.settle(completedInput('s-after', 700));
  assert.equal(nextSettled.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(nextSettled.settlement.pricingVersion, 'tariffs-sda-v1');
  assert.equal(
    freshLedger.totals().revenueMinorUnits,
    ledger.totals().revenueMinorUnits + nextQuote.quote.fareMinorUnits,
  );
  expectLedgerError(
    () => freshLedger.restore(ledgerSnap),
    ECONOMY_LEDGER_ERROR_REASONS.RESTORE_NOT_EMPTY,
  );

  const badVersion = canonicalClone(ledgerSnap);
  badVersion.version = 'other';
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(badVersion),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_VERSION,
  );
  const missingKey = canonicalClone(ledgerSnap);
  missingKey.idempotencyKeys = missingKey.idempotencyKeys.slice(1);
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(missingKey),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const badTotals = canonicalClone(ledgerSnap);
  badTotals.totals.revenueMinorUnits += 1;
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(badTotals),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const badSettlement = canonicalClone(ledgerSnap);
  badSettlement.settlements[0].revenueMinorUnits += 1;
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(badSettlement),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const badSequence = canonicalClone(ledgerSnap);
  badSequence.sequence = 1;
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(badSequence),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_INVALID,
  );
  const unknownField = canonicalClone(ledgerSnap);
  unknownField.extra = true;
  expectLedgerError(
    () => createSettlementLedger({ tariff: program }).restore(unknownField),
    ECONOMY_LEDGER_ERROR_REASONS.SNAPSHOT_INVALID,
  );
});

test('new tariff versions never rewrite settled history and ledger instances stay isolated', () => {
  const program = createTariffProgram();
  const liveLedger = createSettlementLedger({ tariff: program });
  const oldQuote = quoteRide(program, 'old-ride', 100, { plannedDistanceM: 2500, referenceDurationSeconds: 120 });
  const oldSettlement = liveLedger.settle(completedInput('old-ride', 400));
  assert.equal(oldSettlement.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  const oldSettlementJson = canonicalJSON(oldSettlement.settlement);
  const oldQuoteJson = canonicalJSON(oldQuote.quote);

  program.registerSchedule(makeSchedule({
    pricingVersion: 'tariffs-sda-v2',
    baseFareMinorUnits: 30_000,
    distanceRateMinorUnitsPerKm: 40_000,
    timeRateMinorUnitsPerMinute: 20_000,
    serviceFeeMinorUnits: 33_000,
  }));
  program.setActivePricingVersion('tariffs-sda-v2');
  const newQuote = quoteRide(program, 'new-ride', 500, { plannedDistanceM: 2500, referenceDurationSeconds: 120 });
  assert.equal(newQuote.quote.pricingVersion, 'tariffs-sda-v2');
  assert.notEqual(newQuote.quote.fareMinorUnits, oldQuote.quote.fareMinorUnits);
  const newSettlement = liveLedger.settle(completedInput('new-ride', 600));
  assert.equal(newSettlement.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(newSettlement.settlement.pricingVersion, 'tariffs-sda-v2');
  assert.equal(canonicalJSON(liveLedger.getSettlement('old-ride')), oldSettlementJson);
  assert.equal(canonicalJSON(program.quoteFor('old-ride')), oldQuoteJson);
  assert.equal(liveLedger.getSettlement('old-ride').pricingVersion, 'tariffs-sda-v1');
  assert.equal(liveLedger.adjustmentsFor('old-ride').length, 0);
  assert.equal(liveLedger.totals().completedRides, 2);
  assert.equal(
    liveLedger.totals().revenueMinorUnits,
    oldQuote.quote.fareMinorUnits + newQuote.quote.fareMinorUnits,
  );

  const liveIsolationSnapshot = canonicalJSON(liveLedger.snapshot());
  const liveIsolationTotals = canonicalJSON(liveLedger.totals());
  const liveIsolationStats = canonicalJSON(liveLedger.stats());

  // A diagnostic/isolated ledger instance has its own commercial state.
  const isolatedLedger = createSettlementLedger({ tariff: program });
  const isolatedQuote = quoteRide(program, 'isolated-ride', 700, {
    plannedDistanceM: 1000,
    referenceDurationSeconds: 60,
  });
  const isolated = isolatedLedger.settle(cancelledInput('isolated-ride', 800, true, {
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
  }));
  assert.equal(isolated.status, SETTLEMENT_RESULT_STATUSES.SETTLED);
  assert.equal(isolated.settlement.revenueMinorUnits, isolatedQuote.quote.serviceFeeMinorUnits);
  assert.equal(isolatedLedger.settlements().length, 1);
  assert.equal(canonicalJSON(liveLedger.snapshot()), liveIsolationSnapshot);
  assert.equal(canonicalJSON(liveLedger.totals()), liveIsolationTotals);
  assert.equal(canonicalJSON(liveLedger.stats()), liveIsolationStats);
  assert.equal(liveLedger.getSettlement('isolated-ride'), null);
  assert.equal(liveLedger.totals().completedRides, 2);
});

test('ledger reset, dispose and deterministic replay', () => {
  function runScenario() {
    const program = createTariffProgram();
    const ledger = createSettlementLedger({ tariff: program });
    quoteRide(program, 'd1', 100, { plannedDistanceM: 1200, referenceDurationSeconds: 80 });
    quoteRide(program, 'd2', 110, { plannedDistanceM: 2600, referenceDurationSeconds: 140 });
    quoteRide(program, 'd3', 120, { plannedDistanceM: 500, referenceDurationSeconds: 40 });
    ledger.settle(completedInput('d1', 300));
    ledger.settle(failedInput('d2', 310, RIDE_FAILURE_REASONS.ROUTE_UNAVAILABLE));
    ledger.settle(cancelledInput('d3', 320, true, {
      reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    }));
    ledger.settle(completedInput('d1', 330));
    ledger.applyAdjustment({
      adjustmentId: 'd-adj',
      rideId: 'd1',
      amountMinorUnits: -100,
      cause: ADJUSTMENT_CAUSES.EXPLICIT_REFUND,
      tick: 340,
    });
    program.quote({ rideId: 'd-civ', vehicleKind: 'CIVILIAN', tick: 350 });
    return {
      tariff: program.snapshot(),
      ledger: ledger.snapshot(),
      totals: ledger.totals(),
      stats: ledger.stats(),
    };
  }
  const first = runScenario();
  assertCanonicalEqual(first, runScenario());
  assertCanonicalEqual(assertDeterministic(runScenario), first);
  assert.equal(first.totals.completedRides, 1);
  assert.equal(first.totals.failedRides, 1);
  assert.equal(first.totals.cancelledWithPassengerRides, 1);
  assert.equal(first.totals.revenueMinorUnits, first.totals.grossRevenueMinorUnits - first.totals.refundMinorUnits + first.totals.adjustmentMinorUnits);

  const program = createTariffProgram();
  const ledger = createSettlementLedger({ tariff: program });
  quoteRide(program, 'reset-1', 100);
  ledger.settle(completedInput('reset-1', 200));
  const reset = ledger.reset({ tick: 50 });
  assert.equal(reset.fullReset, true);
  assert.equal(reset.tick, 50);
  assert.equal(reset.clearedSettlements, 1);
  assert.equal(reset.clearedAdjustments, 0);
  assert.equal(reset.clearedIdempotencyKeys, 1);
  assert.equal(ledger.settlements().length, 0);
  assert.equal(ledger.adjustments().length, 0);
  assert.equal(ledger.getSettlement('reset-1'), null);
  assert.equal(ledger.totals().revenueMinorUnits, 0);
  assert.equal(ledger.tick(), 50);
  expectLedgerError(
    () => ledger.settle(completedInput('reset-1', 40)),
    ECONOMY_LEDGER_ERROR_REASONS.STALE_TICK,
  );
  quoteRide(program, 'reset-2', 120);
  ledger.settle(failedInput('reset-2', 130, RIDE_FAILURE_REASONS.SCENARIO_RESET));
  assert.equal(ledger.stats().counters.skippedScenarioReset, 1);
  const preserved = ledger.reset({ tick: 0, preserveStats: true });
  assert.equal(preserved.preserveStats, true);
  assert.equal(ledger.stats().counters.skippedScenarioReset, 1);
  const cleared = ledger.reset({ tick: 0 });
  assert.equal(cleared.preserveStats, false);
  assert.equal(ledger.stats().counters.skippedScenarioReset, 0);
  ledger.dispose();
  assert.equal(ledger.dispose().disposed, true);
  assert.equal(ledger.disposed, true);
  expectLedgerError(() => ledger.totals(), ECONOMY_LEDGER_ERROR_REASONS.DISPOSED);
  expectLedgerError(() => ledger.settle(completedInput('x', 0)), ECONOMY_LEDGER_ERROR_REASONS.DISPOSED);
  assert.equal(ledger.stats().disposed, true);
});

test('tariff and ledger modules stay pure deterministic ES modules without wall-clock or DOM dependencies', () => {
  const files = ['src/sim/economy-tariff.js', 'src/sim/economy-ledger.js'];
  for (const file of files) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/\bDate\b/.test(code), `${file} must not use Date`);
    assert.ok(!/performance\.now/.test(code), `${file} must not use performance.now`);
    assert.ok(!/Math\.random/.test(code), `${file} must not use Math.random`);
    assert.ok(!/\b(window|document)\b/.test(code), `${file} must not use DOM globals`);
    assert.ok(!/setTimeout|setInterval|requestAnimationFrame/.test(code), `${file} must not use timers`);
    assert.ok(!/three\.js/.test(source), `${file} must not import Three.js`);
  }
  assert.ok(ADJUSTMENT_CAUSES.RIDE_FAILED_REFUND);
  assert.ok(ADJUSTMENT_CAUSES.CANCELLED_WITHOUT_PASSENGER_REFUND);
  assert.equal(TERMINAL_SETTLEMENT_STATES.COMPLETED, 'COMPLETED');
  assert.equal(TERMINAL_SETTLEMENT_STATES.FAILED, 'FAILED');
  assert.equal(TERMINAL_SETTLEMENT_STATES.CANCELLED, 'CANCELLED');
});
