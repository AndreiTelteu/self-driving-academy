/**
 * Deterministic tests for PBI 324: simulated 0-5 customer reviews derived from
 * real delay, passenger comfort snapshots (shared `deriveComfortIntervals`
 * derivation with suppression windows), explicit incidents/blocked facts and
 * closed terminal outcomes. Covers integer rating formula, deterministic
 * preference seed, closed reasons/errors, one review per ride, duplicate and
 * explicit historical reissue with KPI deltas, comfort/incident separation,
 * availability (UNAVAILABLE vs real zero), bounded FIFO registries, verified
 * snapshot/restore, reset/dispose, structural zero XP/profile/demand side
 * effects and deterministic replay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_REVIEW_MODEL,
  REVIEW_MODEL_VERSION,
  REVIEW_MODEL_KEYS,
  REVIEW_REASON_CODES,
  REVIEW_REASON_CODE_LIST,
  REVIEW_REASON_VOCABULARY_VERSION,
  REVIEW_RESULT_REASONS,
  REVIEW_RESULT_STATUSES,
  REVIEW_SIDE_EFFECTS,
  REVIEWS_ERROR_REASONS,
  REVIEWS_LIMITS,
  REVIEWS_SCHEMA_VERSION,
  REVIEWS_TICK_HZ,
  REVIEWS_UNITS,
  REVIEWS_VERSION,
  ReviewsError,
  computeReviewRating,
  createReviewModel,
  createReviewStore,
  preferenceAdjustmentFor,
  preferenceDrawFor,
  preferenceSeedFor,
  reviewIdFor,
  reviewKeyFor,
} from '../src/sim/reviews.js';
import { deriveComfortIntervals } from '../src/sim/metrics.js';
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

function expectReviewsError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ReviewsError, `expected ReviewsError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(REVIEWS_ERROR_REASONS).includes(caught.reason));
  return caught;
}

const SMOOTH_SAMPLES = [
  { tick: 0, speedMps: 10 },
  { tick: 12, speedMps: 10 },
  { tick: 24, speedMps: 10 },
  { tick: 36, speedMps: 10 },
];

// Harsh acceleration/jerk before a smooth tail; suppressing ticks 0..36 leaves
// two smooth intervals with explicit excluded sample/interval counters.
const HARSH_THEN_SMOOTH_SAMPLES = [
  { tick: 0, speedMps: 10 },
  { tick: 12, speedMps: 12 },
  { tick: 24, speedMps: 10 },
  { tick: 36, speedMps: 12 },
  { tick: 48, speedMps: 10 },
  { tick: 60, speedMps: 10 },
  { tick: 72, speedMps: 10 },
];

const LATERAL_CAPABILITY = 12.75; // real sedan-like grip x 9.81, never a constant

const SMOOTH_COMFORT = deriveComfortIntervals(SMOOTH_SAMPLES, {
  lateralCapabilityMps2: LATERAL_CAPABILITY,
});
const HARSH_COMFORT = deriveComfortIntervals(HARSH_THEN_SMOOTH_SAMPLES.slice(0, 4), {
  lateralCapabilityMps2: LATERAL_CAPABILITY,
});
const SUPPRESSED_COMFORT = deriveComfortIntervals(HARSH_THEN_SMOOTH_SAMPLES, {
  suppressionWindows: [{ startTick: 0, endTick: 36 }],
  lateralCapabilityMps2: LATERAL_CAPABILITY,
});
const FULLY_SUPPRESSED_COMFORT = deriveComfortIntervals(SMOOTH_SAMPLES, {
  suppressionWindows: [{ startTick: 0, endTick: 36 }],
  lateralCapabilityMps2: LATERAL_CAPABILITY,
});

function baseInput(overrides = {}) {
  return {
    rideId: 'ride-1',
    customerId: 'customer-1',
    tick: 1440,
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

/* -------------------------------------------------------------------------- */
/* Model, rating formula and deterministic preference                         */
/* -------------------------------------------------------------------------- */

test('review model defaults, closed vocabulary and pure rating formula', () => {
  assert.equal(REVIEWS_VERSION, '324-reviews-v1');
  assert.equal(REVIEWS_SCHEMA_VERSION, 1);
  assert.equal(REVIEWS_UNITS, 'SI');
  assert.equal(REVIEWS_TICK_HZ, 120);
  assert.equal(REVIEW_MODEL_VERSION, 'reviews-v1');
  assert.equal(REVIEW_REASON_VOCABULARY_VERSION, 'review-reasons-v1');
  assert.deepEqual(REVIEW_MODEL_KEYS, Object.keys(DEFAULT_REVIEW_MODEL));
  assert.ok(Object.isFrozen(DEFAULT_REVIEW_MODEL));
  assert.deepEqual(createReviewModel(), DEFAULT_REVIEW_MODEL);
  assert.deepEqual(createReviewModel({}).reviewModelVersion, REVIEW_MODEL_VERSION);

  // BLOCKED_ROUTE is explicitly part of the versioned v1 reason enum.
  assert.ok(Object.values(REVIEW_REASON_CODES).includes('BLOCKED_ROUTE'));
  assert.ok(Object.values(REVIEW_REASON_CODES).includes('ON_TIME'));
  assert.ok(Object.values(REVIEW_REASON_CODES).includes('RIDE_CANCELLED'));
  assert.deepEqual(REVIEW_REASON_CODE_LIST, [
    'ON_TIME', 'SMOOTH_DRIVE', 'EFFICIENT_DELIVERY', 'LATE_ARRIVAL',
    'HARD_BRAKING', 'COLLISION', 'BLOCKED_ROUTE', 'RIDE_FAILED', 'RIDE_CANCELLED',
  ]);

  // HALF_UP rounding, clamp 0..5 and integer output.
  assert.equal(computeReviewRating({}), 5);
  assert.equal(computeReviewRating({ delayPenalty: 0.5 }), 5); // 4.5 -> 5
  assert.equal(computeReviewRating({ delayPenalty: 0.5000001 }), 4);
  assert.equal(computeReviewRating({ delayPenalty: 10 }), 0);
  assert.equal(computeReviewRating({ failurePenalty: 5, preferenceAdjustment: -5 }), 0);
  assert.equal(computeReviewRating({ preferenceAdjustment: 0.5 }), 5);
  assert.ok(Number.isInteger(computeReviewRating({ delayPenalty: 1.234 })));
  for (let i = 0; i <= 50; i += 1) {
    const rating = computeReviewRating({
      delayPenalty: i / 10,
      comfortPenalty: (50 - i) / 20,
      incidentPenalty: i / 25,
      failurePenalty: 0,
      preferenceAdjustment: 0.5 - i / 100,
    });
    assert.ok(Number.isInteger(rating));
    assert.ok(rating >= 0 && rating <= 5);
  }

  // Custom versioned model overrides are validated and closed.
  const custom = createReviewModel({ reviewModelVersion: 'reviews-test-v2', delayPenaltyPerMinute: 2 });
  assert.equal(custom.reviewModelVersion, 'reviews-test-v2');
  assert.equal(custom.delayPenaltyPerMinute, 2);
  assert.equal(DEFAULT_REVIEW_MODEL.delayPenaltyPerMinute, 1);
  expectReviewsError(() => createReviewModel({ unknown: 1 }), REVIEWS_ERROR_REASONS.INVALID_MODEL);
  expectReviewsError(() => createReviewModel({ delayPenaltyCap: 6 }), REVIEWS_ERROR_REASONS.INVALID_MODEL);
  expectReviewsError(() => createReviewModel({ preferenceMin: 1, preferenceMax: 0 }), REVIEWS_ERROR_REASONS.INVALID_MODEL);
  expectReviewsError(() => createReviewModel({ roundingMode: 'HALF_EVEN' }), REVIEWS_ERROR_REASONS.INVALID_MODEL);
});

test('preference seed is deterministic from rideId/customerId and reuses variation', () => {
  const seedA = preferenceSeedFor('ride-42', 'customer-7');
  const seedB = preferenceSeedFor('ride-42', 'customer-7');
  assert.equal(seedA, seedB);
  assert.match(seedA, /^[0-9a-f]{16}$/);
  assert.notEqual(seedA, preferenceSeedFor('ride-42', 'customer-8'));
  assert.notEqual(seedA, preferenceSeedFor('ride-43', 'customer-7'));

  const draw = preferenceDrawFor(seedA);
  assert.ok(Number.isInteger(draw));
  assert.ok(draw >= 0 && draw <= 0xffffffff);
  const adjustment = preferenceAdjustmentFor(seedA);
  assert.equal(adjustment.seed, seedA);
  assert.equal(adjustment.draw, draw);
  assert.ok(adjustment.adjustment >= DEFAULT_REVIEW_MODEL.preferenceMin);
  assert.ok(adjustment.adjustment <= DEFAULT_REVIEW_MODEL.preferenceMax);
  assert.deepEqual(preferenceAdjustmentFor(seedA), adjustment);
  assert.equal(preferenceAdjustmentFor(seedA, DEFAULT_REVIEW_MODEL).adjustment, adjustment.adjustment);

  // Preference variation changes the review deterministically for same facts.
  const store = createReviewStore();
  const other = createReviewStore();
  const first = store.recordReview(baseInput({
    rideId: 'ride-pref',
    customerId: 'customer-1',
    actualDurationSeconds: 160,
    referenceDurationSeconds: 100,
  }));
  const second = other.recordReview(baseInput({
    rideId: 'ride-pref',
    customerId: 'customer-1',
    actualDurationSeconds: 160,
    referenceDurationSeconds: 100,
  }));
  assertCanonicalEqual(first, second);
  assert.equal(first.review.preferenceSeed, preferenceSeedFor('ride-pref', 'customer-1'));
  assert.equal(first.review.preferenceDraw, preferenceDrawFor(first.review.preferenceSeed));
  assert.equal(first.review.reviewModelVersion, REVIEW_MODEL_VERSION);
  assert.equal(reviewIdFor('ride-pref'), 'ride-review:ride-pref');
  assert.equal(reviewKeyFor('ride-pref'), 'ride-review:ride-pref');
  assert.equal(first.review.idempotencyKey, 'ride-review:ride-pref');
});

/* -------------------------------------------------------------------------- */
/* Recording, aggregate availability and evidence dimensions                  */
/* -------------------------------------------------------------------------- */

test('empty store aggregate is UNAVAILABLE/NO_REVIEWS, never zero or perfect', () => {
  const store = createReviewStore();
  const model = store.readModel();
  assert.equal(model.state, 'UNAVAILABLE');
  assert.equal(model.reason, 'NO_REVIEWS');
  assert.equal(model.meanRating, null);
  assert.equal(model.meanRatingMetric.state, 'UNAVAILABLE');
  assert.equal(model.meanRatingMetric.value, null);
  assert.equal(model.meanRatingMetric.reason, 'NO_REVIEWS');
  assert.equal(model.meanRatingMetric.sampleSize, 0);
  assert.equal(model.reviewCount, 0);
  assert.equal(model.ratingSum, 0);
  assert.deepEqual(model.ratingHistogram, [0, 0, 0, 0, 0, 0]);
  assert.equal(model.historyScans, 0);
  assert.deepEqual(model.reviews, []);
  assert.equal(store.aggregate().state, 'UNAVAILABLE');
  const withoutList = store.readModel({ includeReviews: false });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutList, 'reviews'), false);
  assert.equal(withoutList.meanRating, null);
});

test('completed on-time smooth ride records rating 5, reasons and exact aggregate', () => {
  const store = createReviewStore();
  const result = store.recordReview(baseInput());
  assert.equal(result.status, REVIEW_RESULT_STATUSES.RECORDED);
  assert.equal(result.reason, null);
  assert.equal(result.duplicate, false);
  assert.equal(result.delta.reviewCountDelta, 1);
  assert.equal(result.delta.ratingSumDelta, 5);
  assert.deepEqual(result.delta.histogramDelta, [0, 0, 0, 0, 0, 1]);
  assert.equal(result.delta.terminalTick, 1440);
  assert.equal(result.delta.reportedTick, 1440);

  const review = result.review;
  assert.equal(review.rating, 5);
  assert.ok(Number.isInteger(review.rating));
  assert.equal(review.rideId, 'ride-1');
  assert.equal(review.customerId, 'customer-1');
  assert.equal(review.reviewId, 'ride-review:ride-1');
  assert.equal(review.idempotencyKey, 'ride-review:ride-1');
  assert.equal(review.revision, 1);
  assert.equal(review.tick, 1440);
  assert.equal(review.updatedTick, 1440);
  assert.equal(review.reviewModelVersion, REVIEW_MODEL_VERSION);
  assert.equal(review.reasonVocabularyVersion, REVIEW_REASON_VOCABULARY_VERSION);
  assert.deepEqual(review.reasonCodes, ['ON_TIME', 'SMOOTH_DRIVE', 'EFFICIENT_DELIVERY']);
  assert.equal(review.delayPenalty, 0);
  assert.equal(review.comfortPenalty, 0);
  assert.equal(review.incidentPenalty, 0);
  assert.equal(review.failurePenalty, 0);
  assert.equal(review.dimensions.delay.state, 'AVAILABLE');
  assert.equal(review.dimensions.comfort.state, 'AVAILABLE');
  assert.equal(review.dimensions.comfort.penalty, 0);
  assert.equal(review.dimensions.comfort.score, 5);
  assert.equal(review.dimensions.incident.collisions.count, 0);
  assert.equal(review.dimensions.incident.blocked.blockedSeconds, 0);
  assert.equal(review.dimensions.failure.outcome, 'COMPLETED');
  assert.equal(review.dimensions.preference.seed, review.preferenceSeed);
  assert.deepEqual(review.history, []);
  assert.equal(review.passengerAboard, undefined); // evidence holds the fact
  assert.equal(review.evidence.outcome.passengerAboard, true);
  assert.equal(review.evidence.comfort.state, 'AVAILABLE');
  assert.equal(review.evidence.comfort.penalty, 0);
  assert.ok(review.evidence.comfort.rideId === 'ride-1');

  // Exact aggregate mean = ratingSum / reviewCount.
  const second = store.recordReview(baseInput({
    rideId: 'ride-2',
    customerId: 'customer-2',
    tick: 1600,
  }));
  assert.equal(second.status, REVIEW_RESULT_STATUSES.RECORDED);
  const model = store.readModel();
  assert.equal(model.state, 'AVAILABLE');
  assert.equal(model.reason, null);
  assert.equal(model.reviewCount, 2);
  assert.equal(model.ratingSum, result.review.rating + second.review.rating);
  assert.equal(model.meanRating, model.ratingSum / model.reviewCount);
  assert.equal(model.meanRatingMetric.value, model.ratingSum / model.reviewCount);
  assert.equal(model.meanRatingMetric.state, 'AVAILABLE');
  assert.equal(model.registry.retainedReviews, 2);
  assert.equal(model.sideEffects.xpWrites, 0);
  assert.equal(model.sideEffects.profileWrites, 0);
  assert.equal(model.xpWrites, 0);
  assert.equal(model.profileWrites, 0);
  assert.equal(model.ratingToDemandFeedback, false);
  assert.deepEqual(model.sideEffects, REVIEW_SIDE_EFFECTS);
});

test('delay uses planned reference duration and missing timing stays unavailable', () => {
  const lateStore = createReviewStore();
  const late = lateStore.recordReview(baseInput({
    rideId: 'ride-late',
    actualDurationSeconds: 220, // 120 s late = 2 points
    referenceDurationSeconds: 100,
  }));
  assert.equal(late.review.delayPenalty, 2);
  assert.ok(late.review.reasonCodes.includes('LATE_ARRIVAL'));
  assert.ok(!late.review.reasonCodes.includes('ON_TIME'));
  assert.ok(!late.review.reasonCodes.includes('EFFICIENT_DELIVERY'));
  assert.equal(late.review.dimensions.delay.delaySeconds, 120);
  assert.ok(late.review.rating <= 4);

  // Delay cap is versioned and applied.
  const capped = createReviewStore().recordReview(baseInput({
    rideId: 'ride-capped',
    actualDurationSeconds: 1000,
    referenceDurationSeconds: 100,
  }));
  assert.equal(capped.review.delayPenalty, DEFAULT_REVIEW_MODEL.delayPenaltyCap);
  assert.equal(
    capped.review.rating,
    computeReviewRating({
      delayPenalty: capped.review.delayPenalty,
      comfortPenalty: capped.review.comfortPenalty,
      incidentPenalty: capped.review.incidentPenalty,
      failurePenalty: capped.review.failurePenalty,
      preferenceAdjustment: capped.review.preferenceAdjustment,
    }, capped.review.reviewModel),
  );
  assert.ok(capped.review.rating <= 2);

  // Missing timing facts are not invented.
  const missing = createReviewStore().recordReview(baseInput({
    rideId: 'ride-no-timing',
    actualDurationSeconds: undefined,
    referenceDurationSeconds: undefined,
  }));
  assert.equal(missing.review.dimensions.delay.state, 'UNAVAILABLE');
  assert.equal(missing.review.dimensions.delay.reason, 'NO_TIMING_EVIDENCE');
  assert.equal(missing.review.dimensions.delay.penalty, null);
  assert.equal(missing.review.delayPenalty, 0);
  assert.ok(!missing.review.reasonCodes.includes('ON_TIME'));
  assert.ok(!missing.review.reasonCodes.includes('LATE_ARRIVAL'));
  assert.ok(!missing.review.reasonCodes.includes('EFFICIENT_DELIVERY'));
  assert.ok(missing.review.reasonCodes.includes('SMOOTH_DRIVE'));

  // Invalid duration values are rejected.
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({ actualDurationSeconds: -1 })),
    REVIEWS_ERROR_REASONS.INVALID_DURATION,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({ referenceDurationSeconds: Number.NaN })),
    REVIEWS_ERROR_REASONS.INVALID_DURATION,
  );
});

test('comfort uses the exact shared snapshot, exclusions are counted and not recalculated', () => {
  assert.equal(HARSH_COMFORT.comfortPenalty, 4);
  assert.equal(HARSH_COMFORT.comfortScore, 1);
  assert.equal(HARSH_COMFORT.accelerationViolations > 0, true);
  assert.equal(HARSH_COMFORT.jerkViolations > 0, true);
  assert.equal(SUPPRESSED_COMFORT.comfortPenalty, 0);
  assert.equal(SUPPRESSED_COMFORT.excludedSamples, 4);
  assert.equal(SUPPRESSED_COMFORT.suppressionWindowCount, 1);
  assert.equal(SUPPRESSED_COMFORT.intervals, 2);

  const harshStore = createReviewStore();
  const harsh = harshStore.recordReview(baseInput({
    rideId: 'ride-harsh',
    comfort: HARSH_COMFORT,
  }));
  assert.equal(harsh.review.comfortPenalty, HARSH_COMFORT.comfortPenalty);
  assert.equal(harsh.review.dimensions.comfort.state, 'AVAILABLE');
  assert.equal(harsh.review.dimensions.comfort.penalty, 4);
  assert.equal(harsh.review.dimensions.comfort.score, 1);
  assert.equal(harsh.review.dimensions.comfort.sourcePenalty, 4);
  assert.equal(harsh.review.dimensions.comfort.sourceScore, 1);
  assert.ok(harsh.review.reasonCodes.includes('HARD_BRAKING'));
  assert.ok(!harsh.review.reasonCodes.includes('SMOOTH_DRIVE'));
  assert.equal(harsh.review.evidence.comfort.penalty, HARSH_COMFORT.comfortPenalty);
  assert.equal(harsh.review.evidence.comfort.excludedSamples, HARSH_COMFORT.excludedSamples);
  assert.equal(harsh.review.evidence.comfort.excludedIntervals, HARSH_COMFORT.excludedIntervals);
  assert.equal(harsh.review.evidence.comfort.suppressionWindowCount, HARSH_COMFORT.suppressionWindowCount);

  const suppressedStore = createReviewStore();
  const suppressed = suppressedStore.recordReview(baseInput({
    rideId: 'ride-suppressed',
    customerId: 'customer-1',
    comfort: SUPPRESSED_COMFORT,
  }));
  assert.equal(suppressed.review.comfortPenalty, 0);
  assert.equal(suppressed.review.evidence.comfort.state, 'AVAILABLE');
  assert.equal(suppressed.review.evidence.comfort.excludedSamples, 4);
  assert.equal(suppressed.review.evidence.comfort.excludedIntervals, SUPPRESSED_COMFORT.excludedIntervals);
  assert.equal(suppressed.review.evidence.comfort.suppressionWindowCount, 1);
  assert.ok(suppressed.review.reasonCodes.includes('SMOOTH_DRIVE'));
  assert.ok(!suppressed.review.reasonCodes.includes('HARD_BRAKING'));
  assert.ok(suppressed.review.rating > harsh.review.rating);
  // Same facts, no extra review calculation: regardless of store/model, the
  // stored evidence penalty equals the exact shared derivation snapshot.
  assert.equal(suppressed.review.dimensions.comfort.sourcePenalty, SUPPRESSED_COMFORT.comfortPenalty);

  // Fully suppressed comfort has no passenger interval -> UNAVAILABLE/NO_EXPOSURE.
  const unavailableStore = createReviewStore();
  const unavailable = unavailableStore.recordReview(baseInput({
    rideId: 'ride-no-comfort',
    comfort: null,
  }));
  assert.equal(unavailable.review.dimensions.comfort.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.dimensions.comfort.reason, 'NO_EXPOSURE');
  assert.equal(unavailable.review.dimensions.comfort.penalty, null);
  assert.equal(unavailable.review.dimensions.comfort.score, null);
  assert.equal(unavailable.review.comfortPenalty, 0);
  assert.equal(unavailable.review.evidence.comfort.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.evidence.comfort.score, null);
  assert.ok(!unavailable.review.reasonCodes.includes('SMOOTH_DRIVE'));

  const fullSuppressed = createReviewStore().recordReview(baseInput({
    rideId: 'ride-fully-suppressed',
    comfort: FULLY_SUPPRESSED_COMFORT,
  }));
  assert.equal(FULLY_SUPPRESSED_COMFORT.scoreState, 'UNAVAILABLE');
  assert.equal(fullSuppressed.review.dimensions.comfort.state, 'UNAVAILABLE');
  assert.equal(fullSuppressed.review.dimensions.comfort.score, null);
  assert.equal(fullSuppressed.review.evidence.comfort.excludedSamples, 4);

  // Inconsistent or foreign comfort snapshots are refused, never recomputed.
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      comfort: { ...HARSH_COMFORT, rideId: 'another-ride' },
    })),
    REVIEWS_ERROR_REASONS.INVALID_COMFORT_EVIDENCE,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      comfort: { ...HARSH_COMFORT, comfortScore: 5 },
    })),
    REVIEWS_ERROR_REASONS.INVALID_COMFORT_EVIDENCE,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      comfort: { comfortPenalty: 0, comfortScore: 5, intervals: 0 },
    })),
    REVIEWS_ERROR_REASONS.INVALID_COMFORT_EVIDENCE,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      comfort: { ...HARSH_COMFORT, passengerAboard: false },
    })),
    REVIEWS_ERROR_REASONS.INVALID_COMFORT_EVIDENCE,
  );
});

test('comfort suppression never masks a real incident; dimensions stay separate', () => {
  // A real collision fact remains a penalty/reason even when comfort samples
  // around it are excluded by suppression windows and the overall score is 4.
  const store = createReviewStore();
  const result = store.recordReview(baseInput({
    rideId: 'ride-collision-suppressed',
    comfort: SUPPRESSED_COMFORT,
    incidents: [
      { incidentId: 'incident-1', kind: 'COLLISION', tick: 40, impulseNs: 2500, intensity: 3 },
    ],
  }));
  const review = result.review;
  assert.equal(review.comfortPenalty, 0);
  assert.equal(review.evidence.comfort.excludedSamples, 4);
  assert.equal(review.evidence.comfort.suppressionWindowCount, 1);
  assert.equal(review.incidentPenalty, 1);
  assert.equal(review.collisionPenalty, 1);
  assert.equal(review.blockedPenalty, 0);
  assert.equal(review.dimensions.incident.state, 'AVAILABLE');
  assert.equal(review.dimensions.incident.collisions.state, 'AVAILABLE');
  assert.equal(review.dimensions.incident.collisions.count, 1);
  assert.equal(review.dimensions.incident.collisions.penalty, 1);
  assert.equal(review.dimensions.incident.blocked.state, 'AVAILABLE');
  assert.deepEqual(review.evidence.incidents.items.map((item) => item.incidentId), ['incident-1']);
  assert.ok(review.reasonCodes.includes('COLLISION'));
  assert.ok(!review.reasonCodes.includes('SMOOTH_DRIVE'));
  assert.ok(!review.reasonCodes.includes('EFFICIENT_DELIVERY'));
  // Overall rating can still be good (~4) but the incident dimension is visible,
  // and the rating always follows the versioned formula from separated terms.
  assert.ok(review.rating >= 3 && review.rating <= 5);
  assert.equal(
    review.rating,
    computeReviewRating({
      delayPenalty: review.delayPenalty,
      comfortPenalty: review.comfortPenalty,
      incidentPenalty: review.incidentPenalty,
      failurePenalty: review.failurePenalty,
      preferenceAdjustment: review.preferenceAdjustment,
    }, review.reviewModel),
  );

  // Comfort confusion alone is also visible even when overall rating stays high.
  const comfortOnly = createReviewStore().recordReview(baseInput({
    rideId: 'ride-comfort-only',
    actualDurationSeconds: 130,
    referenceDurationSeconds: 100,
    comfort: HARSH_COMFORT,
  }));
  assert.equal(comfortOnly.review.comfortPenalty, 4);
  assert.equal(comfortOnly.review.incidentPenalty, 0);
  assert.equal(comfortOnly.review.dimensions.incident.state, 'AVAILABLE');
  assert.equal(comfortOnly.review.dimensions.incident.collisions.count, 0);
  assert.ok(comfortOnly.review.reasonCodes.includes('HARD_BRAKING'));
  assert.ok(!comfortOnly.review.reasonCodes.includes('SMOOTH_DRIVE'));
  assert.ok(comfortOnly.review.rating <= 1);
  assert.equal(
    comfortOnly.review.rating,
    computeReviewRating({
      delayPenalty: comfortOnly.review.delayPenalty,
      comfortPenalty: comfortOnly.review.comfortPenalty,
      incidentPenalty: comfortOnly.review.incidentPenalty,
      failurePenalty: comfortOnly.review.failurePenalty,
      preferenceAdjustment: comfortOnly.review.preferenceAdjustment,
    }, comfortOnly.review.reviewModel),
  );

  // Missing incident and blocked owners stay unavailable with 0 applied term;
  // an empty incident list is a real available zero.
  const unavailable = createReviewStore().recordReview(baseInput({
    rideId: 'ride-no-incident-owner',
    incidents: undefined,
    blockedSeconds: undefined,
  }));
  assert.equal(unavailable.review.dimensions.incident.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.dimensions.incident.reason, 'NO_INCIDENT_EVIDENCE');
  assert.equal(unavailable.review.dimensions.incident.penalty, null);
  assert.equal(unavailable.review.incidentPenalty, 0);
  assert.equal(unavailable.review.dimensions.incident.collisions.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.dimensions.incident.collisions.penalty, null);
  assert.equal(unavailable.review.dimensions.incident.blocked.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.dimensions.incident.blocked.penalty, null);
  assert.equal(unavailable.review.evidence.incidents.state, 'UNAVAILABLE');
  assert.equal(unavailable.review.evidence.blocked.state, 'UNAVAILABLE');
  assert.ok(!unavailable.review.reasonCodes.includes('COLLISION'));
  assert.ok(!unavailable.review.reasonCodes.includes('BLOCKED_ROUTE'));

  const realZero = createReviewStore().recordReview(baseInput({
    rideId: 'ride-incident-zero',
    incidents: [],
    blockedSeconds: 0,
  }));
  assert.equal(realZero.review.dimensions.incident.state, 'AVAILABLE');
  assert.equal(realZero.review.dimensions.incident.penalty, 0);
  assert.equal(realZero.review.dimensions.incident.collisions.state, 'AVAILABLE');
  assert.equal(realZero.review.dimensions.incident.blocked.state, 'AVAILABLE');
  assert.equal(realZero.review.incidents ?? 0, 0);
});

test('incident facts and blocked time have closed validation, sorting and caps', () => {
  const store = createReviewStore();
  const result = store.recordReview(baseInput({
    rideId: 'ride-incidents-blocked',
    incidents: [
      { incidentId: 'b', tick: 50, impulseNs: 100 },
      { incidentId: 'a', kind: 'IMPACT', tick: 10, intensity: 2 },
    ],
    blockedSeconds: 150,
  }));
  assert.equal(result.review.dimensions.incident.collisions.count, 2);
  assert.equal(result.review.collisionPenalty, 2);
  assert.equal(result.review.dimensions.incident.blocked.penalty, 2); // 120 s over 30s grace = 2 min
  assert.equal(result.review.blockedPenalty, 2);
  assert.equal(result.review.incidentPenalty, 4); // capped by incidentPenaltyCap 5
  assert.deepEqual(result.review.evidence.incidents.items.map((item) => item.incidentId), ['a', 'b']);
  assert.ok(result.review.reasonCodes.includes('COLLISION'));
  assert.ok(result.review.reasonCodes.includes('BLOCKED_ROUTE'));
  assert.ok(result.review.rating <= 2); // 5 - 4 + preference in [-0.5, 0.5]

  // Blocked seconds from authoritative ticks only (1 tick = 1/120 s).
  const ticksBlocked = createReviewStore().recordReview(baseInput({
    rideId: 'ride-blocked-ticks',
    blockedSeconds: undefined,
    blockedTicks: 12_000, // 100 s -> 70 s over 30s grace = 1.1667 -> quantized ~1.1667
  }));
  assert.equal(ticksBlocked.review.dimensions.incident.blocked.blockedSeconds, 100);
  assert.equal(ticksBlocked.review.dimensions.incident.blocked.blockedTicks, 12_000);
  assert.ok(ticksBlocked.review.blockedPenalty > 1);
  assert.ok(ticksBlocked.review.reasonCodes.includes('BLOCKED_ROUTE'));

  // Below grace -> available zero blocked penalty, no BLOCKED_ROUTE.
  const underGrace = createReviewStore().recordReview(baseInput({
    rideId: 'ride-blocked-grace',
    blockedSeconds: 30,
  }));
  assert.equal(underGrace.review.blockedPenalty, 0);
  assert.ok(!underGrace.review.reasonCodes.includes('BLOCKED_ROUTE'));

  // Missing tick/seconds is never invented as a blocked second.
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      rideId: 'ride-blocked-mismatch',
      blockedSeconds: 10,
      blockedTicks: 100,
    })),
    REVIEWS_ERROR_REASONS.INVALID_BLOCKED_EVIDENCE,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      rideId: 'ride-blocked-negative',
      blockedSeconds: -1,
    })),
    REVIEWS_ERROR_REASONS.INVALID_BLOCKED_EVIDENCE,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      rideId: 'ride-incident-future',
      incidents: [{ incidentId: 'future', tick: 2000 }],
    })),
    REVIEWS_ERROR_REASONS.INVALID_INCIDENT,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      rideId: 'ride-incident-dup',
      incidents: [
        { incidentId: 'dup', tick: 10 },
        { incidentId: 'dup', tick: 20 },
      ],
    })),
    REVIEWS_ERROR_REASONS.DUPLICATE_INCIDENT,
  );
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({
      rideId: 'ride-incident-kind',
      incidents: [{ incidentId: 'x', kind: 'BOGUS', tick: 10 }],
    })),
    REVIEWS_ERROR_REASONS.INVALID_INCIDENT,
  );
  const tooMany = Array.from({ length: REVIEWS_LIMITS.maxIncidentsPerRide + 1 }, (_, i) => ({
    incidentId: `i-${i}`,
    tick: i,
  }));
  expectReviewsError(
    () => createReviewStore().recordReview(baseInput({ rideId: 'ride-many', incidents: tooMany })),
    REVIEWS_ERROR_REASONS.INCIDENT_LIMIT,
  );
});

/* -------------------------------------------------------------------------- */
/* Eligibility, duplicate uniqueness and failures/cancellations               */
/* -------------------------------------------------------------------------- */

test('non-evaluable outcomes, civilians and scenario resets produce no invented review', () => {
  const store = createReviewStore();
  assert.equal(store.readModel().reviewCount, 0);

  const civilian = store.recordReview(baseInput({
    rideId: 'civilian-1',
    vehicleKind: 'CIVILIAN',
    tick: 10,
  }));
  assert.equal(civilian.status, REVIEW_RESULT_STATUSES.REJECTED);
  assert.equal(civilian.reason, REVIEW_RESULT_REASONS.CIVILIAN_REJECTED);
  assert.equal(civilian.review, null);
  assert.equal(civilian.delta, null);
  assert.equal(store.readModel().reviewCount, 0);
  assert.equal(store.readModel().counters.civiliansRejected, 1);
  assert.equal(store.getReview('civilian-1'), null);
  // Civilian rejection did not advance the monotonic tick.
  assert.equal(store.tick(), 0);

  const noPassenger = store.recordReview(baseInput({
    rideId: 'cancelled-before-assignment',
    tick: 20,
    state: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    passengerAboard: false,
  }));
  assert.equal(noPassenger.status, REVIEW_RESULT_STATUSES.SKIPPED);
  assert.equal(noPassenger.reason, REVIEW_RESULT_REASONS.NO_PASSENGER);
  assert.equal(noPassenger.review, null);
  assert.equal(store.readModel().reviewCount, 0);
  assert.equal(store.readModel().meanRating, null);
  assert.equal(store.tick(), 20);
  assert.equal(store.getReview('cancelled-before-assignment'), null);

  const reset = store.recordReview(baseInput({
    rideId: 'scenario-reset',
    tick: 30,
    state: 'FAILED',
    reason: RIDE_FAILURE_REASONS.SCENARIO_RESET,
  }));
  assert.equal(reset.status, REVIEW_RESULT_STATUSES.SKIPPED);
  assert.equal(reset.reason, REVIEW_RESULT_REASONS.SCENARIO_RESET);
  assert.equal(reset.review, null);
  assert.equal(store.readModel().reviewCount, 0);
  assert.equal(store.tick(), 30);
  assert.equal(store.getReview('scenario-reset'), null);

  // Closed terminal outcome vocabulary validation.
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'bad-reason', state: 'COMPLETED', reason: 'X' })),
    REVIEWS_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'bad-failed-reason', state: 'FAILED', reason: 'NOPE' })),
    REVIEWS_ERROR_REASONS.INVALID_TERMINAL_REASON,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'bad-state', state: 'ACTIVE' })),
    REVIEWS_ERROR_REASONS.INVALID_TERMINAL_STATE,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'bad-passenger', passengerAboard: 'yes' })),
    REVIEWS_ERROR_REASONS.INVALID_PASSENGER_FLAG,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'bad-vehicle', vehicleKind: 'BUS' })),
    REVIEWS_ERROR_REASONS.INVALID_VEHICLE_KIND,
  );
});

test('failed and passenger-cancelled rides produce closed failure dimension and reasons', () => {
  const store = createReviewStore();
  const failed = store.recordReview(baseInput({
    rideId: 'ride-failed',
    tick: 100,
    state: 'FAILED',
    reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
    actualDurationSeconds: 80,
    referenceDurationSeconds: 100,
    comfort: HARSH_COMFORT,
    incidents: [{ incidentId: 'inc-1', tick: 50 }],
  }));
  assert.equal(failed.status, 'RECORDED');
  assert.equal(failed.review.failurePenalty, DEFAULT_REVIEW_MODEL.failedRidePenalty);
  assert.equal(failed.review.dimensions.failure.state, 'AVAILABLE');
  assert.equal(failed.review.dimensions.failure.outcome, 'FAILED');
  assert.equal(failed.review.dimensions.failure.reason, RIDE_FAILURE_REASONS.TAXI_BLOCKED);
  assert.ok(failed.review.reasonCodes.includes('RIDE_FAILED'));
  assert.ok(failed.review.reasonCodes.includes('COLLISION'));
  assert.ok(failed.review.reasonCodes.includes('HARD_BRAKING'));
  assert.ok(!failed.review.reasonCodes.includes('ON_TIME'));
  assert.ok(!failed.review.reasonCodes.includes('EFFICIENT_DELIVERY'));
  assert.ok(failed.review.rating <= 0 + 5); // bounded integer 0..5
  assert.equal(failed.review.rating, 0);

  const cancelled = store.recordReview(baseInput({
    rideId: 'ride-cancelled',
    tick: 200,
    state: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED,
    comfort: null,
    incidents: undefined,
    blockedSeconds: undefined,
  }));
  assert.equal(cancelled.review.failurePenalty, DEFAULT_REVIEW_MODEL.cancelledWithPassengerPenalty);
  assert.equal(cancelled.review.dimensions.failure.outcome, 'CANCELLED');
  assert.equal(cancelled.review.dimensions.failure.reason, RIDE_CANCELLATION_REASONS.PLAYER_CANCELLED);
  assert.ok(cancelled.review.reasonCodes.includes('RIDE_CANCELLED'));
  assert.ok(!cancelled.review.reasonCodes.includes('RIDE_FAILED'));
  assert.equal(cancelled.review.dimensions.comfort.state, 'UNAVAILABLE');
});

test('one review per ride: duplicate returns existing review and never rewrites history', () => {
  const store = createReviewStore();
  const first = store.recordReview(baseInput({
    rideId: 'ride-dup',
    comfort: HARSH_COMFORT,
  }));
  const reviewState = () => {
    const snap = store.snapshot();
    return {
      reviews: snap.reviews,
      totals: snap.totals,
      tick: snap.tick,
      idempotencyKeys: snap.idempotencyKeys,
      model: snap.model,
    };
  };
  const snapshotBefore = reviewState();
  const aggregateBefore = store.readModel();
  const duplicate = store.recordReview(baseInput({
    rideId: 'ride-dup',
    tick: 2000,
    comfort: SMOOTH_COMFORT,
    actualDurationSeconds: 500,
  }));
  assert.equal(duplicate.status, REVIEW_RESULT_STATUSES.DUPLICATE);
  assert.equal(duplicate.reason, REVIEW_RESULT_REASONS.DUPLICATE);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.existing, true);
  assert.equal(duplicate.conflict, false); // terminal outcome facts agree
  assert.equal(duplicate.review, first.review);
  assert.equal(duplicate.delta, null);
  assertCanonicalEqual(reviewState(), snapshotBefore);
  assertCanonicalEqual(store.aggregate(), {
    state: aggregateBefore.state,
    reason: aggregateBefore.reason,
    reviewCount: aggregateBefore.reviewCount,
    ratingSum: aggregateBefore.ratingSum,
    ratingHistogram: aggregateBefore.ratingHistogram,
    meanRating: aggregateBefore.meanRating,
    meanRatingMetric: aggregateBefore.meanRatingMetric,
  });
  assert.equal(store.listReviews().length, 1);
  assert.equal(store.readModel().counters.duplicates, 1);

  // Duplicate with conflicting terminal facts flags conflict but still never writes.
  const conflicting = store.recordReview(baseInput({
    rideId: 'ride-dup',
    state: 'FAILED',
    reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
    tick: 2000,
  }));
  assert.equal(conflicting.status, 'DUPLICATE');
  assert.equal(conflicting.conflict, true);
  assertCanonicalEqual(reviewState(), snapshotBefore);

  // Duplicate is recognized before freshness checks (older tick still duplicate).
  const older = store.recordReview(baseInput({ rideId: 'ride-dup', tick: 100 }));
  assert.equal(older.status, 'DUPLICATE');
  assert.equal(older.conflict, false);
  assertCanonicalEqual(reviewState(), snapshotBefore);

  // A different ride with the same customer is a separate review.
  const other = store.recordReview(baseInput({ rideId: 'ride-other', tick: 2100 }));
  assert.equal(other.status, 'RECORDED');
  assert.equal(store.listReviews().length, 2);
  assert.equal(store.readModel().reviewCount, 2);
});

/* -------------------------------------------------------------------------- */
/* Explicit reissue with model versioning and delta-only aggregates           */
/* -------------------------------------------------------------------------- */

test('model change never silently recalculates; acknowledged reissue preserves history and applies delta', () => {
  const store = createReviewStore();
  const original = store.recordReview(baseInput({
    rideId: 'ride-reissue',
    tick: 100,
    actualDurationSeconds: 130, // 30 s late => 0.5 under v1
    referenceDurationSeconds: 100,
    incidents: [{ incidentId: 'i1', tick: 10 }],
    comfort: SMOOTH_COMFORT,
  }));
  assert.equal(original.status, 'RECORDED');
  const oldReview = original.review;
  assert.equal(oldReview.revision, 1);
  assert.equal(oldReview.reviewModelVersion, 'reviews-v1');
  assert.equal(oldReview.delayPenalty, 0.5);
  assert.equal(oldReview.comfortPenalty, 0);
  assert.equal(oldReview.incidentPenalty, 1);
  const oldRating = oldReview.rating;
  assert.equal(oldReview.history.length, 0);
  const totalsBefore = store.aggregate();

  // Changing the active model affects only future reviews, never old history.
  const v2Model = createReviewModel({
    reviewModelVersion: 'reviews-v2',
    delayPenaltyPerMinute: 4,
    comfortPenaltyCap: 4,
    failedRidePenalty: 4,
    preferenceMin: -0.25,
    preferenceMax: 0.25,
  });
  const oldSnapshot = canonicalClone(oldReview);
  store.setModel(v2Model);
  assert.equal(store.getReview('ride-reissue').revision, 1);
  assert.equal(store.getReview('ride-reissue').rating, oldRating);
  assert.equal(store.getReview('ride-reissue').reviewModelVersion, 'reviews-v1');
  assertCanonicalEqual(store.getReview('ride-reissue'), oldSnapshot);
  assert.equal(store.readModel().reviewModelVersion, 'reviews-v2');

  // A new ride recorded after the model change uses v2.
  const underV2 = store.recordReview(baseInput({
    rideId: 'ride-v2-new',
    tick: 200,
    actualDurationSeconds: 115,
    referenceDurationSeconds: 100,
    comfort: null,
  }));
  assert.equal(underV2.review.reviewModelVersion, 'reviews-v2');
  assert.equal(underV2.review.delayPenalty, 1); // 15 s = 0.25 min * 4

  // Reissue requires explicit acknowledgement.
  const unacknowledged = store.reissueReview({
    rideId: 'ride-reissue',
    tick: 300,
  });
  assert.equal(unacknowledged.status, REVIEW_RESULT_STATUSES.REJECTED);
  assert.equal(unacknowledged.reason, REVIEW_RESULT_REASONS.ACKNOWLEDGEMENT_REQUIRED);
  assert.equal(store.getReview('ride-reissue').revision, 1);
  assert.equal(store.readModel().counters.acknowledgementRefusals, 1);

  const falseAck = store.reissueReview({
    rideId: 'ride-reissue',
    tick: 300,
    acknowledgeModelChange: false,
  });
  assert.equal(falseAck.reason, REVIEW_RESULT_REASONS.ACKNOWLEDGEMENT_REQUIRED);

  const unknown = store.reissueReview({
    rideId: 'missing-ride',
    tick: 300,
    acknowledgeModelChange: true,
  });
  assert.equal(unknown.status, REVIEW_RESULT_STATUSES.REJECTED);
  assert.equal(unknown.reason, REVIEW_RESULT_REASONS.REVIEW_NOT_FOUND);

  const stale = expectReviewsError(
    () => store.reissueReview({
      rideId: 'ride-reissue',
      tick: 50,
      acknowledgeModelChange: true,
    }),
    REVIEWS_ERROR_REASONS.STALE_TICK,
  );
  assert.match(stale.message, /reissue/i);

  // Audited facts are immutable; reissue recomputes with v2 and returns delta.
  const beforeReissueAggregate = store.aggregate();
  const reissued = store.reissueReview({
    rideId: 'ride-reissue',
    tick: 400,
    acknowledgeModelChange: true,
  });
  assert.equal(reissued.status, REVIEW_RESULT_STATUSES.REISSUED);
  assert.equal(reissued.reason, null);
  assertCanonicalEqual(reissued.previousReview, oldReview);
  const newReview = reissued.review;
  assert.equal(newReview.reviewId, oldReview.reviewId);
  assert.equal(newReview.idempotencyKey, oldReview.idempotencyKey);
  assert.equal(newReview.revision, 2);
  assert.equal(newReview.tick, 100);
  assert.equal(newReview.updatedTick, 400);
  assert.equal(newReview.reviewModelVersion, 'reviews-v2');
  assert.equal(newReview.reviewModel.reviewModelVersion, 'reviews-v2');
  assert.equal(newReview.delayPenalty, 2); // 30 s = 0.5 min * 4
  assert.equal(newReview.reviewModelVersion, 'reviews-v2');
  assert.equal(newReview.failurePenalty, oldReview.failurePenalty);
  assert.equal(newReview.evidence.outcome.state, 'COMPLETED');
  assert.equal(newReview.preferenceSeed, oldReview.preferenceSeed);
  assert.equal(newReview.preferenceDraw, oldReview.preferenceDraw);
  assert.notEqual(newReview.rating, oldRating);
  assert.equal(newReview.history.length, 1);
  const previous = newReview.history[0];
  assert.equal(previous.revision, 1);
  assert.equal(previous.reviewModelVersion, 'reviews-v1');
  assert.equal(previous.rating, oldRating);
  assert.deepEqual(previous.reasonCodes, oldReview.reasonCodes);
  assert.equal(previous.tick, 100);
  assert.equal(previous.updatedTick, 100);
  assert.equal(previous.delayPenalty, 0.5);
  assert.equal(previous.reviewModelVersion, oldReview.reviewModelVersion);
  assert.equal(previous.reviewModel.reviewModelVersion, 'reviews-v1');
  assert.ok(Object.isFrozen(newReview.history));
  assert.ok(Object.isFrozen(previous));

  // Delta applies only ratingSum/histogram; reviewCount is unchanged.
  assert.equal(reissued.delta.reviewCountDelta, 0);
  assert.equal(reissued.delta.ratingSumDelta, newReview.rating - oldRating);
  assert.equal(reissued.delta.terminalTick, 100);
  assert.equal(reissued.delta.reportedTick, 400);
  assert.equal(reissued.delta.histogramDelta[oldRating], -1);
  assert.equal(reissued.delta.histogramDelta[newReview.rating], 1);
  const afterAggregate = store.aggregate();
  assert.equal(afterAggregate.reviewCount, beforeReissueAggregate.reviewCount);
  assert.equal(afterAggregate.ratingSum, beforeReissueAggregate.ratingSum + (newReview.rating - oldRating));
  assert.equal(afterAggregate.ratingHistogram[oldRating], beforeReissueAggregate.ratingHistogram[oldRating] - 1);
  assert.equal(afterAggregate.ratingHistogram[newReview.rating], beforeReissueAggregate.ratingHistogram[newReview.rating] + 1);
  assert.equal(afterAggregate.ratingHistogram.reduce((a, b) => a + b, 0), afterAggregate.reviewCount);
  assert.equal(store.listReviews().length, 2);

  // Historical review can also be reissued under an explicit per-call model.
  const explicitModel = createReviewModel({
    reviewModelVersion: 'reviews-v3',
    delayPenaltyPerMinute: 0.5,
  });
  const secondReissue = store.reissueReview({
    rideId: 'ride-reissue',
    tick: 500,
    acknowledgeModelChange: true,
    model: explicitModel,
  });
  assert.equal(secondReissue.status, REVIEW_RESULT_STATUSES.REISSUED);
  assert.equal(secondReissue.review.revision, 3);
  assert.equal(secondReissue.review.reviewModelVersion, 'reviews-v3');
  assert.equal(secondReissue.review.history.length, 2);
  assert.equal(secondReissue.review.history[0].revision, 1);
  assert.equal(secondReissue.review.history[1].revision, 2);
  assert.equal(secondReissue.review.history[1].reviewModelVersion, 'reviews-v2');
  assert.equal(secondReissue.review.delayPenalty, 0.25); // 0.5 min * 0.5
  assert.equal(store.readModel().reviewModelVersion, 'reviews-v2'); // per-call model did not switch active
  assert.equal(store.readModel().counters.reissued, 2);

  // Duplicate after reissue returns the current revision, never rewrites it.
  const dup = store.recordReview(baseInput({ rideId: 'ride-reissue', tick: 999 }));
  assert.equal(dup.status, 'DUPLICATE');
  assert.equal(dup.review.revision, 3);
  assert.equal(dup.delta, null);

  // Per-call reviewModelVersion shorthand is supported and must agree with model.
  const shorthand = store.reissueReview({
    rideId: 'ride-v2-new',
    tick: 600,
    acknowledgeModelChange: true,
    reviewModelVersion: 'reviews-v4',
  });
  assert.equal(shorthand.status, 'REISSUED');
  assert.equal(shorthand.review.reviewModelVersion, 'reviews-v4');
  assert.equal(shorthand.review.reviewModel.delayPenaltyPerMinute, 4);
  expectReviewsError(
    () => store.reissueReview({
      rideId: 'ride-v2-new',
      tick: 700,
      acknowledgeModelChange: true,
      reviewModelVersion: 'reviews-v5',
      model: v2Model,
    }),
    REVIEWS_ERROR_REASONS.INVALID_MODEL,
  );

  // Low-level totals did not drift from snapshot invariants.
  const snap = store.snapshot();
  assert.equal(snap.totals.reviewCount, 2);
  assert.equal(snap.totals.ratingHistogram.reduce((a, b) => a + b, 0), 2);
  assert.equal(store.snapshot().reviews.find((r) => r.rideId === 'ride-reissue').revision, 3);
});

test('reissue enforces the bounded revision limit per ride', () => {
  const store = createReviewStore();
  store.recordReview(baseInput({ rideId: 'ride-limit', tick: 10 }));
  let tick = 20;
  for (let revision = 2; revision <= REVIEWS_LIMITS.maxRevisionsPerReview; revision += 1) {
    const result = store.reissueReview({
      rideId: 'ride-limit',
      tick,
      acknowledgeModelChange: true,
      reviewModelVersion: `reviews-r${revision}`,
    });
    assert.equal(result.status, 'REISSUED');
    assert.equal(result.review.revision, revision);
    tick += 10;
  }
  const refused = store.reissueReview({
    rideId: 'ride-limit',
    tick,
    acknowledgeModelChange: true,
    reviewModelVersion: 'reviews-overflow',
  });
  assert.equal(refused.status, REVIEW_RESULT_STATUSES.REJECTED);
  assert.equal(refused.reason, REVIEW_RESULT_REASONS.REVISION_LIMIT);
  const review = store.getReview('ride-limit');
  assert.equal(review.revision, REVIEWS_LIMITS.maxRevisionsPerReview);
  assert.equal(review.history.length, REVIEWS_LIMITS.maxRevisionsPerReview - 1);
});

/* -------------------------------------------------------------------------- */
/* Retained inspection fields and structural zero side effects                */
/* -------------------------------------------------------------------------- */

test('exposure, control intervals and profile versions are retained read-only copies', () => {
  const controlIntervals = [
    { mode: 'MANUAL', startTick: 100, endTick: 200 },
    { mode: 'AUTO', startTick: 0, endTick: 100 },
  ];
  const profileVersions = [
    { profileId: 'fleet-profile', versionId: 'v3', checksum: 'abc123', activatedTick: 50 },
    'shared-profile@v1',
  ];
  const exposure = {
    state: 'AVAILABLE',
    passengerSeconds: 100,
    passengerTicks: 12000,
    certified: true,
    source: 'FLEET_ACTOR',
    startTick: 0,
    endTick: 12000,
  };
  const input = baseInput({
    rideId: 'ride-inspect',
    tick: 12000,
    controlIntervals,
    profileVersions,
    exposure,
  });
  const inputBefore = canonicalClone(input);
  const store = createReviewStore();
  const result = store.recordReview(input);
  assertCanonicalEqual(input, inputBefore);
  assert.equal(result.review.exposure.certified, true);
  assert.equal(result.review.exposure.passengerSeconds, 100);
  assert.deepEqual(result.review.controlIntervals, [
    { mode: 'AUTO', startTick: 0, endTick: 100 },
    { mode: 'MANUAL', startTick: 100, endTick: 200 },
  ]);
  assert.deepEqual(result.review.profileVersions, profileVersions);
  assert.ok(Object.isFrozen(result.review.controlIntervals));
  assert.ok(Object.isFrozen(result.review.controlIntervals[0]));
  assert.ok(Object.isFrozen(result.review.profileVersions[0]));
  assert.ok(Object.isFrozen(result.review.exposure));

  // Mutating caller-owned objects after recording does not rewrite history.
  controlIntervals[0].mode = 'LEARNING';
  profileVersions[0].profileId = 'mutated';
  exposure.certified = false;
  input.rideId = 'mutated';
  assert.equal(store.getReview('ride-inspect').controlIntervals[1].mode, 'MANUAL');
  assert.equal(store.getReview('ride-inspect').profileVersions[0].profileId, 'fleet-profile');
  assert.equal(store.getReview('ride-inspect').exposure.certified, true);

  // Derived exposure when omitted comes from the exact comfort snapshot.
  const derived = store.recordReview(baseInput({ rideId: 'ride-derived-exposure', tick: 13000 }));
  assert.equal(derived.review.exposure.state, 'AVAILABLE');
  assert.equal(derived.review.exposure.source, 'COMFORT_SNAPSHOT');
  assert.equal(derived.review.exposure.passengerTicks, SMOOTH_COMFORT.passengerTicks);
  assert.equal(derived.review.exposure.certified, null);

  // Invalid inspection fields are refused without touching state.
  expectReviewsError(
    () => store.recordReview(baseInput({
      rideId: 'bad-controls',
      controlIntervals: [{ mode: 'AUTO', startTick: 20, endTick: 10 }],
    })),
    REVIEWS_ERROR_REASONS.INVALID_CONTROL_INTERVALS,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({
      rideId: 'bad-profiles',
      profileVersions: [{ versionId: 'v1' }],
    })),
    REVIEWS_ERROR_REASONS.INVALID_PROFILE_VERSIONS,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({
      rideId: 'bad-exposure',
      exposure: { state: 'AVAILABLE', reason: 'NOPE' },
    })),
    REVIEWS_ERROR_REASONS.INVALID_EXPOSURE,
  );
  expectReviewsError(
    () => store.recordReview(baseInput({
      rideId: 'bad-exposure-tick',
      exposure: { state: 'AVAILABLE', startTick: 0, endTick: 5000 },
    })),
    REVIEWS_ERROR_REASONS.INVALID_EXPOSURE,
  );

  // Structural zero XP/profile/demand side effects in every read model.
  for (const model of [store.readModel(), store.stats(), store.snapshot()]) {
    assert.equal(model.xpWrites ?? 0, 0);
    assert.equal(model.profileWrites ?? 0, 0);
    assert.equal(model.ratingToDemandFeedback ?? false, false);
  }
  assert.deepEqual(store.readModel().sideEffects, {
    xpWrites: 0,
    xpDebits: 0,
    profileWrites: 0,
    learningJobs: 0,
    demandWrites: 0,
    ratingToDemandFeedback: false,
  });
});

/* -------------------------------------------------------------------------- */
/* Bounds, snapshot/restore, reset/dispose and deterministic replay           */
/* -------------------------------------------------------------------------- */

test('bounded FIFO registries evict oldest and keep cumulative aggregates', () => {
  const store = createReviewStore({ maxReviews: 2, maxIdempotencyKeys: 2 });
  const r1 = store.recordReview(baseInput({ rideId: 'a', customerId: 'c1', tick: 10 }));
  assert.equal(r1.review.rating, 5);
  store.recordReview(baseInput({ rideId: 'b', customerId: 'c2', tick: 20, comfort: HARSH_COMFORT }));
  const r3 = store.recordReview(baseInput({ rideId: 'c', customerId: 'c3', tick: 30 }));
  assert.equal(r3.status, 'RECORDED');
  assert.deepEqual(store.listReviews().map((r) => r.rideId), ['b', 'c']);
  assert.equal(store.getReview('a'), null);
  const model = store.readModel();
  assert.equal(model.reviewCount, 3);
  assert.equal(model.registry.retainedReviews, 2);
  assert.equal(model.registry.maxReviews, 2);
  assert.equal(model.counters.evictedReviews, 1);
  assert.equal(model.counters.evictedIdempotencyKeys, 1);
  assert.equal(model.ratingHistogram.reduce((a, b) => a + b, 0), 3);
  assert.equal(model.ratingSum, r1.review.rating + model.reviews.reduce((sum, r) => sum + r.rating, 0));

  // Evicted review idempotency key still remembered via key FIFO (retained).
  const dup = store.recordReview(baseInput({ rideId: 'b', customerId: 'c2', tick: 40 }));
  assert.equal(dup.status, 'DUPLICATE');
  assert.equal(dup.existing, true);
  assert.equal(store.readModel().reviewCount, 3);

  // Once both review and key are evicted, a fresh event can be recorded again
  // within documented bounded-memory semantics.
  store.recordReview(baseInput({ rideId: 'd', customerId: 'c4', tick: 50 }));
  store.recordReview(baseInput({ rideId: 'e', customerId: 'c5', tick: 60 }));
  assert.equal(store.readModel().counters.evictedIdempotencyKeys >= 3, true);
  assert.equal(store.readModel().reviewCount, 5);
  assert.deepEqual(store.listReviews().map((r) => r.rideId), ['d', 'e']);

  // Option validation.
  expectReviewsError(
    () => createReviewStore({ maxReviews: 0 }),
    REVIEWS_ERROR_REASONS.INVALID_LIMIT,
  );
  expectReviewsError(
    () => createReviewStore({ maxReviews: 1, maxIdempotencyKeys: 1, extra: true }),
    REVIEWS_ERROR_REASONS.INVALID_OPTIONS,
  );
  const defaultCaps = createReviewStore({ maxReviews: 4096, maxIdempotencyKeys: 8192 });
  assert.equal(defaultCaps.stats().maxReviews, 4096);
  assert.equal(defaultCaps.stats().maxIdempotencyKeys, 8192);

  // Capacities are independent: key FIFO may evict a key while its review is
  // still retained, and the retained review store still deduplicates by ride.
  const independent = createReviewStore({ maxReviews: 2, maxIdempotencyKeys: 1 });
  independent.recordReview(baseInput({ rideId: 'k1', customerId: 'c1', tick: 10 }));
  independent.recordReview(baseInput({ rideId: 'k2', customerId: 'c2', tick: 20 }));
  assert.equal(independent.readModel().counters.evictedIdempotencyKeys, 1);
  assert.equal(independent.snapshot().idempotencyKeys.length, 1);
  const dupAfterKeyEvict = independent.recordReview(baseInput({ rideId: 'k1', tick: 30 }));
  assert.equal(dupAfterKeyEvict.status, 'DUPLICATE');
  assert.equal(dupAfterKeyEvict.existing, true);
  assert.equal(independent.readModel().reviewCount, 2);
  const independentSnapshot = independent.snapshot();
  const restoredIndependent = createReviewStore();
  restoredIndependent.restore(JSON.parse(JSON.stringify(independentSnapshot)));
  assertCanonicalEqual(restoredIndependent.snapshot(), independentSnapshot);
});

test('snapshot/restore round-trips exact state, history and aggregates; tampering is rejected', () => {
  const store = createReviewStore();
  store.recordReview(baseInput({
    rideId: 's1',
    customerId: 'c1',
    tick: 100,
    comfort: HARSH_COMFORT,
    incidents: [{ incidentId: 'i1', tick: 20, impulseNs: 500 }],
    blockedSeconds: 90,
  }));
  store.recordReview(baseInput({ rideId: 's2', customerId: 'c2', tick: 200 }));
  store.reissueReview({
    rideId: 's1',
    tick: 300,
    acknowledgeModelChange: true,
    model: createReviewModel({ reviewModelVersion: 'reviews-restore-v2', delayPenaltyPerMinute: 3 }),
  });
  // Produce a refusal/skip so lastRefusal is also round-tripped.
  store.recordReview(baseInput({
    rideId: 's-skip',
    customerId: 'c3',
    tick: 310,
    state: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    passengerAboard: false,
  }));
  const snap = store.snapshot();
  const modelBefore = store.readModel();
  const afterJson = JSON.parse(JSON.stringify(snap));
  assertCanonicalEqual(afterJson, snap);

  const restored = createReviewStore();
  const result = restored.restore(afterJson);
  assert.equal(result.restored, true);
  assert.equal(result.tick, 310);
  assert.equal(result.reviews, 2);
  assertCanonicalEqual(restored.snapshot(), snap);
  assertCanonicalEqual(restored.readModel(), modelBefore);
  assert.deepEqual(restored.readModel().counters, modelBefore.counters);
  assert.equal(restored.getReview('s1').revision, 2);
  assert.equal(restored.getReview('s1').history.length, 1);
  assert.equal(restored.getReview('s1').history[0].rating, modelBefore.reviews.find((r) => r.rideId === 's1').history[0].rating);

  // Continuing after restore behaves identically to a fresh replay.
  const continuation = restored.recordReview(baseInput({ rideId: 's3', customerId: 'c4', tick: 400 }));
  assert.equal(continuation.status, 'RECORDED');
  assert.equal(restored.tick(), 400);

  // Restore requires a fresh instance; repeat restore is refused and atomic.
  const beforeSecond = restored.snapshot();
  expectReviewsError(() => restored.restore(snap), REVIEWS_ERROR_REASONS.RESTORE_NOT_EMPTY);
  assertCanonicalEqual(restored.snapshot(), beforeSecond);

  // Tampered snapshots are refused with a closed snapshot reason atomically.
  const makeFresh = () => createReviewStore();
  const tamperCases = [
    ['version', (s) => { s.version = 'x'; }, REVIEWS_ERROR_REASONS.SNAPSHOT_VERSION],
    ['units', (s) => { s.units = 'imperial'; }, REVIEWS_ERROR_REASONS.SNAPSHOT_VERSION],
    ['rating', (s) => { s.reviews[0].rating = 5; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['reasonCode', (s) => { s.reviews[0].reasonCodes = ['UNKNOWN']; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['preferenceDraw', (s) => { s.reviews[0].preferenceDraw += 1; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['historyRating', (s) => { s.reviews[0].history[0].rating = (s.reviews[0].history[0].rating + 1) % 6; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['totalsHistogram', (s) => { s.totals.ratingHistogram[5] += 1; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['totalsSum', (s) => { s.totals.ratingSum += 1; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['duplicateKey', (s) => { s.idempotencyKeys.push(s.idempotencyKeys[0]); }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['badKey', (s) => { s.idempotencyKeys.push('wrong:s1'); }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['duplicateReview', (s) => { s.reviews.push(canonicalClone(s.reviews[0])); }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['corruptHistoryLength', (s) => { s.reviews[0].history = []; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['corruptComfort', (s) => { s.reviews[0].evidence.comfort.excludedSamples += 1; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['corruptBlocked', (s) => { s.reviews[0].evidence.blocked.blockedSeconds = 0; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['corruptCounter', (s) => { s.counters.recorded = -1; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
    ['corruptModel', (s) => { s.model.delayPenaltyCap = 99; }, REVIEWS_ERROR_REASONS.SNAPSHOT_INVALID],
  ];
  for (const [name, mutate, expectedReason] of tamperCases) {
    const tampered = canonicalClone(snap);
    mutate(tampered);
    const fresh = makeFresh();
    const error = expectReviewsError(() => fresh.restore(tampered), expectedReason);
    assert.ok(error.message.length > 0);
    assert.equal(fresh.tick(), 0, `${name}: failed restore must not mutate tick`);
    assert.equal(fresh.listReviews().length, 0, `${name}: failed restore must not mutate reviews`);
    assert.equal(fresh.readModel().reviewCount, 0, `${name}: failed restore must not mutate totals`);
  }
});

test('low-level reset clears bounded structures, preserves model, and dispose is idempotent', () => {
  const store = createReviewStore({ model: { reviewModelVersion: 'reviews-reset-v1' } });
  store.recordReview(baseInput({ rideId: 'reset-1', tick: 100 }));
  store.reissueReview({ rideId: 'reset-1', tick: 200, acknowledgeModelChange: true });
  const before = store.stats();
  assert.equal(before.retainedReviews, 1);
  assert.equal(before.counters.recorded, 1);
  assert.equal(before.counters.reissued, 1);

  const resetResult = store.reset({ tick: 500 });
  assert.equal(resetResult.fullReset, true);
  assert.equal(resetResult.tick, 500);
  assert.equal(resetResult.clearedReviews, 1);
  assert.equal(resetResult.clearedIdempotencyKeys, 1);
  assert.equal(store.tick(), 500);
  assert.equal(store.listReviews().length, 0);
  assert.equal(store.readModel().reviewCount, 0);
  assert.equal(store.readModel().state, 'UNAVAILABLE');
  assert.equal(store.readModel().counters.recorded, 0);
  assert.equal(store.readModel().reviewModelVersion, 'reviews-reset-v1'); // config preserved
  const afterReset = store.recordReview(baseInput({ rideId: 'reset-1', tick: 600 }));
  assert.equal(afterReset.status, 'RECORDED'); // idempotency keys cleared with reset

  // preserveStats keeps counters but clears owned history/totals.
  store.reset({ tick: 700, preserveStats: true });
  assert.equal(store.readModel().reviewCount, 0);
  assert.equal(store.readModel().counters.recorded, 1);
  assert.equal(store.tick(), 700);

  // Freshness of reset instance allows restore of a fresh snapshot.
  const freshSnap = createReviewStore().snapshot();
  store.reset({ tick: 0 });
  assert.equal(store.restore(freshSnap).restored, true);

  // Stale tick after reset is rejected; reset input validation is closed.
  store.recordReview(baseInput({ rideId: 'tick-1', tick: 1000 }));
  expectReviewsError(
    () => store.recordReview(baseInput({ rideId: 'tick-0', tick: 999 })),
    REVIEWS_ERROR_REASONS.STALE_TICK,
  );
  expectReviewsError(() => store.reset({ tick: -1 }), REVIEWS_ERROR_REASONS.INVALID_TICK);
  expectReviewsError(() => store.reset({ preserveStats: 'yes' }), REVIEWS_ERROR_REASONS.INVALID_INPUT);

  const disposed = store.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(store.disposed, true);
  assert.equal(store.dispose().disposed, true);
  expectReviewsError(() => store.recordReview(baseInput({ rideId: 'after-dispose', tick: 2000 })), REVIEWS_ERROR_REASONS.DISPOSED);
  expectReviewsError(() => store.listReviews(), REVIEWS_ERROR_REASONS.DISPOSED);
  expectReviewsError(() => store.snapshot(), REVIEWS_ERROR_REASONS.DISPOSED);
  assert.equal(store.stats().disposed, true);
  assert.equal(store.stats().retainedReviews, 0);
});

test('deterministic replay and closed source invariants (no wall clock/random/DOM/XP/profile writes)', () => {
  function runScenario() {
    const store = createReviewStore();
    const events = [
      baseInput({ rideId: 'd1', customerId: 'u1', tick: 100 }),
      baseInput({
        rideId: 'd2',
        customerId: 'u2',
        tick: 200,
        actualDurationSeconds: 145,
        referenceDurationSeconds: 100,
        comfort: SUPPRESSED_COMFORT,
        incidents: [{ incidentId: 'd2-inc', tick: 150, impulseNs: 900 }],
        blockedSeconds: undefined,
        blockedTicks: 4800,
        controlIntervals: [{ mode: 'AUTO', startTick: 0, endTick: 10000 }],
        profileVersions: [{ profileId: 'p', versionId: 'v1' }],
      }),
      baseInput({
        rideId: 'd3',
        customerId: 'u3',
        tick: 300,
        state: 'FAILED',
        reason: RIDE_FAILURE_REASONS.TAXI_DAMAGED,
        comfort: HARSH_COMFORT,
      }),
      baseInput({
        rideId: 'd4',
        customerId: 'u1',
        tick: 400,
        state: 'CANCELLED',
        reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
      }),
    ];
    const results = events.map((event) => store.recordReview(event));
    results.push(store.reissueReview({
      rideId: 'd1',
      tick: 500,
      acknowledgeModelChange: true,
      reviewModelVersion: 'reviews-replay-v2',
    }));
    results.push(store.recordReview(baseInput({ rideId: 'd2', customerId: 'u2', tick: 600 })));
    results.push(store.recordReview(baseInput({ rideId: 'skip', customerId: 'u4', tick: 700, passengerAboard: false })));
    return { results, snapshot: store.snapshot(), readModel: store.readModel(), stats: store.stats() };
  }
  const first = assertDeterministic(runScenario, 'reviews replay');
  const second = runScenario();
  assertCanonicalEqual(first, second);
  assertCanonicalEqual(first.snapshot, storeSnapshotOf(runScenario()));
  assert.ok(Number.isFinite(first.stats.tick));
  assert.equal(first.readModel.historyScans, 0);
  assert.equal(first.readModel.reviews.length, 4);

  const source = readFileSync(new URL('../src/sim/reviews.js', import.meta.url), 'utf8');
  assert.ok(source.includes('simulated customer reviews'));
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const forbidden of [
    'Math.random', 'Date.now', 'new Date', 'performance.now', 'setTimeout',
    'setInterval', 'window.', 'document.', 'from \'./progress.js\'',
    'from \'./profiles.js\'', 'xpGrant', 'addXp', 'demandFeedback:',
  ]) {
    assert.equal(code.includes(forbidden), false, `source must not contain ${forbidden}`);
  }
});

function storeSnapshotOf(scenarioResult) {
  return scenarioResult.snapshot;
}
