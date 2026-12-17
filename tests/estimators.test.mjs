/**
 * Deterministic tests for PBI 295: V1 per-key style estimators for all 24
 * initial learning target (M) keys, closed refusal reasons, robust documented
 * formulas, headway/minimum-gap separation, evidence-ledger sufficiency use,
 * unpublished candidates, catalog candidate validation and atomic refusal.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ESTIMATORS,
  ESTIMATORS_FIXED_DT,
  ESTIMATORS_SCHEMA_VERSION,
  ESTIMATORS_TICK_HZ,
  ESTIMATORS_UNITS,
  ESTIMATORS_VERSION,
  ESTIMATOR_BOUNDS,
  ESTIMATOR_FAMILIES,
  ESTIMATOR_LIMITS,
  ESTIMATOR_REASONS,
  ESTIMATOR_STATUS,
  SEDAN_REFERENCE_CLASS,
  STOP_CAUSES,
  estimateAll,
  estimateFollowing,
  estimateKey,
  estimateLaneChange,
  estimateLongitudinal,
  estimateSignals,
  estimateSpeedPacing,
  estimateStopAndYield,
  estimateStopYield,
  getEstimator,
  listEstimators,
  toConfidenceCandidate,
  validateEstimatorCandidate,
  validateEstimatorCandidates,
} from '../src/sim/estimators.js';
import {
  EVIDENCE_REASONS,
  createEvidenceLedger,
  evaluateEvidenceConfidence,
} from '../src/sim/evidence.js';
import {
  PARAMETER_DEFINITIONS,
  PARAMETER_SCHEMA_VERSION,
  PARAMETER_CATALOG_VERSION,
  V1_PARAMETER_KEYS,
  getParameter,
  getParameterSupport,
} from '../src/sim/parameters.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalEqual,
  canonicalJSON,
} from './helpers/index.mjs';

const OBS = Object.freeze({ observedTicks: 60 });
const SPEED_OBS = Object.freeze({ observedTicks: 600 });

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

function assertCandidateShape(candidate, key) {
  for (const field of [
    'key', 'status', 'unit', 'value', 'interval', 'evidence', 'reason',
    'reasons', 'confidence', 'uncertainty', 'published',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(candidate, field), true, `${key}: missing ${field}`);
  }
  assert.equal(candidate.key, key);
  assert.equal(candidate.published, false);
  assert.equal(candidate.mutatesProfile, false);
  assert.equal(typeof candidate.evidence, 'object');
  assert.equal(candidate.evidence.key, key);
  assert.equal(candidate.unit, getParameter(key).unit);
}

function redFact(id, outcome, overrides = {}) {
  return {
    kind: 'RED',
    opportunityId: id,
    occurrence: 0,
    state: 'RESOLVED',
    outcome,
    learningEligible: true,
    ...OBS,
    ...overrides,
  };
}

function greenFact(id, onsetTick, responseTick, overrides = {}) {
  return {
    kind: 'GREEN',
    opportunityId: id,
    occurrence: 0,
    state: 'RESOLVED',
    outcome: 'RELEASED',
    learningEligible: true,
    onsetTick,
    responseTick,
    ...OBS,
    ...overrides,
  };
}

function stopFact(id, outcome, overrides = {}) {
  return {
    kind: 'STOP',
    opportunityId: id,
    occurrence: 0,
    state: 'RESOLVED',
    outcome,
    learningEligible: true,
    stopCause: STOP_CAUSES.STOP_LINE,
    ...OBS,
    ...overrides,
  };
}

function yieldFact(id, outcome, priorityGapSeconds, overrides = {}) {
  return {
    kind: 'YIELD',
    opportunityId: id,
    occurrence: 0,
    state: 'RESOLVED',
    outcome,
    learningEligible: true,
    priorityGapSeconds,
    ...OBS,
    ...overrides,
  };
}

function laneFact(id, outcome, overrides = {}) {
  return {
    kind: 'LANE_CHANGE',
    opportunityId: id,
    occurrence: 0,
    state: 'RESOLVED',
    outcome,
    learningEligible: true,
    ...OBS,
    ...overrides,
  };
}

function nominalInputs() {
  const headwayFit = [
    { gapM: 6.6, speedMps: 2, ...OBS },
    { gapM: 21, speedMps: 10, ...OBS },
    { gapM: 39, speedMps: 20, ...OBS },
  ];
  return {
    speed_delta_urban: {
      facts: [
        { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
        { speedMps: 16, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
        { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      ],
    },
    speed_delta_residential: {
      facts: [
        { speedMps: 8, postedLimitMps: 10, roadKind: 'RESIDENTIAL', ...SPEED_OBS },
        { speedMps: 9, postedLimitMps: 10, roadKind: 'RESIDENTIAL', ...SPEED_OBS },
        { speedMps: 10, postedLimitMps: 10, roadKind: 'RESIDENTIAL', ...SPEED_OBS },
      ],
    },
    curve_lateral_accel: {
      facts: [
        { lateralFraction: 0.25, classMaxLateralAcceleration: 8, curveRadiusM: 50, intentional: true, ...OBS },
        { lateralFraction: 0.3, classMaxLateralAcceleration: 10, curveRadiusM: 60, intentional: true, ...OBS },
        { lateralFraction: 0.35, classMaxLateralAcceleration: 12, curveRadiusM: 70, intentional: true, ...OBS },
      ],
    },
    intersection_approach_speed: {
      facts: [
        { speedMps: 5, stopRequired: false, ...OBS },
        { speedMps: 7, stopRequired: false, ...OBS },
        { speedMps: 9, stopRequired: false, ...OBS },
      ],
    },
    desired_acceleration: {
      facts: [0.01, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0].map((fraction) => ({
        accelerationFraction: fraction,
        intentional: true,
        ...OBS,
      })),
    },
    comfort_deceleration: {
      facts: [
        { decelerationFraction: 0.2, intentional: true, ...OBS },
        { decelerationFraction: 0.3, intentional: true, ...OBS },
        { decelerationFraction: 0.4, intentional: true, ...OBS },
      ],
    },
    acceleration_jerk: {
      facts: [
        { jerkMps3: 1.5, ...OBS },
        { jerkMps3: -2.5, ...OBS },
        { jerkMps3: 3.5, ...OBS },
      ],
    },
    brake_reaction_delay: {
      facts: [
        { reactionTicks: 30, observable: true, ...OBS },
        { reactionTicks: 60, observable: true, ...OBS },
        { reactionTicks: 90, observable: true, ...OBS },
      ],
    },
    following_time_headway: { facts: headwayFit.map((row) => ({ ...row })) },
    following_min_gap: { facts: headwayFit.map((row) => ({ ...row })) },
    queue_standstill_gap: {
      facts: [
        { gapM: 1.5, egoSpeedMps: 0, leaderSpeedMps: 0.05, ...OBS },
        { gapM: 2, egoSpeedMps: 0.02, leaderSpeedMps: 0, ...OBS },
        { gapM: 2.5, egoSpeedMps: 0, leaderSpeedMps: 0.01, ...OBS },
      ],
    },
    following_speed_gain: {
      facts: [
        { speedGainPerSecond: 0.5, speedMps: 2, ...OBS },
        { speedGainPerSecond: 0.7, speedMps: 10, ...OBS },
        { speedGainPerSecond: 0.9, speedMps: 20, ...OBS },
      ],
    },
    red_stop_probability: {
      facts: [redFact('red:1', 'HELD'), redFact('red:2', 'HELD'), redFact('red:3', 'CROSSED')],
    },
    green_start_delay: {
      facts: [
        greenFact('green:1', 100, 160),
        greenFact('green:2', 200, 290),
        greenFact('green:3', 300, 420),
      ],
    },
    red_stop_line_offset: {
      facts: [
        redFact('red:1', 'HELD', { stopLineOffsetM: 1 }),
        redFact('red:2', 'HELD', { stopLineOffsetM: 2 }),
        redFact('red:3', 'HELD', { stopLineOffsetM: 3 }),
      ],
    },
    late_red_brake_threshold: {
      facts: [
        redFact('red:1', 'HELD', { brakeHorizonSeconds: 1 }),
        redFact('red:2', 'HELD', { brakeHorizonSeconds: 2 }),
        redFact('red:3', 'CROSSED', { brakeHorizonSeconds: 3 }),
      ],
    },
    stop_full_probability: {
      facts: [
        stopFact('stop:1', 'STOPPED'),
        stopFact('stop:2', 'STOPPED'),
        stopFact('stop:3', 'CROSSED_WITHOUT_STOP'),
      ],
    },
    stop_dwell_time: {
      facts: [
        stopFact('stop:1', 'STOPPED', { dwellTicks: 120 }),
        stopFact('stop:2', 'STOPPED', { dwellTicks: 180 }),
        stopFact('stop:3', 'STOPPED', { dwellTicks: 240 }),
      ],
    },
    stop_line_offset: {
      facts: [
        stopFact('stop:1', 'STOPPED', { stopLineOffsetM: 1 }),
        stopFact('stop:2', 'STOPPED', { stopLineOffsetM: 2 }),
        stopFact('stop:3', 'STOPPED', { stopLineOffsetM: 4 }),
      ],
    },
    yield_time_gap: {
      facts: [
        yieldFact('yield:1', 'PROCEEDED', 4),
        yieldFact('yield:2', 'PROCEEDED', 5),
        yieldFact('yield:3', 'PROCEEDED', 6),
      ],
    },
    lane_change_front_gap: {
      facts: [
        laneFact('lane:1', 'COMPLETED', { frontGapM: 12 }),
        laneFact('lane:2', 'COMPLETED', { frontGapM: 14 }),
        laneFact('lane:3', 'COMPLETED', { frontGapM: 16 }),
      ],
    },
    lane_change_back_gap: {
      facts: [
        laneFact('lane:1', 'COMPLETED', { backGapM: 10 }),
        laneFact('lane:2', 'COMPLETED', { backGapM: 12 }),
        laneFact('lane:3', 'COMPLETED', { backGapM: 14 }),
      ],
    },
    lane_change_speed_gain: {
      facts: [
        laneFact('lane:1', 'COMPLETED', { speedGainMps: 2 }),
        laneFact('lane:2', 'COMPLETED', { speedGainMps: 3 }),
        laneFact('lane:3', 'COMPLETED', { speedGainMps: 4 }),
      ],
    },
    lane_change_cooldown: {
      facts: [
        laneFact('lane:1', 'COMPLETED', { cooldownTicks: 360 }),
        laneFact('lane:2', 'COMPLETED', { cooldownTicks: 480 }),
        laneFact('lane:3', 'COMPLETED', { cooldownTicks: 600 }),
      ],
    },
  };
}

const NOMINAL_VALUES = Object.freeze({
  speed_delta_urban: 4,
  speed_delta_residential: -1,
  curve_lateral_accel: 3,
  intersection_approach_speed: 7,
  desired_acceleration: 2,
  comfort_deceleration: 2.4,
  acceleration_jerk: 2.5,
  brake_reaction_delay: 0.5,
  following_time_headway: 1.8,
  following_min_gap: 3,
  queue_standstill_gap: 2,
  following_speed_gain: 0.7,
  red_stop_probability: 2 / 3,
  green_start_delay: 0.75,
  red_stop_line_offset: 2,
  late_red_brake_threshold: 2,
  stop_full_probability: 2 / 3,
  stop_dwell_time: 1.5,
  stop_line_offset: 2,
  yield_time_gap: 4,
  lane_change_front_gap: 12,
  lane_change_back_gap: 10,
  lane_change_speed_gain: 2,
  lane_change_cooldown: 4,
});

function makeOpportunity(kind, overrides = {}) {
  const defaultOutcome = { STOP: 'STOPPED', RED: 'HELD', GREEN: 'RELEASED', YIELD: 'YIELDED', LANE_CHANGE: 'COMPLETED' }[kind];
  return {
    opportunityId: 'opp:1',
    occurrence: 0,
    kind,
    sessionId: 'session:1',
    worldEpoch: 1,
    vehicleId: 'vehicle:1',
    incarnation: 0,
    segmentId: 'segment:1',
    state: 'RESOLVED',
    learningEligible: true,
    outcome: defaultOutcome,
    ...overrides,
  };
}

function makeWindow(opportunity, overrides = {}) {
  return {
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: true,
    label: 'FREE_TRAFFIC',
    class: 'ELIGIBLE',
    ...overrides,
  };
}

function makeEvidenceEntry(key, opportunity, entryOverrides = {}) {
  return {
    key,
    opportunity,
    window: makeWindow(opportunity, entryOverrides.windowOverrides),
    prefix: entryOverrides.prefix ?? true,
    observedTicks: entryOverrides.observedTicks ?? 60,
    ...(entryOverrides.value !== undefined ? { value: entryOverrides.value } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Constants, registry and purity                                             */
/* -------------------------------------------------------------------------- */

test('closed vocabularies, constants, registry and all 24 keys have estimators', async () => {
  assert.equal(ESTIMATORS_VERSION, '295-estimators-v1');
  assert.equal(ESTIMATORS_SCHEMA_VERSION, 1);
  assert.equal(ESTIMATORS_UNITS, 'SI');
  assert.equal(ESTIMATORS_TICK_HZ, 120);
  assert.equal(ESTIMATORS_FIXED_DT, 1 / 120);
  assert.deepEqual(Object.keys(ESTIMATOR_FAMILIES), [
    'SPEED_PACING', 'LONGITUDINAL', 'FOLLOWING', 'SIGNALS', 'STOP_YIELD', 'LANE_CHANGE',
  ]);
  assert.deepEqual(Object.keys(ESTIMATOR_STATUS), [
    'CANDIDATE', 'UNIDENTIFIED', 'INSUFFICIENT_EVIDENCE', 'UNOBSERVED', 'REFUSED',
  ]);
  assert.deepEqual(Object.keys(ESTIMATOR_BOUNDS), [
    'OBSERVED_LOWER_BOUND', 'BOUNDED_INTERVAL',
  ]);
  assert.deepEqual(Object.keys(STOP_CAUSES), ['STOP_LINE', 'LEADER', 'QUEUE', 'BLOCKED']);
  assert.deepEqual({ ...SEDAN_REFERENCE_CLASS }, {
    classId: 'sedan',
    classMaxAcceleration: 4,
    classMaxBraking: 8,
    classMaxLateralAcceleration: 10,
  });
  assertFrozen(SEDAN_REFERENCE_CLASS);
  assert.equal(ESTIMATOR_LIMITS.maxFacts, 4096);
  assert.equal(ESTIMATOR_LIMITS.standstillSpeedThresholdMps, 0.1);
  assert.equal(ESTIMATOR_LIMITS.trimmedTailFraction, 0.1);

  for (const [name, value] of Object.entries(ESTIMATOR_REASONS)) {
    assert.equal(value, name);
  }
  for (const required of [
    'NO_QUALIFYING_EVIDENCE', 'SINGLE_OBSERVATION',
    'WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED',
    'NEGATIVE_FITTED_COEFFICIENT', 'INVERTED_ESTIMATOR_INTERVAL',
    'ZERO_CERTAIN_RED_DENOMINATOR', 'ZERO_ELIGIBLE_STOP_DENOMINATOR',
    'MISSING_STOP_COVERAGE', 'NO_ACCEPTED_GAPS', 'NO_COMPLETED_LANE_CHANGES',
    'NO_OPTIONAL_LANE_CHANGES', 'CAPABILITY_LIMITED', 'KEY_UNKNOWN', 'KEY_EXTENSION_STAGE',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(ESTIMATOR_REASONS, required), true, required);
  }
  // UNIDENTIFIED and INSUFFICIENT_EVIDENCE are closed candidate statuses.
  assert.equal(Object.values(ESTIMATOR_STATUS).includes('UNIDENTIFIED'), true);
  assert.equal(Object.values(ESTIMATOR_STATUS).includes('INSUFFICIENT_EVIDENCE'), true);

  const list = listEstimators();
  assert.equal(list.length, 24);
  assert.deepEqual(list.map((entry) => entry.key), V1_PARAMETER_KEYS);
  const families = new Set();
  for (const entry of list) {
    assertFrozen(entry);
    assert.equal(Object.prototype.hasOwnProperty.call(ESTIMATORS, entry.key), true);
    assert.equal(ESTIMATORS[entry.key], entry);
    assert.equal(getEstimator(entry.key), entry);
    assert.equal(entry.unit, getParameter(entry.key).unit);
    assert.equal(entry.context, getParameter(entry.key).evidence.context);
    assert.equal(typeof entry.estimator, 'string');
    families.add(entry.family);
  }
  assert.deepEqual([...families].sort(), Object.values(ESTIMATOR_FAMILIES).sort());
  assert.equal(Object.keys(ESTIMATORS).length, 24);
  assert.equal(getEstimator('unknown'), null);
  assert.equal(getEstimator(123), null);
  assertFrozen(ESTIMATORS);

  // Pure module boundary: no DOM, renderer, clock, timers, randomness or core imports.
  const source = await readFile(new URL('../src/sim/estimators.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bDate\b|performance\.|Math\.random|setTimeout|setInterval|requestAnimationFrame/.test(code), false);
  assert.equal(/window\.|document\.|localStorage|indexedDB|navigator\./.test(code), false);
  assert.equal(/from\s+['"]\.\.\/(core|render|ui|world|fx)\//.test(source), false);
  assert.equal(/three\.min\.js/.test(source), false);
});

test('catalog capability metadata remains untouched and every key has nominal valid estimator output', () => {
  const inputs = nominalInputs();
  assert.deepEqual(Object.keys(inputs), V1_PARAMETER_KEYS);
  const outputs = {};
  for (const key of V1_PARAMETER_KEYS) {
    const candidate = estimateKey(key, inputs[key]);
    outputs[key] = candidate;
    assertFrozen(candidate);
    assertCandidateShape(candidate, key);
    assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE, `${key}: ${candidate.reason}`);
    assert.equal(candidate.reason, null);
    assert.deepEqual(candidate.reasons, []);
    assert.equal(candidate.confidence, 'OBSERVED');
    assert.equal(Number.isFinite(candidate.value), true);
    assertClose(candidate.value, NOMINAL_VALUES[key], { abs: 1e-9 }, key);
    const definition = getParameter(key);
    assert.ok(candidate.value >= definition.min && candidate.value <= definition.max);
    assert.equal(candidate.interval, null);
    assert.equal(candidate.clampedToBounds, false);
    assert.equal(candidate.evidence.sufficient, true);
    assert.equal(candidate.evidence.source, 'FACTS');
    assert.equal(candidate.evidence.distinctEpisodes >= 1, true);
    assert.equal(candidate.evidence.excludedCount, 0);
    assert.equal(candidate.evidence.requiredEffectiveEpisodes, definition.evidence.minEpisodes);
    assert.deepEqual(candidate.evidence.contexts, [definition.evidence.context]);
    assert.equal(validateEstimatorCandidate(candidate).ok, true);
    const support = getParameterSupport(key);
    assert.equal(support.implemented, false);
    assert.equal(support.estimable, false);
  }

  const batch = estimateAll(inputs);
  assertFrozen(batch);
  assert.equal(batch.ok, true);
  assert.equal(batch.keyCount, 24);
  assert.equal(batch.expectedKeyCount, 24);
  assert.equal(batch.allKeysCovered, true);
  assert.equal(batch.published, false);
  assert.equal(batch.mutatesProfile, false);
  assert.equal(batch.evidenceLedgerMutated, false);
  assert.equal(batch.candidates.length, 24);
  assert.equal(batch.validation.ok, true);
  assert.equal(batch.validation.checked, 24);
  assert.equal(batch.validation.rejected, 0);
  for (let index = 0; index < V1_PARAMETER_KEYS.length; index += 1) {
    const key = V1_PARAMETER_KEYS[index];
    assertCanonicalEqual(batch.candidates[index], outputs[key]);
    assertCanonicalEqual(batch.accepted[index], outputs[key]);
  }

  const emptyBatch = estimateAll({});
  assert.equal(emptyBatch.ok, true);
  assert.equal(emptyBatch.allKeysCovered, true);
  for (const candidate of emptyBatch.candidates) {
    assertCandidateShape(candidate, candidate.key);
    assert.equal(candidate.status, ESTIMATOR_STATUS.UNOBSERVED);
    assert.equal(candidate.value, null);
    assert.equal(candidate.interval, null);
    assert.equal(candidate.reason, ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE);
    assert.equal(candidate.confidence, 'UNOBSERVED');
    assert.equal(candidate.uncertainty, 'NONE');
  }
});

/* -------------------------------------------------------------------------- */
/* Single observation, incomplete window, exposure, clamping                  */
/* -------------------------------------------------------------------------- */

test('a single observation never produces a candidate for any of the 24 keys', () => {
  const inputs = nominalInputs();
  for (const key of V1_PARAMETER_KEYS) {
    const firstFact = inputs[key].facts[0];
    const candidate = estimateKey(key, { facts: [firstFact] });
    assertCandidateShape(candidate, key);
    assert.notEqual(candidate.status, ESTIMATOR_STATUS.CANDIDATE, key);
    assert.equal(candidate.value, null, key);
    assert.equal(candidate.interval, null, key);
    assert.equal(typeof candidate.reason, 'string', key);
    assert.equal(candidate.confidence, 'WEAK', key);
  }
});

test('incomplete windows, artifacts, prefixes and excluded labels do not contribute', () => {
  const baseFacts = [
    { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
    { speedMps: 16, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
    { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
  ];
  const variants = [
    [{ completeness: 'PARTIAL' }, 'INCOMPLETE_WINDOW'],
    [{ windowComplete: false }, 'INCOMPLETE_WINDOW'],
    [{ prefixUsable: false }, 'PREFIX_NOT_ELIGIBLE'],
    [{ artifact: true }, 'ARTIFACT_PRESENT'],
    [{ artifactKind: 'COLLISION' }, 'ARTIFACT_PRESENT'],
    [{ label: 'PAUSE' }, 'WINDOW_EXCLUDED'],
    [{ label: 'LEADER' }, 'WINDOW_NOT_ELIGIBLE'],
    [{ class: 'EXCLUDED' }, 'WINDOW_EXCLUDED'],
    [{ segmentMode: 'MANUAL' }, 'SEGMENT_NOT_LEARNING'],
    [{ learningEligible: false }, 'SEGMENT_NOT_LEARNING_ELIGIBLE'],
    [{ eligible: false }, 'WINDOW_INELIGIBLE'],
  ];
  for (const [override, reason] of variants) {
    const candidate = estimateKey('speed_delta_urban', {
      facts: baseFacts.map((fact) => ({ ...fact, ...override })),
    });
    assert.equal(candidate.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE, reason);
    assert.equal(candidate.value, null);
    assert.equal(candidate.reason, reason);
    assert.equal(candidate.evidence.excludedCount, 3);
    assert.equal(candidate.evidence.excludedByReason[reason], 3);
    assert.equal(candidate.evidence.sufficient, false);
  }
});

test('speed exposure floor requires 10 s usable traffic-free exposure at 120 Hz', () => {
  const short = estimateKey('speed_delta_urban', {
    facts: [
      { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 100 },
      { speedMps: 16, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 100 },
    ],
  });
  assert.equal(short.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(short.value, null);
  assert.equal(short.evidence.exposureTicks, 200);
  assert.equal(short.reasons.includes(ESTIMATOR_REASONS.BELOW_MIN_EXPOSURE), true);
  assert.equal(short.reasons.includes(ESTIMATOR_REASONS.SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE), true);

  const sufficient = estimateKey('speed_delta_urban', {
    facts: [
      { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
      { speedMps: 16, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
    ],
  });
  assert.equal(sufficient.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(sufficient.value, 4.5);

  // A single observation with the full exposure is still refused.
  const single = estimateKey('speed_delta_urban', {
    facts: [{ speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 1200 }],
  });
  assert.equal(single.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(single.reason, ESTIMATOR_REASONS.SINGLE_OBSERVATION);
  assert.equal(single.value, null);
});

test('values are clamped only to the inclusive catalog range after computation', () => {
  const high = estimateKey('speed_delta_urban', {
    facts: [40, 40, 40].map((speedMps) => ({
      speedMps, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS,
    })),
  });
  assert.equal(high.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(high.value, 15);
  assert.equal(high.rawValue, 30);
  assert.equal(high.clampedToBounds, true);

  const low = estimateKey('speed_delta_residential', {
    facts: [0, 0, 0].map((speedMps) => ({
      speedMps, postedLimitMps: 10, roadKind: 'RESIDENTIAL', ...SPEED_OBS,
    })),
  });
  assert.equal(low.value, -8);
  assert.equal(low.rawValue, -10);
  assert.equal(low.clampedToBounds, true);

  // Risky but valid value is not contracted toward zero or a default.
  const risky = estimateKey('speed_delta_urban', {
    facts: [22, 22, 22].map((speedMps) => ({
      speedMps, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS,
    })),
  });
  assert.equal(risky.value, 12);
  assert.equal(risky.clampedToBounds, false);

  const accelHigh = estimateKey('desired_acceleration', {
    facts: [2, 2, 2].map((accelerationFraction) => ({
      accelerationFraction, intentional: true, ...OBS,
    })),
  });
  assert.equal(accelHigh.value, 6);
  assert.equal(accelHigh.rawValue, 8);
  assert.equal(accelHigh.clampedToBounds, true);
});

/* -------------------------------------------------------------------------- */
/* Speed and pacing                                                           */
/* -------------------------------------------------------------------------- */

test('speed deltas use robust median, road-kind separation and exclude leader/blocked samples', () => {
  const outlier = estimateKey('speed_delta_urban', {
    facts: [
      { speedMps: 11, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 11, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 11, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 60, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
    ],
  });
  assert.equal(outlier.value, 1);

  const wrongRoad = estimateKey('speed_delta_residential', {
    facts: [
      { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
    ],
  });
  assert.equal(wrongRoad.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(wrongRoad.reason, ESTIMATOR_REASONS.ROAD_KIND_MISMATCH);
  assert.equal(wrongRoad.evidence.excludedByReason.ROAD_KIND_MISMATCH, 2);

  const leaderBound = estimateKey('speed_delta_urban', {
    facts: [
      { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', leaderBound: true, ...SPEED_OBS },
      { speedMps: 13, postedLimitMps: 10, roadKind: 'URBAN', blocked: true, ...SPEED_OBS },
    ],
  });
  assert.equal(leaderBound.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(leaderBound.reason, ESTIMATOR_REASONS.LEADER_BOUND_EXCLUDED);
  assert.equal(leaderBound.evidence.excludedByReason.LEADER_BOUND_EXCLUDED, 2);

  const mixed = estimateKey('speed_delta_urban', {
    facts: [
      { speedMps: 12, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', ...SPEED_OBS },
      { speedMps: 16, postedLimitMps: 10, roadKind: 'URBAN', leaderBound: true, ...SPEED_OBS },
      { speedMps: 18, roadKind: 'URBAN', ...SPEED_OBS },
    ],
  });
  assert.equal(mixed.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(mixed.value, 3);
  assert.equal(mixed.evidence.excludedByReason.LEADER_BOUND_EXCLUDED, 1);
  assert.equal(mixed.evidence.excludedByReason.MISSING_POSTED_LIMIT, 1);
});

test('curve lateral acceleration reconstructs preferred SI from normalized lateral demand', () => {
  const candidate = estimateKey('curve_lateral_accel', {
    facts: [
      { lateralFraction: 0.1, classMaxLateralAcceleration: 10, curveRadiusM: 40, intentional: true, ...OBS },
      { lateralFraction: 0.2, classMaxLateralAcceleration: 10, curveRadiusM: 50, intentional: true, ...OBS },
      { lateralFraction: 0.3, classMaxLateralAcceleration: 10, curveRadiusM: 60, intentional: true, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 2);
  assertClose(candidate.diagnostics.medianRawLateralAccelMps2, 2);

  const excluded = estimateKey('curve_lateral_accel', {
    facts: [
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, curveRadiusM: 40, capabilityLimited: true, intentional: true, ...OBS },
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, curveRadiusM: 40, evidenceUse: 'LOWER_BOUND_ONLY', intentional: true, ...OBS },
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, curveRadiusM: 40, intentional: false, ...OBS },
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, curveRadiusM: 40, ...OBS },
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, intentional: true, ...OBS },
      { lateralFraction: 0.5, curveRadiusM: 40, intentional: true, ...OBS },
      { lateralFraction: 0.5, classMaxLateralAcceleration: 10, curveRadiusM: 0, intentional: true, ...OBS },
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.evidence.excludedByReason.CAPABILITY_LIMITED, 2);
  assert.equal(excluded.evidence.excludedByReason.NON_INTENTIONAL_FEATURE, 2);
  assert.equal(excluded.evidence.excludedByReason.CURVE_RADIUS_REQUIRED, 2);
  assert.equal(excluded.evidence.excludedByReason.MISSING_CLASS_CAPABILITY, 1);

  // Raw lateral acceleration alone (unknown field) is refused, not used.
  const rawOnly = estimateKey('curve_lateral_accel', {
    facts: [
      { lateralAccelerationMps2: 4, curveRadiusM: 50, intentional: true, ...OBS },
      { lateralAccelerationMps2: 5, curveRadiusM: 50, intentional: true, ...OBS },
    ],
  });
  assert.equal(rawOnly.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(rawOnly.reason, ESTIMATOR_REASONS.UNKNOWN_FIELD);

  const validWithCapabilityLimited = estimateKey('curve_lateral_accel', {
    facts: [
      { lateralFraction: 0.2, classMaxLateralAcceleration: 10, curveRadiusM: 40, intentional: true, ...OBS },
      { lateralFraction: 0.3, classMaxLateralAcceleration: 10, curveRadiusM: 40, intentional: true, ...OBS },
      { lateralFraction: 0.4, classMaxLateralAcceleration: 10, curveRadiusM: 40, intentional: true, ...OBS },
      { lateralFraction: 0.9, classMaxLateralAcceleration: 10, curveRadiusM: 40, capabilityLimited: true, intentional: true, ...OBS },
    ],
  });
  assert.equal(validWithCapabilityLimited.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(validWithCapabilityLimited.value, 3);
  assert.equal(validWithCapabilityLimited.evidence.excludedByReason.CAPABILITY_LIMITED, 1);
});

test('intersection approach speed uses median only for explicitly no-stop marked approaches', () => {
  const candidate = estimateKey('intersection_approach_speed', {
    facts: [
      { speedMps: 4, stopRequired: false, ...OBS },
      { speedMps: 6, stopRequired: false, ...OBS },
      { speedMps: 20, stopRequired: false, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(candidate.value, 6);

  const excluded = estimateKey('intersection_approach_speed', {
    facts: [
      { speedMps: 6, stopRequired: true, ...OBS },
      { speedMps: 6, ...OBS },
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.evidence.excludedByReason.STOP_REQUIRED_EXCLUDED, 1);
  assert.equal(excluded.evidence.excludedByReason.STOP_NOT_REQUIRED_UNKNOWN, 1);
  assert.equal(excluded.reason, ESTIMATOR_REASONS.STOP_REQUIRED_EXCLUDED);
});

/* -------------------------------------------------------------------------- */
/* Acceleration and braking                                                   */
/* -------------------------------------------------------------------------- */

test('desired acceleration and comfort deceleration use trimmed nearest-rank p50 times reference ceiling', () => {
  const fractions = [0.01, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  const candidate = estimateKey('desired_acceleration', {
    facts: fractions.map((accelerationFraction) => ({
      accelerationFraction,
      rawAccelerationMps2: accelerationFraction * 4,
      intentional: true,
      ...OBS,
    })),
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(candidate.value, 2);
  assert.equal(candidate.diagnostics.p50NormalizedFraction, 0.5);
  assert.equal(candidate.diagnostics.trimmedCount, 2);
  assert.equal(candidate.diagnostics.sampleCount, 10);
  assertClose(candidate.diagnostics.rawSiP50Mps2, 2);

  // Tail trimming with 21 samples trims 2 per tail (4 total) and keeps the central rank.
  const many = estimateKey('desired_acceleration', {
    facts: Array.from({ length: 21 }, (_, index) => ({
      accelerationFraction: 0.1 + index * 0.02,
      intentional: true,
      ...OBS,
    })),
  });
  assert.equal(many.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(many.diagnostics.trimmedCount, 4);
  assert.equal(many.diagnostics.sampleCount, 21);
  assertClose(many.value, (0.1 + 10 * 0.02) * 4);

  // Custom reference class scales SI projection without changing normalized p50.
  const customRef = estimateKey('comfort_deceleration', {
    referenceClass: {
      classId: 'test-class',
      classMaxAcceleration: 6,
      classMaxBraking: 9,
      classMaxLateralAcceleration: 10,
    },
    facts: [
      { decelerationFraction: 0.2, intentional: true, ...OBS },
      { decelerationFraction: 0.3, intentional: true, ...OBS },
      { decelerationFraction: 0.4, intentional: true, ...OBS },
    ],
  });
  assert.equal(customRef.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(customRef.value, 0.3 * 9);
  assert.equal(customRef.diagnostics.referenceClassId, 'test-class');
  assert.equal(customRef.diagnostics.p50NormalizedFraction, 0.3);

  const invalidRef = estimateKey('desired_acceleration', {
    referenceClass: { classId: 'x', classMaxAcceleration: 0, classMaxBraking: 8, classMaxLateralAcceleration: 10 },
    facts: [{ accelerationFraction: 0.5, intentional: true, ...OBS }],
  });
  assert.equal(invalidRef.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(invalidRef.reason, ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS);
});

test('longitudinal windows exclude capability-limited, non-intentional, incomplete and artifact samples', () => {
  const validFacts = [
    { accelerationFraction: 0.2, intentional: true, ...OBS },
    { accelerationFraction: 0.4, intentional: true, ...OBS },
    { accelerationFraction: 0.6, intentional: true, ...OBS },
  ];
  const mixed = estimateKey('desired_acceleration', {
    facts: [
      ...validFacts,
      { accelerationFraction: 0.9, capabilityLimited: true, intentional: true, ...OBS },
      { accelerationFraction: 0.9, evidenceUse: 'LOWER_BOUND_ONLY', intentional: true, ...OBS },
      { accelerationFraction: 0.9, intentional: false, ...OBS },
      { accelerationFraction: 0.9, ...OBS },
      { accelerationFraction: 0.9, completeness: 'PARTIAL', intentional: true, ...OBS },
      { accelerationFraction: 0.9, windowComplete: false, intentional: true, ...OBS },
      { accelerationFraction: 0.9, artifact: true, intentional: true, ...OBS },
    ],
  });
  assert.equal(mixed.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(mixed.value, 0.4 * 4);
  assert.equal(mixed.evidence.excludedByReason.CAPABILITY_LIMITED, 2);
  assert.equal(mixed.evidence.excludedByReason.NON_INTENTIONAL_FEATURE, 2);
  assert.equal(mixed.evidence.excludedByReason.INCOMPLETE_WINDOW, 2);
  assert.equal(mixed.evidence.excludedByReason.ARTIFACT_PRESENT, 1);

  const allExcluded = estimateKey('comfort_deceleration', {
    facts: [
      { decelerationFraction: 0.5, capabilityLimited: true, intentional: true, ...OBS },
      { decelerationFraction: 0.5, intentional: false, ...OBS },
    ],
  });
  assert.equal(allExcluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(allExcluded.value, null);
  assert.equal(allExcluded.reason, ESTIMATOR_REASONS.CAPABILITY_LIMITED);
});

test('acceleration jerk uses tick-to-tick SI samples at 120 Hz and excludes mechanical saturation', () => {
  const candidate = estimateKey('acceleration_jerk', {
    facts: [
      { accelerationMps2: 0.025, previousAccelerationMps2: 0.0, deltaTicks: 1, ...OBS },
      { accelerationMps2: 0.05, previousAccelerationMps2: 0.025, deltaTicks: 2, ...OBS },
      { jerkMps3: -0.01, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  // values: 3 m/s3, 1.5 m/s3, 0.01 m/s3 -> median 1.5
  assertClose(candidate.value, 1.5);
  assertClose(candidate.diagnostics.deltaTimeSeconds, 1 / 120);

  const trimmed = estimateKey('acceleration_jerk', {
    facts: [0.2, 1, 2, 3, 4, 5, 6, 7, 8, 15].map((jerkMps3) => ({ jerkMps3, ...OBS })),
  });
  assert.equal(trimmed.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(trimmed.diagnostics.trimmedCount, 2);
  assert.equal(trimmed.value, 4);

  const excluded = estimateKey('acceleration_jerk', {
    facts: [
      { jerkMps3: 10, saturated: true, ...OBS },
      { jerkMps3: 10, mechanicalSaturation: true, ...OBS },
      { jerkMps3: 10, capabilityLimited: true, ...OBS },
      { accelerationMps2: 1, ...OBS },
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.evidence.excludedByReason.MECHANICAL_SATURATION_EXCLUDED, 3);
  assert.equal(excluded.evidence.excludedByReason.MISSING_JERK_SAMPLE, 1);

  const badDelta = estimateKey('acceleration_jerk', {
    facts: [{ accelerationMps2: 0.1, previousAccelerationMps2: 0, deltaTicks: 0, ...OBS }],
  });
  assert.equal(badDelta.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(badDelta.reason, ESTIMATOR_REASONS.INVALID_TICKS);
});

test('brake reaction delay uses measured integer reaction ticks divided by 120 only', () => {
  const candidate = estimateKey('brake_reaction_delay', {
    facts: [
      { reactionTicks: 12, observable: true, outcome: 'ACCEPTED', ...OBS },
      { reactionTicks: 24, observability: { observable: true }, ...OBS },
      { reactionTicks: 96, observable: true, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 24 / 120);
  assert.equal(candidate.diagnostics.medianReactionTicksRaw, 24);

  const excluded = estimateKey('brake_reaction_delay', {
    facts: [
      { reactionTicks: 24, observable: false, ...OBS },
      { reactionTicks: 24, ...OBS },
      { reactionTicks: 24, observable: true, preferenceUsable: false, ...OBS },
      { reactionTicks: 24, observable: true, outcome: 'REFUSED', ...OBS },
      { observable: true, ...OBS },
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.evidence.excludedByReason.STIMULUS_NOT_OBSERVABLE, 2);
  assert.equal(excluded.evidence.excludedByReason.REACTION_NOT_PREFERENCE_USABLE, 1);
  assert.equal(excluded.evidence.excludedByReason.REACTION_NOT_ACCEPTED, 1);
  assert.equal(excluded.evidence.excludedByReason.MISSING_REACTION_TICKS, 1);

  for (const reactionTicks of [1.5, -3, '24']) {
    const malformed = estimateKey('brake_reaction_delay', {
      facts: [{ reactionTicks, observable: true, ...OBS }],
    });
    assert.equal(malformed.status, ESTIMATOR_STATUS.REFUSED);
    assert.equal(malformed.reason, ESTIMATOR_REASONS.INVALID_TICKS);
  }
});

/* -------------------------------------------------------------------------- */
/* Following and distances                                                    */
/* -------------------------------------------------------------------------- */

test('headway OLS publishes slope and intercept together with residual RMS and nonnegative coefficients', () => {
  const fitFacts = [
    { gapM: 6.6, speedMps: 2, ...OBS },
    { gapM: 21, speedMps: 10, ...OBS },
    { gapM: 39, speedMps: 20, ...OBS },
  ];
  const headway = estimateKey('following_time_headway', { facts: fitFacts });
  const minGap = estimateKey('following_min_gap', { facts: fitFacts });
  assert.equal(headway.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(minGap.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(headway.value, 1.8);
  assertClose(minGap.value, 3);
  assertClose(headway.diagnostics.fit.slope, 1.8);
  assertClose(headway.diagnostics.fit.intercept, 3);
  assertClose(minGap.diagnostics.fit.slope, 1.8);
  assertClose(minGap.diagnostics.fit.intercept, 3);
  assert.equal(headway.diagnostics.fit.residualRmsM < 1e-9, true);
  assert.equal(headway.diagnostics.distinctSpeeds, 3);
  assert.equal(minGap.value - headway.value > 1, true);

  // Noisy fit checked against independent OLS arithmetic.
  const points = [{ x: 2, y: 7 }, { x: 10, y: 20 }, { x: 20, y: 40 }, { x: 30, y: 48 }];
  const n = points.length;
  const sx = points.reduce((sum, point) => sum + point.x, 0);
  const sy = points.reduce((sum, point) => sum + point.y, 0);
  const sxx = points.reduce((sum, point) => sum + point.x * point.x, 0);
  const sxy = points.reduce((sum, point) => sum + point.x * point.y, 0);
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const intercept = (sy - slope * sx) / n;
  const rms = Math.sqrt(points.reduce(
    (sum, point) => sum + (point.y - (intercept + slope * point.x)) ** 2,
    0,
  ) / n);
  const noisy = estimateKey('following_time_headway', {
    facts: points.map((point) => ({ gapM: point.y, speedMps: point.x, ...OBS })),
  });
  const noisyGap = estimateKey('following_min_gap', {
    facts: points.map((point) => ({ gapM: point.y, speedMps: point.x, ...OBS })),
  });
  assertClose(noisy.value, slope);
  assertClose(noisyGap.value, intercept);
  assertClose(noisy.diagnostics.fit.residualRmsM, rms);
});

test('headway at a single speed is UNIDENTIFIED and never fabricates a pair', () => {
  const sameSpeed = [
    { gapM: 10, speedMps: 10, ...OBS },
    { gapM: 15, speedMps: 10, ...OBS },
    { gapM: 20, speedMps: 10, ...OBS },
  ];
  for (const key of ['following_time_headway', 'following_min_gap']) {
    const candidate = estimateKey(key, { facts: sameSpeed });
    assert.equal(candidate.status, ESTIMATOR_STATUS.UNIDENTIFIED);
    assert.equal(candidate.value, null);
    assert.equal(candidate.interval, null);
    assert.equal(candidate.reason, ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED);
    assert.deepEqual(candidate.reasons, [ESTIMATOR_REASONS.WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED]);
    assert.equal(candidate.diagnostics.distinctSpeeds, 1);
    assert.equal(candidate.diagnostics.fit, null);
  }

  const negative = [
    { gapM: 40, speedMps: 2, ...OBS },
    { gapM: 30, speedMps: 10, ...OBS },
    { gapM: 20, speedMps: 20, ...OBS },
  ];
  for (const key of ['following_time_headway', 'following_min_gap']) {
    const candidate = estimateKey(key, { facts: negative });
    assert.equal(candidate.status, ESTIMATOR_STATUS.UNIDENTIFIED);
    assert.equal(candidate.value, null);
    assert.equal(candidate.reason, ESTIMATOR_REASONS.NEGATIVE_FITTED_COEFFICIENT);
    assert.equal(candidate.diagnostics.fit.slope < 0, true);
  }

  // Distinct speeds in one speed band do not satisfy VARIED_SPEEDS.
  const sameBand = [
    { gapM: 10, speedMps: 6, ...OBS },
    { gapM: 15, speedMps: 7, ...OBS },
    { gapM: 20, speedMps: 8, ...OBS },
  ];
  const notVaried = estimateKey('following_time_headway', { facts: sameBand });
  assert.equal(notVaried.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(notVaried.value, null);
  assert.equal(notVaried.reason, ESTIMATOR_REASONS.VARIED_SPEEDS_REQUIRED);
});

test('headway dedup uses opportunity, occurrence and leader id with leaderChangeSplits', () => {
  const facts = [
    { opportunityId: 'follow:1', occurrence: 0, leaderId: 'leader:a', gapM: 6.6, speedMps: 2, ...OBS },
    // duplicate identity with lower exposure must not replace the representative
    { opportunityId: 'follow:1', occurrence: 0, leaderId: 'leader:a', gapM: 999, speedMps: 2, observedTicks: 30 },
    { opportunityId: 'follow:1', occurrence: 0, leaderId: 'leader:b', gapM: 21, speedMps: 10, ...OBS },
    { opportunityId: 'follow:1', occurrence: 0, leaderId: 'leader:c', gapM: 39, speedMps: 20, ...OBS },
  ];
  const candidate = estimateKey('following_time_headway', { facts });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 1.8);
  assert.equal(candidate.diagnostics.sampleCount, 3);
  assert.equal(candidate.diagnostics.leaderChangeSplits, 2);
  assertClose(candidate.diagnostics.fit.intercept, 3);

  const duplicateOnly = estimateKey('following_min_gap', {
    facts: [
      { opportunityId: 'follow:1', occurrence: 0, leaderId: 'a', gapM: 5, speedMps: 2, ...OBS },
      { opportunityId: 'follow:1', occurrence: 0, leaderId: 'a', gapM: 6, speedMps: 2, ...OBS },
      { opportunityId: 'follow:1', occurrence: 0, leaderId: 'a', gapM: 7, speedMps: 2, ...OBS },
    ],
  });
  assert.equal(duplicateOnly.status, ESTIMATOR_STATUS.UNIDENTIFIED);
  assert.equal(duplicateOnly.diagnostics.sampleCount, 1);
});

test('queue standstill gap uses QUEUE_STANDSTILL only when ego and leader are below 0.1 m/s', () => {
  const candidate = estimateKey('queue_standstill_gap', {
    facts: [
      { gapM: 1.2, egoSpeedMps: 0.09, leaderSpeedMps: 0.099, context: 'QUEUE_STANDSTILL', ...OBS },
      { gapM: 2.0, egoSpeedMps: 0, leaderSpeedMps: 0, ...OBS },
      { gapM: 2.8, egoSpeedMps: 0.0, leaderSpeedMps: 0.05, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(candidate.value, 2);
  assert.equal(candidate.diagnostics.standstillThresholdMps, 0.1);

  const excluded = estimateKey('queue_standstill_gap', {
    facts: [
      { gapM: 2, egoSpeedMps: 0.1, leaderSpeedMps: 0, ...OBS },
      { gapM: 2, egoSpeedMps: 0, leaderSpeedMps: 0.5, ...OBS },
      { gapM: 2, egoSpeedMps: 0, ...OBS },
      { gapM: 2, egoSpeedMps: 0, leaderSpeedMps: 0, context: 'LEADER_FOLLOWING', ...OBS },
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.evidence.excludedByReason.NOT_STANDSTILL_EXCLUDED, 2);
  assert.equal(excluded.evidence.excludedByReason.MISSING_STANDSTILL_SPEEDS, 1);
  assert.equal(excluded.evidence.excludedByReason.CONTEXT_MISMATCH, 1);
});

test('following speed gain requires separately observed speed-gain facts and varied speeds', () => {
  const candidate = estimateKey('following_speed_gain', {
    facts: [
      { speedGainPerSecond: 0.5, speedMps: 2, ...OBS },
      { speedGainPerSecond: 0.7, speedMps: 10, ...OBS },
      { speedGainPerSecond: 0.9, speedMps: 20, ...OBS },
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 0.7);

  // gapM/speedMps alone are never converted into speed gain.
  const gapOnly = estimateKey('following_speed_gain', {
    facts: [
      { gapM: 6.6, speedMps: 2, ...OBS },
      { gapM: 21, speedMps: 10, ...OBS },
      { gapM: 39, speedMps: 20, ...OBS },
    ],
  });
  assert.equal(gapOnly.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(gapOnly.value, null);
  assert.equal(gapOnly.reason, ESTIMATOR_REASONS.MISSING_SEPARATE_SPEED_GAIN_FACT);
  assert.equal(gapOnly.evidence.excludedByReason.MISSING_SEPARATE_SPEED_GAIN_FACT, 3);

  const singleBand = estimateKey('following_speed_gain', {
    facts: [
      { speedGainPerSecond: 0.5, speedMps: 6, ...OBS },
      { speedGainPerSecond: 0.7, speedMps: 7, ...OBS },
      { speedGainPerSecond: 0.9, speedMps: 8, ...OBS },
    ],
  });
  assert.equal(singleBand.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(singleBand.reason, ESTIMATOR_REASONS.VARIED_SPEEDS_REQUIRED);

  const movingOnly = estimateKey('following_speed_gain', {
    facts: [
      { speedGainPerSecond: 9.9, speedMps: 0.05, ...OBS },
      { speedGainPerSecond: 0.5, speedMps: 2, ...OBS },
      { speedGainPerSecond: 0.7, speedMps: 10, ...OBS },
      { speedGainPerSecond: 0.9, speedMps: 20, ...OBS },
    ],
  });
  assert.equal(movingOnly.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(movingOnly.value, 0.7);
  assert.equal(movingOnly.evidence.excludedByReason.NOT_MOVING_EXCLUDED, 1);
});

/* -------------------------------------------------------------------------- */
/* Traffic signals                                                            */
/* -------------------------------------------------------------------------- */

test('red stop probability uses certain eligible RED denominator and reports truncated separately', () => {
  const facts = [
    redFact('red:1', 'HELD'),
    redFact('red:2', 'HELD'),
    redFact('red:3', 'CROSSED'),
    redFact('red:4', 'HELD', { state: 'TRUNCATED', outcome: undefined }),
  ];
  const candidate = estimateKey('red_stop_probability', {
    facts,
    denominators: { byKind: { RED: { certain: 3, success: 2, failure: 1, incomplete: 1 } } },
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 2 / 3);
  assert.equal(candidate.diagnostics.certainCount, 3);
  assert.equal(candidate.diagnostics.truncatedRedFacts, 1);
  assert.equal(candidate.diagnostics.incompleteRedFacts, 1);
  assert.equal(candidate.diagnostics.heldCount, 2);
  assert.equal(candidate.diagnostics.crossedCount, 1);
  assert.equal(candidate.diagnostics.cumulativeIncomplete, 1);

  // Duplicate opportunity id + occurrence folds into one episode.
  const duplicated = estimateKey('red_stop_probability', {
    facts: [
      redFact('red:1', 'HELD'),
      redFact('red:1', 'HELD'),
      redFact('red:2', 'CROSSED'),
      redFact('red:3', 'CROSSED'),
    ],
  });
  assert.equal(duplicated.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(duplicated.value, 1 / 3);
  assert.equal(duplicated.diagnostics.duplicates, 1);
});

test('zero certain red denominator is refused explicitly, never 100%', () => {
  const onlyTruncated = estimateKey('red_stop_probability', {
    facts: [redFact('red:1', 'HELD', { state: 'TRUNCATED', outcome: undefined })],
  });
  assert.equal(onlyTruncated.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(onlyTruncated.value, null);
  assert.equal(onlyTruncated.reason, ESTIMATOR_REASONS.ZERO_CERTAIN_RED_DENOMINATOR);
  assert.equal(onlyTruncated.diagnostics.truncatedRedFacts, 1);

  const ineligible = estimateKey('red_stop_probability', {
    facts: [
      redFact('red:1', 'HELD', { learningEligible: false }),
      redFact('red:2', 'HELD', { learningEligible: false }),
    ],
  });
  assert.equal(ineligible.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(ineligible.value, null);
  assert.equal(ineligible.reason, ESTIMATOR_REASONS.ZERO_CERTAIN_RED_DENOMINATOR);
  assert.equal(ineligible.evidence.excludedByReason.SEGMENT_NOT_LEARNING_ELIGIBLE, 2);

  const insufficient = estimateKey('red_stop_probability', {
    facts: [redFact('red:1', 'HELD'), redFact('red:2', 'CROSSED')],
  });
  assert.equal(insufficient.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(insufficient.value, null);
});

test('denominator cross-identities verify coverage and refuse mismatches or missing facts', () => {
  const missingRed = estimateKey('red_stop_probability', {
    facts: [redFact('red:1', 'HELD'), redFact('red:2', 'CROSSED')],
    denominators: { byKind: { RED: { certain: 3, success: 1, failure: 1 } } },
  });
  assert.equal(missingRed.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(missingRed.reason, ESTIMATOR_REASONS.INCOMPLETE_CERTAIN_COVERAGE);
  assert.equal(missingRed.value, null);

  const mismatchRed = estimateKey('red_stop_probability', {
    facts: [redFact('red:1', 'HELD'), redFact('red:2', 'CROSSED')],
    denominators: { byKind: { RED: { certain: 2, success: 2, failure: 1 } } },
  });
  assert.equal(mismatchRed.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(mismatchRed.reason, ESTIMATOR_REASONS.DENOMINATOR_MISMATCH);

  const missingStop = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED'),
      stopFact('stop:2', 'STOPPED'),
      stopFact('stop:3', 'CROSSED_WITHOUT_STOP'),
    ],
    denominators: { STOP: { certain: 4, success: 2, failure: 1 } },
  });
  assert.equal(missingStop.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(missingStop.reason, ESTIMATOR_REASONS.MISSING_STOP_COVERAGE);
  assert.equal(missingStop.value, null);

  const matchingStop = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED'),
      stopFact('stop:2', 'STOPPED'),
      stopFact('stop:3', 'CROSSED_WITHOUT_STOP'),
    ],
    denominators: { byKind: { STOP: { certain: 3, success: 2, failure: 1 } } },
  });
  assert.equal(matchingStop.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(matchingStop.value, 2 / 3);
});

test('green start delay is the mean of unblocked departures and excludes blocked/truncated facts', () => {
  const facts = [
    greenFact('green:1', 100, 160),
    greenFact('green:2', 200, 320),
    greenFact('green:3', 300, 420, { blocked: true }),
    greenFact('green:4', 400, 500, { label: 'BLOCKED_GREEN', class: 'EXTERNAL_CONSTRAINT' }),
    greenFact('green:5', 500, 600, { state: 'TRUNCATED', outcome: undefined, onsetTick: undefined, responseTick: undefined }),
    greenFact('green:6', 600, 700, { outcome: 'MISSED' }),
    greenFact('green:7', 700, undefined),
  ];
  const candidate = estimateKey('green_start_delay', { facts });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 0.75);
  assert.equal(candidate.diagnostics.unblockedDepartureCount, 2);
  assert.equal(candidate.diagnostics.blockedGreenDepartures, 2);
  assert.equal(candidate.diagnostics.truncatedGreenFacts, 1);
  assert.equal(candidate.evidence.excludedByReason.GREEN_NOT_RELEASED, 1);
  assert.equal(candidate.evidence.excludedByReason.MISSING_DEPARTURE_TICKS, 1);

  const blockedOnly = estimateKey('green_start_delay', {
    facts: [
      greenFact('green:1', 100, 160, { blocked: true }),
      greenFact('green:2', 200, 300, { blockedByLeader: true }),
    ],
  });
  assert.equal(blockedOnly.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(blockedOnly.value, null);
  assert.equal(blockedOnly.reason, ESTIMATOR_REASONS.NO_UNBLOCKED_GREEN_DEPARTURES);
  assert.equal(blockedOnly.diagnostics.blockedGreenDepartures, 2);

  const reversed = estimateKey('green_start_delay', {
    facts: [greenFact('green:1', 200, 100)],
  });
  assert.equal(reversed.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(reversed.reason, ESTIMATOR_REASONS.INVALID_TICKS);
});

test('red stop line offset and late red brake threshold aggregate eligible RED facts arithmetically', () => {
  const offsets = estimateKey('red_stop_line_offset', {
    facts: [
      redFact('red:1', 'HELD', { stopLineOffsetM: 1 }),
      redFact('red:2', 'HELD', { stopLineOffsetM: 2 }),
      redFact('red:3', 'HELD', { stopLineOffsetM: 3 }),
      redFact('red:4', 'CROSSED', { stopLineOffsetM: 4 }),
      redFact('red:5', 'HELD'),
    ],
  });
  assert.equal(offsets.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(offsets.value, 2);
  assert.equal(offsets.evidence.excludedByReason.NOT_STOPPED_AT_RED, 1);
  assert.equal(offsets.evidence.excludedByReason.MISSING_STOP_LINE_OFFSET, 1);

  const negativeOffsets = estimateKey('red_stop_line_offset', {
    facts: [
      redFact('red:1', 'HELD', { stopLineOffsetM: -2 }),
      redFact('red:2', 'HELD', { stopLineOffsetM: -4 }),
      redFact('red:3', 'HELD', { stopLineOffsetM: -6 }),
    ],
  });
  assert.equal(negativeOffsets.value, 0);
  assert.equal(negativeOffsets.clampedToBounds, true);
  assert.equal(negativeOffsets.rawValue, -4);

  const horizons = estimateKey('late_red_brake_threshold', {
    facts: [
      redFact('red:1', 'HELD', { brakeHorizonSeconds: 1 }),
      redFact('red:2', 'CROSSED', { brakeHorizonSeconds: 2 }),
      redFact('red:3', 'HELD', { brakeHorizonSeconds: 3 }),
      redFact('red:4', 'HELD'),
    ],
  });
  assert.equal(horizons.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(horizons.value, 2);
  assert.equal(horizons.evidence.excludedByReason.MISSING_BRAKE_HORIZON, 1);

  const invalidHorizon = estimateKey('late_red_brake_threshold', {
    facts: [redFact('red:1', 'HELD', { brakeHorizonSeconds: -1 })],
  });
  assert.equal(invalidHorizon.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(invalidHorizon.reason, ESTIMATOR_REASONS.INVALID_VALUE);
});

/* -------------------------------------------------------------------------- */
/* STOP and priority                                                          */
/* -------------------------------------------------------------------------- */

test('STOP full probability separates STOP_LINE compliance from other causes and rolling stops', () => {
  const candidate = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED'),
      stopFact('stop:2', 'STOPPED'),
      stopFact('stop:3', 'CROSSED_WITHOUT_STOP'),
      stopFact('stop:4', 'STOPPED', { stopCause: 'LEADER' }),
      stopFact('stop:5', 'STOPPED', { stopCause: 'QUEUE' }),
      stopFact('stop:6', 'STOPPED', { stopCause: 'BLOCKED' }),
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 2 / 3);
  assert.equal(candidate.diagnostics.eligibleCertainCount, 6);
  assert.equal(candidate.diagnostics.coverageDenominator, 6);
  assert.equal(candidate.diagnostics.complianceDenominator, 3);
  assert.deepEqual(candidate.diagnostics.nonComplianceCauses, { LEADER: 1, QUEUE: 1, BLOCKED: 1 });

  const rolling = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED'),
      stopFact('stop:2', 'STOPPED'),
      stopFact('stop:3', 'STOPPED', { rollingStop: true }),
      stopFact('stop:4', 'CROSSED_WITHOUT_STOP'),
    ],
  });
  assert.equal(rolling.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(rolling.value, 0.5);
  assert.equal(rolling.diagnostics.completeStops, 2);
  assert.equal(rolling.diagnostics.rollingStopCount, 1);
  assert.equal(rolling.diagnostics.complianceDenominator, 4);

  const missingCause = estimateKey('stop_full_probability', {
    facts: [
      { ...stopFact('stop:1', 'STOPPED'), stopCause: undefined },
      stopFact('stop:2', 'STOPPED', { stopCause: 'LEADER' }),
    ],
  });
  assert.equal(missingCause.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(missingCause.value, null);
  assert.equal(missingCause.reason, ESTIMATOR_REASONS.ZERO_ELIGIBLE_STOP_DENOMINATOR);
  assert.equal(missingCause.evidence.excludedByReason.MISSING_STOP_CAUSE, 1);
  assert.equal(missingCause.evidence.excludedByReason.NON_STOP_LINE_CAUSE, 1);
});

test('zero eligible STOP denominator is explicitly refused and truncated/ineligible facts excluded', () => {
  const nonComplianceOnly = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED', { stopCause: 'LEADER' }),
      stopFact('stop:2', 'CROSSED_WITHOUT_STOP', { stopCause: 'QUEUE' }),
    ],
  });
  assert.equal(nonComplianceOnly.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(nonComplianceOnly.value, null);
  assert.equal(nonComplianceOnly.reason, ESTIMATOR_REASONS.ZERO_ELIGIBLE_STOP_DENOMINATOR);

  const truncated = estimateKey('stop_full_probability', {
    facts: [
      stopFact('stop:1', 'STOPPED', { state: 'TRUNCATED', outcome: undefined }),
      stopFact('stop:2', 'STOPPED', { learningEligible: false }),
    ],
  });
  assert.equal(truncated.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(truncated.value, null);
  assert.equal(truncated.reason, ESTIMATOR_REASONS.ZERO_ELIGIBLE_STOP_DENOMINATOR);
  assert.equal(truncated.diagnostics.truncatedStopFacts, 1);
  assert.equal(truncated.evidence.excludedByReason.INCOMPLETE_OPPORTUNITY, 1);
  assert.equal(truncated.evidence.excludedByReason.SEGMENT_NOT_LEARNING_ELIGIBLE, 1);
});

test('stop dwell time and stop line offset convert measured ticks/metres only with median', () => {
  const dwell = estimateKey('stop_dwell_time', {
    facts: [
      stopFact('stop:1', 'STOPPED', { dwellTicks: 60 }),
      stopFact('stop:2', 'STOPPED', { dwellTicks: 120 }),
      stopFact('stop:3', 'STOPPED', { dwellTicks: 240 }),
      stopFact('stop:4', 'CROSSED_WITHOUT_STOP', { dwellTicks: 300 }),
      stopFact('stop:5', 'STOPPED', { dwellTicks: 300, rollingStop: true }),
      stopFact('stop:6', 'STOPPED'),
      stopFact('stop:7', 'STOPPED', { dwellTicks: 300, stopCause: 'LEADER' }),
    ],
  });
  assert.equal(dwell.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(dwell.value, 1);
  assert.equal(dwell.evidence.excludedByReason.NOT_COMPLETE_STOP, 2);
  assert.equal(dwell.evidence.excludedByReason.MISSING_DWELL_TICKS, 1);
  assert.equal(dwell.evidence.excludedByReason.NON_STOP_LINE_CAUSE, 1);

  const badTicks = estimateKey('stop_dwell_time', {
    facts: [stopFact('stop:1', 'STOPPED', { dwellTicks: 1.5 })],
  });
  assert.equal(badTicks.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(badTicks.reason, ESTIMATOR_REASONS.INVALID_TICKS);

  const offset = estimateKey('stop_line_offset', {
    facts: [
      stopFact('stop:1', 'STOPPED', { stopLineOffsetM: 1 }),
      stopFact('stop:2', 'STOPPED', { stopLineOffsetM: 2 }),
      stopFact('stop:3', 'STOPPED', { stopLineOffsetM: 4 }),
      stopFact('stop:4', 'CROSSED_WITHOUT_STOP', { stopLineOffsetM: 5 }),
      stopFact('stop:5', 'STOPPED'),
    ],
  });
  assert.equal(offset.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(offset.value, 2);
  assert.equal(offset.evidence.excludedByReason.NOT_COMPLETE_STOP, 1);
  assert.equal(offset.evidence.excludedByReason.MISSING_STOP_LINE_OFFSET, 1);

  const clamped = estimateKey('stop_line_offset', {
    facts: [
      stopFact('stop:1', 'STOPPED', { stopLineOffsetM: 12 }),
      stopFact('stop:2', 'STOPPED', { stopLineOffsetM: 14 }),
      stopFact('stop:3', 'STOPPED', { stopLineOffsetM: 16 }),
    ],
  });
  assert.equal(clamped.value, 5);
  assert.equal(clamped.rawValue, 14);
  assert.equal(clamped.clampedToBounds, true);
});

test('yield time gap yields lower bounds from acceptances and intervals from acceptances+refusals', () => {
  const acceptedOnly = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 6),
      yieldFact('yield:2', 'PROCEEDED', 4),
      yieldFact('yield:3', 'PROCEEDED', 5),
    ],
  });
  assert.equal(acceptedOnly.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(acceptedOnly.value, 4);
  assert.equal(acceptedOnly.interval, null);
  assert.equal(acceptedOnly.bound, ESTIMATOR_BOUNDS.OBSERVED_LOWER_BOUND);
  assert.deepEqual([...acceptedOnly.accepted], [4, 5, 6]);
  assert.deepEqual([...acceptedOnly.refused], []);

  const both = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 5),
      yieldFact('yield:2', 'PROCEEDED', 4),
      yieldFact('yield:3', 'YIELDED', 3),
      yieldFact('yield:4', 'YIELDED', 2),
    ],
  });
  assert.equal(both.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(both.value, null);
  assert.deepEqual([...both.interval], [3, 4]);
  assert.equal(both.bound, ESTIMATOR_BOUNDS.BOUNDED_INTERVAL);
  assert.deepEqual([...both.accepted], [4, 5]);
  assert.deepEqual([...both.refused], [2, 3]);

  const inverted = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 2),
      yieldFact('yield:2', 'PROCEEDED', 3),
      yieldFact('yield:3', 'YIELDED', 4),
      yieldFact('yield:4', 'YIELDED', 5),
    ],
  });
  assert.equal(inverted.status, ESTIMATOR_STATUS.UNIDENTIFIED);
  assert.equal(inverted.value, null);
  assert.deepEqual([...inverted.interval], [5, 2]);
  assert.equal(inverted.interval[0] > inverted.interval[1], true);
  assert.equal(inverted.reason, ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL);
  assert.deepEqual([...inverted.accepted], [2, 3]);
  assert.deepEqual([...inverted.refused], [4, 5]);
  assert.equal(validateEstimatorCandidate(inverted).ok, true);

  const refusedOnly = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'YIELDED', 2),
      yieldFact('yield:2', 'YIELDED', 3),
      yieldFact('yield:3', 'YIELDED', 4),
    ],
  });
  assert.equal(refusedOnly.status, ESTIMATOR_STATUS.UNIDENTIFIED);
  assert.equal(refusedOnly.value, null);
  assert.equal(refusedOnly.interval, null);
  assert.equal(refusedOnly.reason, ESTIMATOR_REASONS.NO_ACCEPTED_GAPS);

  const dedup = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 4),
      yieldFact('yield:1', 'PROCEEDED', 4),
      yieldFact('yield:2', 'PROCEEDED', 5),
    ],
  });
  assert.equal(dedup.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(dedup.value, null);

  const missingGap = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 4),
      yieldFact('yield:2', 'PROCEEDED', 5),
      yieldFact('yield:3', 'PROCEEDED', 6),
      { ...yieldFact('yield:4', 'PROCEEDED', 1), priorityGapSeconds: undefined },
    ],
  });
  assert.equal(missingGap.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(missingGap.value, 4);
  assert.equal(missingGap.evidence.excludedByReason.MISSING_PRIORITY_GAP, 1);

  const clamp = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 100),
      yieldFact('yield:2', 'PROCEEDED', 101),
      yieldFact('yield:3', 'PROCEEDED', 102),
    ],
  });
  assert.equal(clamp.value, 8);
  assert.equal(clamp.rawValue, 100);
  assert.equal(clamp.clampedToBounds, true);
});

/* -------------------------------------------------------------------------- */
/* Lane change and overtaking                                                 */
/* -------------------------------------------------------------------------- */

test('lane-change gap and speed-gain thresholds exclude route-required facts before measurement', () => {
  const cases = [
    ['lane_change_front_gap', 'frontGapM', 12],
    ['lane_change_back_gap', 'backGapM', 10],
    ['lane_change_speed_gain', 'speedGainMps', 2],
  ];
  for (const [key, field, value] of cases) {
    const candidate = estimateKey(key, {
      facts: [
        laneFact('lane:1', 'COMPLETED', { [field]: value + 1 }),
        laneFact('lane:2', 'COMPLETED', { [field]: value + 2 }),
        laneFact('lane:3', 'COMPLETED', { [field]: value + 3 }),
        laneFact('lane:route', 'COMPLETED', { [field]: 0.5, routeRequired: true }),
        laneFact('lane:route2', 'ABORTED', { [field]: 0.5, routeRequired: true }),
      ],
    });
    assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE, key);
    assert.equal(candidate.value, value + 1, key);
    assert.equal(candidate.bound, ESTIMATOR_BOUNDS.OBSERVED_LOWER_BOUND, key);
    assert.equal(candidate.diagnostics.routeRequiredExcluded, 2, key);
    assert.equal(candidate.diagnostics.completedCount, 3, key);
  }

  const routeOnly = estimateKey('lane_change_front_gap', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { frontGapM: 5, routeRequired: true }),
      laneFact('lane:2', 'COMPLETED', { frontGapM: 6, routeRequired: true }),
    ],
  });
  assert.equal(routeOnly.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(routeOnly.value, null);
  assert.equal(routeOnly.reason, ESTIMATOR_REASONS.NO_OPTIONAL_LANE_CHANGES);
  assert.equal(routeOnly.diagnostics.routeRequiredExcluded, 2);

  // Front, back and speed advantage probes are never conflated.
  const wrongProbe = estimateKey('lane_change_back_gap', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { frontGapM: 20 }),
      laneFact('lane:2', 'COMPLETED', { frontGapM: 22 }),
      laneFact('lane:3', 'COMPLETED', { frontGapM: 24 }),
    ],
  });
  assert.equal(wrongProbe.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(wrongProbe.value, null);
  assert.equal(wrongProbe.reason, ESTIMATOR_REASONS.MISSING_BACK_GAP);
  assert.equal(wrongProbe.evidence.excludedByReason.MISSING_BACK_GAP, 3);
});

test('lane-change threshold reports bounded intervals, inverted UNIDENTIFIED and excludes non-eligible facts', () => {
  const both = estimateKey('lane_change_front_gap', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { frontGapM: 14 }),
      laneFact('lane:2', 'COMPLETED', { frontGapM: 16 }),
      laneFact('lane:3', 'ABORTED', { frontGapM: 10 }),
      laneFact('lane:4', 'ABORTED', { frontGapM: 12 }),
    ],
  });
  assert.equal(both.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(both.value, null);
  assert.deepEqual([...both.interval], [12, 14]);
  assert.equal(both.bound, ESTIMATOR_BOUNDS.BOUNDED_INTERVAL);
  assert.deepEqual([...both.accepted], [14, 16]);
  assert.deepEqual([...both.refused], [10, 12]);

  const inverted = estimateKey('lane_change_back_gap', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { backGapM: 8 }),
      laneFact('lane:2', 'COMPLETED', { backGapM: 9 }),
      laneFact('lane:3', 'ABORTED', { backGapM: 12 }),
      laneFact('lane:4', 'ABORTED', { backGapM: 14 }),
    ],
  });
  assert.equal(inverted.status, ESTIMATOR_STATUS.UNIDENTIFIED);
  assert.equal(inverted.value, null);
  assert.deepEqual([...inverted.interval], [14, 8]);
  assert.equal(inverted.reason, ESTIMATOR_REASONS.INVERTED_ESTIMATOR_INTERVAL);
  assert.equal(validateEstimatorCandidate(inverted).ok, true);

  const abortedOnly = estimateKey('lane_change_speed_gain', {
    facts: [
      laneFact('lane:1', 'ABORTED', { speedGainMps: 2 }),
      laneFact('lane:2', 'ABORTED', { speedGainMps: 3 }),
      laneFact('lane:3', 'ABORTED', { speedGainMps: 4 }),
    ],
  });
  assert.equal(abortedOnly.status, ESTIMATOR_STATUS.UNIDENTIFIED);
  assert.equal(abortedOnly.value, null);
  assert.equal(abortedOnly.interval, null);
  assert.equal(abortedOnly.reason, ESTIMATOR_REASONS.NO_COMPLETED_LANE_CHANGES);

  const excluded = estimateKey('lane_change_front_gap', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { frontGapM: 12 }),
      laneFact('lane:2', 'COMPLETED', { frontGapM: 14 }),
      laneFact('lane:3', 'COMPLETED', { frontGapM: 16 }),
      laneFact('lane:4', 'COMPLETED', { frontGapM: 20, learningEligible: false }),
      laneFact('lane:5', 'COMPLETED', { frontGapM: 20, prefixUsable: false }),
      laneFact('lane:6', 'COMPLETED', { frontGapM: 20, segmentMode: 'MANUAL' }),
      laneFact('lane:7', 'COMPLETED', { frontGapM: 20, state: 'TRUNCATED', outcome: undefined }),
    ],
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(excluded.value, 12);
  assert.equal(excluded.evidence.excludedByReason.SEGMENT_NOT_LEARNING_ELIGIBLE, 1);
  assert.equal(excluded.evidence.excludedByReason.PREFIX_NOT_ELIGIBLE, 1);
  assert.equal(excluded.evidence.excludedByReason.SEGMENT_NOT_LEARNING, 1);
  assert.equal(excluded.evidence.excludedByReason.INCOMPLETE_OPPORTUNITY, 1);
});

test('lane-change cooldown uses measured tick intervals only and never infers from counts or frames', () => {
  const candidate = estimateKey('lane_change_cooldown', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { cooldownTicks: 360 }),
      laneFact('lane:2', 'COMPLETED', { cooldownTicks: 480 }),
      laneFact('lane:3', 'COMPLETED', { cooldownTicks: 600 }),
      laneFact('lane:4', 'ABORTED', { cooldownTicks: 720 }),
      laneFact('lane:5', 'COMPLETED', { cooldownTicks: 900, routeRequired: true }),
      laneFact('lane:6', 'COMPLETED'),
    ],
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(candidate.value, 4);
  assert.equal(candidate.diagnostics.medianCooldownTicksRaw, 480);
  assert.equal(candidate.diagnostics.routeRequiredExcluded, 1);
  assert.equal(candidate.evidence.excludedByReason.NOT_COMPLETED, 1);
  assert.equal(candidate.evidence.excludedByReason.MISSING_TICK_GAP, 1);

  const noGaps = estimateKey('lane_change_cooldown', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { observedTicks: 120 }),
      laneFact('lane:2', 'COMPLETED', { observedTicks: 240 }),
      laneFact('lane:3', 'COMPLETED', { observedTicks: 360 }),
    ],
  });
  assert.equal(noGaps.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(noGaps.value, null);
  assert.equal(noGaps.reason, ESTIMATOR_REASONS.MISSING_TICK_GAP);
  assert.equal(noGaps.evidence.excludedByReason.MISSING_TICK_GAP, 3);

  const badTicks = estimateKey('lane_change_cooldown', {
    facts: [laneFact('lane:1', 'COMPLETED', { cooldownTicks: 1.5 })],
  });
  assert.equal(badTicks.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(badTicks.reason, ESTIMATOR_REASONS.INVALID_TICKS);

  const clampHigh = estimateKey('lane_change_cooldown', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { cooldownTicks: 4800 }),
      laneFact('lane:2', 'COMPLETED', { cooldownTicks: 4800 }),
      laneFact('lane:3', 'COMPLETED', { cooldownTicks: 4800 }),
    ],
  });
  assert.equal(clampHigh.value, 30);
  assert.equal(clampHigh.rawValue, 40);
  assert.equal(clampHigh.clampedToBounds, true);

  const clampLow = estimateKey('lane_change_cooldown', {
    facts: [
      laneFact('lane:1', 'COMPLETED', { cooldownTicks: 12 }),
      laneFact('lane:2', 'COMPLETED', { cooldownTicks: 12 }),
      laneFact('lane:3', 'COMPLETED', { cooldownTicks: 12 }),
    ],
  });
  assert.equal(clampLow.value, 0.5);
  assert.equal(clampLow.rawValue, 0.1);
  assert.equal(clampLow.clampedToBounds, true);
});

/* -------------------------------------------------------------------------- */
/* Evidence ledger integration and confidence                                 */
/* -------------------------------------------------------------------------- */

test('PBI 294 evidence read model gates sufficiency, confidence and contradictions', () => {
  // READY ledger for stop_full_probability.
  const readyLedger = createEvidenceLedger();
  const stopFacts = [];
  for (let index = 0; index < 3; index += 1) {
    const opportunity = makeOpportunity('STOP', { opportunityId: `stop:ledger:${index}`, occurrence: index });
    readyLedger.record(makeEvidenceEntry('stop_full_probability', opportunity, {
      observedTicks: 60,
      value: 0.5,
    }));
    stopFacts.push(stopFact(`stop:ledger:${index}`, index < 2 ? 'STOPPED' : 'CROSSED_WITHOUT_STOP', { occurrence: index }));
  }
  const readyEvidence = readyLedger.getKeyEvidence('stop_full_probability');
  assert.equal(readyEvidence.state, 'READY');
  const ledgerBefore = canonicalJSON(readyLedger.readModel());
  const candidate = estimateKey('stop_full_probability', {
    facts: stopFacts,
    evidence: readyEvidence,
  });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 2 / 3);
  assert.equal(candidate.evidence.source, 'LEDGER');
  assert.equal(candidate.evidence.ledgerState, 'READY');
  assert.equal(candidate.evidence.sufficient, true);
  assert.equal(candidate.evidence.distinctEpisodes, 3);
  assert.equal(candidate.evidence.effectiveEpisodeCount, 3);
  assert.deepEqual([...candidate.evidence.sourceSegments], ['segment:1']);
  assert.equal(candidate.confidence, 'OBSERVED');
  assert.equal(candidate.confidenceLevel, 'HIGH');
  assert.equal(candidate.quality, 1);
  assert.equal(candidate.uncertainty, 'MODERATE');
  assert.equal(candidate.published, false);

  // Projection is directly consumable by PBI 294 confidence evaluation.
  const projection = toConfidenceCandidate(candidate);
  assertFrozen(projection);
  const allowedConfidenceFields = new Set([
    'key', 'status', 'value', 'interval', 'unit', 'uncertainty', 'contexts',
    'reasons', 'accepted', 'refused',
  ]);
  for (const field of Object.keys(projection)) {
    assert.equal(allowedConfidenceFields.has(field), true, field);
  }
  const assessment = evaluateEvidenceConfidence({
    key: 'stop_full_probability',
    evidence: readyEvidence,
    candidate: projection,
  });
  assert.equal(assessment.ok, true);
  assert.equal(assessment.state, candidate.confidence);
  assert.equal(assessment.confidence, candidate.confidenceLevel);
  assert.equal(assessment.quality, candidate.quality);
  assert.equal(assessment.uncertainty, candidate.uncertainty);
  assert.equal(canonicalEqual(assessment.contradiction, candidate.contradiction), true);
  const ledgerAssessment = readyLedger.evaluateConfidence('stop_full_probability', projection);
  assert.equal(ledgerAssessment.ok, true);
  assert.equal(ledgerAssessment.state, 'OBSERVED');

  // Estimators never mutate the evidence ledger, catalog or profiles.
  assertCanonicalEqual(readyLedger.readModel(), JSON.parse(ledgerBefore));

  // INSUFFICIENT ledger refuses even when facts look plentiful.
  const weakLedger = createEvidenceLedger();
  const weakOpportunity = makeOpportunity('STOP', { opportunityId: 'stop:weak:0', occurrence: 0 });
  weakLedger.record(makeEvidenceEntry('stop_full_probability', weakOpportunity, { observedTicks: 60 }));
  const weakEvidence = weakLedger.getKeyEvidence('stop_full_probability');
  assert.equal(weakEvidence.state, 'INSUFFICIENT');
  const weak = estimateKey('stop_full_probability', { facts: stopFacts, evidence: weakEvidence });
  assert.equal(weak.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(weak.value, null);
  assert.equal(weak.reason, ESTIMATOR_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES);
  assert.equal(weak.evidence.source, 'LEDGER');
  assert.equal(weak.evidence.ledgerState, 'INSUFFICIENT');
  assert.equal(weak.evidence.sufficient, false);
  assert.equal(weak.confidence, 'WEAK');
  assert.equal(weak.quality, 0);

  // NO_EVIDENCE ledger yields UNOBSERVED.
  const emptyLedger = createEvidenceLedger();
  const empty = estimateKey('stop_full_probability', {
    facts: stopFacts,
    evidence: emptyLedger.getKeyEvidence('stop_full_probability'),
  });
  assert.equal(empty.status, ESTIMATOR_STATUS.UNOBSERVED);
  assert.equal(empty.value, null);
  assert.equal(empty.reason, ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE);
  assert.equal(empty.evidence.ledgerState, 'NO_EVIDENCE');
  assert.equal(empty.confidence, 'UNOBSERVED');
  assert.equal(empty.uncertainty, 'NONE');

  // EXCLUDED ledger yields INSUFFICIENT_EVIDENCE / NO_QUALIFYING_EVIDENCE.
  const excludedLedger = createEvidenceLedger();
  const excludedOpportunity = makeOpportunity('STOP', { opportunityId: 'stop:excluded:0', occurrence: 0 });
  excludedLedger.record(makeEvidenceEntry('stop_full_probability', excludedOpportunity, {
    windowOverrides: { label: 'LEADER', class: 'EXTERNAL_CONSTRAINT' },
  }));
  const excludedEvidence = excludedLedger.getKeyEvidence('stop_full_probability');
  assert.equal(excludedEvidence.state, 'EXCLUDED');
  const excluded = estimateKey('stop_full_probability', {
    facts: stopFacts,
    evidence: excludedEvidence,
  });
  assert.equal(excluded.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(excluded.value, null);
  assert.equal(excluded.reason, ESTIMATOR_REASONS.NO_QUALIFYING_EVIDENCE);
  assert.equal(excluded.evidence.ledgerState, 'EXCLUDED');
});

test('ledger READY still refuses missing or single estimator facts and validates evidence inputs', () => {
  const ledger = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    const opportunity = makeOpportunity('STOP', { opportunityId: `stop:ready:${index}`, occurrence: index });
    ledger.record(makeEvidenceEntry('stop_full_probability', opportunity, { observedTicks: 60 }));
  }
  const evidence = ledger.getKeyEvidence('stop_full_probability');
  const fact = stopFact('stop:ready:0', 'STOPPED', { occurrence: 0 });

  const missingFacts = estimateKey('stop_full_probability', { evidence });
  assert.equal(missingFacts.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(missingFacts.value, null);
  assert.equal(missingFacts.reason, ESTIMATOR_REASONS.MISSING_ESTIMATOR_FACTS);

  const singleFact = estimateKey('stop_full_probability', { evidence, facts: [fact] });
  assert.equal(singleFact.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(singleFact.value, null);
  assert.equal(singleFact.reason, ESTIMATOR_REASONS.SINGLE_OBSERVATION);

  const twoFacts = estimateKey('stop_full_probability', {
    evidence,
    facts: [fact, stopFact('stop:ready:1', 'STOPPED', { occurrence: 1 })],
  });
  assert.equal(twoFacts.status, ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
  assert.equal(twoFacts.value, null);
  assert.equal(twoFacts.reason, ESTIMATOR_REASONS.INSUFFICIENT_EFFECTIVE_EPISODES);

  const mismatchedKey = estimateKey('stop_full_probability', {
    facts: [fact],
    evidence: { ...evidence, key: 'red_stop_probability' },
  });
  assert.equal(mismatchedKey.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(mismatchedKey.reason, ESTIMATOR_REASONS.KEY_MISMATCH);

  const invalidState = estimateKey('stop_full_probability', {
    facts: [fact],
    evidence: { ...evidence, state: 'MAYBE' },
  });
  assert.equal(invalidState.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(invalidState.reason, ESTIMATOR_REASONS.INVALID_EVIDENCE);

  const invalidReason = estimateKey('stop_full_probability', {
    facts: [fact],
    evidence: { ...evidence, reason: 'NOT_A_CLOSED_REASON' },
  });
  assert.equal(invalidReason.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(invalidReason.reason, ESTIMATOR_REASONS.INVALID_EVIDENCE);

  const invalidCount = estimateKey('stop_full_probability', {
    facts: [fact],
    evidence: { ...evidence, exposureTicks: -1 },
  });
  assert.equal(invalidCount.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(invalidCount.reason, ESTIMATOR_REASONS.INVALID_EVIDENCE);
});

test('evidence contradictions force WEAK confidence and preserve the observed interval', () => {
  const ledger = createEvidenceLedger();
  const facts = [];
  const values = [0, 0, 1];
  for (let index = 0; index < 3; index += 1) {
    const opportunity = makeOpportunity('STOP', { opportunityId: `stop:contradiction:${index}`, occurrence: index });
    ledger.record(makeEvidenceEntry('stop_full_probability', opportunity, {
      observedTicks: 60,
      value: values[index],
    }));
    facts.push(stopFact(`stop:contradiction:${index}`, index < 2 ? 'STOPPED' : 'CROSSED_WITHOUT_STOP', {
      occurrence: index,
    }));
  }
  const evidence = ledger.getKeyEvidence('stop_full_probability');
  assert.equal(evidence.state, 'READY');
  const candidate = estimateKey('stop_full_probability', { facts, evidence });
  assert.equal(candidate.status, ESTIMATOR_STATUS.CANDIDATE);
  assertClose(candidate.value, 2 / 3);
  assert.equal(candidate.confidence, 'WEAK');
  assert.equal(candidate.confidenceLevel, 'NONE');
  assert.equal(candidate.quality, 0);
  assert.equal(candidate.uncertainty, 'HIGH');
  assert.equal(candidate.contradiction.detected, true);
  assert.equal(candidate.contradiction.severity, 'SEVERE');
  assert.equal(candidate.contradiction.reason, 'CONTRADICTORY_EPISODE_VALUES');
  assert.deepEqual([...candidate.contradiction.interval], [0, 1]);
  const assessment = evaluateEvidenceConfidence({
    key: 'stop_full_probability',
    evidence,
    candidate: toConfidenceCandidate(candidate),
  });
  assert.equal(assessment.ok, true);
  assert.equal(assessment.state, 'WEAK');
  assert.equal(assessment.value, null);
  assert.deepEqual([...assessment.interval], [0, 1]);
  assert.equal(assessment.quality, 0);
});

/* -------------------------------------------------------------------------- */
/* Validation, atomic refusal and API robustness                              */
/* -------------------------------------------------------------------------- */

test('candidate validation checks catalog key/unit/finite/range/interval and produces closed failures', () => {
  const inputs = nominalInputs();
  const valid = estimateKey('speed_delta_urban', inputs.speed_delta_urban);
  assert.equal(validateEstimatorCandidate(valid).ok, true);

  const { reason: removedReason, ...withoutReason } = valid;
  const invalidCases = [
    [{ ...valid, key: 'not_a_key' }, ESTIMATOR_REASONS.KEY_UNKNOWN],
    [{ ...valid, key: 'speed_delta_arterial' }, ESTIMATOR_REASONS.KEY_EXTENSION_STAGE],
    [{ ...valid, unit: 'km/h' }, ESTIMATOR_REASONS.UNIT_MISMATCH],
    [{ ...valid, value: Number.NaN }, ESTIMATOR_REASONS.VALUE_NOT_FINITE],
    [{ ...valid, value: Number.POSITIVE_INFINITY }, ESTIMATOR_REASONS.VALUE_NOT_FINITE],
    [{ ...valid, value: '4' }, ESTIMATOR_REASONS.VALUE_NOT_FINITE],
    [{ ...valid, value: 99 }, ESTIMATOR_REASONS.VALUE_OUT_OF_RANGE],
    [{ ...valid, status: 'MAYBE' }, ESTIMATOR_REASONS.INVALID_STATUS],
    [{ ...valid, status: ESTIMATOR_STATUS.CANDIDATE, value: null, interval: null }, ESTIMATOR_REASONS.CANDIDATE_INVALID],
    [{ ...valid, status: ESTIMATOR_STATUS.UNOBSERVED, reason: 'BOGUS' }, ESTIMATOR_REASONS.INVALID_REASON],
    [{ ...valid, evidence: null }, ESTIMATOR_REASONS.CANDIDATE_INVALID],
    [{ ...valid, reasons: ['BOGUS'] }, ESTIMATOR_REASONS.INVALID_REASON],
    [withoutReason, ESTIMATOR_REASONS.MISSING_FIELD],
  ];
  for (const [candidate, expectedReason] of invalidCases) {
    const result = validateEstimatorCandidate(candidate);
    assert.equal(result.ok, false, expectedReason);
    assert.equal(result.reason, expectedReason);
  }
  assert.equal(validateEstimatorCandidate(null).reason, ESTIMATOR_REASONS.CANDIDATE_INVALID);

  const invertedYield = estimateKey('yield_time_gap', {
    facts: [
      yieldFact('yield:1', 'PROCEEDED', 2),
      yieldFact('yield:2', 'PROCEEDED', 3),
      yieldFact('yield:3', 'YIELDED', 4),
      yieldFact('yield:4', 'YIELDED', 5),
    ],
  });
  assert.equal(validateEstimatorCandidate(invertedYield).ok, true);
  const strippedReasons = { ...invertedYield, reasons: [] };
  assert.equal(validateEstimatorCandidate(strippedReasons).reason, ESTIMATOR_REASONS.INVALID_INTERVAL);

  const acceptedOutOfRange = { ...valid, accepted: [99] };
  assert.equal(validateEstimatorCandidate(acceptedOutOfRange).reason, ESTIMATOR_REASONS.VALUE_OUT_OF_RANGE);
});

test('candidate batch validation and estimateAll refuse atomically with no partial acceptance', () => {
  const inputs = nominalInputs();
  const validA = estimateKey('speed_delta_urban', inputs.speed_delta_urban);
  const validB = estimateKey('speed_delta_residential', inputs.speed_delta_residential);
  const valid = validateEstimatorCandidates([validA, validB]);
  assert.equal(valid.ok, true);
  assert.equal(valid.accepted.length, 2);
  assert.equal(valid.allOrNothing, true);
  assertFrozen(valid);

  const mixed = validateEstimatorCandidates([validA, { ...validB, unit: 'km/h' }]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.reason, ESTIMATOR_REASONS.UNIT_MISMATCH);
  assert.equal(mixed.accepted.length, 0);
  assert.equal(mixed.rejected.length, 1);
  assert.equal(mixed.errors[0].index, 1);

  const duplicate = validateEstimatorCandidates([validA, validA]);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, ESTIMATOR_REASONS.DUPLICATE_KEY);
  assert.equal(duplicate.accepted.length, 0);
  assert.equal(duplicate.rejected.length, 1);

  const empty = validateEstimatorCandidates([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, ESTIMATOR_REASONS.ENTRIES_EMPTY);
  assert.equal(empty.accepted.length, 0);

  const notArray = validateEstimatorCandidates({});
  assert.equal(notArray.ok, false);
  assert.equal(notArray.reason, ESTIMATOR_REASONS.INVALID_INPUT);

  const unknownBatch = estimateAll({ not_a_key: { facts: [] } });
  assert.equal(unknownBatch.ok, false);
  assert.equal(unknownBatch.reason, ESTIMATOR_REASONS.KEY_UNKNOWN);
  assert.equal(unknownBatch.candidates.length, 0);
  assert.equal(unknownBatch.accepted.length, 0);
  assert.equal(unknownBatch.allKeysCovered, false);
  assert.equal(unknownBatch.validation.rejected, 1);

  const extensionBatch = estimateAll({ speed_delta_arterial: { facts: [] } });
  assert.equal(extensionBatch.ok, false);
  assert.equal(extensionBatch.reason, ESTIMATOR_REASONS.KEY_EXTENSION_STAGE);
  assert.equal(extensionBatch.candidates.length, 0);

  const invalidBatch = estimateAll([]);
  assert.equal(invalidBatch.ok, false);
  assert.equal(invalidBatch.reason, ESTIMATOR_REASONS.INVALID_INPUT);

  const partial = estimateAll({ speed_delta_urban: inputs.speed_delta_urban });
  assert.equal(partial.ok, true);
  assert.equal(partial.candidates.length, 24);
  assert.equal(partial.candidates[0].status, ESTIMATOR_STATUS.CANDIDATE);
  assert.equal(partial.candidates[1].status, ESTIMATOR_STATUS.UNOBSERVED);
  assert.equal(partial.allKeysCovered, true);

  // A malformed per-key input rejects that candidate only as REFUSED, without
  // weakening batch atomicity or throwing.
  const refusedBatch = estimateAll({ speed_delta_urban: null });
  assert.equal(refusedBatch.ok, true);
  assert.equal(refusedBatch.candidates[0].status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(refusedBatch.candidates[0].reason, ESTIMATOR_REASONS.INVALID_INPUT);
  assert.equal(refusedBatch.candidates[1].status, ESTIMATOR_STATUS.UNOBSERVED);
});

test('key/family dispatch, malformed inputs and unknown keys return frozen closed candidates', () => {
  const cases = [
    [estimateKey(123, {}), ESTIMATOR_REASONS.INVALID_KEY],
    [estimateKey('missing_key', {}), ESTIMATOR_REASONS.KEY_UNKNOWN],
    [estimateKey('speed_delta_arterial', {}), ESTIMATOR_REASONS.KEY_EXTENSION_STAGE],
    [estimateKey('speed_delta_urban', null), ESTIMATOR_REASONS.INVALID_INPUT],
    [estimateKey('speed_delta_urban', []), ESTIMATOR_REASONS.INVALID_INPUT],
    [estimateKey('speed_delta_urban', { bogus: 1 }), ESTIMATOR_REASONS.UNKNOWN_FIELD],
    [estimateKey('speed_delta_urban', { key: 'speed_delta_residential' }), ESTIMATOR_REASONS.KEY_MISMATCH],
    [estimateKey('speed_delta_urban', { facts: 'nope' }), ESTIMATOR_REASONS.INVALID_FACTS],
    [estimateKey('speed_delta_urban', { facts: [null] }), ESTIMATOR_REASONS.INVALID_FACT],
    [estimateKey('speed_delta_urban', { facts: [{ bogus: 1 }] }), ESTIMATOR_REASONS.UNKNOWN_FIELD],
    [estimateKey('speed_delta_urban', { facts: Array(4097).fill({}) }), ESTIMATOR_REASONS.FACT_LIMIT],
    [estimateKey('speed_delta_urban', { facts: [{ speedMps: Number.NaN }] }), ESTIMATOR_REASONS.VALUE_NOT_FINITE],
    [estimateKey('speed_delta_urban', { facts: [{ speedMps: -1 }] }), ESTIMATOR_REASONS.INVALID_VALUE],
    [estimateKey('speed_delta_urban', { facts: [{ occurrence: 0 }] }), ESTIMATOR_REASONS.MISSING_FIELD],
    [estimateKey('speed_delta_urban', { facts: [{ opportunityId: 'x' }] }), ESTIMATOR_REASONS.MISSING_FIELD],
    [estimateKey('speed_delta_urban', { denominators: { RED: { certain: -1 } } }), ESTIMATOR_REASONS.INVALID_DENOMINATORS],
    [estimateKey('speed_delta_urban', { denominators: { NOPE: {} } }), ESTIMATOR_REASONS.INVALID_DENOMINATORS],
    [estimateKey('speed_delta_urban', { referenceClass: { classId: 'x' } }), ESTIMATOR_REASONS.INVALID_REFERENCE_CLASS],
    [estimateSpeedPacing('desired_acceleration', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
    [estimateLongitudinal('speed_delta_urban', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
    [estimateFollowing('comfort_deceleration', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
    [estimateSignals('following_min_gap', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
    [estimateStopYield('red_stop_probability', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
    [estimateLaneChange('stop_dwell_time', {}), ESTIMATOR_REASONS.KEY_FAMILY_MISMATCH],
  ];
  for (const [candidate, reason] of cases) {
    assertFrozen(candidate);
    assert.equal(candidate.status, ESTIMATOR_STATUS.REFUSED, reason);
    assert.equal(candidate.value, null);
    assert.equal(candidate.interval, null);
    assert.equal(candidate.reason, reason);
    assert.equal(candidate.published, false);
    assert.equal(candidate.mutatesProfile, false);
  }

  // Accessor and non-plain fact objects are refused without invoking getters.
  let getterCalls = 0;
  const accessorFact = { speedMps: 12 };
  Object.defineProperty(accessorFact, 'postedLimitMps', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 10;
    },
  });
  const accessorResult = estimateKey('speed_delta_urban', { facts: [accessorFact] });
  assert.equal(accessorResult.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(getterCalls, 0);
  // Non-plain prototype refused.
  class FactLike {
    constructor() {
      this.speedMps = 12;
    }
  }
  assert.equal(estimateKey('speed_delta_urban', { facts: [new FactLike()] }).reason, ESTIMATOR_REASONS.INVALID_FACT);

  // Family wrappers agree with estimateKey for valid keys.
  const inputs = nominalInputs();
  assertCanonicalEqual(
    estimateSpeedPacing('speed_delta_urban', inputs.speed_delta_urban),
    estimateKey('speed_delta_urban', inputs.speed_delta_urban),
  );
  assertCanonicalEqual(
    estimateLongitudinal('desired_acceleration', inputs.desired_acceleration),
    estimateKey('desired_acceleration', inputs.desired_acceleration),
  );
  assertCanonicalEqual(
    estimateFollowing('following_min_gap', inputs.following_min_gap),
    estimateKey('following_min_gap', inputs.following_min_gap),
  );
  assertCanonicalEqual(
    estimateSignals('red_stop_probability', inputs.red_stop_probability),
    estimateKey('red_stop_probability', inputs.red_stop_probability),
  );
  assertCanonicalEqual(
    estimateStopYield('stop_full_probability', inputs.stop_full_probability),
    estimateKey('stop_full_probability', inputs.stop_full_probability),
  );
  assert.equal(estimateStopAndYield, estimateStopYield);
  assertCanonicalEqual(
    estimateLaneChange('lane_change_cooldown', inputs.lane_change_cooldown),
    estimateKey('lane_change_cooldown', inputs.lane_change_cooldown),
  );
});

test('estimators are deterministic, never mutate inputs and keep candidates unpublished', () => {
  const inputs = nominalInputs();
  const inputSnapshot = canonicalJSON(inputs);
  const first = assertDeterministic(() => estimateAll(inputs), 'estimateAll nominal');
  const second = estimateAll(inputs);
  assertCanonicalEqual(first, second);
  assert.equal(canonicalJSON(inputs), inputSnapshot);

  const candidate = estimateKey('following_time_headway', inputs.following_time_headway);
  const candidateAgain = estimateKey('following_time_headway', inputs.following_time_headway);
  assertCanonicalEqual(candidate, candidateAgain);
  assertFrozen(candidate);
  assertFrozen(candidate.evidence);
  assertFrozen(candidate.diagnostics);
  assertFrozen(candidate.evidence.excludedByReason);
  assert.equal(candidate.published, false);
  assert.equal(candidate.mutatesProfile, false);
  assert.equal(first.published, false);
  assert.equal(first.mutatesProfile, false);

  // Catalog definitions and support metadata remain frozen and unchanged.
  assert.equal(PARAMETER_DEFINITIONS.length, 24);
  assert.equal(PARAMETER_SCHEMA_VERSION, 1);
  assert.equal(PARAMETER_CATALOG_VERSION, 1);
  for (const key of V1_PARAMETER_KEYS) {
    const definition = getParameter(key);
    assertFrozen(definition);
    assert.equal(definition.implemented, false);
    assert.equal(definition.estimable, false);
    assert.equal(getParameterSupport(key).implemented, false);
    assert.equal(getParameterSupport(key).estimable, false);
  }

  // Closed statuses and reasons across all outputs.
  const closedStatuses = new Set(Object.values(ESTIMATOR_STATUS));
  const closedReasons = new Set([
    ...Object.keys(ESTIMATOR_REASONS),
    ...Object.values(EVIDENCE_REASONS),
  ]);
  for (const row of first.candidates) {
    assert.equal(closedStatuses.has(row.status), true);
    if (row.reason !== null) assert.equal(closedReasons.has(row.reason), true, row.reason);
    for (const reason of row.reasons) {
      assert.equal(closedReasons.has(reason), true, reason);
    }
  }
  const rejected = estimateKey('speed_delta_urban', { facts: null });
  assert.equal(rejected.status, ESTIMATOR_STATUS.REFUSED);
  assert.equal(rejected.reason, ESTIMATOR_REASONS.INVALID_FACTS);
});
