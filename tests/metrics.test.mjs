/**
 * Deterministic tests for PBI 299: service, behavior/compliance and passenger
 * comfort metrics, bounded window/tick aggregates, unavailable-vs-zero
 * semantics, KPI/mission adapters and bounded 10 Hz consumption.
 *
 * No DOM, browser, wall clock, timers or unseeded randomness is used; all
 * facts use explicit 120 Hz ticks and seeded fixture helpers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as metricsModule from '../src/sim/metrics.js';
import {
  BEHAVIOR_KINDS,
  BEHAVIOR_METRIC_IDS,
  BEHAVIOR_METRICS,
  BEHAVIOR_ROWS,
  BEHAVIOR_ROW_FIELDS,
  BLOCKED_INTERVAL_REASONS,
  COMFORT_EVENT_KINDS,
  COMFORT_METRIC_IDS,
  COMFORT_METRICS,
  COMFORT_PENALTY_COEFFICIENTS,
  COMFORT_THRESHOLD_SOURCE,
  COMFORT_THRESHOLDS,
  CONTROL_MODES,
  METRICS_ANALYSIS_CADENCE_TICKS,
  METRICS_CADENCE,
  METRICS_CONSUMER_CADENCE_TICKS,
  METRICS_DEFAULT_SPEED_SAMPLE_TICKS,
  METRICS_DEFAULT_WINDOW_TICKS,
  METRICS_FIXED_DT,
  METRICS_LIMITS,
  METRICS_MAX_CONSUMER_HZ,
  METRICS_SCHEMA_VERSION,
  METRICS_SCORE_MODEL_VERSION,
  METRICS_TICK_HZ,
  METRICS_UNITS,
  METRICS_VERSION,
  METRIC_REASONS,
  METRIC_STATES,
  METRIC_UNAVAILABLE_REASONS,
  RIDE_OUTCOMES,
  RIDE_PHASES,
  SERVICE_EVENT_KINDS,
  SERVICE_METRIC_IDS,
  SERVICE_METRICS,
  SIDE_EFFECTS,
  VIOLATION_KINDS,
  adaptBehaviorKpi,
  adaptComfortKpi,
  adaptServiceKpi,
  buildKpiAdapters,
  buildMetricsReadModel,
  buildMissionMetricsAdapter,
  createBehaviorMetrics,
  createComfortMetrics,
  createServiceMetrics,
  deriveComfortIntervals,
  getComfortThresholds,
  isMetricReadTick,
  validateComfortThresholdSource,
} from '../src/sim/metrics.js';
import { getParameter } from '../src/sim/parameters.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
  createFixture,
  createRng,
} from './helpers/index.mjs';

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

function assertMetricShape(metric, id, unit) {
  assert.equal(metric.id, id);
  assert.equal(metric.unit, unit);
  assert.ok(metric.state === METRIC_STATES.AVAILABLE || metric.state === METRIC_STATES.UNAVAILABLE);
  assert.equal(typeof metric.sampleSize, 'number');
  assert.ok(Number.isFinite(metric.sampleSize));
  if (metric.state === METRIC_STATES.AVAILABLE) {
    assert.equal(typeof metric.value, 'number');
    assert.ok(Number.isFinite(metric.value));
    assert.equal(metric.reason, null);
  } else {
    assert.equal(metric.value, null);
    assert.ok(Object.values(METRIC_UNAVAILABLE_REASONS).includes(metric.reason));
  }
}

function assertAllUnavailableNoData(metrics, definitions) {
  for (const id of Object.keys(definitions)) {
    const metric = metrics[id];
    assertMetricShape(metric, id, definitions[id]);
    assert.equal(metric.state, METRIC_STATES.UNAVAILABLE);
    assert.equal(metric.value, null);
    assert.equal(metric.reason, METRIC_UNAVAILABLE_REASONS.NO_DATA);
    assert.equal(metric.sampleSize, 0);
  }
}

function rideSamples(startTick, speedSteps, stepTicks = 120) {
  return speedSteps.map((speedMps, index) => ({
    tick: startTick + index * stepTicks,
    speedMps,
  }));
}

/* -------------------------------------------------------------------------- */
/* Closed vocabularies, constants and bounds                                  */
/* -------------------------------------------------------------------------- */

test('metrics vocabularies, 120 Hz constants, catalog thresholds and bounds match Docs/TELEMETRY.md', async () => {
  assert.equal(METRICS_VERSION, '299-metrics-v1');
  assert.equal(METRICS_SCHEMA_VERSION, 1);
  assert.equal(METRICS_UNITS, 'SI');
  assert.equal(METRICS_TICK_HZ, 120);
  assert.equal(METRICS_FIXED_DT, 1 / 120);
  assert.equal(METRICS_MAX_CONSUMER_HZ, 10);
  assert.equal(METRICS_CONSUMER_CADENCE_TICKS, 12);
  assert.equal(METRICS_ANALYSIS_CADENCE_TICKS, 6);
  assert.equal(METRICS_DEFAULT_SPEED_SAMPLE_TICKS, 12);
  assert.equal(METRICS_DEFAULT_WINDOW_TICKS, 1200);
  assert.equal(METRICS_SCORE_MODEL_VERSION, 'comfort-score-v1');
  assert.deepEqual(METRICS_CADENCE, {
    tickHz: 120,
    maxConsumerHz: 10,
    consumerTicks: 12,
    analysisTicks: 6,
    defaultSpeedSampleTicks: 12,
    defaultWindowTicks: 1200,
  });

  assert.deepEqual(SERVICE_METRIC_IDS, [
    'completedRides', 'failedRides', 'cancelledRides', 'terminalRides',
    'completionRate', 'averagePickupSeconds', 'averageTripSeconds',
    'totalDistanceM', 'vehicleKilometres', 'rideDistanceM',
    'blockedIntervals', 'blockedSeconds', 'blockedFraction',
    'collisions', 'collisionsPer100VehicleKm',
    'violations', 'violationsPerOpportunity',
  ]);
  assert.equal(SERVICE_METRIC_IDS.length, 17);
  assert.equal(SERVICE_METRICS.completionRate, 'percentage');
  assert.equal(SERVICE_METRICS.totalDistanceM, 'metres');
  assert.equal(SERVICE_METRICS.vehicleKilometres, 'km');
  assert.equal(SERVICE_METRICS.blockedFraction, 'ratio');
  assert.equal(SERVICE_METRICS.collisionsPer100VehicleKm, 'per 100 km');

  assert.deepEqual(BEHAVIOR_KINDS, ['STOP', 'RED', 'GREEN', 'YIELD', 'LANE_CHANGE']);
  assert.deepEqual(BEHAVIOR_ROWS, ['STOP', 'RED', 'GREEN', 'YIELD', 'LANE_CHANGE', 'ALL']);
  assert.deepEqual(BEHAVIOR_ROW_FIELDS, [
    'eligibleOpportunities', 'successes', 'violations', 'complianceRate', 'violationRate',
  ]);
  const expectedBehaviorIds = [
    'eligibleOpportunities', 'successes', 'violations', 'complianceRate', 'violationRate',
    'completeStops', 'stopDwellSeconds', 'meanStopDwellSeconds', 'reactionSamples',
    'meanReactionSeconds', 'medianReactionSeconds', 'speedSamples', 'meanSpeedMps',
    'medianSpeedMps', 'p90SpeedMps', 'limitedSpeedSamples', 'limitedSeconds', 'meanLimitMps',
    'overLimitSamples', 'overLimitSeconds', 'overLimitFraction', 'headwaySamples',
    'ineligibleHeadwaySamples', 'meanHeadwaySeconds', 'medianHeadwaySeconds', 'p90HeadwaySeconds',
  ];
  assert.deepEqual(BEHAVIOR_METRIC_IDS, expectedBehaviorIds);
  assert.equal(BEHAVIOR_METRICS.meanSpeedMps, 'm/s');
  assert.equal(BEHAVIOR_METRICS.complianceRate, 'percentage');
  assert.equal(BEHAVIOR_METRICS.overLimitFraction, 'ratio');

  assert.deepEqual(COMFORT_METRIC_IDS, [
    'intervals', 'passengerSeconds', 'jerkSamples', 'lateralSamples',
    'peakLongitudinalAcceleration', 'meanLongitudinalAcceleration',
    'peakLateralAcceleration', 'meanLateralAcceleration', 'peakJerk',
    'accelerationViolations', 'jerkViolations', 'lateralViolations',
    'comfortPenalty', 'comfortScore', 'impacts', 'impulseSumNs', 'peakImpulseNs', 'affectedRides',
  ]);
  assert.equal(COMFORT_METRICS.peakLongitudinalAcceleration, 'm/s²');
  assert.equal(COMFORT_METRICS.peakJerk, 'm/s³');
  assert.equal(COMFORT_METRICS.impulseSumNs, 'N·s');
  assert.equal(COMFORT_METRICS.comfortScore, 'points');
  assert.deepEqual(COMFORT_PENALTY_COEFFICIENTS, { acceleration: 2, jerk: 2, lateral: 1, cap: 5 });

  assert.equal(METRICS_LIMITS.maxIntervalTicks, 7200);
  assert.equal(METRICS_LIMITS.maxIntervalTicks, 60 * METRICS_TICK_HZ);
  assert.equal(METRICS_LIMITS.maxIntervalSeconds, 60);
  assert.equal(METRICS_LIMITS.maxAccelerationMps2, 1000);
  assert.equal(METRICS_LIMITS.maxJerkMps3, 100000);
  assert.equal(METRICS_LIMITS.maxImpulseNs, 1e12);
  assert.equal(METRICS_LIMITS.defaultMaxIdempotencyKeys, 8192);
  assert.equal(METRICS_LIMITS.defaultMaxRides, 512);
  assert.equal(METRICS_LIMITS.maxSuppressionWindows, 64);
  assert.equal(METRICS_LIMITS.identityCodeUnits, 1024);
  assert.equal(METRICS_LIMITS.defaultWindowTicks, 1200);
  assert.equal(METRICS_LIMITS.defaultMaxWindows, 512);
  assert.equal(METRICS_LIMITS.histogramBucketCount, 256);
  assert.equal(METRICS_LIMITS.reactionHistogramBucketSeconds, 0.25);
  assert.equal(METRICS_LIMITS.speedHistogramBucketMps, 0.5);
  assert.equal(METRICS_LIMITS.headwayHistogramBucketSeconds, 0.25);
  assert.equal(METRICS_LIMITS.headwayStandstillMps, 0.1);

  assert.deepEqual(Object.values(METRIC_STATES), ['AVAILABLE', 'UNAVAILABLE']);
  for (const reason of [
    'NO_RIDES', 'NO_FLEET', 'NO_DISTANCE', 'NO_EXPOSURE', 'NO_OPPORTUNITIES',
    'NO_REACTION_SAMPLES', 'NO_STOP_DWELL', 'NO_SPEED_SAMPLES', 'NO_LIMIT',
    'NO_ELIGIBLE_SPEED', 'NO_HEADWAY_SAMPLES', 'NO_DATA', 'NOT_CERTIFIED',
  ]) {
    assert.equal(METRIC_UNAVAILABLE_REASONS[reason], reason);
  }
  for (const token of ['OUT_OF_ORDER', 'DUPLICATE', 'OUTCOME_CLASSIFICATION_MISMATCH', 'INVALID_OUTCOME', 'IMPULSE_LIMIT', 'ACCELERATION_LIMIT', 'JERK_LIMIT', 'ARTIFACT_LIMIT', 'THRESHOLD_SOURCE_REFUSED']) {
    assert.equal(METRIC_REASONS[token], token);
  }
  assert.deepEqual(Object.keys(SERVICE_EVENT_KINDS), [
    'RIDE_TERMINAL', 'VEHICLE_DISTANCE', 'BLOCKED_INTERVAL', 'COLLISION', 'VIOLATION',
  ]);
  assert.deepEqual(Object.values(RIDE_OUTCOMES), ['COMPLETED', 'FAILED', 'CANCELLED']);
  assert.deepEqual(Object.values(BLOCKED_INTERVAL_REASONS), ['TRAFFIC_BLOCK', 'IMMOBILIZATION']);
  assert.deepEqual(Object.values(VIOLATION_KINDS), ['RED', 'STOP', 'YIELD']);
  assert.deepEqual(Object.values(CONTROL_MODES), ['AUTO', 'MANUAL', 'LEARNING']);
  assert.deepEqual(Object.values(RIDE_PHASES), ['TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF']);
  assert.deepEqual(Object.values(COMFORT_EVENT_KINDS), ['PASSENGER_RIDE', 'PASSENGER_IMPACT']);

  // Comfort thresholds come from the parameter catalog defaults, not invented constants.
  assert.equal(COMFORT_THRESHOLDS.source, COMFORT_THRESHOLD_SOURCE);
  assert.equal(COMFORT_THRESHOLD_SOURCE, 'PARAMETER_CATALOG_DEFAULT');
  assert.equal(COMFORT_THRESHOLDS.comfortDecelerationMps2, 2);
  assert.equal(COMFORT_THRESHOLDS.accelerationJerkMps3, 2);
  assert.equal(COMFORT_THRESHOLDS.comfortDecelerationMps2, getParameter('comfort_deceleration').default);
  assert.equal(COMFORT_THRESHOLDS.accelerationJerkMps3, getParameter('acceleration_jerk').default);
  assert.equal(getComfortThresholds(), COMFORT_THRESHOLDS);
  assert.equal(validateComfortThresholdSource(COMFORT_THRESHOLD_SOURCE).ok, true);
  const refusedSource = validateComfortThresholdSource('ACTIVE_PROFILE');
  assert.equal(refusedSource.ok, false);
  assert.equal(refusedSource.reason, METRIC_REASONS.THRESHOLD_SOURCE_REFUSED);

  assert.deepEqual(SIDE_EFFECTS, { xpWrites: 0, profileWrites: 0, learningJobs: 0 });

  // No import or export path from metrics to XP, progress, profiles or learning.
  const sourceText = await readFile(new URL('../src/sim/metrics.js', import.meta.url), 'utf8');
  const importPaths = [...sourceText.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths.sort(), ['./events.js', './opportunities.js', './parameters.js']);
  for (const path of importPaths) {
    assert.equal(/progress|profiles|learning|\bxp\b/i.test(path), false);
  }
  const exportNames = Object.keys(metricsModule);
  for (const name of exportNames) {
    assert.equal(/^(credit|debit|write|save|activateProfile|createXp|createProfile)/i.test(name), false);
  }
  assert.deepEqual(exportNames.filter((name) => /xp|profile|progress/i.test(name)), []);
});

test('fixed-tick consumer cadence helper allows at most 10 Hz reads', () => {
  assert.equal(isMetricReadTick(0), true);
  assert.equal(isMetricReadTick(12), true);
  assert.equal(isMetricReadTick(24), true);
  assert.equal(isMetricReadTick(6), false);
  assert.equal(isMetricReadTick(11), false);
  assert.equal(isMetricReadTick(-12), false);
  assert.equal(isMetricReadTick(12.5), false);
  assert.equal(isMetricReadTick(18, { anchorTick: 6, cadenceTicks: 12 }), true);
  assert.equal(isMetricReadTick(12, { anchorTick: 6, cadenceTicks: 12 }), false);
  assert.equal(isMetricReadTick(6, { cadenceTicks: 6 }), true);
  assert.equal(isMetricReadTick(6, { cadenceTicks: 0 }), false);
  assert.equal(isMetricReadTick(6, { unknown: 1 }), false);
  assert.equal(isMetricReadTick(6, null), false);
});


/* -------------------------------------------------------------------------- */
/* Service metrics                                                            */
/* -------------------------------------------------------------------------- */

test('service metrics distinguish unavailable from real zero before any fact', () => {
  const service = createServiceMetrics();
  const snapshot = service.snapshot();
  assertFrozen(snapshot);
  assert.equal(snapshot.kind, 'service');
  assert.equal(snapshot.historyScans, 0);
  assert.equal(snapshot.snapshotCalls, 1);
  assert.equal(snapshot.sideEffects.xpWrites, 0);
  assert.equal(snapshot.sideEffects.profileWrites, 0);
  assert.equal(snapshot.sideEffects.learningJobs, 0);

  for (const id of SERVICE_METRIC_IDS) {
    assertMetricShape(snapshot.metrics[id], id, SERVICE_METRICS[id]);
  }
  for (const id of ['completedRides', 'failedRides', 'cancelledRides', 'terminalRides',
    'blockedIntervals', 'blockedSeconds', 'collisions', 'violations']) {
    const metric = snapshot.metrics[id];
    assert.equal(metric.state, METRIC_STATES.AVAILABLE);
    assert.equal(metric.value, 0);
    assert.equal(metric.sampleSize, 0);
    assert.equal(metric.reason, null);
  }
  const expectedUnavailable = {
    completionRate: 'NO_RIDES',
    averagePickupSeconds: 'NO_RIDES',
    averageTripSeconds: 'NO_RIDES',
    totalDistanceM: 'NO_FLEET',
    vehicleKilometres: 'NO_FLEET',
    rideDistanceM: 'NO_RIDES',
    blockedFraction: 'NO_FLEET',
    collisionsPer100VehicleKm: 'NO_FLEET',
    violationsPerOpportunity: 'NO_OPPORTUNITIES',
  };
  for (const [id, reason] of Object.entries(expectedUnavailable)) {
    const metric = snapshot.metrics[id];
    assert.equal(metric.state, METRIC_STATES.UNAVAILABLE, id);
    assert.equal(metric.value, null, id);
    assert.equal(metric.reason, reason, id);
  }
  assert.equal(service.snapshot().snapshotCalls, 2);
});

test('service metrics compute exact documented formulas, keep distances separate and reject invalid payloads before dedup', () => {
  const service = createServiceMetrics();
  assert.equal(service.setFleetExposure({ vehicles: 60, simulatedSeconds: 600, certified: true }).ok, true);
  assert.equal(service.setOpportunities(4).ok, true);

  let snapshot = service.snapshot();
  assert.equal(snapshot.metrics.totalDistanceM.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(snapshot.metrics.totalDistanceM.reason, 'NO_DISTANCE');
  assert.equal(snapshot.metrics.blockedFraction.state, METRIC_STATES.AVAILABLE);
  assert.equal(snapshot.metrics.blockedFraction.value, 0);
  assert.equal(snapshot.metrics.blockedFraction.sampleSize, 36000);
  assert.equal(snapshot.metrics.violationsPerOpportunity.state, METRIC_STATES.AVAILABLE);
  assert.equal(snapshot.metrics.violationsPerOpportunity.value, 0);
  assert.equal(snapshot.metrics.violationsPerOpportunity.sampleSize, 4);

  const events = [
    {
      kind: 'RIDE_TERMINAL', eventId: 'r1', tick: 10, rideId: 'ride:1', outcome: 'COMPLETED',
      pickupSeconds: 120, tripSeconds: 180, distanceM: 1400,
    },
    {
      kind: 'RIDE_TERMINAL', eventId: 'r2', tick: 20, rideId: 'ride:2', outcome: 'FAILED',
      pickupSeconds: 60, tripSeconds: 90, distanceM: 400,
    },
    {
      kind: 'RIDE_TERMINAL', eventId: 'r3', tick: 30, rideId: 'ride:3', outcome: 'CANCELLED',
    },
    { kind: 'VEHICLE_DISTANCE', eventId: 'd1', tick: 40, distanceM: 1200 },
    { kind: 'VEHICLE_DISTANCE', eventId: 'd2', tick: 50, distanceM: 800 },
    { kind: 'BLOCKED_INTERVAL', eventId: 'b1', tick: 60, reason: 'TRAFFIC_BLOCK', durationTicks: 1200, vehicles: 2 },
    { kind: 'BLOCKED_INTERVAL', eventId: 'b2', tick: 65, reason: 'IMMOBILIZATION', durationTicks: 600 },
    { kind: 'COLLISION', eventId: 'c1', tick: 70 },
    { kind: 'VIOLATION', eventId: 'v1', tick: 80, violationKind: 'RED' },
    { kind: 'VIOLATION', eventId: 'v2', tick: 85, violationKind: 'STOP' },
    { kind: 'VIOLATION', eventId: 'v3', tick: 90, violationKind: 'YIELD' },
  ];
  for (const event of events) {
    const result = service.record(event);
    assert.equal(result.ok, true, event.eventId);
    assert.equal(result.accepted, true, event.eventId);
    assert.equal(result.duplicate, false, event.eventId);
    assertFrozen(result);
  }

  snapshot = service.snapshot();
  assertFrozen(snapshot);
  const metric = (id) => snapshot.metrics[id];
  assert.equal(metric('completedRides').value, 1);
  assert.equal(metric('failedRides').value, 1);
  assert.equal(metric('cancelledRides').value, 1);
  assert.equal(metric('terminalRides').value, 3);
  assertClose(metric('completionRate').value, (1 / 3) * 100);
  assert.equal(metric('completionRate').sampleSize, 3);
  assert.equal(metric('averagePickupSeconds').value, 90);
  assert.equal(metric('averagePickupSeconds').sampleSize, 2);
  assert.equal(metric('averageTripSeconds').value, 135);
  assert.equal(metric('averageTripSeconds').sampleSize, 2);
  assert.equal(metric('totalDistanceM').value, 2000);
  assert.equal(metric('totalDistanceM').sampleSize, 2);
  assert.equal(metric('vehicleKilometres').value, 2);
  assert.equal(metric('rideDistanceM').value, 1800);
  assert.equal(metric('rideDistanceM').sampleSize, 2);
  assert.equal(metric('blockedIntervals').value, 2);
  assert.equal(metric('blockedSeconds').value, 25);
  assertClose(metric('blockedFraction').value, 25 / 36000);
  assert.equal(metric('blockedFraction').sampleSize, 36000);
  assert.equal(metric('collisions').value, 1);
  assert.equal(metric('collisionsPer100VehicleKm').value, 50);
  assert.equal(metric('violations').value, 3);
  assert.equal(metric('violationsPerOpportunity').value, 0.75);
  assert.equal(metric('violationsPerOpportunity').sampleSize, 4);
  assert.deepEqual(snapshot.totals.violationsByKind, { RED: 1, STOP: 1, YIELD: 1 });
  assert.equal(snapshot.totals.blockedSeconds, 25);
  assert.equal(snapshot.totals.totalDistanceM, 2000);
  assert.equal(snapshot.totals.rideDistanceM, 1800);

  // Duplicate event ids change nothing and report DUPLICATE.
  const beforeDuplicate = canonicalJSON({ metrics: snapshot.metrics, totals: snapshot.totals });
  const duplicate = service.record(events[0]);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reason, 'DUPLICATE');
  const afterDuplicate = service.snapshot();
  assert.equal(canonicalJSON({ metrics: afterDuplicate.metrics, totals: afterDuplicate.totals }), beforeDuplicate);

  // Invalid payloads are rejected before deduplication and reserve no key.
  const invalidViolation = service.record({ kind: 'VIOLATION', eventId: 'bad-1', tick: 95, violationKind: 'BLUE' });
  assert.equal(invalidViolation.ok, false);
  assert.equal(invalidViolation.reason, 'INVALID_VIOLATION_KIND');
  assert.equal(service.stats().counters.rejections.INVALID_VIOLATION_KIND, 1);
  const invalidReusingSeenId = service.record({ kind: 'RIDE_TERMINAL', eventId: 'r1', tick: 96, rideId: 'ride:x', outcome: 'BOGUS' });
  assert.equal(invalidReusingSeenId.reason, 'INVALID_OUTCOME');
  const acceptedReusedKey = service.record({ kind: 'VIOLATION', eventId: 'bad-1', tick: 97, violationKind: 'RED' });
  assert.equal(acceptedReusedKey.ok, true);
  assert.equal(acceptedReusedKey.accepted, true);
  assert.equal(service.snapshot().metrics.violations.value, 4);

  const invalidCases = [
    [null, METRIC_REASONS.NON_PLAIN_OBJECT],
    [[], METRIC_REASONS.NON_PLAIN_OBJECT],
    [{ kind: 'NOPE', eventId: 'x1', tick: 1 }, METRIC_REASONS.INVALID_EVENT_KIND],
    [{ kind: 'COLLISION', eventId: 'x2', tick: -1 }, METRIC_REASONS.INVALID_TICK],
    [{ kind: 'COLLISION', eventId: 'x3', tick: 1, extra: true }, METRIC_REASONS.UNKNOWN_FIELD],
    [{ kind: 'COLLISION', eventId: 'bad id\u0000', tick: 1 }, METRIC_REASONS.INVALID_ID],
    [{ kind: 'VEHICLE_DISTANCE', eventId: 'x4', tick: 1, distanceM: -1 }, METRIC_REASONS.VALUE_OUT_OF_RANGE],
    [{ kind: 'VEHICLE_DISTANCE', eventId: 'x5', tick: 1 }, METRIC_REASONS.MISSING_FIELD],
    [{ kind: 'BLOCKED_INTERVAL', eventId: 'x6', tick: 1, reason: 'OTHER', durationTicks: 1 }, METRIC_REASONS.INVALID_BLOCKED_REASON],
    [{ kind: 'BLOCKED_INTERVAL', eventId: 'x7', tick: 1, reason: 'TRAFFIC_BLOCK', durationTicks: 1, vehicles: 0 }, METRIC_REASONS.VALUE_OUT_OF_RANGE],
    [{ kind: 'RIDE_TERMINAL', eventId: 'x8', tick: 1, rideId: 'r', outcome: 'COMPLETED', pickupSeconds: Number.NaN }, METRIC_REASONS.INVALID_NUMBER],
  ];
  for (const [input, reason] of invalidCases) {
    const result = service.record(input);
    assert.equal(result.ok, false, JSON.stringify(reason));
    assert.equal(result.reason, reason);
  }
  const getterInput = { kind: 'COLLISION', eventId: 'x9', tick: 1 };
  Object.defineProperty(getterInput, 'tick', { enumerable: true, get() { return 1; } });
  assert.equal(service.record(getterInput).reason, METRIC_REASONS.ACCESSOR_FIELD);

  // Exposure certification and unavailable reasons.
  assert.equal(service.setFleetExposure({ vehicles: 60, simulatedSeconds: 600, certified: false }).ok, true);
  let certSnapshot = service.snapshot();
  for (const id of ['totalDistanceM', 'vehicleKilometres', 'blockedFraction', 'collisionsPer100VehicleKm']) {
    assert.equal(certSnapshot.metrics[id].state, METRIC_STATES.UNAVAILABLE, id);
    assert.equal(certSnapshot.metrics[id].value, null, id);
    assert.equal(certSnapshot.metrics[id].reason, 'NOT_CERTIFIED', id);
  }
  service.setFleetExposure({ vehicles: 60, simulatedSeconds: 0, certified: true });
  certSnapshot = service.snapshot();
  for (const id of ['totalDistanceM', 'vehicleKilometres', 'blockedFraction', 'collisionsPer100VehicleKm']) {
    assert.equal(certSnapshot.metrics[id].reason, 'NO_EXPOSURE', id);
  }
  service.setFleetExposure({ vehicles: 0, simulatedSeconds: 600, certified: true });
  certSnapshot = service.snapshot();
  for (const id of ['totalDistanceM', 'vehicleKilometres', 'blockedFraction', 'collisionsPer100VehicleKm']) {
    assert.equal(certSnapshot.metrics[id].reason, 'NO_FLEET', id);
  }
  service.setFleetExposure({ vehicles: 60, simulatedSeconds: 600, certified: true });
  assert.equal(service.snapshot().metrics.totalDistanceM.value, 2000);

  // Context input validation.
  assert.equal(service.setFleetExposure({ vehicles: -1, simulatedSeconds: 1 }).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(service.setFleetExposure({ vehicles: 1, simulatedSeconds: 1, extra: 1 }).reason, 'UNKNOWN_FIELD');
  assert.equal(service.setOpportunities(-1).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(service.setOpportunities(1, { tick: -1 }).reason, 'INVALID_TICK');
  assert.equal(service.setOpportunities(1, { extra: 1 }).reason, 'UNKNOWN_FIELD');
});

test('service metrics are order-independent across out-of-order ticks and zero metrics are real zeros only with denominators', () => {
  const events = [
    { kind: 'RIDE_TERMINAL', eventId: 'a', tick: 300, rideId: 'rr1', outcome: 'COMPLETED', tripSeconds: 10, pickupSeconds: 5, distanceM: 0 },
    { kind: 'RIDE_TERMINAL', eventId: 'b', tick: 12, rideId: 'rr2', outcome: 'COMPLETED', tripSeconds: 30, pickupSeconds: 15, distanceM: 200 },
    { kind: 'VEHICLE_DISTANCE', eventId: 'c', tick: 40, distanceM: 0 },
    { kind: 'COLLISION', eventId: 'd', tick: 50 },
    { kind: 'BLOCKED_INTERVAL', eventId: 'e', tick: 60, reason: 'IMMOBILIZATION', durationTicks: 120, vehicles: 3 },
  ];
  const forward = createServiceMetrics();
  const reverse = createServiceMetrics();
  forward.setFleetExposure({ vehicles: 10, simulatedSeconds: 100, certified: true });
  reverse.setFleetExposure({ vehicles: 10, simulatedSeconds: 100, certified: true });
  forward.setOpportunities(2);
  reverse.setOpportunities(2);
  for (const event of events) forward.record(event);
  for (const event of [...events].reverse()) reverse.record(event);
  const forwardSnapshot = forward.snapshot();
  const reverseSnapshot = reverse.snapshot();
  assertCanonicalEqual(reverseSnapshot, forwardSnapshot, 'service snapshot must be order-independent');

  assert.equal(forwardSnapshot.metrics.completedRides.value, 2);
  assert.equal(forwardSnapshot.metrics.completionRate.value, 100);
  assert.equal(forwardSnapshot.metrics.averagePickupSeconds.value, 10);
  assert.equal(forwardSnapshot.metrics.averageTripSeconds.value, 20);
  assert.equal(forwardSnapshot.metrics.totalDistanceM.value, 0);
  assert.equal(forwardSnapshot.metrics.totalDistanceM.state, METRIC_STATES.AVAILABLE);
  assert.equal(forwardSnapshot.metrics.totalDistanceM.sampleSize, 1);
  assert.equal(forwardSnapshot.metrics.rideDistanceM.value, 200);
  assert.equal(forwardSnapshot.metrics.rideDistanceM.sampleSize, 2);
  assert.equal(forwardSnapshot.metrics.blockedSeconds.value, 3);
  assertClose(forwardSnapshot.metrics.blockedFraction.value, 3 / 1000);
  assert.equal(forwardSnapshot.metrics.collisions.value, 1);
  assert.equal(forwardSnapshot.metrics.collisionsPer100VehicleKm.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(forwardSnapshot.metrics.collisionsPer100VehicleKm.reason, 'NO_DISTANCE');
});

test('service idempotency memory is bounded FIFO and reports droppedKeys', () => {
  const service = createServiceMetrics({ maxIdempotencyKeys: 2 });
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'e1', tick: 1 }).accepted, true);
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'e2', tick: 2 }).accepted, true);
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'e3', tick: 3 }).accepted, true);
  let stats = service.stats();
  assert.equal(stats.counters.droppedKeys, 1);
  assert.equal(stats.retainedKeys, 2);
  const duplicate = service.record({ kind: 'COLLISION', eventId: 'e3', tick: 4 });
  assert.equal(duplicate.duplicate, true);
  // e1 fell out of the bounded retention window, so replaying it is counted again.
  const replay = service.record({ kind: 'COLLISION', eventId: 'e1', tick: 5 });
  assert.equal(replay.accepted, true);
  const snapshot = service.snapshot();
  assert.equal(snapshot.metrics.collisions.value, 4);
  assert.equal(snapshot.counters.droppedKeys, 2);
});

test('service window aggregates isolate facts, keep missing windows NO_DATA and bound window memory', () => {
  const service = createServiceMetrics({ windowTicks: 120, maxWindows: 4 });
  service.setFleetExposure({ vehicles: 10, simulatedSeconds: 12, certified: true, tick: 0 });
  service.setOpportunities(2, { tick: 0 });
  service.setFleetExposure({ vehicles: 10, simulatedSeconds: 24, certified: true, tick: 120 });
  service.setOpportunities(4, { tick: 120 });
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'w0c', tick: 30 }).accepted, true);
  assert.equal(service.record({ kind: 'VEHICLE_DISTANCE', eventId: 'w0d', tick: 40, distanceM: 100 }).accepted, true);
  assert.equal(service.record({
    kind: 'BLOCKED_INTERVAL', eventId: 'w0b', tick: 50, reason: 'TRAFFIC_BLOCK', durationTicks: 600,
  }).accepted, true);
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'w1c', tick: 150 }).accepted, true);
  assert.equal(service.record({ kind: 'VEHICLE_DISTANCE', eventId: 'w1d', tick: 160, distanceM: 300 }).accepted, true);

  const w0 = service.getWindow(0);
  assertFrozen(w0);
  assert.equal(w0.scope, 'window');
  assert.equal(w0.hasData, true);
  assert.equal(w0.reason, null);
  assert.equal(w0.startTick, 0);
  assert.equal(w0.endTick, 120);
  assert.equal(w0.metrics.collisions.value, 1);
  assert.equal(w0.metrics.totalDistanceM.value, 100);
  assert.equal(w0.metrics.blockedSeconds.value, 5);
  assertClose(w0.metrics.blockedFraction.value, 5 / 120);
  assert.equal(w0.metrics.collisionsPer100VehicleKm.value, 1000);
  assert.equal(w0.metrics.violationsPerOpportunity.value, 0);
  assert.equal(w0.metrics.violationsPerOpportunity.sampleSize, 2);
  assert.equal(w0.metrics.completionRate.reason, 'NO_RIDES');

  const w1 = service.getWindow(1);
  assert.equal(w1.hasData, true);
  assert.equal(w1.metrics.collisions.value, 1);
  assert.equal(w1.metrics.totalDistanceM.value, 300);
  assert.equal(w1.metrics.blockedSeconds.value, 0);
  assert.equal(w1.metrics.blockedFraction.value, 0);
  assert.equal(w1.metrics.violationsPerOpportunity.sampleSize, 4);

  // A window with no facts reports NO_DATA, never real zeros.
  const w2 = service.getWindow(2);
  assert.equal(w2.hasData, false);
  assert.equal(w2.reason, 'NO_DATA');
  assertAllUnavailableNoData(w2.metrics, SERVICE_METRICS);
  assert.equal(service.getWindow(-1), null);
  assert.equal(service.getWindow(1.5), null);

  // Window context does not leak into the cumulative snapshot.
  const cumulative = service.snapshot();
  assert.equal(cumulative.metrics.totalDistanceM.reason, 'NO_FLEET');
  assert.equal(cumulative.metrics.collisions.value, 2);
  assert.equal(cumulative.windows.retained, 2);

  // A data window without its own exposure/opportunity context fails closed.
  assert.equal(service.record({ kind: 'COLLISION', eventId: 'w2c', tick: 300 }).accepted, true);
  const w2Data = service.getWindow(2);
  assert.equal(w2Data.hasData, true);
  assert.equal(w2Data.metrics.collisions.value, 1);
  assert.equal(w2Data.metrics.totalDistanceM.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(w2Data.metrics.totalDistanceM.reason, 'NO_FLEET');
  assert.equal(w2Data.metrics.violationsPerOpportunity.reason, 'NO_OPPORTUNITIES');

  // Window FIFO cap reports droppedWindows and evicted windows become NO_DATA.
  const capped = createServiceMetrics({ windowTicks: 10, maxWindows: 2 });
  capped.record({ kind: 'COLLISION', eventId: 'k0', tick: 5 });
  capped.record({ kind: 'COLLISION', eventId: 'k1', tick: 15 });
  capped.record({ kind: 'COLLISION', eventId: 'k2', tick: 25 });
  const cappedSnapshot = capped.snapshot();
  assert.equal(cappedSnapshot.windows.retained, 2);
  assert.equal(cappedSnapshot.windows.droppedWindows, 1);
  assert.equal(cappedSnapshot.metrics.collisions.value, 3);
  assert.equal(capped.getWindow(0).hasData, false);
  assertAllUnavailableNoData(capped.getWindow(0).metrics, SERVICE_METRICS);
  assert.equal(capped.getWindow(1).metrics.collisions.value, 1);
  assert.equal(capped.getWindow(2).metrics.collisions.value, 1);
  assert.equal(capped.stats().historyScans, 0);
});

test('service KPI adapter owns exactly its documented values and preserves unavailable as null', () => {
  const empty = createServiceMetrics({ windowTicks: 120 });
  const emptyAdapter = adaptServiceKpi(empty.snapshot());
  assertFrozen(emptyAdapter);
  assert.deepEqual(Object.keys(emptyAdapter.values).sort(), [
    'averageRideSeconds', 'blockages', 'collisions', 'completedRides', 'totalDistanceM',
  ]);
  assert.equal(emptyAdapter.values.averageRideSeconds.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(emptyAdapter.values.averageRideSeconds.value, null);
  assert.equal(emptyAdapter.values.averageRideSeconds.reason, 'NO_RIDES');
  assert.equal(emptyAdapter.values.totalDistanceM.value, null);
  assert.equal(emptyAdapter.values.totalDistanceM.reason, 'NO_FLEET');
  assert.equal(emptyAdapter.values.completedRides.value, 0);
  assert.equal(emptyAdapter.historyScans, 0);
  assert.deepEqual(emptyAdapter.sideEffects, SIDE_EFFECTS);

  const service = createServiceMetrics();
  service.setFleetExposure({ vehicles: 10, simulatedSeconds: 100, certified: true });
  service.record({ kind: 'RIDE_TERMINAL', eventId: 't1', tick: 1, rideId: 'r1', outcome: 'COMPLETED', tripSeconds: 42 });
  service.record({ kind: 'VEHICLE_DISTANCE', eventId: 't2', tick: 2, distanceM: 500 });
  service.record({ kind: 'COLLISION', eventId: 't3', tick: 3 });
  service.record({ kind: 'BLOCKED_INTERVAL', eventId: 't4', tick: 4, reason: 'TRAFFIC_BLOCK', durationTicks: 1 });
  const adapter = adaptServiceKpi(service);
  assert.equal(adapter.values.completedRides.value, 1);
  assert.equal(adapter.values.averageRideSeconds.value, 42);
  assert.equal(adapter.values.totalDistanceM.value, 500);
  assert.equal(adapter.values.collisions.value, 1);
  assert.equal(adapter.values.blockages.value, 1);
  assert.equal(adapter.values.blockages.id, 'blockages');

  const noDataWindow = adaptServiceKpi(service.getWindow(99));
  for (const value of Object.values(noDataWindow.values)) {
    assert.equal(value.state, METRIC_STATES.UNAVAILABLE);
    assert.equal(value.value, null);
    assert.equal(value.reason, 'NO_DATA');
  }
});

/* -------------------------------------------------------------------------- */
/* Behavior and compliance metrics                                            */
/* -------------------------------------------------------------------------- */

test('behavior metrics classify outcomes, keep per-kind denominators and never average averages', () => {
  const behavior = createBehaviorMetrics();
  const fresh = behavior.snapshot();
  assertFrozen(fresh);
  assert.equal(fresh.historyScans, 0);
  assert.equal(fresh.sampleTicks, 12);
  assert.equal(fresh.sampleSeconds, 0.1);
  for (const id of BEHAVIOR_METRIC_IDS) {
    assertMetricShape(fresh.metrics[id], id, BEHAVIOR_METRICS[id]);
  }
  for (const id of ['eligibleOpportunities', 'successes', 'violations', 'completeStops',
    'reactionSamples', 'speedSamples', 'limitedSpeedSamples', 'overLimitSamples',
    'headwaySamples', 'ineligibleHeadwaySamples']) {
    assert.equal(fresh.metrics[id].state, METRIC_STATES.AVAILABLE, id);
    assert.equal(fresh.metrics[id].value, 0, id);
  }
  assert.equal(fresh.metrics.eligibleOpportunities.sampleSize, 0);
  for (const [id, reason] of Object.entries({
    complianceRate: 'NO_OPPORTUNITIES',
    violationRate: 'NO_OPPORTUNITIES',
    stopDwellSeconds: 'NO_STOP_DWELL',
    meanStopDwellSeconds: 'NO_STOP_DWELL',
    meanReactionSeconds: 'NO_REACTION_SAMPLES',
    medianReactionSeconds: 'NO_REACTION_SAMPLES',
    meanSpeedMps: 'NO_SPEED_SAMPLES',
    medianSpeedMps: 'NO_SPEED_SAMPLES',
    p90SpeedMps: 'NO_SPEED_SAMPLES',
    meanLimitMps: 'NO_LIMIT',
    overLimitFraction: 'NO_LIMIT',
    meanHeadwaySeconds: 'NO_HEADWAY_SAMPLES',
    medianHeadwaySeconds: 'NO_HEADWAY_SAMPLES',
    p90HeadwaySeconds: 'NO_HEADWAY_SAMPLES',
  })) {
    assert.equal(fresh.metrics[id].state, METRIC_STATES.UNAVAILABLE, id);
    assert.equal(fresh.metrics[id].value, null, id);
    assert.equal(fresh.metrics[id].reason, reason, id);
  }
  assert.equal(fresh.metrics.limitedSeconds.state, METRIC_STATES.AVAILABLE);
  assert.equal(fresh.metrics.limitedSeconds.value, 0);
  assert.equal(fresh.metrics.overLimitSeconds.value, 0);
  for (const kind of BEHAVIOR_ROWS) {
    for (const field of BEHAVIOR_ROW_FIELDS) {
      const rowMetric = fresh.rows[kind][field];
      assert.equal(rowMetric.state, field === 'complianceRate' || field === 'violationRate'
        ? METRIC_STATES.UNAVAILABLE
        : METRIC_STATES.AVAILABLE);
    }
  }

  const outcomes = [
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 10, opportunityId: 'opp:stop:1', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'STOPPED', eligible: true, success: true, violation: false,
      dwellTicks: 120,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 20, opportunityId: 'opp:red:1', occurrence: 1,
      opportunityKind: 'RED', outcome: 'CROSSED', eligible: true, success: false, violation: true,
      eventId: 'red-1',
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 21, opportunityId: 'opp:red:2', occurrence: 1,
      opportunityKind: 'RED', outcome: 'CROSSED', eligible: true,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 22, opportunityId: 'opp:red:3', occurrence: 1,
      opportunityKind: 'RED', outcome: 'CROSSED', eligible: true,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 30, opportunityId: 'opp:green:1', occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true, reactionTicks: 12,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 31, opportunityId: 'opp:green:2', occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'MISSED', eligible: true, success: false, violation: false,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 40, opportunityId: 'opp:yield:1', occurrence: 1,
      opportunityKind: 'YIELD', outcome: 'YIELDED', eligible: true,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 50, opportunityId: 'opp:lane:1', occurrence: 1,
      opportunityKind: 'LANE_CHANGE', outcome: 'COMPLETED', eligible: true,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 51, opportunityId: 'opp:lane:2', occurrence: 1,
      opportunityKind: 'LANE_CHANGE', outcome: 'ABORTED', eligible: true, success: false, violation: false,
    },
  ];
  for (const event of outcomes) {
    const result = behavior.record(event);
    assert.equal(result.ok, true, event.opportunityId);
    assert.equal(result.accepted, true, event.opportunityId);
  }

  let snapshot = behavior.snapshot();
  const rows = snapshot.rows;
  assert.equal(rows.STOP.eligibleOpportunities.value, 1);
  assert.equal(rows.STOP.successes.value, 1);
  assert.equal(rows.STOP.violations.value, 0);
  assert.equal(rows.STOP.complianceRate.value, 100);
  assert.equal(rows.RED.eligibleOpportunities.value, 3);
  assert.equal(rows.RED.successes.value, 0);
  assert.equal(rows.RED.violations.value, 3);
  assert.equal(rows.RED.complianceRate.value, 0);
  assert.equal(rows.RED.violationRate.value, 100);
  assert.equal(rows.GREEN.eligibleOpportunities.value, 2);
  assert.equal(rows.GREEN.successes.value, 1);
  assert.equal(rows.GREEN.violations.value, 0);
  assert.equal(rows.GREEN.complianceRate.value, 50);
  assert.equal(rows.YIELD.eligibleOpportunities.value, 1);
  assert.equal(rows.YIELD.successes.value, 1);
  assert.equal(rows.YIELD.violations.value, 0);
  assert.equal(rows.LANE_CHANGE.eligibleOpportunities.value, 2);
  assert.equal(rows.LANE_CHANGE.successes.value, 1);
  assert.equal(rows.LANE_CHANGE.violations.value, 0);
  assert.equal(rows.LANE_CHANGE.violationRate.value, 0);

  // ALL row sums exact counts and divides once (no average of averages).
  assert.equal(rows.ALL.eligibleOpportunities.value, 9);
  assert.equal(rows.ALL.successes.value, 4);
  assert.equal(rows.ALL.violations.value, 3);
  assertClose(rows.ALL.complianceRate.value, (4 / 9) * 100);
  assertClose(rows.ALL.violationRate.value, (3 / 9) * 100);
  assert.notEqual(rows.ALL.complianceRate.value, 70);
  assert.notEqual(rows.ALL.violationRate.value, 20);
  assert.equal(snapshot.metrics.complianceRate.value, rows.ALL.complianceRate.value);
  assert.equal(snapshot.metrics.violations.value, 3);
  assert.equal(snapshot.metrics.violations.sampleSize, 9);
  // MISSED and ABORTED are failures without being violations.
  assert.equal(snapshot.metrics.successes.value, 4);
  assert.equal(snapshot.metrics.violations.value, 3);
  assert.equal(snapshot.metrics.completeStops.value, 1);
  assert.equal(snapshot.metrics.stopDwellSeconds.value, 1);
  assert.equal(snapshot.metrics.meanStopDwellSeconds.value, 1);
  assert.equal(snapshot.metrics.reactionSamples.value, 1);
  assertClose(snapshot.metrics.meanReactionSeconds.value, 0.1);
  assertClose(snapshot.metrics.medianReactionSeconds.value, 0.125);
  assert.equal(snapshot.totals.dwellTicks, 120);
  assert.equal(snapshot.totals.reactionTicks, 12);

  // Duplicate frames of one (opportunityId, occurrence) change nothing.
  const before = canonicalJSON({ metrics: snapshot.metrics, rows: snapshot.rows, totals: snapshot.totals });
  const duplicate = behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 52, opportunityId: 'opp:red:1', occurrence: 1,
    opportunityKind: 'RED', outcome: 'HELD', eligible: true,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'DUPLICATE');
  snapshot = behavior.snapshot();
  assert.equal(
    canonicalJSON({ metrics: snapshot.metrics, rows: snapshot.rows, totals: snapshot.totals }),
    before,
  );

  // Invalid/contradictory inputs are rejected before deduplication.
  const invalidCases = [
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'NOT_A_THING', eligible: true,
    }, 'INVALID_OUTCOME'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'HELD', eligible: true,
    }, 'OUTCOME_KIND_MISMATCH'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'STOPPED', eligible: true, success: false,
    }, 'OUTCOME_CLASSIFICATION_MISMATCH'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'CROSSED_WITHOUT_STOP', eligible: true, violation: false,
    }, 'OUTCOME_CLASSIFICATION_MISMATCH'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'STOPPED', eligible: false,
    }, 'NOT_ELIGIBLE'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'STOP', outcome: 'CROSSED_WITHOUT_STOP', eligible: true, dwellTicks: 12,
    }, 'INVALID_DWELL'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'MISSED', eligible: true, reactionTicks: 12,
    }, 'INVALID_REACTION'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true, reactionTicks: -1,
    }, 'INVALID_REACTION'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
      opportunityKind: 'YELLOW', outcome: 'RELEASED', eligible: true,
    }, 'INVALID_OPPORTUNITY_KIND'],
    [{
      kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: -1,
      opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true,
    }, 'INVALID_OCCURRENCE'],
  ];
  for (const [input, reason] of invalidCases) {
    const result = behavior.record(input);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  }
  const recovered = behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:x', occurrence: 1,
    opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true,
  });
  assert.equal(recovered.accepted, true);
  assert.equal(behavior.snapshot().metrics.eligibleOpportunities.value, 10);
});

test('behavior metric speed, limit, reaction and headway histograms are bounded and exact', () => {
  const behavior = createBehaviorMetrics();
  const speeds = [
    { eventId: 's1', speedMps: 4.4, limitMps: 5.0 },
    { eventId: 's2', speedMps: 6.2, limitMps: 5.0 },
    { eventId: 's3', speedMps: 7.3 },
    { eventId: 's4', speedMps: 10.0, limitMps: 10.0 },
  ];
  for (let i = 0; i < speeds.length; i += 1) {
    const input = { kind: 'SPEED_SAMPLE', tick: i * 12, ...speeds[i] };
    if (input.limitMps === undefined) delete input.limitMps;
    const result = behavior.record(input);
    assert.equal(result.accepted, true, speeds[i].eventId);
  }
  // Duplicate speed event id and invalid payloads before dedup.
  const duplicateSpeed = behavior.record({
    kind: 'SPEED_SAMPLE', eventId: 's1', tick: 60, speedMps: 99, limitMps: 5,
  });
  assert.equal(duplicateSpeed.ok, true);
  assert.equal(duplicateSpeed.duplicate, true);
  assert.equal(duplicateSpeed.reason, 'DUPLICATE');
  assert.equal(behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'neg', tick: 60, speedMps: -1 }).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'neg', tick: 60, speedMps: 1, limitMps: 0 }).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'ok-bad', tick: 60, speedMps: 2, extra: 1 }).reason, 'UNKNOWN_FIELD');
  assert.equal(behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'ok-bad', tick: 60, speedMps: 2 }).accepted, true);
  assert.equal(behavior.record({ kind: 'SPEED_SAMPLE', eventId: 's5', tick: 72, speedMps: 2, limitMps: 2 }).accepted, true);

  let snapshot = behavior.snapshot();
  assert.equal(snapshot.metrics.speedSamples.value, 6);
  assertClose(snapshot.metrics.meanSpeedMps.value, (4.4 + 6.2 + 7.3 + 10.0 + 2 + 2) / 6);
  // 0.5 m/s histogram midpoints: 4.4->4.25, 6.2->6.25, 7.3->7.25, 10->10.25, 2->2.25 (twice).
  // Sorted bucket midpoints: 2.25, 2.25, 4.25, 6.25, 7.25, 10.25.
  assertClose(snapshot.metrics.medianSpeedMps.value, (4.25 + 6.25) / 2);
  const expectedP90 = (() => {
    const values = [2.25, 2.25, 4.25, 6.25, 7.25, 10.25];
    return values[Math.ceil(0.9 * values.length) - 1];
  })();
  assertClose(snapshot.metrics.p90SpeedMps.value, expectedP90);
  assert.equal(snapshot.metrics.limitedSpeedSamples.value, 4);
  assertClose(snapshot.metrics.limitedSeconds.value, 0.4);
  assertClose(snapshot.metrics.meanLimitMps.value, (5 + 5 + 10 + 2) / 4);
  assert.equal(snapshot.metrics.overLimitSamples.value, 1);
  assertClose(snapshot.metrics.overLimitSeconds.value, 0.1);
  assertClose(snapshot.metrics.overLimitFraction.value, 1 / 4);
  assert.equal(snapshot.metrics.meanLimitMps.sampleSize, 4);

  // Headways: ego speed must be at least 0.1 m/s.
  const headways = [
    { eventId: 'h1', headwaySeconds: 1.2, egoSpeedMps: 5.0 },
    { eventId: 'h2', headwaySeconds: 2.0, egoSpeedMps: 0.05 },
    { eventId: 'h3', headwaySeconds: 1.8, egoSpeedMps: 0.1 },
    { eventId: 'h4', headwaySeconds: 0.4, egoSpeedMps: 3.0 },
  ];
  for (let i = 0; i < headways.length; i += 1) {
    const result = behavior.record({
      kind: 'HEADWAY_SAMPLE', tick: 100 + i * 12, ...headways[i],
    });
    assert.equal(result.accepted, true, headways[i].eventId);
  }
  const duplicateHeadway = behavior.record({
    kind: 'HEADWAY_SAMPLE', tick: 200, eventId: 'h1', headwaySeconds: 9, egoSpeedMps: 9,
  });
  assert.equal(duplicateHeadway.duplicate, true);
  snapshot = behavior.snapshot();
  assert.equal(snapshot.metrics.headwaySamples.value, 3);
  assert.equal(snapshot.metrics.ineligibleHeadwaySamples.value, 1);
  assertClose(snapshot.metrics.meanHeadwaySeconds.value, (1.2 + 1.8 + 0.4) / 3);
  // 0.25 s histogram midpoints: 0.4->0.375, 1.2->1.125, 1.8->1.875.
  assertClose(snapshot.metrics.medianHeadwaySeconds.value, 1.125);
  assertClose(snapshot.metrics.p90HeadwaySeconds.value, 1.875);

  // Stationary-only headway is NO_ELIGIBLE_SPEED, absent headway is NO_HEADWAY_SAMPLES.
  const stationary = createBehaviorMetrics();
  assert.equal(stationary.record({
    kind: 'HEADWAY_SAMPLE', eventId: 'x1', tick: 0, headwaySeconds: 2, egoSpeedMps: 0,
  }).accepted, true);
  const stationarySnapshot = stationary.snapshot();
  assert.equal(stationarySnapshot.metrics.headwaySamples.value, 0);
  assert.equal(stationarySnapshot.metrics.ineligibleHeadwaySamples.value, 1);
  for (const id of ['meanHeadwaySeconds', 'medianHeadwaySeconds', 'p90HeadwaySeconds']) {
    assert.equal(stationarySnapshot.metrics[id].state, METRIC_STATES.UNAVAILABLE);
    assert.equal(stationarySnapshot.metrics[id].value, null);
    assert.equal(stationarySnapshot.metrics[id].reason, 'NO_ELIGIBLE_SPEED');
  }

  // Sample interval option is declared consistently in ticks or seconds.
  const timed6 = createBehaviorMetrics({ sampleTicks: 6 });
  const timedSeconds = createBehaviorMetrics({ sampleSeconds: 0.05 });
  assert.equal(timed6.snapshot().sampleTicks, 6);
  assert.equal(timed6.snapshot().sampleSeconds, 0.05);
  assert.equal(timedSeconds.snapshot().sampleTicks, 6);
  timed6.record({ kind: 'SPEED_SAMPLE', eventId: 'a', tick: 0, speedMps: 1, limitMps: 2 });
  timed6.record({ kind: 'SPEED_SAMPLE', eventId: 'b', tick: 6, speedMps: 3, limitMps: 2 });
  const timedSnapshot = timed6.snapshot();
  assertClose(timedSnapshot.metrics.limitedSeconds.value, 0.1);
  assertClose(timedSnapshot.metrics.overLimitSeconds.value, 0.05);
  assert.throws(() => createBehaviorMetrics({ sampleTicks: 0 }), RangeError);
  assert.throws(() => createBehaviorMetrics({ sampleSeconds: 0.01 }), RangeError);
  assert.throws(() => createBehaviorMetrics({ sampleTicks: 12, sampleSeconds: 0.05 }), RangeError);
  assert.throws(() => createBehaviorMetrics({ unknownOption: 1 }), TypeError);

  // Reaction histogram median/p90 use 0.25 s bucket midpoints.
  const reactions = createBehaviorMetrics();
  for (let i = 0; i < 4; i += 1) {
    reactions.record({
      kind: 'OPPORTUNITY_OUTCOME', tick: i * 12, opportunityId: `g${i}`, occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true,
      reactionTicks: [12, 24, 48, 72][i],
    });
  }
  const reactionSnapshot = reactions.snapshot();
  // 0.1,0.2,0.4,0.6 s -> buckets 0,0,1,2 -> midpoints 0.125,0.125,0.375,0.625.
  assert.equal(reactionSnapshot.metrics.reactionSamples.value, 4);
  assertClose(reactionSnapshot.metrics.meanReactionSeconds.value, (12 + 24 + 48 + 72) / 120 / 4);
  assertClose(reactionSnapshot.metrics.medianReactionSeconds.value, (0.125 + 0.375) / 2);
  assert.equal(reactionSnapshot.metrics.meanSpeedMps.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(reactionSnapshot.metrics.meanSpeedMps.reason, 'NO_SPEED_SAMPLES');
});

test('behavior window snapshots distinguish no-data, data without opportunities and bounded memory', () => {
  const behavior = createBehaviorMetrics({ windowTicks: 120, maxWindows: 2 });
  behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 10, opportunityId: 'o1', occurrence: 1,
    opportunityKind: 'STOP', outcome: 'STOPPED', eligible: true, dwellTicks: 240,
  });
  behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'sp1', tick: 20, speedMps: 6, limitMps: 5 });
  behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 20, opportunityId: 'o2', occurrence: 1,
    opportunityKind: 'STOP', outcome: 'CROSSED_WITHOUT_STOP', eligible: true,
  });

  const w0 = behavior.getWindow(0);
  assert.equal(w0.hasData, true);
  assert.equal(w0.startTick, 0);
  assert.equal(w0.endTick, 120);
  assert.equal(w0.metrics.eligibleOpportunities.value, 2);
  assert.equal(w0.metrics.completeStops.value, 1);
  assert.equal(w0.metrics.stopDwellSeconds.value, 2);
  assert.equal(w0.metrics.speedSamples.value, 1);

  const empty = behavior.getWindow(1);
  assert.equal(empty.hasData, false);
  assert.equal(empty.reason, 'NO_DATA');
  assertAllUnavailableNoData(empty.metrics, BEHAVIOR_METRICS);
  for (const kind of BEHAVIOR_ROWS) {
    for (const field of BEHAVIOR_ROW_FIELDS) {
      assert.equal(empty.rows[kind][field].state, METRIC_STATES.UNAVAILABLE);
      assert.equal(empty.rows[kind][field].value, null);
      assert.equal(empty.rows[kind][field].reason, 'NO_DATA');
    }
  }

  behavior.record({ kind: 'SPEED_SAMPLE', eventId: 'sp2', tick: 130, speedMps: 4 });
  const w1 = behavior.getWindow(1);
  assert.equal(w1.hasData, true);
  assert.equal(w1.metrics.speedSamples.value, 1);
  assert.equal(w1.metrics.eligibleOpportunities.state, METRIC_STATES.AVAILABLE);
  assert.equal(w1.metrics.eligibleOpportunities.value, 0);
  assert.equal(w1.metrics.complianceRate.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(w1.metrics.complianceRate.reason, 'NO_OPPORTUNITIES');

  const capped = createBehaviorMetrics({ windowTicks: 10, maxWindows: 2 });
  capped.record({ kind: 'SPEED_SAMPLE', eventId: 'c0', tick: 1, speedMps: 1 });
  capped.record({ kind: 'SPEED_SAMPLE', eventId: 'c1', tick: 11, speedMps: 2 });
  capped.record({ kind: 'SPEED_SAMPLE', eventId: 'c2', tick: 21, speedMps: 3 });
  assert.equal(capped.snapshot().windows.droppedWindows, 1);
  assert.equal(capped.getWindow(0).hasData, false);
  assert.equal(capped.snapshot().metrics.speedSamples.value, 3);

  // Behavior adapter projects only ALL violations with sample size = eligible denominator.
  const adapter = adaptBehaviorKpi(behavior.snapshot());
  assertFrozen(adapter);
  assert.deepEqual(Object.keys(adapter.values), ['violations']);
  assert.equal(adapter.values.violations.value, 1);
  assert.equal(adapter.values.violations.sampleSize, 2);
  assert.equal(adapter.historyScans, 0);
  const emptyAdapter = adaptBehaviorKpi(empty);
  assert.equal(emptyAdapter.values.violations.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(emptyAdapter.values.violations.value, null);
  assert.equal(emptyAdapter.values.violations.reason, 'NO_DATA');
  assert.equal(emptyAdapter.values.violations.sampleSize, 0);
});

/* -------------------------------------------------------------------------- */
/* Comfort derivation and metrics                                             */
/* -------------------------------------------------------------------------- */

test('pure comfort derivation computes intervals, jerk, lateral demand, suppression windows and closed limits', () => {
  const derived = deriveComfortIntervals(rideSamples(0, [0, 3, 5, 5]));
  assertFrozen(derived);
  assert.equal(derived.ok, true);
  assert.equal(derived.reason, null);
  assert.deepEqual(derived.thresholds, COMFORT_THRESHOLDS);
  assert.equal(derived.totalSamples, 4);
  assert.equal(derived.usedSamples, 4);
  assert.equal(derived.intervals, 3);
  assert.equal(derived.passengerTicks, 360);
  assert.equal(derived.passengerSeconds, 3);
  assert.equal(derived.jerkSamples, 2);
  assert.equal(derived.lateralSamples, 0);
  assert.equal(derived.peakLongitudinalAcceleration, 3);
  assertClose(derived.meanLongitudinalAcceleration, 5 / 3);
  assert.equal(derived.peakLateralAcceleration, null);
  assert.equal(derived.meanLateralAcceleration, null);
  assert.equal(derived.peakJerk, 2);
  assert.equal(derived.accelerationViolations, 1);
  assert.equal(derived.jerkViolations, 0);
  assert.equal(derived.lateralViolations, 0);
  assert.equal(derived.lateralCapabilityCertified, false);
  assertClose(derived.comfortPenalty, 2 / 3);
  assertClose(derived.comfortScore, 13 / 3);
  assert.equal(derived.scoreState, 'AVAILABLE');
  assert.equal(derived.scoreReason, null);

  // Threshold equality is not a violation (strict >).
  const atThreshold = deriveComfortIntervals(rideSamples(0, [0, 2]));
  assert.equal(atThreshold.intervals, 1);
  assert.equal(atThreshold.accelerationViolations, 0);
  assert.equal(atThreshold.comfortPenalty, 0);
  assert.equal(atThreshold.comfortScore, 5);

  // Lateral component perpendicular to travel direction; capability gates violation.
  const lateralSamples = [
    { tick: 0, speedMps: 10, vx: 10, vz: 0 },
    { tick: 120, speedMps: 10, vx: 0, vz: 10 },
  ];
  const withCap = deriveComfortIntervals(lateralSamples, { lateralCapabilityMps2: 10 });
  assert.equal(withCap.lateralSamples, 1);
  assert.equal(withCap.lateralCapabilityCertified, true);
  assert.equal(withCap.lateralCapabilityMps2, 10);
  assertClose(withCap.peakLateralAcceleration, Math.sqrt(200));
  assertClose(withCap.meanLateralAcceleration, Math.sqrt(200));
  assert.equal(withCap.lateralViolations, 1);
  assertClose(withCap.comfortPenalty, 1);
  assertClose(withCap.comfortScore, 4);
  const withoutCap = deriveComfortIntervals(lateralSamples);
  assert.equal(withoutCap.lateralSamples, 1);
  assert.equal(withoutCap.lateralCapabilityCertified, false);
  assert.equal(withoutCap.lateralViolations, 0);
  assertClose(withoutCap.comfortPenalty, 0);
  assertClose(withoutCap.comfortScore, 5);

  // Suppression windows exclude samples inside them and remove crossing intervals.
  const samples = rideSamples(0, [0, 1, 2, 3]);
  const suppressed = deriveComfortIntervals(samples, {
    suppressionWindows: [{ startTick: 120, endTick: 120 }],
  });
  assert.equal(suppressed.ok, true);
  assert.equal(suppressed.excludedSamples, 1);
  assert.equal(suppressed.excludedIntervals, 1);
  assert.equal(suppressed.suppressionWindowCount, 1);
  assert.equal(suppressed.usedSamples, 3);
  assert.equal(suppressed.intervals, 1);
  assert.equal(suppressed.passengerSeconds, 1);
  assert.equal(suppressed.passengerTicks, 120);
  assert.equal(suppressed.jerkSamples, 0);
  assert.equal(suppressed.peakLongitudinalAcceleration, 1);
  assert.equal(suppressed.accelerationViolations, 0);
  const aliasSuppressed = deriveComfortIntervals(samples, {
    exclusionWindows: [{ tick: 120 }],
  });
  assertCanonicalEqual(aliasSuppressed, suppressed);
  const longSpan = deriveComfortIntervals(samples, {
    suppressionWindows: [{ startTick: 100, endTick: 200 }],
  });
  assert.equal(longSpan.excludedSamples, 1);
  assert.equal(longSpan.excludedIntervals, 1);
  assert.equal(longSpan.intervals, 1);
  assert.equal(longSpan.passengerSeconds, 1);

  // Intervals longer than 60 s (7200 ticks) are omitted instead of fabricated.
  const tooLong = deriveComfortIntervals([
    { tick: 0, speedMps: 0 },
    { tick: 7201, speedMps: 1 },
  ]);
  assert.equal(tooLong.ok, true);
  assert.equal(tooLong.omittedIntervals, 1);
  assert.equal(tooLong.intervals, 0);
  assert.equal(tooLong.passengerSeconds, 0);
  assert.equal(tooLong.comfortScore, null);
  assert.equal(tooLong.scoreState, 'UNAVAILABLE');
  assert.equal(tooLong.scoreReason, 'NO_EXPOSURE');
  const exactLimit = deriveComfortIntervals([
    { tick: 0, speedMps: 0 },
    { tick: 7200, speedMps: 60 },
  ]);
  assert.equal(exactLimit.omittedIntervals, 0);
  assert.equal(exactLimit.intervals, 1);
  assertClose(exactLimit.peakLongitudinalAcceleration, 1);

  // Closed refusals and limits.
  assert.equal(deriveComfortIntervals([{ tick: 120, speedMps: 0 }, { tick: 0, speedMps: 1 }]).reason, 'OUT_OF_ORDER');
  assert.equal(deriveComfortIntervals([{ tick: 0, speedMps: 0 }, { tick: 1, speedMps: 20 }]).reason, 'ACCELERATION_LIMIT');
  const jerkRefusal = deriveComfortIntervals([
    { tick: 0, speedMps: 20 },
    { tick: 1, speedMps: 20 - 8.325 },
    { tick: 2, speedMps: 20 },
  ]);
  assert.equal(jerkRefusal.ok, false);
  assert.equal(jerkRefusal.reason, 'JERK_LIMIT');
  assert.equal(deriveComfortIntervals([{ tick: 0, speedMps: -1 }]).reason, 'INVALID_NUMBER');
  assert.equal(deriveComfortIntervals([{ tick: 0, speedMps: 1, vx: 1 }]).reason, 'INVALID_SAMPLE');
  assert.equal(deriveComfortIntervals('not-array').reason, 'INVALID_SAMPLE');
  // Threshold/profile overrides are refused; only catalog defaults are accepted.
  assert.equal(deriveComfortIntervals(samples, { thresholds: { comfortDecelerationMps2: 1 } }).reason, 'UNKNOWN_FIELD');
  assert.equal(deriveComfortIntervals(samples, { thresholdSource: 'PROFILE' }).reason, 'UNKNOWN_FIELD');
  assert.equal(deriveComfortIntervals(samples, { lateralCapabilityMps2: 0 }).reason, 'VALUE_OUT_OF_RANGE');
  assert.equal(deriveComfortIntervals(samples, { suppressionWindows: [{ startTick: 10, endTick: 5 }] }).reason, 'INVALID_SUPPRESSION_WINDOW');
  assert.equal(deriveComfortIntervals(samples, {
    suppressionWindows: Array.from({ length: 65 }, (_, i) => ({ startTick: i, endTick: i })),
  }).reason, 'ARTIFACT_LIMIT');
});

test('comfort metrics aggregate passenger-only intervals across modes, keep impacts separate and survive ride eviction', () => {
  const comfort = createComfortMetrics();
  const fresh = comfort.snapshot();
  assertFrozen(fresh);
  assert.equal(fresh.historyScans, 0);
  assert.equal(fresh.kind, 'comfort');
  assert.equal(fresh.rides.maxRides, 512);
  assert.equal(fresh.rides.retained, 0);
  assert.equal(fresh.rides.droppedRides, 0);
  for (const id of COMFORT_METRIC_IDS) {
    assertMetricShape(fresh.metrics[id], id, COMFORT_METRICS[id]);
  }
  assert.equal(fresh.metrics.intervals.state, METRIC_STATES.AVAILABLE);
  assert.equal(fresh.metrics.intervals.value, 0);
  assert.equal(fresh.metrics.passengerSeconds.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(fresh.metrics.passengerSeconds.reason, 'NO_EXPOSURE');
  assert.equal(fresh.metrics.comfortScore.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(fresh.metrics.comfortScore.value, null);
  assert.equal(fresh.metrics.comfortScore.reason, 'NO_EXPOSURE');
  assert.equal(fresh.metrics.peakJerk.reason, 'NO_JERK_SAMPLES');
  assert.equal(fresh.metrics.peakLateralAcceleration.reason, 'NO_LATERAL_SAMPLES');
  assert.equal(fresh.metrics.peakImpulseNs.reason, 'NO_IMPACTS');
  assert.equal(fresh.metrics.impulseSumNs.value, 0);

  // Non-passenger rides are skipped, never aggregated as zero.
  const skippedPickup = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'skip-1', rideId: 'ride-skip', taxiId: 'taxi:1',
    startTick: 0, endTick: 120, ridePhase: 'TO_PICKUP', controlMode: 'AUTO',
    learningEligible: false, samples: rideSamples(0, [0, 4]),
  });
  assert.equal(skippedPickup.ok, true);
  assert.equal(skippedPickup.skipped, true);
  assert.equal(skippedPickup.accepted, false);
  assert.equal(skippedPickup.skipReason, 'NO_PASSENGER');
  const skippedPickupPhase = comfort.record({
    kind: 'PASSENGER_RIDE', eventId: 'skip-2', rideId: 'ride-skip-2',
    startTick: 130, endTick: 250, ridePhase: 'PICKUP', controlMode: 'MANUAL',
    learningEligible: true, samples: [],
  });
  assert.equal(skippedPickupPhase.skipped, true);
  assert.equal(comfort.snapshot().rides.retained, 0);
  assert.equal(comfort.stats().counters.skippedNoPassenger, 2);

  const rideEvent = {
    kind: 'PASSENGER_RIDE', eventId: 'ride-e1', rideId: 'ride:1', taxiId: 'taxi:1',
    startTick: 0, endTick: 360, ridePhase: 'TO_DROPOFF', controlMode: 'AUTO',
    learningEligible: false, samples: rideSamples(0, [0, 3, 5, 5]),
  };
  const recorded = comfort.record(rideEvent);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.accepted, true);
  assertFrozen(recorded);
  assertFrozen(recorded.ride);
  assert.equal(recorded.ride.controlMode, 'AUTO');
  assert.equal(recorded.ride.learningEligible, false);
  assert.equal(recorded.ride.passengerAboard, true);

  let snapshot = comfort.snapshot();
  assert.equal(snapshot.metrics.intervals.value, 3);
  assert.equal(snapshot.metrics.passengerSeconds.value, 3);
  assert.equal(snapshot.metrics.peakLongitudinalAcceleration.value, 3);
  assertClose(snapshot.metrics.meanLongitudinalAcceleration.value, 5 / 3);
  assert.equal(snapshot.metrics.jerkSamples.value, 2);
  assert.equal(snapshot.metrics.peakJerk.value, 2);
  assert.equal(snapshot.metrics.accelerationViolations.value, 1);
  assertClose(snapshot.metrics.comfortPenalty.value, 2 / 3);
  assertClose(snapshot.metrics.comfortScore.value, 13 / 3);
  assert.equal(snapshot.metrics.comfortScore.sampleSize, 3);
  assert.equal(snapshot.rides.retained, 1);
  assert.equal(snapshot.rides.droppedRides, 0);
  assert.equal(comfort.getRide('ride:1').rideId, 'ride:1');
  assert.equal(comfort.listRides().length, 1);
  const readModel = comfort.readModel();
  assert.equal(readModel.rides.length, 1);
  assertFrozen(readModel);
  assert.equal(comfort.readModel({ includeRides: false }).rides.retained, 1);

  // Duplicate event id and duplicate retained ride id are rejected without change.
  const beforeDuplicate = canonicalJSON({ metrics: snapshot.metrics, totals: snapshot.totals });
  const duplicate = comfort.recordRide({ ...rideEvent, samples: rideSamples(0, [0, 4]) });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reason, 'DUPLICATE');
  const duplicateRide = comfort.recordRide({
    ...rideEvent, eventId: 'ride-e1b', ridePhase: 'DROPOFF',
  });
  assert.equal(duplicateRide.ok, false);
  assert.equal(duplicateRide.reason, 'DUPLICATE_RIDE');
  assert.equal(
    canonicalJSON({ metrics: comfort.snapshot().metrics, totals: comfort.snapshot().totals }),
    beforeDuplicate,
  );

  // Same physical facts in MANUAL/LEARNING aggregate identically to AUTO.
  const manual = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'ride-e2', rideId: 'ride:2', taxiId: 'taxi:2',
    startTick: 0, endTick: 360, ridePhase: 'DROPOFF', controlMode: 'MANUAL',
    learningEligible: true, samples: rideSamples(0, [0, 3, 5, 5]),
  });
  assert.equal(manual.accepted, true);
  const learning = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'ride-e3', rideId: 'ride:3', taxiId: 'taxi:3',
    startTick: 0, endTick: 360, ridePhase: 'DROPOFF', controlMode: 'LEARNING',
    learningEligible: true, samples: rideSamples(0, [0, 3, 5, 5]),
  });
  assert.equal(learning.accepted, true);
  snapshot = comfort.snapshot();
  assert.equal(snapshot.metrics.intervals.value, 9);
  assert.equal(snapshot.metrics.accelerationViolations.value, 3);
  assert.equal(snapshot.metrics.comfortScore.sampleSize, 9);
  assertClose(snapshot.metrics.meanLongitudinalAcceleration.value, 5 / 3);
  assertClose(snapshot.metrics.comfortPenalty.value, 2 / 3);
  assertClose(snapshot.metrics.comfortScore.value, 13 / 3);
  assert.equal(comfort.getRide('ride:2').controlMode, 'MANUAL');
  assert.equal(comfort.getRide('ride:2').learningEligible, true);
  assert.equal(comfort.getRide('ride:3').controlMode, 'LEARNING');

  // Impacts are accumulated separately and never change comfort intervals or score.
  const beforeImpact = comfort.snapshot().metrics;
  const impact1 = comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-1', rideId: 'ride:1', incidentId: 'inc:1',
    taxiId: 'taxi:1', tick: 361, impulseNs: 500,
  });
  assert.equal(impact1.accepted, true);
  const impact2 = comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-2', rideId: 'ride:1', incidentId: 'inc:2',
    taxiId: 'taxi:1', tick: 362, impulseNs: 1500.5,
  });
  const impact3 = comfort.record({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-3', rideId: 'ride:2', incidentId: 'inc:3',
    taxiId: 'taxi:2', tick: 363, impulseNs: 300,
  });
  assert.equal(impact2.accepted, true);
  assert.equal(impact3.accepted, true);
  snapshot = comfort.snapshot();
  assert.equal(snapshot.metrics.impacts.value, 3);
  assert.equal(snapshot.metrics.impulseSumNs.value, 2300.5);
  assert.equal(snapshot.metrics.peakImpulseNs.value, 1500.5);
  assert.equal(snapshot.metrics.affectedRides.value, 2);
  assert.equal(snapshot.metrics.peakImpulseNs.sampleSize, 3);
  for (const id of ['intervals', 'passengerSeconds', 'accelerationViolations', 'jerkViolations', 'lateralViolations', 'comfortPenalty', 'comfortScore']) {
    assert.equal(snapshot.metrics[id].value, beforeImpact[id].value, id);
  }
  const duplicateImpact = comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-1', rideId: 'ride:1', incidentId: 'inc:9', tick: 364, impulseNs: 1,
  });
  assert.equal(duplicateImpact.duplicate, true);
  assert.equal(duplicateImpact.reason, 'DUPLICATE');
  assert.equal(comfort.snapshot().metrics.impacts.value, 3);
  assert.equal(comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-bad', rideId: 'ride:1', incidentId: 'inc:b', tick: 365, impulseNs: -1,
  }).reason, 'INVALID_IMPULSE');
  assert.equal(comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-big', rideId: 'ride:1', incidentId: 'inc:b', tick: 365,
    impulseNs: 1e12 + 1,
  }).reason, 'IMPULSE_LIMIT');
  assert.equal(comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'imp-big', rideId: 'ride:1', incidentId: 'inc:b', tick: 365,
    impulseNs: 1e12,
  }).accepted, true);
  assert.equal(comfort.snapshot().metrics.peakImpulseNs.value, 1e12);
});

test('comfort pooled fleet score is not an average of ride scores and suppression excludes comfort without hiding impacts', () => {
  const comfort = createComfortMetrics({ windowTicks: 1200 });
  // Ride A: 1 interval, a = 4 m/s² -> violation fraction 1, score 3.
  const rideA = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'a', rideId: 'ride:a', taxiId: 'taxi:a',
    startTick: 0, endTick: 120, ridePhase: 'DROPOFF', controlMode: 'AUTO',
    learningEligible: false, samples: rideSamples(0, [0, 4]),
  });
  // Ride B: 3 intervals, a = 1 m/s² -> no violations, score 5.
  const rideB = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'b', rideId: 'ride:b', taxiId: 'taxi:b',
    startTick: 0, endTick: 360, ridePhase: 'TO_DROPOFF', controlMode: 'AUTO',
    learningEligible: false, samples: rideSamples(0, [0, 1, 2, 3]),
  });
  assert.equal(rideA.accepted, true);
  assert.equal(rideB.accepted, true);
  assertClose(rideA.ride.comfortScore, 3);
  assertClose(rideB.ride.comfortScore, 5);

  let snapshot = comfort.snapshot();
  assert.equal(snapshot.metrics.intervals.value, 4);
  assert.equal(snapshot.metrics.accelerationViolations.value, 1);
  assert.equal(snapshot.metrics.jerkSamples.value, 2);
  assert.equal(snapshot.metrics.jerkViolations.value, 0);
  // Pooled acceleration fraction 1/4 -> penalty 0.5 -> score 4.5, not (3+5)/2 = 4.
  assertClose(snapshot.metrics.comfortPenalty.value, 0.5);
  assertClose(snapshot.metrics.comfortScore.value, 4.5);
  assert.notEqual(snapshot.metrics.comfortScore.value, 4);
  // Pooled mean |a| = (4+1+1+1)/4 = 1.75, not (4+1)/2 = 2.5.
  assertClose(snapshot.metrics.meanLongitudinalAcceleration.value, 1.75);
  assert.notEqual(snapshot.metrics.meanLongitudinalAcceleration.value, 2.5);

  // Suppression removes comfort samples and crossing intervals; impact remains separate.
  const isolated = createComfortMetrics();
  const suppressed = isolated.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 's1', rideId: 'ride:suppressed', taxiId: 'taxi:1',
    startTick: 0, endTick: 240, ridePhase: 'TO_DROPOFF', controlMode: 'MANUAL',
    learningEligible: true, samples: rideSamples(0, [0, 10, 10]),
    suppressionWindows: [{ startTick: 120, endTick: 120 }],
  });
  assert.equal(suppressed.accepted, true);
  assert.equal(suppressed.ride.excludedSamples, 1);
  assert.equal(suppressed.ride.excludedIntervals, 1);
  assert.equal(suppressed.ride.intervals, 0);
  assert.equal(suppressed.ride.comfortScore, null);
  assert.equal(suppressed.ride.scoreReason, 'NO_EXPOSURE');
  assert.equal(isolated.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 's-imp', rideId: 'ride:suppressed', incidentId: 'inc:s',
    tick: 120, impulseNs: 999,
  }).accepted, true);
  const isolatedSnapshot = isolated.snapshot();
  assert.equal(isolatedSnapshot.metrics.intervals.value, 0);
  assert.equal(isolatedSnapshot.metrics.comfortScore.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(isolatedSnapshot.metrics.comfortScore.value, null);
  assert.equal(isolatedSnapshot.metrics.comfortScore.reason, 'NO_EXPOSURE');
  assert.equal(isolatedSnapshot.metrics.impacts.value, 1);
  assert.equal(isolatedSnapshot.metrics.peakImpulseNs.value, 999);
  assert.equal(isolatedSnapshot.metrics.impulseSumNs.value, 999);
});

test('comfort rejects overlapping or out-of-order ride intervals, caps read-model rides and keeps fleet aggregates', () => {
  const orderMeter = createComfortMetrics();
  const mkRide = (eventId, rideId, taxiId, startTick, endTick) => ({
    kind: 'PASSENGER_RIDE', eventId, rideId, taxiId, startTick, endTick,
    ridePhase: 'DROPOFF', controlMode: 'AUTO', learningEligible: false,
    samples: [{ tick: startTick, speedMps: 1 }, { tick: endTick, speedMps: 2 }],
  });
  assert.equal(orderMeter.recordRide(mkRide('e1', 'r1', 't1', 100, 300)).accepted, true);
  const overlap = orderMeter.recordRide(mkRide('e2', 'r2', 't1', 200, 400));
  assert.equal(overlap.ok, false);
  assert.equal(overlap.reason, 'OUT_OF_ORDER');
  const backInTime = orderMeter.recordRide(mkRide('e3', 'r3', 't1', 50, 90));
  assert.equal(backInTime.reason, 'OUT_OF_ORDER');
  // Touching intervals (new start == previous end) and another taxi interleaving are allowed.
  assert.equal(orderMeter.recordRide(mkRide('e4', 'r4', 't1', 300, 400)).accepted, true);
  assert.equal(orderMeter.recordRide(mkRide('e5', 'r5', 't2', 0, 50)).accepted, true);
  assert.equal(orderMeter.stats().counters.rejections.OUT_OF_ORDER, 2);
  const orderSnapshot = orderMeter.snapshot();
  assert.equal(orderSnapshot.metrics.intervals.value, 3);
  assert.equal(orderSnapshot.metrics.passengerSeconds.value, (200 + 100 + 50) / 120);

  const capped = createComfortMetrics({ maxRides: 2 });
  for (let i = 1; i <= 3; i += 1) {
    const start = (i - 1) * 200;
    const result = capped.recordRide({
      kind: 'PASSENGER_RIDE', eventId: `cap-e${i}`, rideId: `cap-r${i}`, taxiId: `cap-t${i}`,
      startTick: start, endTick: start + 120, ridePhase: 'DROPOFF', controlMode: 'AUTO',
      learningEligible: false, samples: rideSamples(start, [0, 1]),
    });
    assert.equal(result.accepted, true);
  }
  const cappedSnapshot = capped.snapshot();
  assert.equal(cappedSnapshot.rides.retained, 2);
  assert.equal(cappedSnapshot.rides.droppedRides, 1);
  assert.equal(cappedSnapshot.metrics.intervals.value, 3);
  assert.equal(cappedSnapshot.totals.intervals, 3);
  assert.equal(capped.getRide('cap-r1'), null);
  assert.equal(capped.getRide('cap-r2').rideId, 'cap-r2');
  assert.deepEqual(capped.listRides().map((ride) => ride.rideId), ['cap-r2', 'cap-r3']);
  assert.throws(() => capped.readModel({ unknown: true }), TypeError);
  assert.throws(() => capped.readModel({ includeRides: 'yes' }), TypeError);
});

test('comfort windows report aggregated intervals/impacts and NO_DATA for empty windows', () => {
  const comfort = createComfortMetrics({ windowTicks: 120 });
  const rideA = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'wa', rideId: 'w-ride-a', taxiId: 'w-taxi-a',
    startTick: 0, endTick: 12, ridePhase: 'TO_DROPOFF', controlMode: 'AUTO',
    learningEligible: false, samples: [{ tick: 0, speedMps: 0 }, { tick: 12, speedMps: 0.1 }],
  });
  assert.equal(rideA.accepted, true);
  const rideB = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'wb', rideId: 'w-ride-b', taxiId: 'w-taxi-b',
    startTick: 240, endTick: 252, ridePhase: 'DROPOFF', controlMode: 'LEARNING',
    learningEligible: true, samples: [{ tick: 240, speedMps: 0 }, { tick: 252, speedMps: 0.2 }],
  });
  assert.equal(rideB.accepted, true);
  assert.equal(comfort.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'wi', rideId: 'w-ride-b', incidentId: 'w-inc',
    tick: 300, impulseNs: 42,
  }).accepted, true);

  const w0 = comfort.getWindow(0);
  assert.equal(w0.hasData, true);
  assert.equal(w0.metrics.intervals.value, 1);
  assert.equal(w0.metrics.comfortScore.state, METRIC_STATES.AVAILABLE);
  assert.equal(w0.metrics.impacts.value, 0);

  const empty = comfort.getWindow(1);
  assert.equal(empty.hasData, false);
  assert.equal(empty.reason, 'NO_DATA');
  assertAllUnavailableNoData(empty.metrics, COMFORT_METRICS);
  assert.equal(empty.metrics.impacts.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(empty.metrics.impacts.value, null);

  // A passenger ride with no trace is data, but its comfort term stays NO_EXPOSURE.
  const emptyTrace = comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'wc', rideId: 'w-ride-c', taxiId: 'w-taxi-c',
    startTick: 120, endTick: 132, ridePhase: 'DROPOFF', passengerAboard: true, controlMode: 'AUTO',
    learningEligible: false, samples: [],
  });
  assert.equal(emptyTrace.accepted, true);
  assert.equal(emptyTrace.ride.intervals, 0);
  assert.equal(emptyTrace.ride.scoreState, 'UNAVAILABLE');
  assert.equal(emptyTrace.ride.scoreReason, 'NO_EXPOSURE');
  const w1 = comfort.getWindow(1);
  assert.equal(w1.hasData, true);
  assert.equal(w1.reason, null);
  assert.equal(w1.metrics.intervals.state, METRIC_STATES.AVAILABLE);
  assert.equal(w1.metrics.intervals.value, 0);
  assert.equal(w1.metrics.passengerSeconds.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(w1.metrics.passengerSeconds.reason, 'NO_EXPOSURE');
  assert.equal(w1.metrics.comfortScore.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(w1.metrics.comfortScore.value, null);
  assert.equal(w1.metrics.comfortScore.reason, 'NO_EXPOSURE');

  const w2 = comfort.getWindow(2);
  assert.equal(w2.hasData, true);
  assert.equal(w2.metrics.intervals.value, 1);
  assert.equal(w2.metrics.impacts.value, 1);
  assert.equal(w2.metrics.peakImpulseNs.value, 42);
  // Ride B's 0.2 m/s delta over 0.1 s is 2 m/s² (threshold equality -> no violation).
  assert.equal(w2.metrics.accelerationViolations.value, 0);
  assert.equal(comfort.snapshot().metrics.intervals.value, 2);
  assert.equal(comfort.snapshot().metrics.impacts.value, 1);
});

/* -------------------------------------------------------------------------- */
/* Mission adapter, combined read model and bounded 10 Hz consumption         */
/* -------------------------------------------------------------------------- */

test('mission and KPI adapters are pure, read-only and preserve unavailable values', () => {
  const service = createServiceMetrics();
  const behavior = createBehaviorMetrics();
  const comfort = createComfortMetrics();
  const mission = buildMissionMetricsAdapter({ service, behavior, comfort });
  assertFrozen(mission);
  assert.equal(mission.kind, 'mission-metrics-adapter');
  assert.equal(mission.readOnly, true);
  assert.equal(mission.comfortSeparateFromStyle, true);
  assert.equal(mission.styleScoreUsed, false);
  assert.equal(mission.profileWrites, 0);
  assert.equal(mission.learningJobs, 0);
  assert.equal(mission.xpWrites, 0);
  assert.equal(mission.historyScans, 0);
  assert.deepEqual(mission.sideEffects, SIDE_EFFECTS);
  assert.equal(mission.thresholdSource, COMFORT_THRESHOLD_SOURCE);
  assert.deepEqual(mission.thresholds, COMFORT_THRESHOLDS);
  assert.equal(mission.comfort.kpi.comfortScore.state, METRIC_STATES.UNAVAILABLE);
  assert.equal(mission.comfort.kpi.comfortScore.value, null);
  assert.equal(mission.comfort.kpi.comfortScore.reason, 'NO_EXPOSURE');
  assert.equal(mission.comfort.kpi.comfortScore.sampleSize, 0);
  assert.equal(mission.behavior.kpi.violations.state, METRIC_STATES.AVAILABLE);
  assert.equal(mission.behavior.kpi.violations.value, 0);
  assert.equal(mission.behavior.kpi.violations.sampleSize, 0);
  assert.equal(mission.service.kpi.completedRides.value, 0);
  assert.equal(mission.service.kpi.totalDistanceM.value, null);
  assert.equal(mission.comfort.scoreModelVersion, METRICS_SCORE_MODEL_VERSION);
  assert.deepEqual(mission.comfort.scoreCoefficients, COMFORT_PENALTY_COEFFICIENTS);
  assert.equal(Object.keys(mission.behavior.rows).length, 6);
  for (const row of BEHAVIOR_ROWS) {
    assert.deepEqual(Object.keys(mission.behavior.rows[row]).sort(), [...BEHAVIOR_ROW_FIELDS].sort());
  }

  // Fill sources and check composed adapters.
  service.setFleetExposure({ vehicles: 20, simulatedSeconds: 100, certified: true });
  service.setOpportunities(3);
  service.record({ kind: 'RIDE_TERMINAL', eventId: 'r1', tick: 1, rideId: 'ride:1', outcome: 'COMPLETED', tripSeconds: 30 });
  service.record({ kind: 'VEHICLE_DISTANCE', eventId: 'r2', tick: 2, distanceM: 1000 });
  behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 10, opportunityId: 'opp:1', occurrence: 1,
    opportunityKind: 'RED', outcome: 'CROSSED', eligible: true,
  });
  behavior.record({
    kind: 'OPPORTUNITY_OUTCOME', tick: 11, opportunityId: 'opp:2', occurrence: 1,
    opportunityKind: 'RED', outcome: 'HELD', eligible: true,
  });
  comfort.recordRide({
    kind: 'PASSENGER_RIDE', eventId: 'c1', rideId: 'ride:c1', taxiId: 'taxi:1',
    startTick: 0, endTick: 120, ridePhase: 'DROPOFF', controlMode: 'AUTO',
    learningEligible: false, samples: rideSamples(0, [0, 2]),
  });

  const kpi = buildKpiAdapters({ service, behavior, comfort });
  assertFrozen(kpi);
  assert.equal(kpi.service.values.completedRides.value, 1);
  assert.equal(kpi.service.values.averageRideSeconds.value, 30);
  assert.equal(kpi.service.values.totalDistanceM.value, 1000);
  assert.equal(kpi.behavior.values.violations.value, 1);
  assert.equal(kpi.behavior.values.violations.sampleSize, 2);
  assert.equal(kpi.comfort.values.comfortScore.state, METRIC_STATES.AVAILABLE);
  assert.equal(kpi.comfort.values.comfortScore.value, 5);
  assert.equal(kpi.comfort.values.comfortScore.sampleSize, 1);
  assert.equal(kpi.historyScans, 0);

  const missionFilled = buildMissionMetricsAdapter({
    service: service.snapshot(),
    behavior: behavior.snapshot(),
    comfort: comfort.snapshot(),
  });
  assert.equal(missionFilled.behavior.kpi.violations.value, 1);
  assert.equal(missionFilled.behavior.kpi.violations.sampleSize, 2);
  assert.equal(missionFilled.comfort.kpi.comfortScore.value, 5);
  assert.equal(missionFilled.comfort.kpi.comfortScore.sampleSize, 1);
  assert.equal(missionFilled.xpWrites, 0);
  assert.equal(missionFilled.profileWrites, 0);

  const readModel = buildMetricsReadModel({ service, behavior, comfort });
  assertFrozen(readModel);
  assert.equal(readModel.historyScans, 0);
  assert.deepEqual(readModel.sideEffects, SIDE_EFFECTS);
  assert.equal(readModel.service.kind, 'service');
  assert.equal(readModel.behavior.kind, 'behavior');
  assert.equal(readModel.comfort.kind, 'comfort');
  assert.equal(readModel.mission.kind, 'mission-metrics-adapter');
  assert.equal(readModel.kpi.comfort.values.comfortScore.value, 5);
  assert.equal(service.stats().snapshotCalls, 4);
  assert.equal(behavior.stats().snapshotCalls, 4);
  assert.equal(comfort.stats().snapshotCalls, 4);
  assert.equal(readModel.cadence.maxConsumerHz, 10);

  // Malformed sources/snapshots fail closed with closed interface errors.
  assert.throws(() => buildKpiAdapters({ service }), (error) => error.reason === 'INVALID_OPTIONS');
  assert.throws(() => buildKpiAdapters({ service, behavior, comfort, extra: true }), (error) => error.reason === 'INVALID_OPTIONS');
  assert.throws(() => adaptServiceKpi(behavior.snapshot()), (error) => error.reason === 'INVALID_SNAPSHOT');
  assert.throws(() => adaptComfortKpi({ kind: 'comfort', historyScans: 1, metrics: {} }), (error) => error.reason === 'INVALID_SNAPSHOT');
});

test('same facts replay deterministically and 10 Hz consumption matches full-rate accumulation with historyScans 0', () => {
  function runScenario(pollAt10Hz) {
    const service = createServiceMetrics({ windowTicks: 120 });
    const behavior = createBehaviorMetrics({ windowTicks: 120 });
    const comfort = createComfortMetrics({ windowTicks: 120 });
    const fixture = createFixture({ seed: 'pbi-299-metrics' });
    const rng = createRng('pbi-299-speeds');
    service.setFleetExposure({ vehicles: 20, simulatedSeconds: 24, certified: true });
    service.setOpportunities(2);
    let pollCount = 0;
    let readsValid = true;
    const poll = () => {
      pollCount += 1;
      const snapshots = [service.snapshot(), behavior.snapshot(), comfort.snapshot()];
      for (const snap of snapshots) {
        if (snap.historyScans !== 0) readsValid = false;
        if (snap.sideEffects.xpWrites !== 0 || snap.sideEffects.profileWrites !== 0) readsValid = false;
        assertFrozen(snap);
      }
    };
    fixture.advance(240, ({ tick }) => {
      if (tick === 0) {
        assert.equal(service.record({ kind: 'RIDE_TERMINAL', eventId: 'ride-0', tick: 0, rideId: 'r0', outcome: 'COMPLETED', tripSeconds: 12, distanceM: 40 }).accepted, true);
      }
      if (tick === 12) {
        assert.equal(service.record({ kind: 'VEHICLE_DISTANCE', eventId: 'dist-12', tick: 12, distanceM: 120 }).accepted, true);
        assert.equal(service.record({ kind: 'COLLISION', eventId: 'col-12', tick: 12 }).accepted, true);
      }
      if (tick === 60) {
        assert.equal(behavior.record({
          kind: 'OPPORTUNITY_OUTCOME', tick: 60, opportunityId: 'opp:stop:1', occurrence: 1,
          opportunityKind: 'STOP', outcome: 'STOPPED', eligible: true, dwellTicks: 180,
        }).accepted, true);
      }
      if (tick === 24) {
        assert.equal(comfort.recordRide({
          kind: 'PASSENGER_RIDE', eventId: 'comfort-ride', rideId: 'ride:c', taxiId: 'taxi:1',
          startTick: 0, endTick: 24, ridePhase: 'TO_DROPOFF', controlMode: 'AUTO',
          learningEligible: false, samples: [
            { tick: 0, speedMps: 0 },
            { tick: 12, speedMps: 0.15 },
            { tick: 24, speedMps: 0.3 },
          ],
        }).accepted, true);
        assert.equal(comfort.recordImpact({
          kind: 'PASSENGER_IMPACT', eventId: 'comfort-impact', rideId: 'ride:c', incidentId: 'inc:1',
          tick: 24, impulseNs: 250,
        }).accepted, true);
      }
      if (tick === 130) {
        assert.equal(service.record({ kind: 'VIOLATION', eventId: 'viol-130', tick: 130, violationKind: 'RED' }).accepted, true);
      }
      if (isMetricReadTick(tick)) {
        const speedMps = 4 + rng.float(0, 6);
        assert.equal(behavior.record({
          kind: 'SPEED_SAMPLE', eventId: `speed-${tick}`, tick, speedMps, limitMps: 8,
        }).accepted, true);
        if (pollAt10Hz) poll();
      }
    });
    if (!pollAt10Hz) poll();
    return {
      service: service.snapshot(),
      behavior: behavior.snapshot(),
      comfort: comfort.snapshot(),
      kpi: buildKpiAdapters({ service, behavior, comfort }),
      mission: buildMissionMetricsAdapter({ service, behavior, comfort }),
      pollCount,
      readsValid,
    };
  }

  const first = runScenario(true);
  assert.equal(first.pollCount, 20);
  assert.equal(first.readsValid, true);
  assert.equal(first.service.historyScans, 0);
  assert.equal(first.behavior.historyScans, 0);
  assert.equal(first.comfort.historyScans, 0);
  assert.equal(first.service.snapshotCalls, 21);
  assert.equal(first.behavior.snapshotCalls, 21);
  assert.equal(first.comfort.snapshotCalls, 21);
  assert.equal(first.service.metrics.completedRides.value, 1);
  assert.equal(first.service.metrics.collisions.value, 1);
  assert.equal(first.service.metrics.violations.value, 1);
  assert.equal(first.service.metrics.totalDistanceM.value, 120);
  assert.equal(first.service.metrics.rideDistanceM.value, 40);
  assert.equal(first.behavior.metrics.eligibleOpportunities.value, 1);
  assert.equal(first.behavior.metrics.completeStops.value, 1);
  assert.equal(first.behavior.metrics.speedSamples.value, 20);
  assert.equal(first.comfort.metrics.intervals.value, 2);
  assert.equal(first.comfort.metrics.accelerationViolations.value, 0);
  assert.equal(first.comfort.metrics.impacts.value, 1);
  assert.equal(first.service.windows.retained, 2);
  assert.equal(first.behavior.windows.retained, 2);
  assert.equal(first.comfort.windows.retained, 1);

  const repeated = assertDeterministic(() => runScenario(true), 'metrics 10 Hz scenario');
  assertCanonicalEqual(repeated, first);

  const fullRate = runScenario(false);
  assert.equal(fullRate.pollCount, 1);
  assert.equal(fullRate.service.snapshotCalls, 2);
  assert.equal(fullRate.behavior.snapshotCalls, 2);
  assert.equal(fullRate.comfort.snapshotCalls, 2);
  for (const meter of ['service', 'behavior', 'comfort']) {
    assertCanonicalEqual(
      { metrics: fullRate[meter].metrics, totals: fullRate[meter].totals },
      { metrics: first[meter].metrics, totals: first[meter].totals },
      `${meter} metrics must not depend on snapshot polling`,
    );
  }
  assertCanonicalEqual(fullRate.kpi.service.values, first.kpi.service.values);
  assertCanonicalEqual(fullRate.kpi.behavior.values, first.kpi.behavior.values);
  assertCanonicalEqual(fullRate.kpi.comfort.values, first.kpi.comfort.values);

  // No history is retained: snapshot does not expose event arrays or scans.
  const serialized = canonicalJSON(first.service);
  assert.equal(serialized.includes('"historyScans":0'), true);
  for (const key of Object.keys(first.service)) {
    assert.equal(/events|history$|log$/i.test(key), false, key);
  }
});

test('replay of the same simulation facts with reordered ticks produces identical behavior/comfort metrics', () => {
  const events = [
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 10, opportunityId: 'o1', occurrence: 1,
      opportunityKind: 'GREEN', outcome: 'RELEASED', eligible: true, reactionTicks: 24,
    },
    {
      kind: 'OPPORTUNITY_OUTCOME', tick: 20, opportunityId: 'o2', occurrence: 1,
      opportunityKind: 'LANE_CHANGE', outcome: 'ABORTED', eligible: true,
    },
    { kind: 'SPEED_SAMPLE', eventId: 's1', tick: 0, speedMps: 5.1, limitMps: 5.0 },
    { kind: 'SPEED_SAMPLE', eventId: 's2', tick: 12, speedMps: 6.2, limitMps: 5.0 },
    { kind: 'HEADWAY_SAMPLE', eventId: 'h1', tick: 24, headwaySeconds: 1.2, egoSpeedMps: 4 },
  ];
  const forward = createBehaviorMetrics();
  const reverse = createBehaviorMetrics();
  for (const event of events) forward.record(event);
  for (const event of [...events].reverse()) reverse.record(event);
  assertCanonicalEqual(reverse.snapshot(), forward.snapshot(), 'behavior metrics order independence');

  const comfortA = createComfortMetrics();
  const comfortB = createComfortMetrics();
  assert.equal(comfortA.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'i2', rideId: 'r2', incidentId: 'inc:2', tick: 50, impulseNs: 900,
  }).accepted, true);
  assert.equal(comfortA.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'i1', rideId: 'r1', incidentId: 'inc:1', tick: 40, impulseNs: 100,
  }).accepted, true);
  assert.equal(comfortB.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'i1', rideId: 'r1', incidentId: 'inc:1', tick: 40, impulseNs: 100,
  }).accepted, true);
  assert.equal(comfortB.recordImpact({
    kind: 'PASSENGER_IMPACT', eventId: 'i2', rideId: 'r2', incidentId: 'inc:2', tick: 50, impulseNs: 900,
  }).accepted, true);
  // affectedRides/impacts/sums are order independent for out-of-order ticks.
  assert.equal(comfortA.snapshot().metrics.impacts.value, 2);
  assertCanonicalEqual(
    {
      metrics: comfortA.snapshot().metrics,
      totals: comfortA.snapshot().totals,
    },
    {
      metrics: comfortB.snapshot().metrics,
      totals: comfortB.snapshot().totals,
    },
    'comfort impact metrics order independence',
  );
  assert.equal(METRIC_REASONS.INVALID_SNAPSHOT, 'INVALID_SNAPSHOT');
  assert.ok(canonicalJSON(COMFORT_THRESHOLDS).includes('PARAMETER_CATALOG_DEFAULT'));
});
