/**
 * Deterministic tests for PBI 325: incremental day/month KPI buckets keyed to
 * the simulated economic calendar, exact weighted total/average aggregation
 * (ratingSum / reviewCount, never averages of averages), missing-data vs real
 * zero distinction, fixed-cost negative months, idempotent settlement/review/
 * adjustment ingestion with delta-only historical reissues, certified vs
 * uncertified exposure, monthly projection thresholds and INSUFFICIENT_DATA
 * reasons, bounded history capacity/eviction/deletion, structural zero history
 * scans, verified snapshot/restore, reset/dispose and deterministic replay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  KPI_BUCKET_STATES,
  KPI_COMPLETENESS,
  KPI_COST_KINDS,
  KPI_CURRENCY,
  KPI_CURRENCY_MINOR_UNITS_PER_MAJOR,
  KPI_DEFAULTS,
  KPI_DELETE_REASONS,
  KPI_ERROR_REASONS,
  KPI_EXPOSURE_REASONS,
  KPI_EXPOSURE_SOURCES,
  KPI_EXPOSURE_STATES,
  KPI_LIMITS,
  KPI_OUTCOME_STATUSES,
  KPI_OVERFLOW_POLICIES,
  KPI_PERIOD_KINDS,
  KPI_PROJECTION_MIN_EXPOSURE_SECONDS,
  KPI_PROJECTION_MIN_EXPOSURE_TICKS,
  KPI_PROJECTION_MIN_TERMINAL_RIDES,
  KPI_PROJECTION_REASONS,
  KPI_PROJECTION_STATES,
  KPI_RATING_STATES,
  KPI_RATING_UNAVAILABLE_REASONS,
  KPI_RESULT_REASONS,
  KPI_SCHEMA_VERSION,
  KPI_SIDE_EFFECTS,
  KPI_TICK_HZ,
  KPI_UNITS,
  KPI_VERSION,
  KpiError,
  aggregateBuckets,
  createKpiStore,
} from '../src/sim/kpi.js';
import { createTariffProgram } from '../src/sim/economy-tariff.js';
import { createSettlementLedger } from '../src/sim/economy-ledger.js';
import { createReviewStore, createReviewModel } from '../src/sim/reviews.js';
import { deriveComfortIntervals } from '../src/sim/metrics.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
} from '../src/sim/ride-fsm.js';
import {
  ECONOMY_DAY_TICKS,
  ECONOMY_DAYS_PER_MONTH,
  ECONOMY_MONTH_TICKS,
} from '../src/sim/economy-clock.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const DAY = ECONOMY_DAY_TICKS;
const MONTH = ECONOMY_MONTH_TICKS;
const SMALL_CLOCK = Object.freeze({ daySeconds: 1, daysPerMonth: 2 });
const SMALL_DAY = 120; // 1 s at 120 Hz
const SMALL_MONTH = 240; // 2 days

function expectKpiError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof KpiError, `expected KpiError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(KPI_ERROR_REASONS).includes(caught.reason));
  return caught;
}

function settlement(rideId, tick, revenueMinorUnits, extra = {}) {
  return {
    rideId,
    state: 'COMPLETED',
    tick,
    revenueMinorUnits,
    ...extra,
  };
}

function makeEconomyFixture() {
  const tariff = createTariffProgram();
  const ledger = createSettlementLedger({ tariff });
  function quote(rideId, tick, overrides = {}) {
    return tariff.quote({
      rideId,
      requestId: `req:${rideId}`,
      taxiId: `taxi:${rideId}`,
      vehicleKind: 'TAXI',
      plannedDistanceM: 2500,
      referenceDurationSeconds: 120,
      tick,
      ...overrides,
    });
  }
  function settleQuoted(rideId, tick, input = {}) {
    return ledger.settle({
      rideId,
      state: 'COMPLETED',
      reason: null,
      tick,
      passengerAboard: true,
      ...input,
    });
  }
  return { tariff, ledger, quote, settleQuoted };
}

const SMOOTH_SAMPLES = [
  { tick: 0, speedMps: 10 },
  { tick: 12, speedMps: 10 },
  { tick: 24, speedMps: 10 },
  { tick: 36, speedMps: 10 },
];
const LATERAL = 12.75;
const SMOOTH_COMFORT = deriveComfortIntervals(SMOOTH_SAMPLES, {
  lateralCapabilityMps2: LATERAL,
});

function reviewInput(rideId, tick, overrides = {}) {
  return {
    rideId,
    customerId: `customer:${rideId}`,
    tick,
    state: 'COMPLETED',
    reason: null,
    passengerAboard: true,
    actualDurationSeconds: 100,
    referenceDurationSeconds: 100,
    comfort: SMOOTH_COMFORT,
    incidents: [],
    blockedSeconds: 0,
    ...overrides,
  };
}

function monthlySeriesStore() {
  const kpi = createKpiStore();
  // Month 0: one ride, one rating 5.
  kpi.applySettlement(settlement('r-m0', 1000, 100_000));
  kpi.applyReview({ rideId: 'r-m0', rating: 5, tick: 1000, updatedTick: 1000 });
  // Month 1: two rides, ratings 2 and 4.
  kpi.applySettlement(settlement('r-m1-a', MONTH + 1000, 120_000));
  kpi.applyReview({ rideId: 'r-m1-a', rating: 2, tick: MONTH + 1000, updatedTick: MONTH + 1000 });
  kpi.applySettlement(settlement('r-m1-b', MONTH + 2000, 80_000));
  kpi.applyReview({ rideId: 'r-m1-b', rating: 4, tick: MONTH + 2000, updatedTick: MONTH + 2000 });
  // Month 2: fixed cost only, zero rides -> real negative-profit bucket.
  kpi.applyCost({
    costId: 'fixed-m2',
    tick: 2 * MONTH + 100,
    amountMinorUnits: 500_000,
    kind: KPI_COST_KINDS.FIXED,
  });
  return kpi;
}

function coreFingerprint(kpi) {
  const snapshot = kpi.snapshot();
  const {
    counters,
    lastRefusal,
    lastEviction,
    lastDeletion,
    ...core
  } = snapshot;
  void counters;
  void lastRefusal;
  void lastEviction;
  void lastDeletion;
  return canonicalJSON(core);
}

/* -------------------------------------------------------------------------- */
/* Constants, options, validation                                             */
/* -------------------------------------------------------------------------- */

test('constants, closed vocabularies, defaults and option validation', () => {
  assert.equal(KPI_VERSION, '325-kpi-v1');
  assert.equal(KPI_SCHEMA_VERSION, 1);
  assert.equal(KPI_UNITS, 'SI');
  assert.equal(KPI_TICK_HZ, 120);
  assert.equal(KPI_CURRENCY, 'SDA');
  assert.equal(KPI_CURRENCY_MINOR_UNITS_PER_MAJOR, 100);
  assert.equal(KPI_PROJECTION_MIN_TERMINAL_RIDES, 10);
  assert.equal(KPI_PROJECTION_MIN_EXPOSURE_SECONDS, 300);
  assert.equal(KPI_PROJECTION_MIN_EXPOSURE_TICKS, 36_000);
  assert.deepEqual(KPI_DEFAULTS, {
    currency: 'SDA',
    maxDays: 512,
    maxMonths: 24,
    maxIdempotencyKeys: 8192,
    maxMarkersPerBucket: 64,
    maxControlIntervalsPerBucket: 64,
    overflowPolicy: 'EVICT',
    tick: 0,
    epochStartTick: 0,
    epochIndex: 0,
  });
  assert.ok(Object.isFrozen(KPI_LIMITS));
  assert.ok(Object.isFrozen(KPI_SIDE_EFFECTS));
  assert.equal(KPI_SIDE_EFFECTS.xpWrites, 0);
  assert.equal(KPI_SIDE_EFFECTS.profileWrites, 0);
  for (const value of [
    KPI_PROJECTION_REASONS.FEW_RIDES,
    KPI_PROJECTION_REASONS.SHORT_EXPOSURE,
    KPI_PROJECTION_REASONS.NO_MONTH,
  ]) {
    assert.ok(Object.values(KPI_PROJECTION_REASONS).includes(value));
  }
  assert.ok(Object.values(KPI_RESULT_REASONS).includes('PERIOD_EVICTED'));
  assert.ok(Object.values(KPI_ERROR_REASONS).includes('STALE_TICK'));

  const kpi = createKpiStore();
  assert.deepEqual(kpi.stats().counters.settlementsAccepted, 0);
  assert.equal(kpi.stats().historyScans, 0);
  assert.equal(kpi.tick(), 0);
  assert.equal(kpi.readModel().historyScans, 0);
  assert.equal(kpi.readModel().months.length, 1);
  assert.equal(kpi.readModel().months[0].state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.readModel().months[0].completeness, KPI_COMPLETENESS.PARTIAL);

  expectKpiError(() => createKpiStore({ unknown: true }), KPI_ERROR_REASONS.INVALID_OPTIONS);
  expectKpiError(() => createKpiStore({ maxDays: 0 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ maxDays: 513 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ maxMonths: 25 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ maxIdempotencyKeys: 8193 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ maxMarkersPerBucket: 257 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ maxControlIntervalsPerBucket: 257 }), KPI_ERROR_REASONS.INVALID_LIMIT);
  expectKpiError(() => createKpiStore({ overflowPolicy: 'DROP' }), KPI_ERROR_REASONS.INVALID_OVERFLOW_POLICY);
  expectKpiError(() => createKpiStore({ tick: -1 }), KPI_ERROR_REASONS.INVALID_TICK);
  expectKpiError(() => createKpiStore({ epochStartTick: 100, tick: 50 }), KPI_ERROR_REASONS.INVALID_TICK);
  expectKpiError(
    () => createKpiStore({ clockConfig: { tickHz: 60 } }),
    KPI_ERROR_REASONS.INVALID_CLOCK_CONFIG,
  );
});

test('invalid event inputs fail closed with KpiError reasons', () => {
  const kpi = createKpiStore();
  expectKpiError(() => kpi.applySettlement(null), KPI_ERROR_REASONS.INVALID_SETTLEMENT);
  expectKpiError(() => kpi.applySettlement({ rideId: 'r' }), KPI_ERROR_REASONS.MISSING_FIELD);
  expectKpiError(
    () => kpi.applySettlement(settlement('r', 10, 100, { extra: true })),
    KPI_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectKpiError(
    () => kpi.applySettlement(settlement('r', 10, 100, { state: 'IN_PROGRESS' })),
    KPI_ERROR_REASONS.INVALID_STATE,
  );
  expectKpiError(
    () => kpi.applySettlement(settlement('r', 10, -1)),
    KPI_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectKpiError(
    () => kpi.applySettlement(settlement('r', 10, 100, { currency: 'EUR' })),
    KPI_ERROR_REASONS.INVALID_CURRENCY,
  );
  expectKpiError(
    () => kpi.applySettlement(settlement('r', 10, 100, { state: 'FAILED', terminalState: 'COMPLETED' })),
    KPI_ERROR_REASONS.INVALID_STATE,
  );
  expectKpiError(
    () => kpi.applyAdjustment({
      adjustmentId: 'a1', rideId: 'r', amountMinorUnits: 10, tick: 10, extra: true,
    }),
    KPI_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectKpiError(
    () => kpi.applyCost({ costId: 'c1', tick: 10, amountMinorUnits: -5, kind: KPI_COST_KINDS.FIXED }),
    KPI_ERROR_REASONS.INVALID_AMOUNT,
  );
  expectKpiError(
    () => kpi.applyReview({ rideId: 'r', rating: 6, tick: 10 }),
    KPI_ERROR_REASONS.INVALID_REVIEW,
  );
  expectKpiError(
    () => kpi.applyReview({ rideId: 'r', rating: 5, tick: 10, revision: 17 }),
    KPI_ERROR_REASONS.INVALID_REVIEW,
  );
  expectKpiError(
    () => kpi.recordExposure({ fromTick: 10, toTick: 10 }),
    KPI_ERROR_REASONS.INVALID_EXPOSURE,
  );
  expectKpiError(
    () => kpi.recordExposure({ fromTick: 0, toTick: 10, source: KPI_EXPOSURE_SOURCES.CERTIFIED_RIDE }),
    KPI_ERROR_REASONS.INVALID_EXPOSURE,
  );
  expectKpiError(
    () => kpi.recordExposure({ fromTick: 0, toTick: 10, source: 'UNKNOWN' }),
    KPI_ERROR_REASONS.INVALID_EXPOSURE,
  );
  expectKpiError(
    () => kpi.setTick(10) && kpi.applySettlement(settlement('old', 5, 100)),
    KPI_ERROR_REASONS.STALE_TICK,
  );
  // Stale tick must not rewrite state.
  const fresh = createKpiStore();
  fresh.applySettlement(settlement('r1', 100, 100));
  expectKpiError(() => fresh.applySettlement(settlement('r2', 99, 100)), KPI_ERROR_REASONS.STALE_TICK);
  expectKpiError(() => fresh.setTick(99), KPI_ERROR_REASONS.STALE_TICK);
  assert.equal(fresh.totals().completedRides, 1);
});

/* -------------------------------------------------------------------------- */
/* Calendar boundaries, metadata, NO_DATA vs real zero                        */
/* -------------------------------------------------------------------------- */

test('day and month buckets split on exact half-open boundaries', () => {
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('r-day0-last', DAY - 1, 1000));
  const day0 = kpi.getDay(DAY - 1);
  assert.equal(day0.kind, KPI_PERIOD_KINDS.DAY);
  assert.equal(day0.startTick, 0);
  assert.equal(day0.endTick, DAY);
  assert.equal(day0.dayOfMonth, 1);
  assert.equal(day0.dayNumber, 1);
  assert.equal(day0.monthIndex, 0);
  assert.equal(day0.revenueMinorUnits, 1000);
  assert.equal(day0.completeness, KPI_COMPLETENESS.PARTIAL);
  assert.equal(day0.partial, true);

  kpi.applySettlement(settlement('r-day1-first', DAY, 2000));
  const day1 = kpi.getDay(DAY);
  assert.equal(day1.startTick, DAY);
  assert.equal(day1.endTick, 2 * DAY);
  assert.equal(day1.dayOfMonth, 2);
  assert.equal(day1.revenueMinorUnits, 2000);
  assert.equal(kpi.getDay(DAY - 1).revenueMinorUnits, 1000);

  // Month 0 ends at MONTH - 1; tick MONTH belongs to month 1.
  kpi.applySettlement(settlement('r-month0-last', MONTH - 1, 500));
  kpi.applySettlement(settlement('r-month1-first', MONTH, 700));
  const month0 = kpi.getBucket(kpi.getMonth(MONTH - 1).periodId);
  assert.equal(month0.kind, KPI_PERIOD_KINDS.MONTH);
  assert.equal(month0.startTick, 0);
  assert.equal(month0.endTick, MONTH);
  assert.equal(month0.monthNumber, 1);
  assert.equal(month0.revenueMinorUnits, 3500); // 1000 + 2000 + 500
  assert.equal(month0.completeness, KPI_COMPLETENESS.COMPLETE);
  assert.equal(month0.partial, false);
  assert.equal(month0.observedTicks, MONTH);
  const month1 = kpi.getMonth(MONTH);
  assert.equal(month1.startTick, MONTH);
  assert.equal(month1.endTick, 2 * MONTH);
  assert.equal(month1.monthNumber, 2);
  assert.equal(month1.revenueMinorUnits, 700);
  assert.equal(kpi.getMonth(MONTH - 1).revenueMinorUnits, 3500);
  assert.equal(kpi.getMonth(MONTH).completeness, KPI_COMPLETENESS.PARTIAL);
  assert.equal(kpi.getMonth(MONTH).partial, true);
  assert.equal(kpi.getMonth(MONTH).comparableAsFullMonth, false);

  // Metadata fields required by the bucket contract are present and frozen.
  for (const field of [
    'periodId', 'startTick', 'endTick', 'economyClockVersion', 'currency',
    'revenueMinorUnits', 'completedRides', 'failedRides', 'cancelledRides',
    'reviewCount', 'ratingSum', 'ratingHistogram', 'exposureSeconds',
    'profileActivationMarkers', 'completeness', 'service',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(month1, field), field);
  }
  assert.ok(Object.isFrozen(month1));
  assert.equal(month1.currency, 'SDA');
  assert.equal(month1.currencyMinorUnitsPerMajor, 100);
  assert.equal(month1.economyClockVersion, 'economy-clock-v1');
  // Complete month read at a tick at/after its end has full observed duration.
  const completed = kpi.getBucket(month0.periodId);
  assert.equal(completed.completeness, KPI_COMPLETENESS.COMPLETE);
  assert.equal(completed.observedTicks, MONTH);
  assert.equal(completed.comparableAsFullMonth, true);
});

test('missing month is NO_DATA/null distinct from real zero fixed-cost negative month', () => {
  const kpi = createKpiStore();
  // Absent month/day.
  const missingMonth = kpi.readMonth(0);
  assert.equal(missingMonth.state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(missingMonth.reason, 'NO_DATA');
  assert.equal(missingMonth.revenueMinorUnits, null);
  assert.equal(missingMonth.completedRides, null);
  assert.equal(missingMonth.reviewCount, null);
  assert.equal(missingMonth.ratingHistogram, null);
  assert.equal(missingMonth.meanRating, null);
  assert.equal(missingMonth.ratingUnavailableReason, 'NO_DATA');
  assert.equal(missingMonth.meanRatingMetric.state, KPI_RATING_STATES.UNAVAILABLE);
  assert.equal(missingMonth.meanRatingMetric.reason, 'NO_DATA');
  assert.equal(missingMonth.service, null);
  assert.equal(missingMonth.profileActivationMarkers, null);
  assert.equal(kpi.getMonth(0), null);
  const missingDay = kpi.readDay(0);
  assert.equal(missingDay.state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(missingDay.revenueMinorUnits, null);
  assert.equal(missingDay.exposureState, KPI_EXPOSURE_STATES.NO_DATA);
  assert.equal(kpi.projection().state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(kpi.projection().reason, KPI_PROJECTION_REASONS.NO_MONTH);
  assert.equal(kpi.totals().state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.totals().revenueMinorUnits, null);

  // Fixed monthly cost with zero rides is a real available bucket with negative profit.
  const cost = kpi.applyCost({
    costId: 'fixed-m0',
    tick: 100,
    amountMinorUnits: 240_000,
    kind: KPI_COST_KINDS.FIXED,
  });
  assert.equal(cost.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const realMonth = kpi.readMonth(100);
  assert.equal(realMonth.state, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(realMonth.revenueMinorUnits, 0);
  assert.equal(realMonth.completedRides, 0);
  assert.equal(realMonth.failedRides, 0);
  assert.equal(realMonth.cancelledRides, 0);
  assert.equal(realMonth.terminalRides, 0);
  assert.equal(realMonth.reviewCount, 0);
  assert.equal(realMonth.ratingSum, 0);
  assert.deepEqual(realMonth.ratingHistogram, [0, 0, 0, 0, 0, 0]);
  assert.equal(realMonth.meanRating, null);
  assert.equal(realMonth.ratingState, KPI_RATING_STATES.UNAVAILABLE);
  assert.equal(realMonth.ratingUnavailableReason, KPI_RATING_UNAVAILABLE_REASONS.NO_REVIEWS);
  assert.equal(realMonth.meanRatingMetric.reason, 'NO_REVIEWS');
  assert.equal(realMonth.costMinorUnits, 240_000);
  assert.equal(realMonth.fixedCostMinorUnits, 240_000);
  assert.equal(realMonth.variableCostMinorUnits, 0);
  assert.equal(realMonth.profitMinorUnits, -240_000);
  assert.equal(realMonth.profitIsNegative, true);
  assert.equal(realMonth.exposureState, KPI_EXPOSURE_STATES.NO_EXPOSURE);
  // A different absent month remains NO_DATA, not zero.
  const otherMonth = kpi.readMonth(MONTH);
  assert.equal(otherMonth.state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(otherMonth.revenueMinorUnits, null);
  // History slot 0 is the real bucket; project at a later tick.
  kpi.setTick(DAY);
  const projection = kpi.projection();
  assert.equal(projection.realizedRevenueState, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(projection.realizedRevenueMinorUnits, 0);
  assert.equal(projection.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.ok(projection.reasons.includes(KPI_PROJECTION_REASONS.FEW_RIDES));
  assert.ok(projection.reasons.includes(KPI_PROJECTION_REASONS.SHORT_EXPOSURE));
});

/* -------------------------------------------------------------------------- */
/* Settlement ledger integration                                              */
/* -------------------------------------------------------------------------- */

test('settlement ledger ingestion is incremental, idempotent and treats automatic refunds as embedded', () => {
  const { ledger, quote, settleQuoted } = makeEconomyFixture();
  const kpi = createKpiStore();

  quote('ride-1', 100);
  const settled1 = settleQuoted('ride-1', 100);
  assert.equal(settled1.status, 'SETTLED');
  const ingested1 = kpi.ingestSettlementResult(settled1);
  assert.equal(ingested1.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const fare1 = settled1.settlement.revenueMinorUnits;
  assert.ok(fare1 > 0);
  let month = kpi.getMonth(100);
  assert.equal(month.revenueMinorUnits, fare1);
  assert.equal(month.completedRides, 1);
  assert.equal(month.failedRides, 0);
  assert.equal(month.cancelledRides, 0);
  assert.equal(month.terminalRides, 1);
  assert.equal(month.service.plannedDistanceM, 2500);
  assert.equal(month.service.referenceDurationSeconds, 120);
  assert.equal(month.service.routeKnownRides, 1);
  assert.equal(month.service.collisionsState, KPI_RATING_STATES.UNAVAILABLE);

  // Duplicate delivery does not change any aggregate.
  const snapshotBefore = coreFingerprint(kpi);
  const duplicate1 = kpi.ingestSettlementResult(settled1);
  assert.equal(duplicate1.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(duplicate1.duplicate, true);
  const duplicate2 = kpi.applySettlement(settled1.settlement);
  assert.equal(duplicate2.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(duplicate2.conflict, false);
  const conflict = kpi.applySettlement({
    rideId: 'ride-1',
    state: 'FAILED',
    reason: 'TAXI_BLOCKED',
    tick: 100,
    revenueMinorUnits: 0,
  });
  assert.equal(conflict.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(conflict.conflict, true);
  assert.equal(coreFingerprint(kpi), snapshotBefore);

  // FAILED ride: ledger revenue is zero with an automatic refund adjustment.
  quote('ride-2', 200);
  const failed = settleQuoted('ride-2', 200, {
    state: 'FAILED',
    reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
  });
  assert.equal(failed.settlement.revenueMinorUnits, 0);
  assert.equal(failed.adjustments.length, 1);
  assert.equal(failed.adjustments[0].automatic, true);
  const ingestedFailed = kpi.ingestSettlementResult(failed);
  assert.equal(ingestedFailed.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  // Automatic refund must not be subtracted again; it is embedded in 0 revenue.
  const refundSkipped = kpi.applyAdjustment(failed.adjustments[0]);
  assert.equal(refundSkipped.status, KPI_OUTCOME_STATUSES.SKIPPED);
  assert.equal(refundSkipped.reason, KPI_RESULT_REASONS.AUTOMATIC_REFUND_EMBEDDED);
  month = kpi.getMonth(200);
  assert.equal(month.revenueMinorUnits, fare1);
  assert.equal(month.completedRides, 1);
  assert.equal(month.failedRides, 1);
  assert.equal(month.cancelledRides, 0);
  assert.equal(month.terminalRides, 2);

  // Cancelled without passenger is zero net revenue; with passenger only service fee.
  quote('ride-3', 300);
  const cancelledNoPassenger = settleQuoted('ride-3', 300, {
    state: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED,
    passengerAboard: false,
  });
  assert.equal(cancelledNoPassenger.settlement.revenueMinorUnits, 0);
  assert.equal(kpi.ingestSettlementResult(cancelledNoPassenger).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  quote('ride-4', 400);
  const cancelledWithPassenger = settleQuoted('ride-4', 400, {
    state: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    passengerAboard: true,
  });
  const serviceFee = cancelledWithPassenger.settlement.revenueMinorUnits;
  assert.ok(serviceFee > 0);
  assert.equal(kpi.ingestSettlementResult(cancelledWithPassenger).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  month = kpi.getMonth(400);
  assert.equal(month.revenueMinorUnits, fare1 + serviceFee);
  assert.equal(month.completedRides, 1);
  assert.equal(month.failedRides, 1);
  assert.equal(month.cancelledRides, 2);
  assert.equal(month.terminalRides, 4);

  // Explicit manual adjustment is applied at its own tick and referenced.
  const adjusted = ledger.applyAdjustment({
    adjustmentId: 'adj-1',
    rideId: 'ride-1',
    amountMinorUnits: -5000,
    cause: 'GOODWILL_CREDIT',
    tick: 500,
  });
  assert.equal(adjusted.status, 'ADJUSTED');
  const ingestAdj = kpi.ingestAdjustmentResult(adjusted);
  assert.equal(ingestAdj.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const dupAdj = kpi.ingestAdjustmentResult(adjusted);
  assert.equal(dupAdj.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  const dupAdjDirect = kpi.applyAdjustment(adjusted.adjustment);
  assert.equal(dupAdjDirect.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  expectKpiError(
    () => kpi.applyAdjustment({ ...adjusted.adjustment, amountMinorUnits: -4000 }),
    KPI_ERROR_REASONS.ADJUSTMENT_ID_CONFLICT,
  );
  month = kpi.getMonth(500);
  assert.equal(month.revenueMinorUnits, fare1 + serviceFee - 5000);
  assert.equal(kpi.totals().revenueMinorUnits, fare1 + serviceFee - 5000);
  assert.equal(kpi.totals().completedRides, 1);
  assert.equal(kpi.totals().failedRides, 1);
  assert.equal(kpi.totals().cancelledRides, 2);
  assert.equal(kpi.totals().terminalRides, 4);
  const adjResult = ledger.applyAdjustment({
    adjustmentId: 'adj-bad',
    rideId: 'missing-ride',
    amountMinorUnits: -100,
    cause: 'GOODWILL_CREDIT',
    tick: 550,
  });
  assert.equal(adjResult.status, 'REJECTED');
  const adjRejected = kpi.ingestAdjustmentResult(adjResult);
  assert.equal(adjRejected.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(adjRejected.reason, KPI_RESULT_REASONS.SETTLEMENT_NOT_FOUND);

  // Skipped scenario reset and rejected civilians/missing quotes change nothing.
  const beforeNoise = coreFingerprint(kpi);
  quote('ride-reset', 600);
  const reset = settleQuoted('ride-reset', 600, {
    state: 'FAILED',
    reason: RIDE_FAILURE_REASONS.SCENARIO_RESET,
  });
  assert.equal(reset.status, 'SKIPPED');
  assert.equal(kpi.ingestSettlementResult(reset).status, KPI_OUTCOME_STATUSES.SKIPPED);
  assert.equal(kpi.ingestSettlementResult(reset).reason, KPI_RESULT_REASONS.SCENARIO_RESET);
  const civilian = ledger.settle({
    rideId: 'ride-civ',
    state: 'COMPLETED',
    tick: 650,
    passengerAboard: true,
    vehicleKind: 'CIVILIAN',
  });
  assert.equal(civilian.status, 'REJECTED');
  const kpiCivilian = kpi.ingestSettlementResult(civilian);
  assert.equal(kpiCivilian.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(kpiCivilian.reason, KPI_RESULT_REASONS.CIVILIAN_REJECTED);
  const kpiCivilianDirect = kpi.applySettlement({
    rideId: 'ride-civ2',
    state: 'COMPLETED',
    tick: 660,
    revenueMinorUnits: 5000,
    vehicleKind: 'CIVILIAN',
  });
  assert.equal(kpiCivilianDirect.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(kpiCivilianDirect.reason, KPI_RESULT_REASONS.CIVILIAN_REJECTED);
  const missingQuote = ledger.settle({
    rideId: 'ride-noquote',
    state: 'COMPLETED',
    tick: 670,
    passengerAboard: true,
  });
  assert.equal(missingQuote.status, 'REJECTED');
  assert.equal(missingQuote.reason, 'QUOTE_MISSING');
  const kpiMissingQuote = kpi.ingestSettlementResult(missingQuote);
  assert.equal(kpiMissingQuote.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(kpiMissingQuote.reason, KPI_RESULT_REASONS.QUOTE_MISSING);
  assert.equal(coreFingerprint(kpi), beforeNoise);

  const stats = kpi.stats();
  assert.equal(stats.historyScans, 0);
  assert.equal(stats.counters.settlementsAccepted, 4);
  assert.equal(stats.counters.settlementDuplicates, 3);
  assert.equal(stats.counters.adjustmentsSkipped, 1);
  assert.equal(stats.counters.adjustmentsAccepted, 1);
  assert.ok(stats.readCounters.historyScans === 0 && stats.readCounters.ledgerScans === 0);
});

test('adjustment in a later month records at its own tick without rewriting original bucket', () => {
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('r1', 1000, 50_000));
  const month0Id = kpi.getMonth(1000).periodId;
  const original = canonicalJSON(kpi.snapshot().buckets.months.find((b) => b.periodId === month0Id));
  kpi.applyAdjustment({
    adjustmentId: 'late-refund',
    rideId: 'r1',
    amountMinorUnits: -10_000,
    tick: MONTH + 100,
    cause: 'EXPLICIT_REFUND',
  });
  assert.equal(kpi.getMonth(1000).revenueMinorUnits, 50_000);
  const later = kpi.getMonth(MONTH + 100);
  assert.equal(later.revenueMinorUnits, -10_000);
  assert.equal(later.profitMinorUnits, -10_000);
  const afterOriginal = canonicalJSON(kpi.snapshot().buckets.months.find((b) => b.periodId === month0Id));
  assert.equal(afterOriginal, original);
  assert.equal(kpi.totals().revenueMinorUnits, 40_000);
});

/* -------------------------------------------------------------------------- */
/* Reviews, exact mean, service evidence, markers                             */
/* -------------------------------------------------------------------------- */

test('review ingestion is delta-only on reissue and checks exact ratingSum/reviewCount averages', () => {
  const reviewStore = createReviewStore();
  const kpi = createKpiStore();
  const controlIntervals = [
    { mode: 'MANUAL', startTick: 100, endTick: 200 },
    { mode: 'AUTO', startTick: 0, endTick: 100 },
  ];
  const profileVersions = [
    { profileId: 'fleet-profile', versionId: 'v3', checksum: 'abc123', activatedTick: 50 },
    'shared-profile@v1',
  ];
  const first = reviewStore.recordReview(reviewInput('ride-review-1', 1000, {
    controlIntervals,
    profileVersions,
    incidents: [{ incidentId: 'inc-1', kind: 'COLLISION', tick: 900 }],
    blockedSeconds: 60,
  }));
  assert.equal(first.status, 'RECORDED');
  const firstRating = first.review.rating;
  const ingested = kpi.ingestReviewResult(first);
  assert.equal(ingested.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(ingested.delta.reviewCountDelta, 1);
  let month = kpi.getMonth(1000);
  assert.equal(month.reviewCount, 1);
  assert.equal(month.ratingSum, firstRating);
  assert.equal(month.ratingHistogram[firstRating], 1);
  assert.equal(month.ratingHistogram.reduce((a, b) => a + b, 0), 1);
  assert.equal(month.meanRating, firstRating);
  assert.equal(month.meanRatingMetric.state, KPI_RATING_STATES.AVAILABLE);
  assert.equal(month.meanRatingMetric.sampleSize, 1);
  assert.equal(month.profileActivationMarkers.length, 2);
  const fleetMarker = month.profileActivationMarkers.find((marker) => marker.profileId === 'fleet-profile');
  assert.equal(fleetMarker.markerId, 'profile-activation:fleet-profile:v3:50');
  assert.equal(fleetMarker.versionId, 'v3');
  assert.equal(fleetMarker.checksum, 'abc123');
  assert.equal(fleetMarker.source, 'REVIEW');
  assert.ok(month.profileActivationMarkers.some((marker) => marker.profileId === 'shared-profile@v1'));
  assert.equal(month.controlIntervals.length, 2);
  assert.ok(month.controlIntervals.some((interval) => interval.mode === 'AUTO'));
  assert.equal(month.service.collisions, 1);
  assert.equal(month.service.collisionEvidenceReviews, 1);
  assert.equal(month.service.collisionsState, KPI_RATING_STATES.AVAILABLE);
  assert.equal(month.service.blockedSeconds, 60);
  assert.equal(month.service.blockedEvidenceReviews, 1);
  assert.equal(month.service.blockedState, KPI_RATING_STATES.AVAILABLE);

  // Duplicate result or review record does not double aggregate.
  const beforeDup = coreFingerprint(kpi);
  assert.equal(kpi.ingestReviewResult(first).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(kpi.applyReview(first.review).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(coreFingerprint(kpi), beforeDup);

  // Acknowledged historical reissue applies only the delta to the original bucket.
  const harsherModel = createReviewModel({
    reviewModelVersion: 'reviews-kpi-v2',
    preferenceMin: -2,
    preferenceMax: -1,
  });
  const reissued = reviewStore.reissueReview({
    rideId: 'ride-review-1',
    tick: 2000,
    acknowledgeModelChange: true,
    model: harsherModel,
  });
  assert.equal(reissued.status, 'REISSUED');
  assert.notEqual(reissued.review.rating, first.review.rating);
  assert.equal(reissued.delta.reviewCountDelta, 0);
  const ingestedReissue = kpi.ingestReviewResult(reissued);
  assert.equal(ingestedReissue.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  month = kpi.getMonth(2000);
  assert.equal(month.reviewCount, 1);
  assert.equal(month.ratingSum, reissued.review.rating);
  assert.equal(month.meanRating, reissued.review.rating);
  assert.equal(month.ratingHistogram[reissued.review.rating], 1);
  assert.equal(month.ratingHistogram[first.review.rating], 0);
  assert.equal(kpi.totals().reviewCount, 1);
  assert.equal(kpi.totals().ratingSum, reissued.review.rating);
  // Reissue keeps profile/control evidence and service facts without double-counting.
  assert.equal(month.service.collisions, 1);
  assert.equal(month.service.collisionEvidenceReviews, 1);
  assert.equal(month.profileActivationMarkers.length, 2);
  assert.equal(month.controlIntervals.length, 2);

  // Replaying the same revision and an older revision do not double-apply.
  const beforeStale = coreFingerprint(kpi);
  assert.equal(kpi.ingestReviewResult(reissued).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  const staleRevision = kpi.applyReview({ ...first.review, updatedTick: 2500 });
  assert.equal(staleRevision.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(staleRevision.reason, KPI_RESULT_REASONS.STALE_REVIEW_REVISION);
  assert.equal(coreFingerprint(kpi), beforeStale);
  const conflictSameRev = kpi.applyReview({
    rideId: 'ride-review-1',
    rating: 1,
    revision: 2,
    tick: 1000,
    updatedTick: 2600,
  });
  assert.equal(conflictSameRev.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(conflictSameRev.conflict, true);
  assert.equal(coreFingerprint(kpi), beforeStale);

  // Skipped and rejected source results do not invent reviews.
  const skipped = reviewStore.recordReview(reviewInput('ride-nopass', 3000, { passengerAboard: false }));
  assert.equal(skipped.status, 'SKIPPED');
  const kpiSkipped = kpi.ingestReviewResult(skipped);
  assert.equal(kpiSkipped.status, KPI_OUTCOME_STATUSES.SKIPPED);
  assert.equal(kpiSkipped.reason, KPI_RESULT_REASONS.NO_PASSENGER);
  const rejected = reviewStore.recordReview(reviewInput('ride-civ', 3100, { vehicleKind: 'CIVILIAN' }));
  assert.equal(rejected.status, 'REJECTED');
  const kpiRejected = kpi.ingestReviewResult(rejected);
  assert.equal(kpiRejected.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(kpiRejected.reason, KPI_RESULT_REASONS.CIVILIAN_REJECTED);
  assert.equal(kpi.totals().reviewCount, 1);
  assert.equal(kpi.stats().counters.reviewReissuesApplied, 1);
});

test('review result REJECTED/SKIPPED closed mapping and delta validation', () => {
  const kpi = createKpiStore();
  const rejected = kpi.ingestReviewResult({
    status: 'REJECTED',
    reason: 'ACKNOWLEDGEMENT_REQUIRED',
    rideId: 'r1',
  });
  assert.equal(rejected.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(rejected.reason, KPI_RESULT_REASONS.ACKNOWLEDGEMENT_REQUIRED);
  const skipped = kpi.ingestReviewResult({
    status: 'SKIPPED',
    reason: 'SCENARIO_RESET',
    rideId: 'r2',
  });
  assert.equal(skipped.status, KPI_OUTCOME_STATUSES.SKIPPED);
  assert.equal(skipped.reason, KPI_RESULT_REASONS.SCENARIO_RESET);
  const unknownSkipped = kpi.ingestReviewResult({
    status: 'SKIPPED',
    reason: 'SOMETHING_ELSE',
    rideId: 'r3',
  });
  assert.equal(unknownSkipped.reason, KPI_RESULT_REASONS.SOURCE_SKIPPED);
  expectKpiError(
    () => kpi.ingestReviewResult({ status: 'WHAT', rideId: 'r4' }),
    KPI_ERROR_REASONS.INVALID_REVIEW_RESULT,
  );
  const missingState = kpi.applyReview({ rideId: 'r5', rating: 5, tick: 10, revision: 2 });
  assert.equal(missingState.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(missingState.reason, KPI_RESULT_REASONS.REVIEW_STATE_MISSING);
});

/* -------------------------------------------------------------------------- */
/* Exact totals and no average of averages                                    */
/* -------------------------------------------------------------------------- */

test('totals and window aggregates sum ratingSum/reviewCount exactly, never averaging means', () => {
  const kpi = monthlySeriesStore();
  const month0 = kpi.getMonth(1000);
  const month1 = kpi.getMonth(MONTH + 1000);
  const month2 = kpi.getMonth(2 * MONTH + 100);
  assert.equal(month0.meanRating, 5);
  assert.equal(month1.meanRating, 3); // (2 + 4) / 2
  assert.equal(month2.state, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(month2.revenueMinorUnits, 0);
  assert.equal(month2.profitMinorUnits, -500_000);
  assert.equal(month2.profitIsNegative, true);
  assert.equal(month2.ratingUnavailableReason, KPI_RATING_UNAVAILABLE_REASONS.NO_REVIEWS);

  const totals = kpi.totals();
  assert.equal(totals.state, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(totals.reviewCount, 3);
  assert.equal(totals.ratingSum, 11);
  assert.equal(totals.meanRating, 11 / 3);
  assert.notEqual(totals.meanRating, (5 + 3) / 2);
  assert.deepEqual(totals.ratingHistogram, [0, 0, 1, 0, 1, 1]);
  assert.equal(totals.revenueMinorUnits, 300_000);
  assert.equal(totals.costMinorUnits, 500_000);
  assert.equal(totals.profitMinorUnits, -200_000);
  assert.equal(totals.profitIsNegative, true);
  assert.equal(totals.completedRides, 3);
  assert.equal(totals.terminalRides, 3);
  assert.equal(totals.meanRatingMetric.value, 11 / 3);
  assert.equal(totals.historyScans, 0);

  const history = kpi.monthHistory({ window: 12, endTick: 2 * MONTH + 100 });
  assert.equal(history.entries.length, 3);
  assert.equal(history.noDataCount, 0);
  const aggregated = aggregateBuckets(history.entries);
  assert.equal(aggregated.reviewCount, 3);
  assert.equal(aggregated.ratingSum, 11);
  assert.equal(aggregated.meanRating, 11 / 3);
  assert.equal(aggregated.state, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(aggregated.historyScans, 0);
  assert.equal(aggregated.noDataCount, 0);
  assert.equal(aggregated.includedCount, 3);

  const windowTotals = kpi.windowTotals({ kind: KPI_PERIOD_KINDS.MONTH, window: 3, endTick: 2 * MONTH + 100 });
  assert.equal(windowTotals.reviewCount, 3);
  assert.equal(windowTotals.meanRating, 11 / 3);
  assert.equal(windowTotals.profitMinorUnits, -200_000);
  assert.equal(windowTotals.bucketCount, 3);

  // NO_DATA months are skipped; all-NO_DATA input is NO_DATA, not zero.
  const noData = kpi.readMonth(3 * MONTH);
  assert.equal(noData.state, KPI_BUCKET_STATES.NO_DATA);
  const mixed = aggregateBuckets([noData, ...history.entries]);
  assert.equal(mixed.includedCount, 3);
  assert.equal(mixed.noDataCount, 1);
  assert.equal(mixed.meanRating, 11 / 3);
  const allMissing = aggregateBuckets([noData, kpi.readMonth(4 * MONTH)]);
  assert.equal(allMissing.state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(allMissing.revenueMinorUnits, null);
  assert.equal(allMissing.meanRating, null);
  assert.equal(allMissing.meanRatingMetric.reason, 'NO_DATA');
});

test('reads are bounded: cumulative totals do not read buckets; history windows are capped', () => {
  const kpi = monthlySeriesStore();
  const before = kpi.stats().readCounters;
  assert.equal(before.bucketReads, 0);
  kpi.totals();
  kpi.totals();
  const afterTotals = kpi.stats().readCounters;
  assert.equal(afterTotals.bucketReads, 0);
  assert.equal(afterTotals.cumulativeTotalsReads, 2);
  assert.equal(afterTotals.historyScans, 0);
  assert.equal(afterTotals.ledgerScans, 0);
  assert.equal(afterTotals.reviewScans, 0);

  const history = kpi.monthHistory({ window: 2, endTick: 2 * MONTH + 100 });
  assert.equal(history.entries.length, 2);
  assert.equal(history.totalElapsedPeriods, 3);
  assert.equal(history.startIndex, 1);
  assert.equal(history.presentCount, 2);
  assert.equal(kpi.stats().readCounters.bucketReads, 2);
  assert.equal(kpi.monthHistory({ window: 24, endTick: 2 * MONTH + 100 }).entries.length, 3);
  expectKpiError(
    () => kpi.monthHistory({ window: 25 }),
    KPI_ERROR_REASONS.INVALID_HISTORY_WINDOW,
  );
  expectKpiError(
    () => kpi.dayHistory({ window: 513 }),
    KPI_ERROR_REASONS.INVALID_HISTORY_WINDOW,
  );
});

/* -------------------------------------------------------------------------- */
/* Exposure and projection                                                    */
/* -------------------------------------------------------------------------- */

test('exposure splits across boundaries and marks uncertified exposure NOT_CERTIFIED', () => {
  const kpi = createKpiStore();
  const result = kpi.recordExposure({ fromTick: DAY - 1000, toTick: DAY + 2000 });
  assert.equal(result.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(result.ticks, 3000);
  assert.equal(result.certified, true);
  assert.equal(result.dayPeriodIds.length, 2);
  assert.equal(result.monthPeriodIds.length, 1);
  assert.equal(kpi.readDay(DAY - 1000).exposureTicks, 1000);
  assert.equal(kpi.readDay(DAY + 1000).exposureTicks, 2000);
  assert.equal(kpi.readMonth(0).exposureTicks, 3000);
  assert.equal(kpi.readMonth(0).exposureSeconds, 25);
  assert.equal(kpi.readMonth(0).exposureState, KPI_EXPOSURE_STATES.CERTIFIED);
  assert.equal(kpi.totals().exposureTicks, 3000);
  assert.equal(kpi.totals().exposureSeconds, 25);

  // Duplicate of the last step interval is a no-op duplicate.
  const step1 = kpi.recordExposureStep(DAY + 2000);
  assert.equal(step1.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const step1Dup = kpi.recordExposureStep(DAY + 2000);
  assert.equal(step1Dup.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(kpi.totals().exposureTicks, 3001);
});

test('exposure duplicate ids, overlap, interval limit and uncertified flags', () => {
  const kpi = createKpiStore();
  const first = kpi.recordExposure({
    exposureId: 'exp-1',
    fromTick: 0,
    toTick: 10,
  });
  assert.equal(first.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(kpi.recordExposure({ exposureId: 'exp-1', fromTick: 0, toTick: 10 }).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  expectKpiError(
    () => kpi.recordExposure({ exposureId: 'exp-1', fromTick: 0, toTick: 11 }),
    KPI_ERROR_REASONS.EXPOSURE_ID_CONFLICT,
  );
  expectKpiError(
    () => kpi.recordExposure({ fromTick: 5, toTick: 15 }),
    KPI_ERROR_REASONS.EXPOSURE_OVERLAP,
  );
  const certifiedRide = kpi.recordExposure({
    rideId: 'ride-exp',
    fromTick: 10,
    toTick: 20,
    source: KPI_EXPOSURE_SOURCES.CERTIFIED_RIDE,
  });
  assert.equal(certifiedRide.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(
    kpi.recordExposure({
      rideId: 'ride-exp',
      fromTick: 10,
      toTick: 20,
      source: KPI_EXPOSURE_SOURCES.CERTIFIED_RIDE,
    }).status,
    KPI_OUTCOME_STATUSES.DUPLICATE,
  );
  // A gap is allowed; overlapping an old interval is rejected.
  assert.equal(kpi.recordExposure({ fromTick: 25, toTick: 30 }).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  expectKpiError(() => kpi.recordExposure({ fromTick: 20, toTick: 26 }), KPI_ERROR_REASONS.EXPOSURE_OVERLAP);

  // Uncertified exposure marks the bucket NOT_CERTIFIED and is not fabricated.
  const small = createKpiStore();
  small.recordExposure({ fromTick: 0, toTick: 36_000, certified: false });
  const day = small.readDay(0);
  assert.equal(day.exposureTicks, 0);
  assert.equal(day.exposureSeconds, 0);
  assert.equal(day.exposureUncertifiedTicks, 36_000);
  assert.equal(day.exposureUncertifiedCount, 1);
  assert.equal(day.exposureState, KPI_EXPOSURE_STATES.NOT_CERTIFIED);
  assert.equal(day.exposureReason, KPI_EXPOSURE_REASONS.NOT_CERTIFIED);
  assert.equal(small.totals().exposureTicks, 0);
  assert.equal(small.totals().exposureState, KPI_EXPOSURE_STATES.NOT_CERTIFIED);

  // Intervals spanning more than the configured day capacity are refused.
  const tiny = createKpiStore({ clockConfig: SMALL_CLOCK, maxDays: 1 });
  expectKpiError(
    () => tiny.recordExposure({ fromTick: 0, toTick: 240 }),
    KPI_ERROR_REASONS.EXPOSURE_INTERVAL_TOO_LARGE,
  );
});

test('monthly projection enforces thresholds, reports reasons and never replaces realized revenue', () => {
  // Exactly at thresholds with 10 rides and 36,000 certified exposure ticks.
  const kpi = createKpiStore();
  for (let index = 0; index < 10; index += 1) {
    const result = kpi.applySettlement(
      settlement(`ride-${index}`, 100 + index * 10, 12_000, { acceptedTariff: undefined }),
    );
    assert.equal(result.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  }
  kpi.recordExposure({ fromTick: 0, toTick: KPI_PROJECTION_MIN_EXPOSURE_TICKS });
  kpi.setTick(10 * DAY); // 10 observed days = 1,440,000 ticks
  const projection = kpi.projection();
  assert.equal(projection.state, KPI_PROJECTION_STATES.AVAILABLE);
  assert.equal(projection.reason, null);
  assert.deepEqual(projection.reasons, []);
  assert.equal(projection.realizedRevenueState, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(projection.realizedRevenueMinorUnits, 120_000);
  assert.equal(projection.realizedRevenue.value, 120_000);
  assert.equal(projection.projectedMonthlyRevenueMinorUnits, 360_000); // 120k / 10d * 30d
  assert.equal(projection.projectedMonthlyRevenue.value, 360_000);
  assert.equal(projection.replacesRealizedRevenue, false);
  assert.equal(projection.realizedRevenueMinorUnits, kpi.readMonth(10 * DAY).revenueMinorUnits);
  assert.equal(projection.completeness, KPI_COMPLETENESS.PARTIAL);
  assert.equal(projection.partial, true);
  assert.equal(projection.comparableAsFullMonth, false);
  assert.equal(projection.partialNoteCode, 'PARTIAL_MONTH_OBSERVED_ONLY');
  assert.equal(projection.observedTicks, 10 * DAY);
  assert.equal(projection.observedDays, 10);
  assert.equal(projection.observedSeconds, 10 * 1200);
  assert.equal(projection.observed.terminalRides, 10);
  assert.equal(projection.observed.exposureTicks, 36_000);
  assert.deepEqual(projection.thresholds, {
    minTerminalRides: 10,
    minExposureSeconds: 300,
    minExposureTicks: 36_000,
    roundingMode: 'HALF_UP',
  });
  assert.deepEqual(projection.missing, []);
  // Realized monthly revenue read remains the unprojected value.
  assert.equal(kpi.readMonth(10 * DAY).revenueMinorUnits, 120_000);
  assert.equal(kpi.totals().revenueMinorUnits, 120_000);

  // 9 rides with sufficient exposure -> FEW_RIDES.
  const fewRides = createKpiStore();
  for (let index = 0; index < 9; index += 1) {
    fewRides.applySettlement(settlement(`fr-${index}`, 100 + index, 10_000));
  }
  fewRides.recordExposure({ fromTick: 0, toTick: 36_000 });
  fewRides.setTick(DAY);
  const few = fewRides.projection();
  assert.equal(few.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(few.reason, KPI_PROJECTION_REASONS.FEW_RIDES);
  assert.deepEqual(few.reasons, [KPI_PROJECTION_REASONS.FEW_RIDES]);
  assert.equal(few.projectedMonthlyRevenueMinorUnits, null);
  assert.equal(few.realizedRevenueMinorUnits, 90_000);
  assert.equal(few.realizedRevenueState, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(few.missing.length, 1);
  assert.equal(few.missing[0].reason, KPI_PROJECTION_REASONS.FEW_RIDES);
  assert.equal(few.missing[0].observed, 9);
  assert.equal(few.missing[0].required, 10);

  // 10 rides with 35,999 exposure ticks -> SHORT_EXPOSURE with minimum shown.
  const short = createKpiStore();
  for (let index = 0; index < 10; index += 1) {
    short.applySettlement(settlement(`sr-${index}`, 100 + index, 10_000));
  }
  short.recordExposure({ fromTick: 0, toTick: 35_999 });
  short.setTick(DAY);
  const shortProjection = short.projection();
  assert.equal(shortProjection.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(shortProjection.reason, KPI_PROJECTION_REASONS.SHORT_EXPOSURE);
  assert.equal(shortProjection.missing.length, 1);
  assert.equal(shortProjection.missing[0].requiredTicks, 36_000);
  assert.equal(shortProjection.missing[0].requiredSeconds, 300);
  assert.equal(shortProjection.missing[0].observed, 35_999);
  assert.equal(shortProjection.projectedMonthlyRevenueMinorUnits, null);
  assert.equal(shortProjection.realizedRevenueMinorUnits, 100_000);

  // Both thresholds missing reports both reasons and FEW_RIDES primary.
  const both = createKpiStore();
  both.applySettlement(settlement('one', 100, 10_000));
  both.setTick(DAY);
  const bothProjection = both.projection();
  assert.equal(bothProjection.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(bothProjection.reason, KPI_PROJECTION_REASONS.FEW_RIDES);
  assert.deepEqual(bothProjection.reasons, ['FEW_RIDES', 'SHORT_EXPOSURE']);
  assert.equal(bothProjection.missing.length, 2);
  assert.equal(bothProjection.reasons.includes('SHORT_EXPOSURE'), true);

  // No month bucket -> NO_MONTH with realized NO_DATA.
  const empty = createKpiStore();
  empty.setTick(DAY);
  const noMonth = empty.projection();
  assert.equal(noMonth.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(noMonth.reason, KPI_PROJECTION_REASONS.NO_MONTH);
  assert.deepEqual(noMonth.reasons, ['NO_MONTH']);
  assert.equal(noMonth.realizedRevenueState, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(noMonth.realizedRevenueMinorUnits, null);
  assert.equal(noMonth.projectedMonthlyRevenueMinorUnits, null);

  // HALF_UP rounding of the projection rate.
  const rounded = createKpiStore();
  for (let index = 0; index < 10; index += 1) {
    rounded.applySettlement(settlement(`round-${index}`, 100 + index, index === 0 ? 3 : 0));
  }
  rounded.recordExposure({ fromTick: 0, toTick: 36_000 });
  rounded.setTick(20 * DAY); // ratio 30/20 = 1.5 -> 3 * 1.5 = 4.5 -> 5
  const roundedProjection = rounded.projection();
  assert.equal(roundedProjection.state, KPI_PROJECTION_STATES.AVAILABLE);
  assert.equal(roundedProjection.projectedMonthlyRevenueMinorUnits, 5);
  assert.equal(roundedProjection.realizedRevenueMinorUnits, 3);

  // Exposure threshold is based on certified ticks: 35999 certified plus uncertified fails.
  const uncertified = createKpiStore();
  for (let index = 0; index < 10; index += 1) {
    uncertified.applySettlement(settlement(`u-${index}`, 100 + index, 10_000));
  }
  uncertified.recordExposure({ fromTick: 0, toTick: 36_000, certified: false });
  uncertified.setTick(DAY);
  const uncertifiedProjection = uncertified.projection();
  assert.equal(uncertifiedProjection.state, KPI_PROJECTION_STATES.INSUFFICIENT_DATA);
  assert.equal(uncertifiedProjection.reason, KPI_PROJECTION_REASONS.SHORT_EXPOSURE);
  assert.equal(uncertifiedProjection.observed.exposureTicks, 0);
});

/* -------------------------------------------------------------------------- */
/* Profile activation markers and control intervals                           */
/* -------------------------------------------------------------------------- */

test('profile activation markers and control intervals are retained, idempotent, bounded and non-retroactive', () => {
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('r1', 100, 50_000));
  const day0Before = canonicalJSON(kpi.readDay(0));
  const marker = kpi.applyProfileActivation({
    profileId: 'fleet',
    versionId: 'v2',
    checksum: 'chk-2',
    activatedTick: DAY + 50,
    tick: DAY + 200,
  });
  assert.equal(marker.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(marker.markerId, `profile-activation:fleet:v2:${DAY + 50}`);
  const day1 = kpi.getDay(DAY + 200);
  assert.equal(day1.revenueMinorUnits, 0);
  assert.equal(day1.profileActivationMarkers.length, 1);
  assert.equal(day1.profileActivationMarkers[0].profileId, 'fleet');
  assert.equal(day1.profileActivationMarkers[0].source, 'PROFILE_ACTIVATION');
  assert.equal(day1.profileActivationMarkers[0].recordedTick, DAY + 200);
  const month = kpi.getMonth(DAY + 200);
  assert.equal(month.revenueMinorUnits, 50_000);
  assert.equal(month.profileActivationMarkers.length, 1);
  const dup = kpi.applyProfileActivation({
    profileId: 'fleet',
    versionId: 'v2',
    checksum: 'chk-2',
    activatedTick: DAY + 50,
    tick: DAY + 250,
  });
  assert.equal(dup.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(kpi.getMonth(DAY + 250).profileActivationMarkers.length, 1);
  // Same marker identity with different checksum conflicts.
  expectKpiError(
    () => kpi.applyProfileActivation({
      profileId: 'fleet',
      versionId: 'v2',
      checksum: 'other',
      activatedTick: DAY + 50,
      tick: DAY + 260,
    }),
    KPI_ERROR_REASONS.MARKER_ID_CONFLICT,
  );
  const interval = kpi.applyControlInterval({
    mode: 'MANUAL',
    startTick: 100,
    endTick: 200,
    tick: DAY + 300,
  });
  assert.equal(interval.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(kpi.recordProfileActivation, kpi.applyProfileActivation);
  assert.equal(kpi.applyControlInterval({
    mode: 'MANUAL',
    startTick: 100,
    endTick: 200,
    tick: DAY + 300,
  }).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  const afterMarkers = kpi.getMonth(DAY + 300);
  assert.equal(afterMarkers.controlIntervals.length, 1);
  assert.equal(afterMarkers.controlIntervals[0].mode, 'MANUAL');
  // Previous day bucket read at tick 0 is unchanged by later markers.
  assert.equal(canonicalJSON(kpi.readDay(0)), day0Before);
  // Prior bucket values were not rewritten by later profile/control events.
  assert.equal(afterMarkers.revenueMinorUnits, 50_000);
  expectKpiError(
    () => kpi.applyControlInterval({ mode: 'INVALID', startTick: 0, endTick: 10, tick: DAY + 400 }),
    KPI_ERROR_REASONS.INVALID_CONTROL_INTERVAL,
  );

  // Bounded per-bucket marker/interval capacity evicts oldest FIFO.
  const bounded = createKpiStore({ maxMarkersPerBucket: 2, maxControlIntervalsPerBucket: 2 });
  for (let index = 0; index < 3; index += 1) {
    const accepted = bounded.applyProfileActivation({
      profileId: 'fleet',
      versionId: `v${index + 1}`,
      activatedTick: 10 + index,
      tick: 100 + index,
    });
    assert.equal(accepted.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  }
  const boundedMonth = bounded.getMonth(102);
  assert.equal(boundedMonth.profileActivationMarkers.length, 2);
  assert.deepEqual(
    boundedMonth.profileActivationMarkers.map((entry) => entry.versionId),
    ['v2', 'v3'],
  );
  assert.equal(bounded.stats().counters.markersEvicted, 2);
  for (let index = 0; index < 3; index += 1) {
    const accepted = bounded.applyControlInterval({
      mode: 'AUTO',
      startTick: index * 10,
      endTick: index * 10 + 5,
      tick: 200 + index,
    });
    assert.equal(accepted.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  }
  assert.equal(bounded.getMonth(200).controlIntervals.length, 2);
  assert.equal(bounded.stats().counters.controlIntervalsEvicted, 2);
});

/* -------------------------------------------------------------------------- */
/* Calendar reconfiguration and history selector                              */
/* -------------------------------------------------------------------------- */

test('reconfigure starts a new reporting series without rewriting prior buckets; reissues still update original bucket', () => {
  const reviewStore = createReviewStore();
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('old-ride', 1000, 100_000));
  const review = reviewStore.recordReview(reviewInput('old-ride', 1000));
  assert.equal(review.review.rating, 5);
  assert.equal(kpi.ingestReviewResult(review).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const oldDayBucketId = kpi.getDay(1000).periodId;
  const oldMonthBucketId = kpi.getMonth(1000).periodId;
  const oldBucketBefore = canonicalJSON(
    kpi.snapshot().buckets.months.find((bucket) => bucket.periodId === oldMonthBucketId),
  );

  const reconf = kpi.reconfigure({
    clockConfig: { daySeconds: 10, daysPerMonth: 2 },
    tick: 2000,
  });
  assert.equal(reconf.reconfigured, true);
  assert.equal(reconf.previous.epochIndex, 0);
  assert.equal(reconf.current.epochIndex, 1);
  assert.equal(kpi.getBucket(oldMonthBucketId).revenueMinorUnits, 100_000);

  // New event lands in the new series/calendar with separate bucket identity.
  kpi.applySettlement(settlement('new-ride', 2100, 50_000));
  const newDay = kpi.getDay(2100);
  const newMonth = kpi.getMonth(2100);
  assert.notEqual(newDay.periodId, oldDayBucketId);
  assert.notEqual(newMonth.periodId, oldMonthBucketId);
  assert.equal(newDay.startTick, 2000);
  assert.equal(newDay.endTick, 3200); // 10s day at 120 Hz
  assert.equal(newDay.dayTicks, 1200);
  assert.equal(newDay.daysPerMonth, 2);
  assert.equal(newMonth.startTick, 2000);
  assert.equal(newMonth.endTick, 4400);
  assert.equal(newMonth.revenueMinorUnits, 50_000);
  assert.equal(newMonth.configId.includes('10s:2d'), true);
  assert.equal(
    canonicalJSON(kpi.snapshot().buckets.months.find((bucket) => bucket.periodId === oldMonthBucketId)),
    oldBucketBefore,
  );

  // History selectors operate in the current series only (fresh epoch month 0).
  const history = kpi.monthHistory({ window: 12, endTick: 2100 });
  assert.equal(history.entries.length, 1);
  assert.equal(history.entries[0].periodId, newMonth.periodId);
  assert.equal(history.entries[0].monthNumber, 1);

  // Historical reissue reported after reconfigure still updates the original bucket.
  const harsherModel = createReviewModel({
    reviewModelVersion: 'reviews-kpi-v3',
    preferenceMin: -2,
    preferenceMax: -1,
  });
  const reissue = reviewStore.reissueReview({
    rideId: 'old-ride',
    tick: 3000,
    acknowledgeModelChange: true,
    model: harsherModel,
  });
  assert.equal(reissue.status, 'REISSUED');
  const applied = kpi.ingestReviewResult(reissue);
  assert.equal(applied.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const oldBucketAfter = kpi.getBucket(oldMonthBucketId);
  assert.equal(oldBucketAfter.reviewCount, 1);
  assert.equal(oldBucketAfter.ratingSum, reissue.review.rating);
  assert.equal(oldBucketAfter.ratingHistogram[reissue.review.rating], 1);
  assert.equal(oldBucketAfter.revenueMinorUnits, 100_000);
  assert.equal(kpi.getMonth(2100).reviewCount, 0); // new series untouched
  assert.equal(kpi.totals().reviewCount, 1);
  assert.equal(kpi.totals().ratingSum, reissue.review.rating);
  assert.equal(kpi.totals().revenueMinorUnits, 150_000);

  expectKpiError(
    () => kpi.reconfigure({}),
    KPI_ERROR_REASONS.CONFIG_UNCHANGED,
  );
  expectKpiError(
    () => kpi.reconfigure({ epochStartTick: 5000, tick: 4000 }),
    KPI_ERROR_REASONS.INVALID_TICK,
  );
  expectKpiError(
    () => kpi.reconfigure({ tick: 2500, epochIndex: 1 }),
    KPI_ERROR_REASONS.STALE_TICK,
  );
});

test('month and day history show only elapsed periods and fill gaps with NO_DATA', () => {
  const kpi = createKpiStore();
  // Fresh world shows one elapsed month slot, never 12 future slots.
  const fresh = kpi.monthHistory();
  assert.equal(fresh.entries.length, 1);
  assert.equal(fresh.entries[0].state, KPI_BUCKET_STATES.NO_DATA);
  // Advance to 5 days elapsed and record day 0 only; day history shows 5 slots.
  kpi.applySettlement(settlement('r0', 100, 1000));
  kpi.setTick(4 * DAY + 500);
  const days = kpi.dayHistory({ window: 30 });
  assert.equal(days.entries.length, 5);
  assert.equal(days.entries[0].state, KPI_BUCKET_STATES.AVAILABLE);
  assert.equal(days.entries[2].state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(days.presentCount, 1);
  assert.equal(days.noDataCount, 4);
  const lastDay = days.entries[4];
  assert.equal(lastDay.startTick, 4 * DAY);
  assert.equal(lastDay.completeness, KPI_COMPLETENESS.PARTIAL);
  assert.equal(lastDay.observedTicks, 500);
  // Month history window 12 on month 0 shows only 1 slot.
  assert.equal(kpi.monthHistory({ window: 12 }).entries.length, 1);
  // Advance to month 14 (index 14 -> 15 elapsed) and monthHistory window 12 shows last 12.
  kpi.setTick(14 * MONTH + 100);
  const months = kpi.monthHistory({ window: 12 });
  assert.equal(months.entries.length, 12);
  assert.equal(months.startIndex, 3);
  assert.equal(months.endIndex, 14);
  assert.equal(months.totalElapsedPeriods, 15);
  assert.equal(months.entries[0].state, KPI_BUCKET_STATES.NO_DATA);
});

/* -------------------------------------------------------------------------- */
/* Capacity, eviction, deletion, REFUSE policy                                */
/* -------------------------------------------------------------------------- */

test('FIFO capacity evicts oldest day/month buckets but cumulative totals survive', () => {
  const kpi = createKpiStore({
    clockConfig: SMALL_CLOCK,
    maxDays: 2,
    maxMonths: 2,
  });
  kpi.applySettlement(settlement('d0', 10, 100));
  kpi.applySettlement(settlement('d1', 130, 200));
  assert.equal(kpi.stats().retainedDays, 2);
  assert.equal(kpi.stats().retainedMonths, 1);
  const day0Id = kpi.readDay(10).periodId;
  assert.equal(kpi.readMonth(10).revenueMinorUnits, 300);

  // Third day evicts day 0; month 0 still retained.
  kpi.applySettlement(settlement('d2', 250, 300));
  assert.equal(kpi.stats().retainedDays, 2);
  assert.equal(kpi.stats().retainedMonths, 2);
  assert.equal(kpi.stats().counters.dayBucketsEvicted, 1);
  assert.equal(kpi.stats().lastEviction.kind, KPI_PERIOD_KINDS.DAY);
  assert.equal(kpi.stats().lastEviction.periodId, day0Id);
  assert.equal(kpi.stats().lastEviction.reason, 'CAPACITY');
  assert.equal(kpi.getBucket(day0Id), null);
  assert.equal(kpi.readDay(10).state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.readDay(130).revenueMinorUnits, 200);
  assert.equal(kpi.readDay(250).revenueMinorUnits, 300);
  assert.equal(kpi.readMonth(10).revenueMinorUnits, 300);
  assert.equal(kpi.totals().revenueMinorUnits, 600);

  // Third month evicts month 0 and another day evicts day 1.
  kpi.applySettlement(settlement('d4', 490, 400));
  assert.equal(kpi.stats().retainedDays, 2);
  assert.equal(kpi.stats().retainedMonths, 2);
  assert.equal(kpi.stats().counters.dayBucketsEvicted, 2);
  assert.equal(kpi.stats().counters.monthBucketsEvicted, 1);
  assert.equal(kpi.stats().lastEviction.kind, KPI_PERIOD_KINDS.MONTH);
  assert.equal(kpi.readMonth(10).state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.getMonth(10), null);
  assert.equal(kpi.totals().revenueMinorUnits, 1000);
  assert.equal(kpi.totals().completedRides, 4);
  assert.equal(kpi.snapshot().historyScans, 0);
});

test('late review reissue updates retained month when day evicted, refuses evicted month', () => {
  const kpi = createKpiStore({
    clockConfig: SMALL_CLOCK,
    maxDays: 1,
    maxMonths: 2,
  });
  kpi.applySettlement(settlement('r1', 10, 100));
  assert.equal(kpi.applyReview({ rideId: 'r1', rating: 5, tick: 10, updatedTick: 10 }).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  kpi.applySettlement(settlement('r2', 130, 200)); // evicts day 0; month 0 retained
  assert.equal(kpi.stats().retainedDays, 1);
  assert.equal(kpi.getBucket(kpi.getDay(130).periodId).kind, KPI_PERIOD_KINDS.DAY);
  const reissue1 = kpi.applyReview({
    rideId: 'r1',
    rating: 3,
    revision: 2,
    tick: 10,
    updatedTick: 200,
  });
  assert.equal(reissue1.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(reissue1.delta.reviewCountDelta, 0);
  assert.equal(kpi.stats().counters.dayUpdatesSkippedRetention, 1);
  const month0 = kpi.getMonth(200);
  assert.equal(month0.reviewCount, 1);
  assert.equal(month0.ratingSum, 3);
  assert.deepEqual(month0.ratingHistogram, [0, 0, 0, 1, 0, 0]);
  assert.equal(month0.revenueMinorUnits, 300);
  assert.equal(kpi.readDay(10).state, KPI_BUCKET_STATES.NO_DATA);

  // Create month 2 so month 0 is evicted.
  kpi.applySettlement(settlement('r3', 250, 300)); // day 2 month 1
  kpi.applySettlement(settlement('r4', 490, 400)); // day 4 month 2 -> evicts month 0
  assert.equal(kpi.stats().counters.monthBucketsEvicted, 1);
  const beforeLate = coreFingerprint(kpi);
  const reissue2 = kpi.applyReview({
    rideId: 'r1',
    rating: 4,
    revision: 3,
    tick: 10,
    updatedTick: 600,
  });
  assert.equal(reissue2.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(reissue2.reason, KPI_RESULT_REASONS.PERIOD_EVICTED);
  assert.equal(coreFingerprint(kpi), beforeLate);
});

test('deletion removes a bucket with explicit reason, keeps cumulative totals and refuses late data', () => {
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('r1', 100, 50_000));
  kpi.applyReview({ rideId: 'r1', rating: 5, tick: 100, updatedTick: 100 });
  const month = kpi.getMonth(100);
  const day = kpi.getDay(100);
  const deleted = kpi.deleteBucket(month.periodId, { reason: KPI_DELETE_REASONS.MANUAL });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.periodId, month.periodId);
  assert.equal(deleted.kind, KPI_PERIOD_KINDS.MONTH);
  assert.equal(deleted.reason, KPI_DELETE_REASONS.MANUAL);
  assert.equal(deleted.cumulativePreserved, true);
  assert.equal(kpi.readMonth(100).state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.getMonth(100), null);
  assert.equal(kpi.totals().revenueMinorUnits, 50_000);
  assert.equal(kpi.stats().counters.bucketsDeleted, 1);
  assert.equal(kpi.stats().counters.monthsDeleted, 1);
  assert.equal(kpi.stats().lastDeletion.periodId, month.periodId);
  expectKpiError(() => kpi.deleteBucket(month.periodId), KPI_ERROR_REASONS.BUCKET_NOT_FOUND);
  expectKpiError(
    () => kpi.deleteBucket(day.periodId, { reason: 'NOPE' }),
    KPI_ERROR_REASONS.INVALID_DELETE_REASON,
  );

  // Late review reissue to a deleted month is refused without recreating it.
  const before = coreFingerprint(kpi);
  const reissue = kpi.applyReview({
    rideId: 'r1',
    rating: 3,
    revision: 2,
    tick: 100,
    updatedTick: 200,
  });
  assert.equal(reissue.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(reissue.reason, KPI_RESULT_REASONS.PERIOD_DELETED);
  assert.equal(coreFingerprint(kpi), before);

  // New event at the same tick targeting the deleted month/day is refused atomically.
  const adjustment = kpi.applyAdjustment({
    adjustmentId: 'adj-deleted',
    rideId: 'r1',
    amountMinorUnits: -1000,
    tick: 150,
    cause: 'GOODWILL_CREDIT',
  });
  assert.equal(adjustment.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(adjustment.reason, KPI_RESULT_REASONS.PERIOD_DELETED);
  assert.equal(kpi.totals().revenueMinorUnits, 50_000);
});

test('REFUSE overflow policy rejects capacity overflows atomically with closed reasons', () => {
  const kpi = createKpiStore({
    clockConfig: SMALL_CLOCK,
    maxDays: 1,
    maxMonths: 1,
    overflowPolicy: KPI_OVERFLOW_POLICIES.REFUSE,
  });
  assert.equal(kpi.applySettlement(settlement('r0', 10, 100)).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const beforeTickRefusal = coreFingerprint(kpi);
  const dayFull = kpi.applySettlement(settlement('r1', 130, 200));
  assert.equal(dayFull.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(dayFull.reason, KPI_RESULT_REASONS.DAY_HISTORY_LIMIT);
  assert.equal(coreFingerprint(kpi), beforeTickRefusal);
  assert.equal(kpi.stats().counters.dayCapacityRefusals, 1);
  assert.equal(kpi.stats().lastRefusal.reason, KPI_RESULT_REASONS.DAY_HISTORY_LIMIT);
  assert.equal(kpi.tick(), 10);

  const monthStore = createKpiStore({
    clockConfig: SMALL_CLOCK,
    maxDays: 10,
    maxMonths: 1,
    overflowPolicy: KPI_OVERFLOW_POLICIES.REFUSE,
  });
  assert.equal(monthStore.applySettlement(settlement('m0', 10, 100)).status, KPI_OUTCOME_STATUSES.ACCEPTED);
  const beforeMonthRefusal = coreFingerprint(monthStore);
  const monthFull = monthStore.applySettlement(settlement('m1', 250, 200));
  assert.equal(monthFull.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(monthFull.reason, KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT);
  assert.equal(coreFingerprint(monthStore), beforeMonthRefusal);
  assert.equal(monthStore.stats().counters.monthCapacityRefusals, 1);
  assert.equal(monthStore.stats().retainedDays, 1);
  assert.equal(monthStore.stats().retainedMonths, 1);

  // Multi-period exposure is preflighted atomically under REFUSE.
  const exposureStore = createKpiStore({
    clockConfig: SMALL_CLOCK,
    maxDays: 3,
    maxMonths: 1,
    overflowPolicy: KPI_OVERFLOW_POLICIES.REFUSE,
  });
  const refused = exposureStore.recordExposure({ fromTick: 0, toTick: 360 });
  assert.equal(refused.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(refused.reason, KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT);
  assert.equal(exposureStore.totals().state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(exposureStore.stats().retainedDays, 0);
  assert.equal(exposureStore.stats().retainedMonths, 0);
  assert.equal(exposureStore.stats().counters.exposuresRejected, 1);
  const accepted = exposureStore.recordExposure({ fromTick: 0, toTick: 240 });
  assert.equal(accepted.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(exposureStore.stats().retainedDays, 2);
  assert.equal(exposureStore.stats().retainedMonths, 1);
  const refusedSecond = exposureStore.recordExposure({ fromTick: 240, toTick: 360 });
  assert.equal(refusedSecond.status, KPI_OUTCOME_STATUSES.REJECTED);
  assert.equal(refusedSecond.reason, KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT);
  assert.equal(exposureStore.totals().exposureTicks, 240);
  assert.equal(exposureStore.stats().retainedDays, 2);

  // Snapshots with refusal metadata (including cost/exposure keys) round-trip.
  const restoreLimits = {
    clockConfig: SMALL_CLOCK,
    maxDays: 3,
    maxMonths: 1,
    overflowPolicy: KPI_OVERFLOW_POLICIES.REFUSE,
  };
  const exposureSnap = exposureStore.snapshot();
  const restoredExposure = createKpiStore(restoreLimits);
  assert.equal(restoredExposure.restore(exposureSnap).restored, true);
  assert.equal(restoredExposure.stats().lastRefusal.reason, KPI_RESULT_REASONS.MONTH_HISTORY_LIMIT);
  assert.equal(
    canonicalJSON(restoredExposure.snapshot()),
    canonicalJSON(exposureSnap),
  );
});

/* -------------------------------------------------------------------------- */
/* Snapshot / restore / reset / dispose / determinism                         */
/* -------------------------------------------------------------------------- */

function buildRichStore() {
  const kpi = createKpiStore();
  kpi.applySettlement(settlement('rich-1', 100, 120_000, {
    acceptedTariff: { plannedDistanceM: 1234.567, referenceDurationSeconds: 95.25 },
  }));
  kpi.applyReview({
    rideId: 'rich-1',
    rating: 4,
    tick: 100,
    updatedTick: 100,
    controlIntervals: [{ mode: 'AUTO', startTick: 0, endTick: 100 }],
    profileVersions: [{ profileId: 'fleet', versionId: 'v1', checksum: 'aaa', activatedTick: 50 }],
  });
  kpi.applySettlement(settlement('rich-2', 200, 0, { state: 'FAILED', reason: 'TAXI_BLOCKED' }));
  kpi.applyReview({ rideId: 'rich-2', rating: 3, tick: 200, updatedTick: 200 });
  kpi.applyAdjustment({
    adjustmentId: 'rich-adj',
    rideId: 'rich-1',
    amountMinorUnits: -4000,
    tick: 300,
    cause: 'GOODWILL_CREDIT',
  });
  kpi.applyReview({
    rideId: 'rich-1',
    rating: 2,
    revision: 2,
    tick: 100,
    updatedTick: 400,
  });
  kpi.recordExposure({ fromTick: 0, toTick: 40_000 });
  kpi.recordExposure({ fromTick: 40_000, toTick: 41_000, certified: false });
  kpi.recordExposure({ exposureId: 'ride-exp-1', fromTick: 41_000, toTick: 45_000 });
  kpi.applyProfileActivation({
    profileId: 'fleet',
    versionId: 'v2',
    checksum: 'bbb',
    activatedTick: 500,
    tick: 500,
  });
  kpi.applyControlInterval({ mode: 'LEARNING', startTick: 400, endTick: 450, tick: 600 });
  kpi.applyCost({
    costId: 'rich-fixed',
    tick: MONTH + 100,
    amountMinorUnits: 60_000,
    kind: KPI_COST_KINDS.FIXED,
  });
  kpi.setTick(MONTH + 200);
  return kpi;
}

test('snapshot/restore round-trips full state and keeps duplicates idempotent', () => {
  const kpi = buildRichStore();
  const snapshot = kpi.snapshot();
  assert.equal(snapshot.historyScans, 0);
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.buckets.days[0]));
  const reportTick = kpi.tick();
  assert.equal(reportTick, MONTH + 200);
  const readModelBefore = kpi.readModel({ months: 12, days: 10, tick: reportTick });
  const totalsBefore = kpi.totals();
  const projectionBefore = kpi.projection({ tick: reportTick });
  const historyBefore = kpi.monthHistory({ window: 12, endTick: reportTick });
  const statsBefore = kpi.stats();
  const canonicalSnapshot = canonicalJSON(snapshot);

  const restored = createKpiStore();
  const restoreResult = restored.restore(snapshot);
  assert.equal(restoreResult.restored, true);
  assert.equal(restoreResult.historyScans, 0);
  assert.equal(restoreResult.tick, reportTick);
  assert.equal(restoreResult.days, snapshot.buckets.days.length);
  assert.equal(restoreResult.months, snapshot.buckets.months.length);
  assert.equal(canonicalJSON(restored.snapshot()), canonicalSnapshot);
  assertCanonicalEqual(restored.readModel({ months: 12, days: 10, tick: reportTick }), readModelBefore);
  assertCanonicalEqual(restored.totals(), totalsBefore);
  assertCanonicalEqual(restored.projection({ tick: reportTick }), projectionBefore);
  assertCanonicalEqual(restored.monthHistory({ window: 12, endTick: reportTick }), historyBefore);
  const restoredStats = restored.stats();
  assert.equal(restoredStats.counters.settlementsAccepted, statsBefore.counters.settlementsAccepted);
  assert.equal(restoredStats.historyScans, 0);
  assert.equal(restoredStats.retainedDays, statsBefore.retainedDays);
  assert.equal(restoredStats.retainedMonths, statsBefore.retainedMonths);
  assert.equal(
    restored.recordExposure({ fromTick: 45_000, toTick: 45_001 }).status,
    KPI_OUTCOME_STATUSES.ACCEPTED,
  );
  assert.equal(restored.stats().historyScans, 0);

  // Restoring into a non-fresh store fails.
  expectKpiError(() => restored.restore(snapshot), KPI_ERROR_REASONS.RESTORE_NOT_EMPTY);

  // Duplicate delivery after restore does not double count.
  const fresh = createKpiStore();
  fresh.restore(snapshot);
  const beforeDup = coreFingerprint(fresh);
  assert.equal(fresh.applySettlement(settlement('rich-1', 100, 120_000, {
    acceptedTariff: { plannedDistanceM: 1234.567, referenceDurationSeconds: 95.25 },
  })).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(fresh.applyAdjustment({
    adjustmentId: 'rich-adj',
    rideId: 'rich-1',
    amountMinorUnits: -4000,
    tick: 300,
    cause: 'GOODWILL_CREDIT',
  }).status, KPI_OUTCOME_STATUSES.DUPLICATE);
  const dupReview = fresh.applyReview({
    rideId: 'rich-1',
    rating: 2,
    revision: 2,
    tick: 100,
    updatedTick: 400,
  });
  assert.equal(dupReview.status, KPI_OUTCOME_STATUSES.DUPLICATE);
  assert.equal(coreFingerprint(fresh), beforeDup);
  assert.equal(fresh.totals().revenueMinorUnits, 116_000);
  assert.equal(fresh.totals().meanRating, 2.5); // ratings 2 and 3
  assert.equal(fresh.totals().completedRides, 1);
  assert.equal(fresh.totals().failedRides, 1);
  assert.equal(fresh.totals().costMinorUnits, 60_000);
  assert.equal(fresh.totals().profitMinorUnits, 56_000);
  assert.equal(fresh.totals().exposureTicks, 44_000);
  assert.equal(fresh.totals().exposureState, KPI_EXPOSURE_STATES.NOT_CERTIFIED);
  assert.equal(fresh.getMonth(100).service.plannedDistanceM, 1234.567);
  assert.equal(fresh.getMonth(100).service.referenceDurationSeconds, 95.25);
});

test('restore rejects tampered snapshots atomically and leaves fresh store untouched', () => {
  const source = buildRichStore();
  const base = source.snapshot();
  const tamper = (mutate) => {
    const copy = canonicalClone(base);
    mutate(copy);
    return copy;
  };
  const cases = [
    [tamper((s) => { s.version = 'wrong'; }), KPI_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.schemaVersion = 99; }), KPI_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.units = 'IMPERIAL'; }), KPI_ERROR_REASONS.SNAPSHOT_VERSION],
    [tamper((s) => { s.historyScans = 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.calendar.epochStartTick = -1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.calendar.clockConfig.tickHz = 60; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.limits.maxDays = 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.buckets.days[0].periodId = 'tampered'; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.buckets.days[0].ratingHistogram[0] += 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.buckets.days[0].costMinorUnits += 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.buckets.days.push(s.buckets.days[0]); }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.cumulative.ratingSum += 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.cumulative.reviewCount -= 100; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.counters.settlementsAccepted = -1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.counters.unknownCounter = 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.idempotency[0].key = 'bogus'; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.idempotency.push(s.idempotency[0]); }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.exposure.last.toTick += 1; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { s.evicted.days = [{ seriesKey: 'x', maxIndex: -1 }]; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
    [tamper((s) => { delete s.buckets.months; }), KPI_ERROR_REASONS.INVALID_SNAPSHOT],
  ];
  for (const [snapshot, expectedReason] of cases) {
    const fresh = createKpiStore();
    expectKpiError(() => fresh.restore(snapshot), expectedReason);
    // Failed restore left fresh state untouched and it can still restore a valid snapshot.
    assert.equal(fresh.stats().tick, 0);
    assert.equal(fresh.stats().retainedDays, 0);
    assert.equal(fresh.totals().state, KPI_BUCKET_STATES.NO_DATA);
    const restored = fresh.restore(base);
    assert.equal(restored.restored, true);
  }
  // Restore with mismatched limits configuration fails.
  const wrongLimits = createKpiStore({ maxDays: 2 });
  expectKpiError(() => wrongLimits.restore(base), KPI_ERROR_REASONS.INVALID_SNAPSHOT);
  // Restoring a non-object fails closed.
  expectKpiError(() => createKpiStore().restore(null), KPI_ERROR_REASONS.INVALID_SNAPSHOT);
});

test('reset, preserveStats, dispose and deterministic replay', () => {
  const kpi = buildRichStore();
  const statsBefore = kpi.stats();
  const keep = kpi.reset({ tick: 0, preserveStats: true });
  assert.equal(keep.fullReset, true);
  assert.equal(keep.preserveStats, true);
  assert.equal(kpi.totals().state, KPI_BUCKET_STATES.NO_DATA);
  assert.equal(kpi.stats().retainedDays, 0);
  assert.equal(kpi.stats().counters.settlementsAccepted, statsBefore.counters.settlementsAccepted);
  assert.equal(kpi.stats().tick, 0);
  const cleared = kpi.reset({ tick: 0 });
  assert.equal(cleared.preserveStats, false);
  assert.equal(kpi.stats().counters.settlementsAccepted, 0);
  assert.equal(kpi.stats().retainedIdempotencyKeys, 0);
  assert.equal(kpi.monthHistory().entries.length, 1);
  assert.equal(kpi.monthHistory().entries[0].state, KPI_BUCKET_STATES.NO_DATA);

  // Reset lets previously seen ids be recorded again cleanly.
  const again = kpi.applySettlement(settlement('rich-1', 100, 1000));
  assert.equal(again.status, KPI_OUTCOME_STATUSES.ACCEPTED);
  assert.equal(kpi.totals().revenueMinorUnits, 1000);

  const disposed = createKpiStore();
  disposed.applySettlement(settlement('r1', 100, 1000));
  assert.equal(disposed.dispose().disposed, true);
  assert.equal(disposed.dispose().disposed, true);
  assert.equal(disposed.stats().disposed, true);
  assert.equal(disposed.stats().historyScans, 0);
  expectKpiError(() => disposed.readDay(0), KPI_ERROR_REASONS.DISPOSED);
  expectKpiError(() => disposed.applySettlement(settlement('r2', 100, 1)), KPI_ERROR_REASONS.DISPOSED);
  expectKpiError(() => disposed.snapshot(), KPI_ERROR_REASONS.DISPOSED);
  expectKpiError(() => disposed.tick(), KPI_ERROR_REASONS.DISPOSED);

  // Deterministic replay produces byte-identical snapshots and read models.
  const buildA = () => buildRichStore();
  const buildB = () => buildRichStore();
  const a = buildA();
  const b = buildB();
  assertDeterministic(() => buildRichStore().snapshot());
  assert.equal(canonicalJSON(a.snapshot()), canonicalJSON(b.snapshot()));
  assertCanonicalEqual(a.readModel(), b.readModel());
  assertCanonicalEqual(a.projection(), b.projection());
  assertCanonicalEqual(a.totals(), b.totals());
  assert.equal(a.stats().historyScans, 0);
});

test('structural invariants: no wall clock, DOM, random, globals or hidden side effects in source', () => {
  const source = readFileSync(new URL('../src/sim/kpi.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bDate\b/.test(source), false);
  assert.equal(/\bperformance\b/.test(source), false);
  assert.equal(/Math\.random/.test(source), false);
  assert.equal(/\bwindow\./.test(source), false);
  assert.equal(/\bdocument\./.test(source), false);
  assert.equal(/\blocalStorage\./.test(source), false);
  const kpi = buildRichStore();
  const snapshot = kpi.snapshot();
  assert.equal(snapshot.historyScans, 0);
  assert.equal(snapshot.sideEffects.xpWrites, 0);
  assert.equal(kpi.stats().historyScans, 0);
  assert.equal(kpi.stats().sideEffects.profileWrites, 0);
});
