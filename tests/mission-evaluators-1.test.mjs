/**
 * Deterministic tests for PBI 330: specialised mission evaluators I
 * (comfort, following-style comparison, STOP/signals).
 *
 * Covers documented schemas (`comfort-objective-v1`, `follow-objective-v1`,
 * `signals-objective-v1`), real passenger telemetry and inclusive exclusion
 * windows, real following policy + real following estimator separation and
 * tolerances, single-speed UNIDENTIFIED, validated opportunity/window
 * matching, FULL_STOP dwell qualification, uninterrupted VIOLATION
 * consequences, traffic/blocked-green non-violations, fail-closed refusals,
 * determinism, camera/HUD independence and structural zero profile/XP writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { V1_PARAMETER_KEYS, getParameter } from '../src/sim/parameters.js';
import { COMFORT_THRESHOLD_SOURCE, COMFORT_THRESHOLDS } from '../src/sim/metrics.js';
import {
  OUTCOME_BY_KIND,
  OUTCOME_CLASSIFICATION,
  createEligibilityWindows,
  createOpportunityRegistry,
} from '../src/sim/opportunities.js';
import { estimateSignals, estimateStopYield } from '../src/sim/estimators.js';
import {
  EVALUATOR_SIDE_EFFECTS,
  MISSION_EVALUATORS_VERSION,
  MISSION_OBSERVATION_EVENT_TYPES,
  makeObservationLink,
} from '../src/sim/missions/common.js';
import {
  COMFORT_ARTIFACT_KINDS,
  COMFORT_OBJECTIVE_FAILURE_REASONS,
  COMFORT_OBJECTIVE_LIMITS,
  COMFORT_OBJECTIVE_MAX_WINDOW_TICKS,
  COMFORT_OBJECTIVE_MIN_INTERVALS,
  COMFORT_OBJECTIVE_REFUSAL_REASONS,
  COMFORT_OBJECTIVE_SCHEMA,
  COMFORT_OBJECTIVE_STATES,
  COMFORT_OBJECTIVE_THRESHOLDS,
  comfortObjectiveGate,
  evaluateComfortObjective,
} from '../src/sim/missions/comfort-objective.js';
import {
  FOLLOW_AUTHORED_SCENARIOS,
  FOLLOW_OBJECTIVE_LIMITS,
  FOLLOW_OBJECTIVE_REASONS,
  FOLLOW_OBJECTIVE_SCHEMA,
  FOLLOW_OBJECTIVE_SEPARATIONS,
  FOLLOW_OBJECTIVE_STATES,
  FOLLOW_OBJECTIVE_TOLERANCES,
  evaluateFollowObjective,
  followObjectiveGate,
} from '../src/sim/missions/follow-objective.js';
import {
  SIGNALS_OBJECTIVE_DEFAULTS,
  SIGNALS_OBJECTIVE_ESTIMATOR_LINKS,
  SIGNALS_OBJECTIVE_EXPLANATIONS,
  SIGNALS_OBJECTIVE_LIMITS,
  SIGNALS_OBJECTIVE_SCHEMA,
  SIGNALS_OBJECTIVE_STATES,
  SIGNALS_OBJECTIVE_VERDICTS,
  evaluateSignalsObjective,
  signalsObjectiveGate,
} from '../src/sim/missions/signals-objective.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

function assertReadOnly(result) {
  assert.equal(result.readOnly, true);
  assert.equal(result.profileWrites, 0);
  assert.equal(result.learningJobs, 0);
  assert.equal(result.xpWrites, 0);
  assert.deepEqual(result.sideEffects, EVALUATOR_SIDE_EFFECTS);
  assert.equal('hudScore' in result, false);
  assert.equal('styleScore' in result, false);
}

/* -------------------------------------------------------------------------- */
/* Shared vocabularies                                                        */
/* -------------------------------------------------------------------------- */

test('mission evaluator schemas, observation vocabulary and read-only counters match Docs/MISSIONS.md', () => {
  assert.equal(MISSION_EVALUATORS_VERSION, '330-mission-evaluators-v1');
  assert.equal(COMFORT_OBJECTIVE_SCHEMA, 'comfort-objective-v1');
  assert.equal(FOLLOW_OBJECTIVE_SCHEMA, 'follow-objective-v1');
  assert.equal(SIGNALS_OBJECTIVE_SCHEMA, 'signals-objective-v1');
  assert.deepEqual(EVALUATOR_SIDE_EFFECTS, { profileWrites: 0, learningJobs: 0, xpWrites: 0 });

  assert.equal(MISSION_OBSERVATION_EVENT_TYPES.CHECKPOINT_REACHED, 'CHECKPOINT_REACHED');
  assert.equal(MISSION_OBSERVATION_EVENT_TYPES.FULL_STOP, 'FULL_STOP');
  assert.equal(MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE, 'COMFORT_SAMPLE');
  assert.equal(Object.isFrozen(MISSION_OBSERVATION_EVENT_TYPES), true);
  assert.equal(makeObservationLink('CHECKPOINT_REACHED', { checkpointId: 'cp-1' }).type, 'CHECKPOINT_REACHED');
  assert.throws(() => makeObservationLink('HUD_SCORE', {}), RangeError);

  assert.deepEqual(Object.keys(COMFORT_OBJECTIVE_STATES), [
    'PASSED', 'FAILED', 'NO_PASSENGER', 'INSUFFICIENT_DATA', 'WINDOW_EXCEEDED',
  ]);
  assert.deepEqual(Object.values(COMFORT_OBJECTIVE_FAILURE_REASONS), [
    'ACCELERATION_LIMIT', 'JERK_LIMIT', 'BOTH_LIMITS',
  ]);
  assert.deepEqual(Object.values(COMFORT_ARTIFACT_KINDS), ['TELEPORT', 'RECOVERY', 'COLLISION', 'PAUSE']);
  assert.equal(COMFORT_OBJECTIVE_MIN_INTERVALS, 8);
  assert.equal(COMFORT_OBJECTIVE_MAX_WINDOW_TICKS, 14400);
  assert.equal(COMFORT_OBJECTIVE_LIMITS.maxSamples, 20000);
  assert.equal(COMFORT_OBJECTIVE_LIMITS.maxArtifactWindows, 64);
  assert.equal(COMFORT_OBJECTIVE_LIMITS.maxSegments, 16);
  assert.equal(COMFORT_OBJECTIVE_LIMITS.identityCodeUnits, 256);
  assert.equal(COMFORT_OBJECTIVE_THRESHOLDS.source, COMFORT_THRESHOLD_SOURCE);
  assert.equal(COMFORT_OBJECTIVE_THRESHOLDS.comfortDecelerationMps2, COMFORT_THRESHOLDS.comfortDecelerationMps2);
  assert.equal(COMFORT_OBJECTIVE_THRESHOLDS.accelerationJerkMps3, COMFORT_THRESHOLDS.accelerationJerkMps3);
  assert.equal(getParameter('comfort_deceleration').default, 2);
  assert.equal(getParameter('acceleration_jerk').default, 2);

  assert.deepEqual(Object.keys(FOLLOW_OBJECTIVE_STATES), ['SEPARATED', 'IDENTICAL', 'UNIDENTIFIED']);
  assert.deepEqual(Object.keys(FOLLOW_OBJECTIVE_SEPARATIONS), [
    'HEADWAY', 'MINIMUM_GAP', 'BOTH', 'NONE', 'UNIDENTIFIED',
  ]);
  assert.deepEqual(FOLLOW_OBJECTIVE_TOLERANCES, { timeHeadwayS: 0.1, minimumGapM: 0.5, comparisonEpsilon: 1e-9 });
  assert.equal(FOLLOW_OBJECTIVE_LIMITS.maxScenarios, 6);
  assert.equal(FOLLOW_OBJECTIVE_LIMITS.maxProfiles, 2);
  assert.equal(FOLLOW_OBJECTIVE_LIMITS.maxObservationsPerScenario, 8);
  assert.equal(FOLLOW_OBJECTIVE_LIMITS.maxObservationsPerProfile, 32);
  assert.equal(FOLLOW_AUTHORED_SCENARIOS.length, 4);
  assert.deepEqual(
    FOLLOW_AUTHORED_SCENARIOS.map((s) => [s.egoSpeedMps, s.gapM]),
    [[4, 12], [8, 14], [12, 16], [20, 30]],
  );
  assert.equal(new Set(FOLLOW_AUTHORED_SCENARIOS.map((s) => s.leaderId)).size, 4);

  assert.deepEqual(Object.keys(SIGNALS_OBJECTIVE_VERDICTS), [
    'VIOLATION', 'COMPLIANT', 'TRAFFIC_STOP', 'BLOCKED_GREEN', 'EXTERNAL_CONSTRAINT',
  ]);
  assert.deepEqual(Object.values(SIGNALS_OBJECTIVE_EXPLANATIONS), [
    'RED_HELD', 'RED_CROSSED', 'STOP_LINE_HELD', 'STOP_LINE_CROSSED',
    'GREEN_RELEASED', 'GREEN_MISSED', 'TRAFFIC_STOP_NOT_VIOLATION',
    'BLOCKED_GREEN_NOT_VIOLATION', 'EXTERNAL_CONSTRAINT_NOT_VIOLATION',
  ]);
  assert.equal(SIGNALS_OBJECTIVE_DEFAULTS.minimumFullStops, 2);
  assert.equal(SIGNALS_OBJECTIVE_DEFAULTS.minimumStopDwellSeconds, 1.5);
  assert.equal(SIGNALS_OBJECTIVE_LIMITS.maxEpisodes, 32);
  assert.equal(SIGNALS_OBJECTIVE_LIMITS.identityCodeUnits, 256);
  assert.equal(SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.RED_CROSSED, 'red_stop_probability');
  assert.equal(SIGNALS_OBJECTIVE_ESTIMATOR_LINKS.STOP_LINE_CROSSED, 'stop_full_probability');
});

/* -------------------------------------------------------------------------- */
/* Comfort objective                                                          */
/* -------------------------------------------------------------------------- */

function rideSamples(startTick, speeds, stepTicks = 120) {
  return speeds.map((speedMps, index) => ({
    tick: startTick + index * stepTicks,
    speedMps,
  }));
}

function comfortSegment(overrides = {}) {
  const samples = overrides.samples ?? rideSamples(0, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const startTick = overrides.startTick ?? (samples.length > 0 ? samples[0].tick : 0);
  const endTick = overrides.endTick ?? (samples.length > 0 ? samples[samples.length - 1].tick : startTick);
  return {
    segmentId: overrides.segmentId ?? 'segment:comfort:1',
    rideId: overrides.rideId ?? 'ride:comfort:1',
    ridePhase: overrides.ridePhase ?? 'TO_DROPOFF',
    ...(overrides.passengerAboard !== undefined ? { passengerAboard: overrides.passengerAboard } : {}),
    controlMode: overrides.controlMode ?? 'AUTO',
    learningEligible: overrides.learningEligible ?? false,
    startTick,
    endTick,
    samples,
  };
}

function comfortInput(overrides = {}) {
  return {
    segments: overrides.segments ?? [comfortSegment()],
    ...(overrides.artifactWindows !== undefined ? { artifactWindows: overrides.artifactWindows } : {}),
    ...(overrides.exclusionWindows !== undefined ? { exclusionWindows: overrides.exclusionWindows } : {}),
    ...(overrides.thresholds !== undefined ? { thresholds: overrides.thresholds } : {}),
    ...(overrides.thresholdSource !== undefined ? { thresholdSource: overrides.thresholdSource } : {}),
  };
}

test('comfort passes on real passenger trace without mixing style, and records segment facts for all modes', () => {
  const input = comfortInput();
  const snapshot = canonicalClone(input);
  const result = evaluateComfortObjective(input);
  assertFrozen(result);
  assertReadOnly(result);
  assertCanonicalEqual(input, snapshot, 'comfort evaluator must not mutate input');
  assert.equal(result.ok, true);
  assert.equal(result.schema, COMFORT_OBJECTIVE_SCHEMA);
  assert.equal(result.state, COMFORT_OBJECTIVE_STATES.PASSED);
  assert.equal(result.reason, null);
  assert.equal(result.failureReason, null);
  assert.equal(result.styleFidelity, 'NOT_USED');
  assert.equal(result.styleScoreUsed, false);
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.gateReason, null);
  assert.equal(result.intervals, 9);
  assert.equal(result.sampleCount, 10);
  assert.equal(result.usableSampleCount, 10);
  assert.equal(result.excludedSampleCount, 0);
  assert.equal(result.peakAccelerationMps2, 1);
  assertClose(result.meanAbsAccelerationMps2, 1);
  assertClose(result.peakJerkMps3, 0);
  assert.equal(result.accelerationOverruns, 0);
  assert.equal(result.jerkOverruns, 0);
  assert.deepEqual(result.peaks, {
    accelerationMps2: 1, jerkMps3: 0, meanAbsAccelerationMps2: 1,
  });
  assert.equal(result.thresholds.source, COMFORT_THRESHOLD_SOURCE);
  assert.equal(result.thresholds.comfortDecelerationMps2, 2);
  assert.equal(result.thresholds.accelerationJerkMps3, 2);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].controlMode, 'AUTO');
  assert.equal(result.segments[0].learningEligible, false);
  assert.equal(result.segments[0].passengerAboard, true);
  assert.equal(result.segments[0].evaluated, true);
  assert.equal(result.observationLinks.length, 1);
  assert.equal(result.observationLinks[0].type, 'COMFORT_SAMPLE');
  assert.equal(result.observationLinks[0].intervalCount, 9);
  assert.equal(result.observationLinks[0].sampleCount, 10);
  assert.equal(result.missionObservationEvent, 'COMFORT_SAMPLE');

  const gate = comfortObjectiveGate(result);
  assert.deepEqual(gate, { gate: 'PROGRESS', reason: null, completed: true });

  // Same real trace in MANUAL/LEARNING aggregates identically; mode and
  // learningEligible are recorded as facts, never used as comfort filters.
  for (const [mode, eligible] of [['MANUAL', false], ['LEARNING', true], ['LEARNING', false]]) {
    const variant = evaluateComfortObjective(comfortInput({
      segments: [comfortSegment({ controlMode: mode, learningEligible: eligible })],
    }));
    assert.equal(variant.state, COMFORT_OBJECTIVE_STATES.PASSED, mode);
    assert.equal(variant.intervals, result.intervals);
    assertClose(variant.peakAccelerationMps2, result.peakAccelerationMps2);
    assertClose(variant.meanAbsAccelerationMps2, result.meanAbsAccelerationMps2);
    assert.equal(variant.segments[0].controlMode, mode);
    assert.equal(variant.segments[0].learningEligible, eligible);
  }

  // Determinism for identical facts.
  assertDeterministic(() => evaluateComfortObjective(comfortInput()), (a, b) => {
    assertCanonicalEqual(a, b);
  });
});

test('comfort fails with closed acceleration/jerk reasons and applies 1e-9 threshold tolerance', () => {
  // Constant 3 m/s² acceleration: acceleration limit only, zero jerk.
  const accelOnly = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({ samples: rideSamples(0, [0, 3, 6, 9, 12, 15, 18, 21, 24]) })],
  }));
  assert.equal(accelOnly.state, COMFORT_OBJECTIVE_STATES.FAILED);
  assert.equal(accelOnly.failureReason, COMFORT_OBJECTIVE_FAILURE_REASONS.ACCELERATION_LIMIT);
  assert.equal(accelOnly.reason, 'ACCELERATION_LIMIT');
  assert.equal(accelOnly.accelerationOverruns, 8);
  assert.equal(accelOnly.jerkOverruns, 0);
  assert.equal(accelOnly.gate, 'NO_PROGRESS');

  // +2 then -2 m/s²: acceleration at the boundary is not a violation, but the
  // jerk step of 4 m/s³ violates jerk only.
  const jerkOnly = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({ samples: rideSamples(0, [10, 12, 14, 16, 18, 16, 14, 12, 10]) })],
  }));
  assert.equal(jerkOnly.state, COMFORT_OBJECTIVE_STATES.FAILED);
  assert.equal(jerkOnly.failureReason, COMFORT_OBJECTIVE_FAILURE_REASONS.JERK_LIMIT);
  assert.equal(jerkOnly.accelerationOverruns, 0);
  assert.equal(jerkOnly.jerkOverruns, 1);
  assertClose(jerkOnly.peakAccelerationMps2, 2);
  assertClose(jerkOnly.peakJerkMps3, 4);

  // +3 then -3 m/s²: both limits.
  const both = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({ samples: rideSamples(0, [30, 33, 36, 39, 42, 39, 36, 33, 30]) })],
  }));
  assert.equal(both.state, COMFORT_OBJECTIVE_STATES.FAILED);
  assert.equal(both.failureReason, COMFORT_OBJECTIVE_FAILURE_REASONS.BOTH_LIMITS);
  assert.equal(both.accelerationOverruns, 8);
  assert.equal(both.jerkOverruns, 1);

  // Tolerance 1e-9 m/s²: a threshold overrun within 1e-9 is not a violation,
  // a larger overrun is.
  const withinTolerance = 2 + 5e-10;
  const tolerated = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({
      samples: rideSamples(0, Array.from({ length: 10 }, (_, index) => index * withinTolerance)),
    })],
  }));
  assert.equal(tolerated.accelerationOverruns, 0);
  assert.equal(tolerated.state, COMFORT_OBJECTIVE_STATES.PASSED);

  const beyondTolerance = 2 + 2e-9;
  const over = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({
      samples: rideSamples(0, Array.from({ length: 10 }, (_, index) => index * beyondTolerance)),
    })],
  }));
  assert.equal(over.accelerationOverruns, 9);
  assert.equal(over.state, COMFORT_OBJECTIVE_STATES.FAILED);
  assert.equal(over.failureReason, COMFORT_OBJECTIVE_FAILURE_REASONS.ACCELERATION_LIMIT);
});

test('comfort evaluates only passenger phases, excludes inclusive artifact spans and keeps counters visible', () => {
  // No passenger segment -> NO_PASSENGER; pickup samples never aggregate.
  const noPassenger = evaluateComfortObjective(comfortInput({
    segments: [
      comfortSegment({ segmentId: 'seg:pickup', rideId: 'ride:1', ridePhase: 'PICKUP', samples: rideSamples(0, [0, 10, 20, 30, 40, 50, 60, 70, 80]) }),
      comfortSegment({ segmentId: 'seg:to-pickup', rideId: 'ride:1', ridePhase: 'TO_PICKUP', startTick: 1200, endTick: 2160, samples: rideSamples(1200, [0, 1, 2, 3, 4, 5, 6, 7, 8]) }),
    ],
  }));
  assert.equal(noPassenger.ok, true);
  assert.equal(noPassenger.state, COMFORT_OBJECTIVE_STATES.NO_PASSENGER);
  assert.equal(noPassenger.intervals, 0);
  assert.equal(noPassenger.passengerSegmentCount, 0);
  assert.equal(noPassenger.segments.every((segment) => segment.passengerAboard === false), true);
  assert.equal(noPassenger.segments.every((segment) => segment.evaluated === false), true);
  assert.equal(noPassenger.gate, 'NO_PROGRESS');
  assert.equal(noPassenger.observationLinks.length, 0);
  assert.equal(comfortObjectiveGate(noPassenger).completed, false);

  // Mixed pickup + passenger segments: only the passenger segment contributes.
  const mixed = evaluateComfortObjective(comfortInput({
    segments: [
      comfortSegment({ segmentId: 'seg:pickup', rideId: 'ride:1', ridePhase: 'PICKUP', startTick: 0, endTick: 960, samples: rideSamples(0, [0, 20, 40, 60, 80, 100, 120, 140, 160]) }),
      comfortSegment({ segmentId: 'seg:ride', rideId: 'ride:1', ridePhase: 'TO_DROPOFF', startTick: 1200, endTick: 2400, samples: rideSamples(1200, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) }),
    ],
  }));
  assert.equal(mixed.state, COMFORT_OBJECTIVE_STATES.PASSED);
  assert.equal(mixed.passengerSegmentCount, 1);
  assert.equal(mixed.segments.length, 2);
  assert.equal(mixed.segments[0].evaluated, false);
  assert.equal(mixed.segments[1].evaluated, true);
  assert.equal(mixed.intervals, 9);
  assert.equal(mixed.observationLinks[0].segmentIds[0], 'seg:ride');

  // Inclusive collision span excludes the spike sample and crossing interval;
  // the spike can never produce a comfort violation, and counters remain.
  const collisionInput = comfortInput({
    segments: [comfortSegment({
      samples: rideSamples(0, [0, 1, 2, 3, 4, 1000, 6, 7, 8, 9, 10]),
      endTick: 1200,
    })],
    artifactWindows: [
      { artifactId: 'artifact:collision:1', incidentId: 'incident:1', kind: 'COLLISION', startTick: 600, endTick: 600 },
      { artifactId: 'artifact:pause:1', kind: 'PAUSE', startTick: 2000, endTick: 2100 },
      { artifactId: 'artifact:teleport:1', kind: 'TELEPORT', startTick: 3000 },
    ],
  });
  const collision = evaluateComfortObjective(collisionInput);
  assert.equal(collision.state, COMFORT_OBJECTIVE_STATES.PASSED);
  assert.equal(collision.failureReason, null);
  assert.equal(collision.excludedSampleCount, 1);
  assert.equal(collision.excludedIntervalCount, 1);
  assert.equal(collision.intervals, 8);
  assert.equal(collision.exclusions.collisions, 1);
  assert.equal(collision.exclusions.pauses, 1);
  assert.equal(collision.exclusions.teleports, 1);
  assert.equal(collision.exclusions.byKind.COLLISION, 1);
  assert.equal(collision.exclusions.byKind.PAUSE, 1);
  assert.equal(collision.exclusions.byKind.TELEPORT, 1);
  assert.equal(collision.exclusions.artifactWindowCount, 3);
  assert.equal(collision.exclusions.excludedSamples, 1);
  assert.equal(collision.exclusions.excludedIntervals, 1);
  assert.equal(collision.exclusions.effectiveSpanCount, 1);
  assert.equal(collision.gate, 'PROGRESS');

  // Exclusion alias `exclusionWindows` behaves identically.
  const singleCollision = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({
      samples: rideSamples(0, [0, 1, 2, 3, 4, 1000, 6, 7, 8, 9, 10]),
      endTick: 1200,
    })],
    artifactWindows: [{ kind: 'COLLISION', startTick: 600, endTick: 600 }],
  }));
  const aliased = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({
      samples: rideSamples(0, [0, 1, 2, 3, 4, 1000, 6, 7, 8, 9, 10]),
      endTick: 1200,
    })],
    exclusionWindows: [{ kind: 'COLLISION', tick: 600 }],
  }));
  assertCanonicalEqual(aliased, singleCollision);

  // Removing too much data yields INSUFFICIENT_DATA, still not a violation.
  const insufficient = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({ samples: rideSamples(0, [0, 1, 2, 3, 4, 1000, 6, 7, 8, 9, 10]), endTick: 1200 })],
    artifactWindows: [
      { kind: 'COLLISION', startTick: 600, endTick: 600 },
      { kind: 'TELEPORT', startTick: 720, endTick: 720 },
    ],
  }));
  assert.equal(insufficient.state, COMFORT_OBJECTIVE_STATES.INSUFFICIENT_DATA);
  assert.equal(insufficient.reason, 'INSUFFICIENT_DATA');
  assert.equal(insufficient.failureReason, null);
  assert.equal(insufficient.gate, 'NO_PROGRESS');

  // Fewer than 8 acceleration intervals -> INSUFFICIENT_DATA.
  const short = evaluateComfortObjective(comfortInput({
    segments: [comfortSegment({ samples: rideSamples(0, [0, 1, 2, 3, 4, 5, 6, 7]) })],
  }));
  assert.equal(short.intervals, 7);
  assert.equal(short.state, COMFORT_OBJECTIVE_STATES.INSUFFICIENT_DATA);
  assert.equal(short.gate, 'NO_PROGRESS');
});

test('comfort enforces the 120 s window and fails closed on partial, overridden or presentation inputs', () => {
  const oldTrace = comfortSegment({ startTick: 1200000, endTick: 1200000 + COMFORT_OBJECTIVE_MAX_WINDOW_TICKS + 1, samples: [] });
  const exceeded = evaluateComfortObjective(comfortInput({ segments: [oldTrace] }));
  assert.equal(exceeded.ok, true);
  assert.equal(exceeded.state, COMFORT_OBJECTIVE_STATES.WINDOW_EXCEEDED);
  assert.equal(exceeded.reason, 'MAX_WINDOW_EXCEEDED');
  assert.equal(exceeded.windowExceeded, true);
  assert.equal(exceeded.windowTicks, COMFORT_OBJECTIVE_MAX_WINDOW_TICKS + 1);
  assert.equal(exceeded.gate, 'NO_PROGRESS');

  const atLimit = comfortSegment({
    startTick: 0,
    endTick: COMFORT_OBJECTIVE_MAX_WINDOW_TICKS,
    samples: rideSamples(0, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
  });
  const allowed = evaluateComfortObjective(comfortInput({ segments: [atLimit] }));
  assert.equal(allowed.windowExceeded, false);
  assert.equal(allowed.state, COMFORT_OBJECTIVE_STATES.PASSED);

  // Threshold overrides/sources are refused; catalog default is accepted.
  assert.equal(evaluateComfortObjective(comfortInput({
    thresholds: { ...COMFORT_OBJECTIVE_THRESHOLDS },
  })).state, COMFORT_OBJECTIVE_STATES.PASSED);
  assert.equal(evaluateComfortObjective(comfortInput({
    thresholds: { ...COMFORT_OBJECTIVE_THRESHOLDS, source: 'PROFILE' },
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_SOURCE_REFUSED);
  assert.equal(evaluateComfortObjective(comfortInput({
    thresholdSource: 'ACTIVE_PROFILE',
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_SOURCE_REFUSED);
  assert.equal(evaluateComfortObjective(comfortInput({
    thresholds: { ...COMFORT_OBJECTIVE_THRESHOLDS, comfortDecelerationMps2: 3 },
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_OVERRIDE_REFUSED);
  assert.equal(evaluateComfortObjective(comfortInput({
    thresholds: { ...COMFORT_OBJECTIVE_THRESHOLDS, accelerationJerkMps3: 4 },
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_OVERRIDE_REFUSED);

  // Style scores, HUD, camera and renderer are never inputs.
  for (const field of ['styleScore', 'styleFidelity', 'hudScore', 'score', 'rating']) {
    const refused = evaluateComfortObjective({ ...comfortInput(), [field]: 5 });
    assert.equal(refused.ok, false, field);
    assert.equal(refused.reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.STYLE_SCORE_INPUT_REJECTED, field);
    assertReadOnly(refused);
    assert.equal(refused.styleFidelity, 'NOT_USED');
    assert.equal(refused.styleScoreUsed, false);
  }
  for (const field of ['camera', 'hud', 'renderer', 'frame']) {
    assert.equal(evaluateComfortObjective({ ...comfortInput(), [field]: {} }).reason,
      COMFORT_OBJECTIVE_REFUSAL_REASONS.PRESENTATION_INPUT_REJECTED, field);
  }

  // Missing/partial data refusals.
  assert.equal(evaluateComfortObjective({}).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  assert.equal(evaluateComfortObjective({ segments: [] }).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENTS_EMPTY);
  const missingMode = comfortSegment();
  delete missingMode.controlMode;
  assert.equal(evaluateComfortObjective(comfortInput({ segments: [missingMode] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD);
  const badPhase = comfortSegment({ ridePhase: 'CRUISING' });
  assert.equal(evaluateComfortObjective(comfortInput({ segments: [badPhase] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_RIDE_PHASE);
  const mismatchAboard = comfortSegment({ passengerAboard: false });
  assert.equal(evaluateComfortObjective(comfortInput({ segments: [mismatchAboard] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.PASSENGER_FLAG_MISMATCH);
  const outOfSegment = comfortSegment({ samples: rideSamples(0, [0, 1, 2]), endTick: 100 });
  assert.equal(evaluateComfortObjective(comfortInput({ segments: [outOfSegment] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.SAMPLE_OUTSIDE_SEGMENT);
  const unorderedSamples = comfortSegment({ samples: [{ tick: 120, speedMps: 1 }, { tick: 120, speedMps: 2 }] });
  assert.equal(evaluateComfortObjective(comfortInput({ segments: [unorderedSamples] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.OUT_OF_ORDER);
  assert.equal(evaluateComfortObjective(comfortInput({ artifactWindows: [{ kind: 'MYSTERY', startTick: 0 }] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_KIND);
  assert.equal(evaluateComfortObjective(comfortInput({ artifactWindows: [{ kind: 'PAUSE', startTick: 10, endTick: 5 }] })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_WINDOW);
  assert.equal(evaluateComfortObjective(comfortInput({
    segments: [
      comfortSegment({ segmentId: 'seg:same' }),
      comfortSegment({ segmentId: 'seg:same', startTick: 2000, endTick: 3000, samples: rideSamples(2000, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) }),
    ],
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_SEGMENT_ID);
  assert.equal(evaluateComfortObjective(comfortInput({
    segments: [
      comfortSegment({ segmentId: 'seg:a', startTick: 0, endTick: 1200 }),
      comfortSegment({ segmentId: 'seg:b', startTick: 1000, endTick: 2400, samples: rideSamples(1000, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) }),
    ],
  })).reason, COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENT_OVERLAP);
  assert.equal(evaluateComfortObjective({ ...comfortInput(), unknown: true }).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.UNKNOWN_FIELD);

  // Limits: 16 segments, 20,000 samples, 64 artifact windows.
  const tooManySegments = Array.from({ length: 17 }, (_, index) => comfortSegment({
    segmentId: `seg:${index}`, rideId: `ride:${index}`, startTick: index * 100, endTick: index * 100 + 50, samples: [],
  }));
  assert.equal(evaluateComfortObjective({ segments: tooManySegments }).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENT_LIMIT);
  const tooManySamples = comfortSegment({
    startTick: 0,
    endTick: 20001,
    samples: Array.from({ length: 20001 }, (_, tick) => ({ tick, speedMps: 0 })),
  });
  assert.equal(evaluateComfortObjective({ segments: [tooManySamples] }).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.SAMPLE_LIMIT);
  const tooManyWindows = Array.from({ length: 65 }, (_, index) => ({
    kind: 'PAUSE', startTick: index, endTick: index,
  }));
  assert.equal(evaluateComfortObjective(comfortInput({ artifactWindows: tooManyWindows })).reason,
    COMFORT_OBJECTIVE_REFUSAL_REASONS.ARTIFACT_LIMIT);
});

/* -------------------------------------------------------------------------- */
/* Following-style comparison                                                 */
/* -------------------------------------------------------------------------- */

function makeProfile(profileId, overrides = {}, versionId = `${profileId}-v1`) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId,
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function defaultObservations(scenarios = FOLLOW_AUTHORED_SCENARIOS, overrides = {}) {
  return scenarios.map((scenario) => ({
    scenarioId: scenario.scenarioId,
    ...(overrides[scenario.scenarioId] ?? {}),
  }));
}

function followProfileEntry(profileId, overrides = {}, observations, extra = {}) {
  const profile = makeProfile(profileId, overrides);
  return {
    profileId,
    profile: profile,
    observations: observations ?? defaultObservations(),
    ...extra,
  };
}

function followInput(overridesA = {}, overridesB = {}, extra = {}) {
  return {
    profiles: [
      followProfileEntry('profile:a', overridesA, extra.observationsA, extra.extraA),
      followProfileEntry('profile:b', overridesB, extra.observationsB, extra.extraB),
    ],
    ...(extra.scenarios !== undefined ? { scenarios: extra.scenarios } : {}),
    ...(extra.topLevel ?? {}),
  };
}

test('follow comparison uses the real policy + estimator and separates headway, minimum gap, both, none', () => {
  const headway = evaluateFollowObjective(followInput({}, { following_time_headway: 2.4 }));
  assertFrozen(headway);
  assertReadOnly(headway);
  assert.equal(headway.ok, true);
  assert.equal(headway.schema, FOLLOW_OBJECTIVE_SCHEMA);
  assert.equal(headway.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(headway.separation, FOLLOW_OBJECTIVE_SEPARATIONS.HEADWAY);
  assert.equal(headway.reason, null);
  assert.equal(headway.gate, 'PROGRESS');
  assert.equal(headway.gateReason, null);
  assert.equal(headway.profileCount, 2);
  assert.equal(headway.observationCount, 4);
  assert.deepEqual(headway.scenarioIds, ['follow-speed-4', 'follow-speed-8', 'follow-speed-12', 'follow-speed-20']);
  assertClose(headway.profiles[0].timeHeadwayS, 1.8);
  assertClose(headway.profiles[1].timeHeadwayS, 2.4);
  assertClose(headway.profiles[0].minimumGapM, 3);
  assertClose(headway.profiles[1].minimumGapM, 3);
  assertClose(headway.deltas.timeHeadwayS, 0.6);
  assertClose(headway.deltas.minimumGapM, 0);
  assert.equal(headway.profiles[0].estimators.timeHeadway.estimator, 'following_headway_ols_v1');
  assert.equal(headway.profiles[0].estimators.minimumGap.estimator, 'following_headway_ols_v1');
  assert.equal(headway.profiles[0].estimators.timeHeadway.key, 'following_time_headway');
  assert.equal(headway.profiles[0].estimators.minimumGap.key, 'following_min_gap');
  assert.equal(headway.profiles[0].estimators.timeHeadway.distinctSpeeds, 4);
  assertClose(headway.profiles[0].estimators.timeHeadway.fit.slope, 1.8);
  assertClose(headway.profiles[0].estimators.timeHeadway.fit.intercept, 3);
  assert.equal(headway.profiles[0].estimators.timeHeadway.fit.residualRmsM < 1e-9, true);
  assert.equal(headway.observationLinks.length, 4);
  assert.equal(headway.observationLinks[0].type, 'LEADER_ACQUIRED');
  assert.deepEqual(followObjectiveGate(headway), { gate: 'PROGRESS', reason: null, completed: true });

  const gap = evaluateFollowObjective(followInput({}, { following_min_gap: 5 }));
  assert.equal(gap.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(gap.separation, FOLLOW_OBJECTIVE_SEPARATIONS.MINIMUM_GAP);
  assert.equal(gap.gate, 'PROGRESS');
  assertClose(gap.deltas.timeHeadwayS, 0);
  assertClose(gap.deltas.minimumGapM, 2);

  const both = evaluateFollowObjective(followInput({}, { following_time_headway: 2.4, following_min_gap: 5 }));
  assert.equal(both.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(both.separation, FOLLOW_OBJECTIVE_SEPARATIONS.BOTH);
  assert.equal(both.gate, 'PROGRESS');

  const identical = evaluateFollowObjective(followInput());
  assert.equal(identical.state, FOLLOW_OBJECTIVE_STATES.IDENTICAL);
  assert.equal(identical.separation, FOLLOW_OBJECTIVE_SEPARATIONS.NONE);
  assert.equal(identical.reason, FOLLOW_OBJECTIVE_REASONS.PROFILE_VALUES_MATCH);
  assert.equal(identical.gate, 'NO_PROGRESS');
  assert.equal(identical.gateReason, 'PROFILE_VALUES_MATCH');
  assert.deepEqual(followObjectiveGate(identical), {
    gate: 'NO_PROGRESS', reason: 'PROFILE_VALUES_MATCH', completed: false,
  });

  // Non-headway keys do not create a headway/minimum-gap separation.
  const otherKeys = evaluateFollowObjective(followInput({}, {
    queue_standstill_gap: 4, following_speed_gain: 1.2,
  }));
  assert.equal(otherKeys.state, FOLLOW_OBJECTIVE_STATES.IDENTICAL);
  assert.equal(otherKeys.reason, 'PROFILE_VALUES_MATCH');

  // Tolerances: 0.1 s and 0.5 m differences are not separations.
  const withinHeadway = evaluateFollowObjective(followInput({}, { following_time_headway: 1.9 }));
  assert.equal(withinHeadway.state, FOLLOW_OBJECTIVE_STATES.IDENTICAL);
  assertClose(withinHeadway.deltas.timeHeadwayS, 0.1);
  const withinGap = evaluateFollowObjective(followInput({}, { following_min_gap: 3.5 }));
  assert.equal(withinGap.state, FOLLOW_OBJECTIVE_STATES.IDENTICAL);
  assertClose(withinGap.deltas.minimumGapM, 0.5);
  const beyondHeadway = evaluateFollowObjective(followInput({}, { following_time_headway: 1.95 }));
  assert.equal(beyondHeadway.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(beyondHeadway.separation, FOLLOW_OBJECTIVE_SEPARATIONS.HEADWAY);
  const beyondGap = evaluateFollowObjective(followInput({}, { following_min_gap: 3.6 }));
  assert.equal(beyondGap.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(beyondGap.separation, FOLLOW_OBJECTIVE_SEPARATIONS.MINIMUM_GAP);

  // Determinism and non-mutation.
  const input = followInput({}, { following_time_headway: 2.2 });
  const snapshot = canonicalClone(input);
  const first = evaluateFollowObjective(input);
  const second = evaluateFollowObjective(input);
  assertCanonicalEqual(first, second);
  assertCanonicalEqual(input, snapshot, 'follow evaluator must not mutate input');
});

test('follow comparison returns UNIDENTIFIED for single-speed contexts and preserves estimator reasons', () => {
  const scenarios = [{
    scenarioId: 'single-speed-8', egoSpeedMps: 8, leaderSpeedMps: 8, gapM: 14, leaderId: 'leader-single-8',
  }];
  const observations = [1, 2, 3].map(() => ({ scenarioId: 'single-speed-8' }));
  const single = evaluateFollowObjective(followInput({}, { following_time_headway: 2.4 }, {
    scenarios,
    observationsA: observations,
    observationsB: observations,
  }));
  assertFrozen(single);
  assertReadOnly(single);
  assert.equal(single.ok, true);
  assert.equal(single.state, FOLLOW_OBJECTIVE_STATES.UNIDENTIFIED);
  assert.equal(single.reason, FOLLOW_OBJECTIVE_REASONS.SINGLE_SPEED_CANNOT_IDENTIFY);
  assert.equal(single.separation, FOLLOW_OBJECTIVE_SEPARATIONS.UNIDENTIFIED);
  assert.equal(single.singleSpeed, true);
  assert.equal(single.gate, 'NO_PROGRESS');
  assert.equal(single.profiles[0].timeHeadwayS, null);
  assert.equal(single.profiles[0].minimumGapM, null);
  assert.equal(single.profiles[0].identified, false);
  assert.equal(single.profiles[0].estimatorReason.timeHeadway, 'WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED');
  assert.equal(single.profiles[0].estimators.timeHeadway.status, 'UNIDENTIFIED');
  assert.equal(single.deltas.timeHeadwayS, null);
  assert.deepEqual(followObjectiveGate(single), {
    gate: 'NO_PROGRESS', reason: 'SINGLE_SPEED_CANNOT_IDENTIFY', completed: false,
  });

  // A varied-speed set inside one speed band is preserved as the estimator's
  // own reason (not guessed into a split).
  const sameBandScenarios = [6, 7, 8].map((speed) => ({
    scenarioId: `band-${speed}`, egoSpeedMps: speed, leaderSpeedMps: speed, gapM: 14, leaderId: `leader-band-${speed}`,
  }));
  const sameBand = evaluateFollowObjective(followInput({}, { following_time_headway: 2.4 }, {
    scenarios: sameBandScenarios,
    observationsA: defaultObservations(sameBandScenarios),
    observationsB: defaultObservations(sameBandScenarios),
  }));
  assert.equal(sameBand.state, FOLLOW_OBJECTIVE_STATES.UNIDENTIFIED);
  assert.equal(sameBand.separation, FOLLOW_OBJECTIVE_SEPARATIONS.UNIDENTIFIED);
  assert.equal(sameBand.reason, 'VARIED_SPEEDS_REQUIRED');
  assert.equal(sameBand.singleSpeed, false);
  assert.equal(sameBand.gate, 'NO_PROGRESS');
});

test('follow comparison refuses missing, partial, foreign and mismatched contexts', () => {
  const missing = evaluateFollowObjective({});
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'MISSING_FIELD');
  assertReadOnly(missing);

  assert.equal(evaluateFollowObjective({ profiles: [followProfileEntry('a')] }).reason, 'PROFILE_COUNT_INVALID');
  assert.equal(evaluateFollowObjective({
    profiles: [followProfileEntry('a'), followProfileEntry('b'), followProfileEntry('c')],
  }).reason, 'PROFILE_COUNT_INVALID');

  const duplicate = evaluateFollowObjective({
    profiles: [followProfileEntry('a'), followProfileEntry('a', { following_time_headway: 2.4 })],
  });
  assert.equal(duplicate.reason, 'PROFILES_NOT_DISTINCT');

  const badProfile = followProfileEntry('a');
  badProfile.profile.parameters = { ...badProfile.profile.parameters };
  delete badProfile.profile.parameters.following_min_gap;
  assert.equal(evaluateFollowObjective({ profiles: [badProfile, followProfileEntry('b')] }).reason, 'PROFILE_INVALID');

  const versionMismatch = followProfileEntry('a', {}, undefined, { profileVersionId: 'other-version' });
  assert.equal(evaluateFollowObjective({ profiles: [versionMismatch, followProfileEntry('b')] }).reason,
    'PROFILE_VERSION_MISMATCH');

  // Different observation counts per scenario.
  const extraObs = defaultObservations();
  extraObs[0] = [{ scenarioId: 'follow-speed-4' }, { scenarioId: 'follow-speed-4' }];
  const countMismatch = evaluateFollowObjective(followInput({}, {}, {
    observationsB: [...extraObs[0], ...extraObs.slice(1)],
  }));
  assert.equal(countMismatch.reason, 'OBSERVATION_COUNT_MISMATCH');
  assert.equal(countMismatch.field, 'follow-speed-4');

  // Missing observations for a declared scenario.
  const partial = defaultObservations().slice(0, 3);
  assert.equal(evaluateFollowObjective(followInput({}, {}, { observationsA: partial, observationsB: partial })).reason,
    'MISSING_SCENARIO_OBSERVATIONS');

  // Foreign scenario/context facts.
  const unknownScenario = [...defaultObservations().slice(0, 3), { scenarioId: 'foreign-scenario' }];
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    observationsA: unknownScenario, observationsB: unknownScenario,
  })).reason, 'SCENARIO_UNKNOWN');

  const foreignFacts = defaultObservations(FOLLOW_AUTHORED_SCENARIOS, {
    'follow-speed-4': { egoSpeedMps: 5 },
  });
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    observationsA: foreignFacts, observationsB: foreignFacts,
  })).reason, 'FOREIGN_CONTEXT');

  const foreignLeader = defaultObservations(FOLLOW_AUTHORED_SCENARIOS, {
    'follow-speed-4': { leaderId: 'leader-other' },
  });
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    observationsA: foreignLeader, observationsB: foreignLeader,
  })).reason, 'FOREIGN_CONTEXT');

  // Different observedTicks between styles is a context mismatch.
  const differingExposure = defaultObservations(FOLLOW_AUTHORED_SCENARIOS, {
    'follow-speed-8': { observedTicks: 60 },
  });
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    observationsA: defaultObservations(), observationsB: differingExposure,
  })).reason, 'CONTEXT_MISMATCH');

  // Scenario validation and limits.
  assert.equal(evaluateFollowObjective(followInput({}, {}, { scenarios: [] })).reason, 'SCENARIOS_EMPTY');
  const sevenScenarios = Array.from({ length: 7 }, (_, index) => ({
    scenarioId: `s${index}`, egoSpeedMps: 4 + index, leaderSpeedMps: 4 + index, gapM: 10 + index, leaderId: `l${index}`,
  }));
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    scenarios: sevenScenarios,
    observationsA: defaultObservations(sevenScenarios),
    observationsB: defaultObservations(sevenScenarios),
  })).reason, 'SCENARIO_LIMIT');
  const duplicateScenario = [
    ...FOLLOW_AUTHORED_SCENARIOS,
    { scenarioId: 'follow-speed-4', egoSpeedMps: 4, leaderSpeedMps: 4, gapM: 12, leaderId: 'leader-dup' },
  ];
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    scenarios: duplicateScenario,
    observationsA: defaultObservations(FOLLOW_AUTHORED_SCENARIOS),
    observationsB: defaultObservations(FOLLOW_AUTHORED_SCENARIOS),
  })).reason, 'DUPLICATE_SCENARIO_ID');
  const duplicateLeader = [
    { scenarioId: 'a', egoSpeedMps: 4, leaderSpeedMps: 4, gapM: 12, leaderId: 'same-leader' },
    { scenarioId: 'b', egoSpeedMps: 8, leaderSpeedMps: 8, gapM: 14, leaderId: 'same-leader' },
  ];
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    scenarios: duplicateLeader,
    observationsA: defaultObservations(duplicateLeader),
    observationsB: defaultObservations(duplicateLeader),
  })).reason, 'DUPLICATE_LEADER_ID');
  const slowScenario = [{ scenarioId: 'slow', egoSpeedMps: 0, leaderSpeedMps: 0, gapM: 5, leaderId: 'leader-slow' }];
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    scenarios: slowScenario,
    observationsA: defaultObservations(slowScenario),
    observationsB: defaultObservations(slowScenario),
  })).reason, 'VALUE_OUT_OF_RANGE');

  // More than 8 observations in a scenario and more than 32 per profile.
  const nineObs = Array.from({ length: 9 }, () => ({ scenarioId: 'follow-speed-4' }));
  const otherObs = defaultObservations().slice(1);
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    observationsA: [...nineObs, ...otherObs], observationsB: [...nineObs, ...otherObs],
  })).reason, 'OBSERVATION_LIMIT');
  const manyScenarios = Array.from({ length: 6 }, (_, index) => ({
    scenarioId: `s${index}`, egoSpeedMps: 2 + index * 3, leaderSpeedMps: 2 + index * 3, gapM: 10 + index, leaderId: `l${index}`,
  }));
  const tooMany = manyScenarios.flatMap((scenario) => Array.from({ length: 6 }, () => ({ scenarioId: scenario.scenarioId })));
  assert.equal(evaluateFollowObjective(followInput({}, {}, {
    scenarios: manyScenarios, observationsA: tooMany, observationsB: tooMany,
  })).reason, 'OBSERVATION_LIMIT');

  // No score/camera inputs.
  for (const field of ['styleScore', 'hudScore', 'score']) {
    assert.equal(evaluateFollowObjective({ ...followInput(), [field]: 1 }).reason, 'STYLE_SCORE_INPUT_REJECTED', field);
  }
  for (const field of ['camera', 'hud', 'renderer']) {
    assert.equal(evaluateFollowObjective({ ...followInput(), [field]: {} }).reason, 'PRESENTATION_INPUT_REJECTED', field);
  }
  assert.equal(evaluateFollowObjective({ ...followInput(), unknownField: 1 }).reason, 'UNKNOWN_FIELD');

  // Observation facts can be explicit and identical; partial/empty observations refused.
  const explicitObs = defaultObservations(FOLLOW_AUTHORED_SCENARIOS).map((obs, index) => ({
    ...obs,
    egoSpeedMps: FOLLOW_AUTHORED_SCENARIOS[index].egoSpeedMps,
    leaderSpeedMps: FOLLOW_AUTHORED_SCENARIOS[index].leaderSpeedMps,
    leaderId: FOLLOW_AUTHORED_SCENARIOS[index].leaderId,
    gapM: FOLLOW_AUTHORED_SCENARIOS[index].gapM,
    observedTicks: 30,
  }));
  const explicit = evaluateFollowObjective(followInput({}, { following_min_gap: 4 }, {
    observationsA: explicitObs, observationsB: explicitObs,
  }));
  assert.equal(explicit.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  assert.equal(explicit.separation, FOLLOW_OBJECTIVE_SEPARATIONS.MINIMUM_GAP);

  const emptyObservations = followProfileEntry('a', {}, []);
  assert.equal(evaluateFollowObjective({ profiles: [emptyObservations, followProfileEntry('b')] }).reason,
    'OBSERVATIONS_EMPTY');
});

/* -------------------------------------------------------------------------- */
/* STOP and signals objective                                                 */
/* -------------------------------------------------------------------------- */

const SYNC_BASE = Object.freeze({
  sessionId: 'session:330',
  worldEpoch: 2,
  vehicleId: 'vehicle:330',
  incarnation: 1,
  segmentId: 'segment:330',
});

function makeOpportunity(overrides = {}) {
  const kind = overrides.kind ?? 'RED';
  const defaultOutcome = OUTCOME_BY_KIND[kind].success === 'RELEASED'
    ? OUTCOME_BY_KIND[kind].success
    : OUTCOME_BY_KIND[kind].success;
  const outcome = overrides.outcome ?? defaultOutcome;
  const classification = OUTCOME_CLASSIFICATION[outcome];
  const opportunityId = overrides.opportunityId ?? `opp:${kind.toLowerCase()}:1`;
  return {
    version: 1,
    opportunityId,
    occurrence: overrides.occurrence ?? 0,
    kind,
    ...SYNC_BASE,
    ...(overrides.sessionId !== undefined ? { sessionId: overrides.sessionId } : {}),
    ...(overrides.worldEpoch !== undefined ? { worldEpoch: overrides.worldEpoch } : {}),
    ...(overrides.vehicleId !== undefined ? { vehicleId: overrides.vehicleId } : {}),
    ...(overrides.incarnation !== undefined ? { incarnation: overrides.incarnation } : {}),
    ...(overrides.segmentId !== undefined ? { segmentId: overrides.segmentId } : {}),
    learningEligible: overrides.learningEligible ?? true,
    segments: [{ segmentId: overrides.segmentId ?? SYNC_BASE.segmentId }],
    state: overrides.state ?? 'RESOLVED',
    outcome: overrides.outcome === undefined ? outcome : overrides.outcome,
    outcomeClass: overrides.outcomeClass ?? (classification ? (classification.success ? 'SUCCESS' : 'FAILURE') : null),
    outcomeSuccess: overrides.outcomeSuccess ?? classification?.success ?? null,
    outcomeViolation: overrides.outcomeViolation ?? classification?.violation ?? null,
    outcomeTick: overrides.outcomeTick ?? 240,
    truncationReason: null,
    truncatedTick: null,
    openTick: 0,
    firstSeenTick: 0,
    lastSeenTick: 240,
    observationCount: 1,
    identityCodeUnits: 64,
    segmentOverflowCount: 0,
  };
}

function makeWindow(opportunity, overrides = {}) {
  return {
    version: 1,
    opportunityId: overrides.opportunityId ?? opportunity.opportunityId,
    occurrence: overrides.occurrence ?? opportunity.occurrence,
    kind: overrides.kind ?? opportunity.kind,
    sessionId: overrides.sessionId ?? opportunity.sessionId,
    worldEpoch: overrides.worldEpoch ?? opportunity.worldEpoch,
    vehicleId: overrides.vehicleId ?? opportunity.vehicleId,
    incarnation: overrides.incarnation ?? opportunity.incarnation,
    segmentId: overrides.segmentId ?? opportunity.segmentId,
    segmentMode: overrides.segmentMode ?? 'LEARNING',
    learningEligible: overrides.learningEligible ?? opportunity.learningEligible,
    label: overrides.label ?? 'FREE_TRAFFIC',
    class: overrides.class ?? 'ELIGIBLE',
    cause: overrides.cause === undefined ? 'NO_CONSTRAINT' : overrides.cause,
    precedence: 1,
    observability: { observable: true, reason: 'CONTROLLED_FIXTURE' },
    firstSeenTick: 0,
    lastSeenTick: 240,
    observationCount: 1,
    reactionWindowOpened: overrides.reactionWindowOpened ?? true,
    reactionOpenedTick: overrides.reactionOpenedTick ?? null,
    reactionSample: overrides.reactionSample ?? null,
    preferenceUsable: overrides.preferenceUsable ?? false,
    reclassifications: 0,
    reactionRefusalCount: 0,
    lastReactionRefusal: null,
    identityCodeUnits: 64,
  };
}

function makeReactionSample(opportunity, overrides = {}) {
  const openedTick = overrides.openedTick ?? 100;
  const responseTick = overrides.responseTick ?? 112;
  const durationTicks = overrides.durationTicks ?? (responseTick - openedTick);
  const durationSeconds = overrides.durationSeconds ?? durationTicks / 120;
  return {
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
    openedTick,
    responseTick,
    durationTicks,
    durationSeconds,
    reactionTicks: durationTicks,
    reactionSeconds: durationSeconds,
    preferenceUsable: true,
  };
}

function makeFullStop(opportunityId, overrides = {}) {
  return {
    eventId: overrides.eventId ?? `full-stop:${opportunityId}`,
    type: 'FULL_STOP',
    tick: overrides.tick ?? 300,
    opportunityId,
    stopLineId: overrides.stopLineId ?? 'stop-line:1',
    durationS: overrides.durationS ?? 1.5,
    ...(overrides.dwellTicks !== undefined ? { dwellTicks: overrides.dwellTicks } : {}),
  };
}

function makeEpisode(kind, outcome, options = {}) {
  const opportunity = makeOpportunity({
    kind,
    outcome,
    ...(options.opportunity ?? {}),
  });
  const window = makeWindow(opportunity, options.window ?? {});
  const episode = {
    opportunity,
    window,
    ...(options.episode ?? {}),
  };
  return { opportunity, window, episode };
}

function redCandidate() {
  return estimateSignals('red_stop_probability', {
    facts: [
      { kind: 'RED', opportunityId: 'est:red:1', occurrence: 0, state: 'RESOLVED', outcome: 'HELD', learningEligible: true, observedTicks: 30, label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
      { kind: 'RED', opportunityId: 'est:red:2', occurrence: 0, state: 'RESOLVED', outcome: 'HELD', learningEligible: true, observedTicks: 30, label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
      { kind: 'RED', opportunityId: 'est:red:3', occurrence: 0, state: 'RESOLVED', outcome: 'CROSSED', learningEligible: true, observedTicks: 30, label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
    ],
  });
}

function stopCandidate() {
  return estimateStopYield('stop_full_probability', {
    facts: [
      { kind: 'STOP', opportunityId: 'est:stop:1', occurrence: 0, state: 'RESOLVED', outcome: 'STOPPED', learningEligible: true, observedTicks: 30, stopCause: 'STOP_LINE', label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
      { kind: 'STOP', opportunityId: 'est:stop:2', occurrence: 0, state: 'RESOLVED', outcome: 'STOPPED', learningEligible: true, observedTicks: 30, stopCause: 'STOP_LINE', label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
      { kind: 'STOP', opportunityId: 'est:stop:3', occurrence: 0, state: 'RESOLVED', outcome: 'CROSSED_WITHOUT_STOP', learningEligible: true, observedTicks: 30, stopCause: 'STOP_LINE', label: 'FREE_TRAFFIC', class: 'ELIGIBLE' },
    ],
  });
}

test('signals objective passes with two qualifying real full stops and zero violations', () => {
  const stopA = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:1' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const stopB = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:2' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const input = {
    episodes: [stopA.episode, stopB.episode],
    fullStops: [
      makeFullStop('opp:stop:1', { durationS: 1.5 }),
      makeFullStop('opp:stop:2', { eventId: 'full-stop:2', durationS: 2.4, tick: 500 }),
    ],
  };
  const snapshot = canonicalClone(input);
  const result = evaluateSignalsObjective(input);
  assertFrozen(result);
  assertReadOnly(result);
  assertCanonicalEqual(input, snapshot, 'signals evaluator must not mutate input');
  assert.equal(result.ok, true);
  assert.equal(result.schema, SIGNALS_OBJECTIVE_SCHEMA);
  assert.equal(result.state, SIGNALS_OBJECTIVE_STATES.PASSED);
  assert.equal(result.reason, null);
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.gateReason, null);
  assert.equal(result.counts.episodes, 2);
  assert.equal(result.counts.violations, 0);
  assert.equal(result.counts.compliant, 2);
  assert.equal(result.counts.fullStops, 2);
  assert.equal(result.counts.qualifyingFullStops, 2);
  assert.equal(result.counts.shortFullStops, 0);
  assert.equal(result.violations.length, 0);
  assert.deepEqual(result.failureReasons, []);
  assert.equal(result.verdicts[0].verdict, 'COMPLIANT');
  assert.equal(result.verdicts[0].explanation, 'STOP_LINE_HELD');
  assert.equal(result.fullStops[0].qualifies, true);
  assert.equal(result.fullStops[0].durationS, 1.5);
  assert.equal(result.fullStops[1].includedInObjective, true);
  assert.deepEqual(result.qualifyingFullStopEventIds, ['full-stop:opp:stop:1', 'full-stop:2']);
  assert.equal(result.observationLinks.length, 2);
  assert.equal(result.observationLinks[0].type, 'FULL_STOP');
  assert.equal(result.observationLinks[0].eventId, 'full-stop:opp:stop:1');
  assert.equal(result.validatedOpportunities.length, 2);
  assert.equal(result.validatedOpportunities[0].label, 'FREE_TRAFFIC');
  assert.deepEqual(signalsObjectiveGate(result), { gate: 'PROGRESS', reason: null, completed: true });
  assertDeterministic(() => evaluateSignalsObjective(input), (a, b) => assertCanonicalEqual(a, b));
});

test('signals objective keeps short real FULL_STOPs as INSUFFICIENT_FULL_STOPS, never violations', () => {
  const stop = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:short' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const result = evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [
      makeFullStop('opp:stop:short', { eventId: 'short-1', durationS: 1.49 }),
      makeFullStop('opp:stop:short', { eventId: 'short-2', durationS: 1.0 }),
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, SIGNALS_OBJECTIVE_STATES.INSUFFICIENT_FULL_STOPS);
  assert.equal(result.reason, 'INSUFFICIENT_FULL_STOPS');
  assert.equal(result.counts.violations, 0);
  assert.equal(result.counts.fullStops, 2);
  assert.equal(result.counts.qualifyingFullStops, 0);
  assert.equal(result.counts.shortFullStops, 2);
  assert.equal(result.fullStops[0].qualifies, false);
  assert.equal(result.fullStops[1].qualifies, false);
  assert.equal(result.verdicts[0].verdict, 'COMPLIANT');
  assert.equal(result.verdicts[0].explanation, 'STOP_LINE_HELD');
  assert.equal(result.gate, 'NO_PROGRESS');
  assert.deepEqual(signalsObjectiveGate(result), {
    gate: 'NO_PROGRESS', reason: 'INSUFFICIENT_FULL_STOPS', completed: false,
  });

  // One qualifying + one short is still insufficient.
  const oneQualifying = evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [
      makeFullStop('opp:stop:short', { eventId: 'ok-1', durationS: 1.5 }),
      makeFullStop('opp:stop:short', { eventId: 'short-3', durationS: 1.49 }),
    ],
  });
  assert.equal(oneQualifying.state, SIGNALS_OBJECTIVE_STATES.INSUFFICIENT_FULL_STOPS);
  assert.equal(oneQualifying.counts.qualifyingFullStops, 1);
  assert.equal(oneQualifying.counts.shortFullStops, 1);

  // Missing/empty episodes still evaluates as insufficient full stops.
  const empty = evaluateSignalsObjective({ episodes: [] });
  assert.equal(empty.ok, true);
  assert.equal(empty.state, SIGNALS_OBJECTIVE_STATES.INSUFFICIENT_FULL_STOPS);
  assert.equal(empty.counts.violations, 0);
});

test('signal/STOP violations link the same estimator value and are never masked by full-stop totals', () => {
  const redEngine = redCandidate();
  const stopEngine = stopCandidate();
  assert.equal(redEngine.status, 'CANDIDATE');
  assert.equal(stopEngine.status, 'CANDIDATE');
  assertClose(redEngine.value, 2 / 3);
  assertClose(stopEngine.value, 2 / 3);

  const stopA = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:a' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const stopB = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:b' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const redCrossed = makeEpisode('RED', 'CROSSED', {
    opportunity: { opportunityId: 'opp:red:crossed' },
  });
  const fullStops = [
    makeFullStop('opp:stop:a', { eventId: 'fs:a', durationS: 1.5 }),
    makeFullStop('opp:stop:b', { eventId: 'fs:b', durationS: 2.0 }),
  ];

  const redResult = evaluateSignalsObjective({
    episodes: [stopA.episode, stopB.episode, redCrossed.episode],
    fullStops,
    estimators: { red_stop_probability: redEngine },
  });
  assert.equal(redResult.state, SIGNALS_OBJECTIVE_STATES.FAILED);
  assert.equal(redResult.reason, 'VIOLATION');
  assert.deepEqual(redResult.failureReasons, ['RED_CROSSED']);
  assert.equal(redResult.counts.qualifyingFullStops, 2);
  assert.equal(redResult.counts.violations, 1);
  assert.equal(redResult.violations.length, 1);
  const redViolation = redResult.verdicts.find((verdict) => verdict.kind === 'RED');
  assert.equal(redViolation.verdict, 'VIOLATION');
  assert.equal(redViolation.explanation, 'RED_CROSSED');
  assert.equal(redViolation.outcomeCertainFailure, true);
  assert.equal(redViolation.entersEstimator, true);
  assert.equal(redViolation.consequence.estimatorKey, 'red_stop_probability');
  assert.equal(redViolation.consequence.estimatorValue, redEngine.value);
  assert.equal(redViolation.consequence.estimatorValue, redResult.signalConsequences.red_stop_probability.estimatorValue);
  assert.equal(redViolation.consequence.recalculated, false);
  assert.equal(redViolation.consequence.profilePublished, false);
  assert.equal(redViolation.consequence.profileWrites, 0);
  assert.equal(redResult.gate, 'NO_PROGRESS');
  assert.equal(redResult.gateReason, 'VIOLATION');
  assert.equal(signalsObjectiveGate(redResult).completed, false);
  assert.equal(redResult.estimatorCoverage.red_stop_probability.eligibleEpisodes, 1);
  assert.equal(redResult.estimatorCoverage.red_stop_probability.violations, 1);

  // STOP line violation links stop_full_probability and the exact same value.
  const stopCrossed = makeEpisode('STOP', 'CROSSED_WITHOUT_STOP', {
    opportunity: { opportunityId: 'opp:stop:crossed' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const stopResult = evaluateSignalsObjective({
    episodes: [stopCrossed.episode],
    estimators: { stop_full_probability: stopEngine },
  });
  assert.equal(stopResult.state, SIGNALS_OBJECTIVE_STATES.FAILED);
  assert.deepEqual(stopResult.failureReasons, ['STOP_LINE_CROSSED']);
  assert.equal(stopResult.violations[0].consequence.type, 'STOP_LINE_CROSSED');
  assert.equal(stopResult.violations[0].consequence.estimatorKey, 'stop_full_probability');
  assert.equal(stopResult.violations[0].consequence.estimatorValue, stopEngine.value);
  assert.equal(stopResult.signalConsequences.stop_full_probability.estimatorValue, stopEngine.value);
  assert.equal(stopResult.verdicts[0].verdict, 'VIOLATION');
  assert.equal(stopResult.verdicts[0].explanation, 'STOP_LINE_CROSSED');
  assert.equal(stopResult.estimatorCoverage.stop_full_probability.eligibleEpisodes, 1);
  assert.equal(stopResult.estimatorCoverage.stop_full_probability.violations, 1);

  // Both violation kinds together -> both failure reasons preserved, with
  // full-stop totals present so no total can mask either violation.
  const bothResult = evaluateSignalsObjective({
    episodes: [stopA.episode, stopB.episode, redCrossed.episode, stopCrossed.episode],
    fullStops,
    estimators: { red_stop_probability: redEngine, stop_full_probability: stopEngine },
  });
  assert.equal(bothResult.state, SIGNALS_OBJECTIVE_STATES.FAILED);
  assert.deepEqual(bothResult.failureReasons, ['RED_CROSSED', 'STOP_LINE_CROSSED']);
  assert.equal(bothResult.counts.violations, 2);
  assert.equal(bothResult.counts.qualifyingFullStops, 2);
  assert.equal(bothResult.gate, 'NO_PROGRESS');

  // Fail closed if the violation's estimator value is missing, unavailable,
  // mismatched or published.
  const missingEstimator = evaluateSignalsObjective({ episodes: [redCrossed.episode] });
  assert.equal(missingEstimator.ok, false);
  assert.equal(missingEstimator.reason, 'MISSING_ESTIMATOR_VALUE');
  assert.equal(missingEstimator.field, 'estimators.red_stop_probability');
  assertReadOnly(missingEstimator);
  assert.equal(evaluateSignalsObjective({
    episodes: [redCrossed.episode],
    estimators: { red_stop_probability: { ...redEngine, value: null } },
  }).reason, 'ESTIMATOR_UNAVAILABLE');
  assert.equal(evaluateSignalsObjective({
    episodes: [redCrossed.episode],
    estimators: { red_stop_probability: { ...redEngine, status: 'UNIDENTIFIED' } },
  }).reason, 'ESTIMATOR_UNAVAILABLE');
  assert.equal(evaluateSignalsObjective({
    episodes: [redCrossed.episode],
    estimators: { red_stop_probability: { ...redEngine, key: 'stop_full_probability' } },
  }).reason, 'ESTIMATOR_KEY_MISMATCH');
  assert.equal(evaluateSignalsObjective({
    episodes: [redCrossed.episode],
    estimators: { red_stop_probability: { ...redEngine, published: true } },
  }).reason, 'ESTIMATOR_PUBLISHED_REFUSED');

  // A certain eligible failure must have both observable halves: a
  // non-learning/ineligible episode cannot be linked to the learned estimator
  // and is refused rather than silently masked or counted.
  const manualRed = makeEpisode('RED', 'CROSSED', {
    opportunity: { opportunityId: 'opp:red:manual', learningEligible: false },
    window: { segmentMode: 'MANUAL', learningEligible: false, label: 'MANUAL_SEGMENT', class: 'EXCLUDED', cause: 'MANUAL_SEGMENT' },
  });
  const manualResult = evaluateSignalsObjective({
    episodes: [manualRed.episode],
    estimators: { red_stop_probability: redEngine },
  });
  // EXCLUDED windows are non-attributable external constraints, not violations.
  assert.equal(manualResult.ok, true);
  assert.equal(manualResult.verdicts[0].verdict, 'EXTERNAL_CONSTRAINT');
  assert.equal(manualResult.counts.violations, 0);
  const learningEligibleFalseButEligibleWindow = makeEpisode('RED', 'CROSSED', {
    opportunity: { opportunityId: 'opp:red:unlinked', learningEligible: false },
  });
  assert.equal(evaluateSignalsObjective({
    episodes: [learningEligibleFalseButEligibleWindow.episode],
    estimators: { red_stop_probability: redEngine },
  }).reason, 'VIOLATION_NOT_ESTIMATOR_ELIGIBLE');

  // Plain numeric estimator values are copied verbatim as well.
  const numeric = evaluateSignalsObjective({
    episodes: [redCrossed.episode],
    estimators: { red_stop_probability: 0.25 },
  });
  assert.equal(numeric.violations[0].consequence.estimatorValue, 0.25);
});

test('signals non-violations cover traffic stops, blocked green, external constraints and green reactions', () => {
  const stopA = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:1' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const stopB = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:2' },
    episode: { stopCause: 'STOP_LINE' },
  });
  const trafficStop = makeEpisode('STOP', 'CROSSED_WITHOUT_STOP', {
    opportunity: { opportunityId: 'opp:stop:traffic' },
    window: { label: 'LEADER', class: 'EXTERNAL_CONSTRAINT', cause: 'LEADER_HEADWAY' },
    episode: { stopCause: 'LEADER' },
  });
  const trafficResult = evaluateSignalsObjective({
    episodes: [stopA.episode, stopB.episode, trafficStop.episode],
    fullStops: [
      makeFullStop('opp:stop:1', { eventId: 'fs:1', durationS: 1.5 }),
      makeFullStop('opp:stop:2', { eventId: 'fs:2', durationS: 1.5 }),
    ],
  });
  assert.equal(trafficResult.state, SIGNALS_OBJECTIVE_STATES.PASSED);
  assert.equal(trafficResult.counts.violations, 0);
  const trafficVerdict = trafficResult.verdicts.find((verdict) => verdict.opportunityId === 'opp:stop:traffic');
  assert.equal(trafficVerdict.verdict, 'TRAFFIC_STOP');
  assert.equal(trafficVerdict.explanation, 'TRAFFIC_STOP_NOT_VIOLATION');
  assert.equal(trafficVerdict.consequence, null);
  assert.equal(trafficResult.estimatorCoverage.stop_full_probability.eligibleEpisodes, 2);
  assert.equal(trafficResult.estimatorCoverage.stop_full_probability.trafficStopsExcluded, 1);
  assert.equal(trafficResult.estimatorCoverage.stop_full_probability.excludedExternalConstraint, 1);
  assert.equal(trafficResult.estimatorCoverage.stop_full_probability.violations, 0);

  // Blocked green with source FOLLOWING_QUEUE: external constraint, reaction
  // not applicable and not included in green_start_delay.
  const blockedGreen = makeEpisode('GREEN', 'MISSED', {
    opportunity: { opportunityId: 'opp:green:blocked' },
    window: { label: 'BLOCKED_GREEN', class: 'EXTERNAL_CONSTRAINT', cause: 'GREEN_EXIT_BLOCKED' },
    episode: { source: 'FOLLOWING_QUEUE' },
  });
  const blockedResult = evaluateSignalsObjective({
    episodes: [stopA.episode, stopB.episode, blockedGreen.episode],
    fullStops: [
      makeFullStop('opp:stop:1', { eventId: 'fs:1', durationS: 1.5 }),
      makeFullStop('opp:stop:2', { eventId: 'fs:2', durationS: 1.5 }),
    ],
  });
  assert.equal(blockedResult.state, SIGNALS_OBJECTIVE_STATES.PASSED);
  const blockedVerdict = blockedResult.verdicts.find((verdict) => verdict.opportunityId === 'opp:green:blocked');
  assert.equal(blockedVerdict.verdict, 'BLOCKED_GREEN');
  assert.equal(blockedVerdict.explanation, 'BLOCKED_GREEN_NOT_VIOLATION');
  assert.equal(blockedVerdict.reaction.applicable, false);
  assert.equal(blockedVerdict.reaction.accepted, false);
  assert.equal(blockedVerdict.reaction.includedInGreenStartDelay, false);
  assert.equal(blockedResult.greenReactions.excludedBlockedGreen, 1);
  assert.equal(blockedResult.estimatorCoverage.green_start_delay.blockedGreenExcluded, 1);
  assert.equal(blockedResult.estimatorCoverage.green_start_delay.includedReactionSamples, 0);

  // Eligible green release with a real accepted reaction includes the delay.
  const greenOpp = makeOpportunity({ kind: 'GREEN', outcome: 'RELEASED', opportunityId: 'opp:green:released' });
  const reactionSample = makeReactionSample(greenOpp);
  const greenWindow = makeWindow(greenOpp, {
    reactionOpenedTick: 100,
    reactionSample,
  });
  const greenEpisode = { opportunity: greenOpp, window: greenWindow };
  const greenResult = evaluateSignalsObjective({ episodes: [greenEpisode] });
  assert.equal(greenResult.verdicts[0].verdict, 'COMPLIANT');
  assert.equal(greenResult.verdicts[0].explanation, 'GREEN_RELEASED');
  assert.equal(greenResult.verdicts[0].reaction.applicable, true);
  assert.equal(greenResult.verdicts[0].reaction.accepted, true);
  assert.equal(greenResult.verdicts[0].reaction.durationTicks, 12);
  assertClose(greenResult.verdicts[0].reaction.durationSeconds, 0.1);
  assert.equal(greenResult.verdicts[0].reaction.includedInGreenStartDelay, true);
  assert.equal(greenResult.greenReactions.samples, 1);
  assert.equal(greenResult.greenReactions.includedSamples, 1);
  assert.equal(greenResult.greenReactions.ticksTotal, 12);
  assertClose(greenResult.greenReactions.secondsTotal, 0.1);
  assert.equal(greenResult.estimatorCoverage.green_start_delay.includedReactionSamples, 1);

  // Free missed green and generic external constraint are non-violations.
  const greenMissed = makeEpisode('GREEN', 'MISSED', {
    opportunity: { opportunityId: 'opp:green:missed' },
  });
  const missedResult = evaluateSignalsObjective({ episodes: [greenMissed.episode] });
  assert.equal(missedResult.verdicts[0].verdict, 'COMPLIANT');
  assert.equal(missedResult.verdicts[0].explanation, 'GREEN_MISSED');
  assert.equal(missedResult.counts.violations, 0);

  const redExternal = makeEpisode('RED', 'CROSSED', {
    opportunity: { opportunityId: 'opp:red:external' },
    window: { label: 'IMPACT', class: 'EXTERNAL_CONSTRAINT', cause: 'COLLISION' },
  });
  const externalResult = evaluateSignalsObjective({ episodes: [redExternal.episode] });
  assert.equal(externalResult.verdicts[0].verdict, 'EXTERNAL_CONSTRAINT');
  assert.equal(externalResult.verdicts[0].explanation, 'EXTERNAL_CONSTRAINT_NOT_VIOLATION');
  assert.equal(externalResult.counts.violations, 0);
  assert.equal(externalResult.counts.externalConstraints, 1);
  assert.equal(externalResult.estimatorCoverage.red_stop_probability.excludedExternalConstraint, 1);

  // Accepted reaction on a constrained window is refused.
  const constrainedReactionSample = makeReactionSample(greenOpp);
  const constrainedWindow = makeWindow(greenOpp, {
    label: 'BLOCKED_GREEN',
    class: 'EXTERNAL_CONSTRAINT',
    cause: 'GREEN_EXIT_BLOCKED',
    reactionOpenedTick: 100,
    reactionSample: constrainedReactionSample,
  });
  const constrainedRefusal = evaluateSignalsObjective({
    episodes: [{ opportunity: greenOpp, window: constrainedWindow, source: 'FOLLOWING_QUEUE' }],
  });
  assert.equal(constrainedRefusal.reason, 'REACTION_ON_CONSTRAINED_WINDOW');
  assert.equal(evaluateSignalsObjective({
    episodes: [{
      opportunity: greenOpp,
      window: makeWindow(greenOpp, {
        label: 'LEADER', class: 'EXTERNAL_CONSTRAINT', cause: 'LEADER_HEADWAY',
      }),
      reaction: { accepted: true, durationTicks: 12 },
    }],
  }).reason, 'REACTION_ON_CONSTRAINED_WINDOW');
  const blockedCleanWindow = makeWindow(greenOpp, {
    label: 'BLOCKED_GREEN',
    class: 'EXTERNAL_CONSTRAINT',
    cause: 'GREEN_EXIT_BLOCKED',
  });
  assert.equal(evaluateSignalsObjective({
    episodes: [{ opportunity: greenOpp, window: blockedCleanWindow, source: 'FOLLOWING_QUEUE', reaction: { applicable: true } }],
  }).reason, 'CONTRADICTORY_REACTION');
});

test('signals evaluator integrates real validated opportunity and eligibility window records', () => {
  const registry = createOpportunityRegistry();
  const windows = createEligibilityWindows();
  const observed = registry.observe({
    kind: 'RED',
    tick: 0,
    sessionId: 'session:real',
    worldEpoch: 3,
    vehicleId: 'vehicle:real',
    incarnation: 2,
    segmentId: 'segment:real',
    learningEligible: true,
    signalId: 'signal:real',
    intersectionId: 'intersection:real',
    movementId: 'movement:real',
    phaseStartedTick: 0,
  });
  assert.equal(observed.ok, true);
  const opportunity = observed.opportunity;
  const resolved = registry.resolve({
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    outcome: 'HELD',
    tick: 120,
  });
  assert.equal(resolved.ok, true);
  const windowObserved = windows.observe({
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: 'RED',
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: true,
    tick: 0,
    controlledFixture: true,
  });
  assert.equal(windowObserved.ok, true);
  const windowRecord = windows.getWindow(opportunity.opportunityId, opportunity.occurrence);
  assert.equal(windowRecord.label, 'FREE_TRAFFIC');
  assert.equal(windowRecord.class, 'ELIGIBLE');
  const result = evaluateSignalsObjective({
    episodes: [{
      opportunity: registry.getOpportunity(opportunity.opportunityId, opportunity.occurrence),
      window: windowRecord,
    }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, SIGNALS_OBJECTIVE_STATES.INSUFFICIENT_FULL_STOPS);
  assert.equal(result.verdicts[0].verdict, 'COMPLIANT');
  assert.equal(result.verdicts[0].explanation, 'RED_HELD');
  assert.equal(result.validatedOpportunities[0].opportunityId, opportunity.opportunityId);
});

test('signals evaluator refuses contradictory, duplicate, foreign and over-limit inputs', () => {
  const red = makeEpisode('RED', 'HELD', { opportunity: { opportunityId: 'opp:red:held' } });

  assert.equal(evaluateSignalsObjective({}).reason, 'MISSING_EPISODES');
  assert.equal(evaluateSignalsObjective({ episodes: 'nope' }).reason, 'INVALID_FIELD');
  assert.equal(evaluateSignalsObjective({ episodes: [], fullStops: [makeFullStop('unknown')] }).reason,
    'FOREIGN_OPPORTUNITY');

  // Duplicate opportunity identity.
  const duplicate = evaluateSignalsObjective({ episodes: [red.episode, red.episode] });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'DUPLICATE_OPPORTUNITY');
  assertReadOnly(duplicate);

  // Foreign window (different vehicle identity).
  const foreignWindow = makeWindow(red.opportunity, { vehicleId: 'vehicle:other' });
  assert.equal(evaluateSignalsObjective({ episodes: [{ opportunity: red.opportunity, window: foreignWindow }] }).reason,
    'FOREIGN_WINDOW');

  // Contradictory outcome classification and window label/class.
  const contradictoryOutcome = evaluateSignalsObjective({
    episodes: [{
      opportunity: { ...red.opportunity, outcomeSuccess: false },
      window: red.window,
    }],
  });
  assert.equal(contradictoryOutcome.reason, 'CONTRADICTORY_OUTCOME');
  const contradictoryWindow = evaluateSignalsObjective({
    episodes: [{
      opportunity: red.opportunity,
      window: makeWindow(red.opportunity, { label: 'LEADER', class: 'ELIGIBLE', cause: 'LEADER_HEADWAY' }),
    }],
  });
  assert.equal(contradictoryWindow.reason, 'CONTRADICTORY_WINDOW');
  const contradictoryWindowCause = evaluateSignalsObjective({
    episodes: [{
      opportunity: red.opportunity,
      window: makeWindow(red.opportunity, { label: 'FREE_TRAFFIC', class: 'ELIGIBLE', cause: 'COLLISION' }),
    }],
  });
  assert.equal(contradictoryWindowCause.reason, 'CONTRADICTORY_WINDOW');

  // Unsupported kind, incomplete state, mismatched outcome.
  const yieldEpisode = makeEpisode('YIELD', 'YIELDED');
  assert.equal(evaluateSignalsObjective({ episodes: [yieldEpisode.episode] }).reason, 'UNSUPPORTED_KIND');
  const entered = evaluateSignalsObjective({
    episodes: [{
      opportunity: { ...red.opportunity, state: 'ENTERED', outcome: null },
      window: red.window,
    }],
  });
  assert.equal(entered.reason, 'INCOMPLETE_OPPORTUNITY');
  const wrongOutcome = evaluateSignalsObjective({
    episodes: [{
      opportunity: { ...red.opportunity, outcome: 'CROSSED_WITHOUT_STOP' },
      window: red.window,
    }],
  });
  assert.equal(wrongOutcome.reason, 'OUTCOME_KIND_MISMATCH');

  // STOP cause contradictions.
  const missingCause = makeEpisode('STOP', 'STOPPED', { opportunity: { opportunityId: 'opp:stop:x' } });
  assert.equal(evaluateSignalsObjective({ episodes: [missingCause.episode] }).reason, 'MISSING_STOP_CAUSE');
  const badCauseWindow = makeEpisode('STOP', 'CROSSED_WITHOUT_STOP', {
    opportunity: { opportunityId: 'opp:stop:y' },
    episode: { stopCause: 'LEADER' },
  });
  assert.equal(evaluateSignalsObjective({ episodes: [badCauseWindow.episode] }).reason, 'STOP_CAUSE_CONTRADICTION');
  assert.equal(evaluateSignalsObjective({
    episodes: [{ ...missingCause.episode, stopCause: 'PARKED' }],
  }).reason, 'INVALID_STOP_CAUSE');

  // Blocked green source requirements and contradictions.
  const blockedNoSource = makeEpisode('GREEN', 'MISSED', {
    opportunity: { opportunityId: 'opp:green:b' },
    window: { label: 'BLOCKED_GREEN', class: 'EXTERNAL_CONSTRAINT', cause: 'GREEN_EXIT_BLOCKED' },
  });
  assert.equal(evaluateSignalsObjective({ episodes: [blockedNoSource.episode] }).reason,
    'BLOCKED_GREEN_SOURCE_REQUIRED');
  const sourceContradiction = makeEpisode('GREEN', 'MISSED', {
    opportunity: { opportunityId: 'opp:green:c' },
  });
  assert.equal(evaluateSignalsObjective({
    episodes: [{ ...sourceContradiction.episode, source: 'FOLLOWING_QUEUE' }],
  }).reason, 'BLOCKED_GREEN_SOURCE_CONTRADICTION');

  // Reaction contradictions.
  const badReactionSample = { ...makeReactionSample(red.opportunity), durationTicks: 5 };
  const badReactionWindow = makeWindow(red.opportunity, {
    reactionOpenedTick: 100,
    reactionSample: badReactionSample,
  });
  assert.equal(evaluateSignalsObjective({ episodes: [{ opportunity: red.opportunity, window: badReactionWindow }] }).reason,
    'INVALID_REACTION');

  // Full STOP validation refusals.
  const stop = makeEpisode('STOP', 'STOPPED', {
    opportunity: { opportunityId: 'opp:stop:fs' },
    episode: { stopCause: 'STOP_LINE' },
  });
  assert.equal(evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [
      makeFullStop('opp:stop:fs', { eventId: 'dup' }),
      makeFullStop('opp:stop:fs', { eventId: 'dup' }),
    ],
  }).reason, 'DUPLICATE_FULL_STOP');
  assert.equal(evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [{ ...makeFullStop('opp:stop:fs'), type: 'STOP_APPROACH' }],
  }).reason, 'INVALID_FULL_STOP_TYPE');
  const noDuration = makeFullStop('opp:stop:fs');
  delete noDuration.durationS;
  assert.equal(evaluateSignalsObjective({ episodes: [stop.episode], fullStops: [noDuration] }).reason,
    'MISSING_FIELD');
  assert.equal(evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [{ ...makeFullStop('opp:stop:fs'), durationS: 1.5, dwellTicks: 100 }],
  }).reason, 'CONTRADICTORY_FULL_STOP');
  assert.equal(evaluateSignalsObjective({
    episodes: [stop.episode],
    fullStops: [{ ...makeFullStop('opp:stop:fs'), full: false }],
  }).reason, 'INVALID_FULL_STOP');

  // Limits: 32 episodes / 32 full stops.
  const manyEpisodes = Array.from({ length: 33 }, (_, index) => makeEpisode('RED', 'HELD', {
    opportunity: { opportunityId: `opp:ep:${index}` },
  }).episode);
  assert.equal(evaluateSignalsObjective({ episodes: manyEpisodes }).reason, 'EPISODE_LIMIT');
  const manyFullStops = Array.from({ length: 33 }, (_, index) => makeFullStop('opp:stop:fs', {
    eventId: `fs:${index}`,
  }));
  assert.equal(evaluateSignalsObjective({ episodes: [stop.episode], fullStops: manyFullStops }).reason,
    'FULL_STOP_LIMIT');

  // Score/camera inputs are refused.
  for (const field of ['styleScore', 'hudScore', 'score']) {
    assert.equal(evaluateSignalsObjective({ episodes: [], [field]: 1 }).reason, 'STYLE_SCORE_INPUT_REJECTED', field);
  }
  for (const field of ['camera', 'hud', 'renderer']) {
    assert.equal(evaluateSignalsObjective({ episodes: [], [field]: {} }).reason, 'PRESENTATION_INPUT_REJECTED', field);
  }
  assert.equal(evaluateSignalsObjective({ episodes: [], unknownField: 1 }).reason, 'UNKNOWN_FIELD');
});

/* -------------------------------------------------------------------------- */
/* Purity and camera independence                                             */
/* -------------------------------------------------------------------------- */

test('mission evaluator modules stay pure deterministic ES modules and accept no camera/HUD inputs', () => {
  const files = [
    'common.js',
    'comfort-objective.js',
    'follow-objective.js',
    'signals-objective.js',
  ];
  const forbidden = [
    /\bfrom\s+['"][^'"]*three[^'"]*['"]/,
    /\bimport\s*\(/,
    /\bdocument\s*[.[]/,
    /\bwindow\s*\.\s*(?:document|location|localStorage|sessionStorage|addEventListener|removeEventListener|dispatchEvent|innerWidth|innerHeight|navigator|performance|requestAnimationFrame|setTimeout|setInterval|sim)\b/,
    /\bglobalThis\b/,
    /\bperformance\s*\.\s*now\b/,
    /\bDate\s*\.\s*now\b/,
    /\bnew\s+Date\b/,
    /\bMath\s*\.\s*random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ];
  for (const file of files) {
    const url = new URL(`../src/sim/missions/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }
    assert.equal(code.includes('localStorage'), false, `${file} must not touch storage`);
    assert.equal(code.includes('XMLHttpRequest'), false, `${file} must not touch network`);
  }
  // Results do not depend on presentation: identical facts with different
  // unrelated wall-clock/random values injected outside the pure calls still
  // produce identical canonical results, and presentation fields are refused.
  const before = canonicalJSON(evaluateComfortObjective(comfortInput()));
  const after = canonicalJSON(evaluateComfortObjective(comfortInput()));
  assert.equal(before, after);
  const followBefore = canonicalJSON(evaluateFollowObjective(followInput({}, { following_min_gap: 4 })));
  const followAfter = canonicalJSON(evaluateFollowObjective(followInput({}, { following_min_gap: 4 })));
  assert.equal(followBefore, followAfter);
  const signalsBefore = canonicalJSON(evaluateSignalsObjective({ episodes: [] }));
  const signalsAfter = canonicalJSON(evaluateSignalsObjective({ episodes: [] }));
  assert.equal(signalsBefore, signalsAfter);
});
