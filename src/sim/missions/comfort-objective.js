/**
 * Comfort mission evaluator — schema `comfort-objective-v1` (PBI 330,
 * Docs/MISSIONS.md §4.1).
 *
 * Contract: `evaluateComfortObjective(input)` is a pure deterministic
 * evaluator over real passenger tick telemetry and real artifact exclusion
 * windows. Comfort is evaluated only while a passenger is aboard
 * (`TO_DROPOFF`/`DROPOFF`); `TO_PICKUP`/`PICKUP` segments are recorded as
 * non-passenger facts and never evaluated. Each segment freezes `controlMode`
 * and `learningEligible` at segment open and only records them as facts (all
 * modes aggregate identically). Thresholds are the parameter-catalog defaults
 * (`comfort_deceleration = 2 m/s²`, `acceleration_jerk = 2 m/s³`) published
 * through `COMFORT_THRESHOLD_SOURCE`; profile/slider overrides and any other
 * source are refused. Acceleration is `Δv / Δt` per interval and jerk is
 * derived between consecutive acceleration intervals on the authoritative
 * 120 Hz tick domain. Threshold comparisons use tolerance `1e-9`. Artifact
 * spans (teleport/recovery/collision/pause) are inclusive on both ends:
 * samples inside them are excluded and any interval crossing them is removed;
 * exclusion counters stay visible but can never by themselves produce a
 * comfort violation. Fewer than 8 usable acceleration intervals is
 * `INSUFFICIENT_DATA`; an evaluation window over 14,400 ticks (120 s) is
 * `WINDOW_EXCEEDED`. Comfort is strictly separate from style:
 * `styleFidelity: 'NOT_USED'`, `styleScoreUsed: false`, style/HUD score input
 * fields are rejected and only `PASSED` completes the comfort mission gate.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job or XP write. Inputs are
 * never mutated; results are deeply frozen. Limits: 20,000 samples, 64
 * artifact windows/excluded spans, 16 segments, identity length 256 UTF-16
 * code units.
 *
 * Exports: `COMFORT_OBJECTIVE_SCHEMA`, `COMFORT_OBJECTIVE_LIMITS`,
 * `COMFORT_OBJECTIVE_STATES`, `COMFORT_OBJECTIVE_FAILURE_REASONS`,
 * `COMFORT_OBJECTIVE_REFUSAL_REASONS`, `COMFORT_ARTIFACT_KINDS`,
 * `COMFORT_OBJECTIVE_TOLERANCE_MPS2`, `COMFORT_OBJECTIVE_MIN_INTERVALS`,
 * `COMFORT_OBJECTIVE_MAX_WINDOW_TICKS`, `COMFORT_OBJECTIVE_THRESHOLDS`,
 * `evaluateComfortObjective`, `comfortObjectiveGate`.
 */
import {
  COMFORT_THRESHOLD_SOURCE,
  COMFORT_THRESHOLDS,
  CONTROL_MODES,
  RIDE_PHASES,
} from '../metrics.js';
import {
  MISSION_EVALUATORS_VERSION,
  MISSION_OBSERVATION_EVENT_TYPES,
  cleanZero,
  deepFreeze,
  isBoundedId,
  isFiniteNumber,
  isNonNegativeSafeInteger,
  makeObservationLink,
  readOnlyFields,
  refusalResult,
  validateInputRecord,
  validateSubRecord,
} from './common.js';

export const COMFORT_OBJECTIVE_SCHEMA = 'comfort-objective-v1';
export const COMFORT_OBJECTIVE_TOLERANCE_MPS2 = 1e-9;
export const COMFORT_OBJECTIVE_MIN_INTERVALS = 8;
export const COMFORT_OBJECTIVE_MAX_WINDOW_TICKS = 14400;
export const COMFORT_OBJECTIVE_DEFAULT_TICK_HZ = 120;

export const COMFORT_ARTIFACT_KINDS = Object.freeze({
  TELEPORT: 'TELEPORT',
  RECOVERY: 'RECOVERY',
  COLLISION: 'COLLISION',
  PAUSE: 'PAUSE',
});
const ARTIFACT_KIND_VALUES = Object.freeze(Object.values(COMFORT_ARTIFACT_KINDS));
const ARTIFACT_KIND_SET = new Set(ARTIFACT_KIND_VALUES);

export const COMFORT_OBJECTIVE_STATES = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  NO_PASSENGER: 'NO_PASSENGER',
  INSUFFICIENT_DATA: 'INSUFFICIENT_DATA',
  WINDOW_EXCEEDED: 'WINDOW_EXCEEDED',
});

export const COMFORT_OBJECTIVE_FAILURE_REASONS = Object.freeze({
  ACCELERATION_LIMIT: 'ACCELERATION_LIMIT',
  JERK_LIMIT: 'JERK_LIMIT',
  BOTH_LIMITS: 'BOTH_LIMITS',
});

export const COMFORT_OBJECTIVE_LIMITS = Object.freeze({
  maxSamples: 20000,
  maxArtifactWindows: 64,
  maxExcludedSpans: 64,
  maxSegments: 16,
  identityCodeUnits: 256,
});

export const COMFORT_OBJECTIVE_REFUSAL_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_NUMBER: 'INVALID_NUMBER',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  SEGMENTS_EMPTY: 'SEGMENTS_EMPTY',
  SEGMENT_LIMIT: 'SEGMENT_LIMIT',
  DUPLICATE_SEGMENT_ID: 'DUPLICATE_SEGMENT_ID',
  SEGMENT_OVERLAP: 'SEGMENT_OVERLAP',
  INVALID_RIDE_PHASE: 'INVALID_RIDE_PHASE',
  INVALID_CONTROL_MODE: 'INVALID_CONTROL_MODE',
  INVALID_LEARNING_ELIGIBLE: 'INVALID_LEARNING_ELIGIBLE',
  PASSENGER_FLAG_MISMATCH: 'PASSENGER_FLAG_MISMATCH',
  INVALID_SAMPLE: 'INVALID_SAMPLE',
  SAMPLE_OUTSIDE_SEGMENT: 'SAMPLE_OUTSIDE_SEGMENT',
  SAMPLE_LIMIT: 'SAMPLE_LIMIT',
  ARTIFACT_LIMIT: 'ARTIFACT_LIMIT',
  INVALID_ARTIFACT_WINDOW: 'INVALID_ARTIFACT_WINDOW',
  INVALID_ARTIFACT_KIND: 'INVALID_ARTIFACT_KIND',
  THRESHOLD_SOURCE_REFUSED: 'THRESHOLD_SOURCE_REFUSED',
  THRESHOLD_OVERRIDE_REFUSED: 'THRESHOLD_OVERRIDE_REFUSED',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
  INVALID_WINDOW: 'INVALID_WINDOW',
});

const RIDE_PHASE_VALUES = Object.freeze(Object.values(RIDE_PHASES));
const RIDE_PHASE_SET = new Set(RIDE_PHASE_VALUES);
const PASSENGER_PHASE_SET = new Set([RIDE_PHASES.TO_DROPOFF, RIDE_PHASES.DROPOFF]);
const CONTROL_MODE_VALUES = Object.freeze(Object.values(CONTROL_MODES));
const CONTROL_MODE_SET = new Set(CONTROL_MODE_VALUES);

const INPUT_KEYS = Object.freeze([
  'segments', 'artifactWindows', 'exclusionWindows', 'thresholds', 'thresholdSource',
]);
const SEGMENT_KEYS = Object.freeze([
  'segmentId', 'rideId', 'ridePhase', 'passengerAboard', 'controlMode',
  'learningEligible', 'startTick', 'endTick', 'samples',
]);
const SAMPLE_KEYS = Object.freeze(['tick', 'speedMps', 'vx', 'vz']);
const THRESHOLD_KEYS = Object.freeze(['comfortDecelerationMps2', 'accelerationJerkMps3', 'source']);
const ARTIFACT_KEYS = Object.freeze(['artifactId', 'incidentId', 'kind', 'startTick', 'tick', 'endTick']);

export const COMFORT_OBJECTIVE_THRESHOLDS = Object.freeze({
  comfortDecelerationMps2: COMFORT_THRESHOLDS.comfortDecelerationMps2,
  accelerationJerkMps3: COMFORT_THRESHOLDS.accelerationJerkMps3,
  source: COMFORT_THRESHOLD_SOURCE,
});

function emptyExclusions() {
  return {
    artifactWindowCount: 0,
    excludedSpanCount: 0,
    effectiveSpanCount: 0,
    excludedSamples: 0,
    excludedIntervals: 0,
    teleports: 0,
    recoveries: 0,
    collisions: 0,
    pauses: 0,
    byKind: {
      TELEPORT: 0,
      RECOVERY: 0,
      COLLISION: 0,
      PAUSE: 0,
    },
    total: 0,
  };
}

function baseComfortResult() {
  return {
    schema: COMFORT_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    thresholds: COMFORT_OBJECTIVE_THRESHOLDS,
    thresholdSource: COMFORT_THRESHOLD_SOURCE,
    toleranceMps2: COMFORT_OBJECTIVE_TOLERANCE_MPS2,
    styleFidelity: 'NOT_USED',
    styleScoreUsed: false,
    minIntervals: COMFORT_OBJECTIVE_MIN_INTERVALS,
    maxWindowTicks: COMFORT_OBJECTIVE_MAX_WINDOW_TICKS,
    windowTicks: 0,
    windowExceeded: false,
    sampleCount: 0,
    usableSampleCount: 0,
    excludedSampleCount: 0,
    excludedIntervalCount: 0,
    intervals: 0,
    passengerTicks: 0,
    passengerSeconds: 0,
    peakAccelerationMps2: null,
    meanAbsAccelerationMps2: null,
    peakJerkMps3: null,
    accelerationOverruns: 0,
    jerkOverruns: 0,
    peaks: {
      accelerationMps2: null,
      jerkMps3: null,
      meanAbsAccelerationMps2: null,
    },
    segmentCount: 0,
    passengerSegmentCount: 0,
    segments: [],
    exclusions: emptyExclusions(),
    exclusionCounters: emptyExclusions(),
    observationLinks: [],
    missionObservationEvent: MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE,
  };
}

function refuse(reason, field, extras = {}) {
  return refusalResult(
    COMFORT_OBJECTIVE_SCHEMA,
    baseComfortResult(),
    reason,
    field,
    extras,
  );
}

function validateThresholdsObject(thresholdFields, topSource) {
  for (const name of THRESHOLD_KEYS) {
    if (!thresholdFields.has(name)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `thresholds.${name}` };
    }
  }
  const source = thresholdFields.get('source');
  if (source !== COMFORT_THRESHOLD_SOURCE) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_SOURCE_REFUSED, field: 'thresholds.source' };
  }
  if (topSource !== null && topSource !== source) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_SOURCE_REFUSED, field: 'thresholdSource' };
  }
  const decel = thresholdFields.get('comfortDecelerationMps2');
  const jerk = thresholdFields.get('accelerationJerkMps3');
  if (!isFiniteNumber(decel) || decel <= 0) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: 'thresholds.comfortDecelerationMps2' };
  }
  if (!isFiniteNumber(jerk) || jerk <= 0) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: 'thresholds.accelerationJerkMps3' };
  }
  if (Math.abs(decel - COMFORT_OBJECTIVE_THRESHOLDS.comfortDecelerationMps2) > COMFORT_OBJECTIVE_TOLERANCE_MPS2
    || Math.abs(jerk - COMFORT_OBJECTIVE_THRESHOLDS.accelerationJerkMps3) > COMFORT_OBJECTIVE_TOLERANCE_MPS2) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_OVERRIDE_REFUSED, field: 'thresholds' };
  }
  return { ok: true, thresholds: { ...COMFORT_OBJECTIVE_THRESHOLDS } };
}

function validateArtifactWindows(fields) {
  const rawLists = [];
  for (const name of ['artifactWindows', 'exclusionWindows']) {
    if (!fields.has(name)) continue;
    const value = fields.get(name);
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_WINDOW, field: name };
    }
    if (value.length > COMFORT_OBJECTIVE_LIMITS.maxArtifactWindows) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.ARTIFACT_LIMIT, field: name };
    }
    rawLists.push([name, value]);
  }
  const totalRaw = rawLists.reduce((sum, [, list]) => sum + list.length, 0);
  if (totalRaw > COMFORT_OBJECTIVE_LIMITS.maxExcludedSpans) {
    const holder = rawLists.find(([, list]) => list.length > 0);
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.ARTIFACT_LIMIT, field: holder ? holder[0] : 'artifactWindows' };
  }
  const windows = [];
  for (const [listName, list] of rawLists) {
    for (let index = 0; index < list.length; index += 1) {
      const path = `${listName}[${index}]`;
      const inspected = validateSubRecord(list[index], ARTIFACT_KEYS, COMFORT_OBJECTIVE_REFUSAL_REASONS, path);
      if (!inspected.ok) return inspected;
      const item = inspected.fields;
      const kind = item.get('kind');
      if (typeof kind !== 'string' || !ARTIFACT_KIND_SET.has(kind)) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_KIND, field: `${path}.kind` };
      }
      if (item.has('artifactId')) {
        if (!isBoundedId(item.get('artifactId'), COMFORT_OBJECTIVE_LIMITS.identityCodeUnits)) {
          return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.artifactId` };
        }
      }
      if (item.has('incidentId')) {
        if (!isBoundedId(item.get('incidentId'), COMFORT_OBJECTIVE_LIMITS.identityCodeUnits)) {
          return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.incidentId` };
        }
      }
      const hasStart = item.has('startTick');
      const hasTick = item.has('tick');
      if (!hasStart && !hasTick) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.startTick` };
      }
      if (hasStart && hasTick) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_WINDOW, field: `${path}.startTick` };
      }
      const startTick = hasStart ? item.get('startTick') : item.get('tick');
      if (!isNonNegativeSafeInteger(startTick)) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.startTick` };
      }
      let endTick = startTick;
      if (item.has('endTick')) {
        endTick = item.get('endTick');
        if (!isNonNegativeSafeInteger(endTick) || endTick < startTick) {
          return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ARTIFACT_WINDOW, field: `${path}.endTick` };
        }
      }
      windows.push({
        kind,
        startTick,
        endTick,
        artifactId: item.has('artifactId') ? item.get('artifactId') : null,
        incidentId: item.has('incidentId') ? item.get('incidentId') : null,
      });
    }
  }
  return { ok: true, windows };
}

function validateSamples(rawSamples, path, startTick, endTick) {
  if (!Array.isArray(rawSamples)) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_SAMPLE, field: `${path}.samples` };
  }
  const samples = [];
  let previousTick = -1;
  for (let index = 0; index < rawSamples.length; index += 1) {
    const samplePath = `${path}.samples`;
    const inspected = validateSubRecord(rawSamples[index], SAMPLE_KEYS, COMFORT_OBJECTIVE_REFUSAL_REASONS, samplePath);
    if (!inspected.ok) return inspected;
    const item = inspected.fields;
    const tick = item.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${samplePath}.tick` };
    }
    if (tick <= previousTick) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.OUT_OF_ORDER, field: `${samplePath}.tick` };
    }
    if (tick < startTick || tick > endTick) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.SAMPLE_OUTSIDE_SEGMENT, field: `${samplePath}.tick` };
    }
    previousTick = tick;
    const speedMps = item.get('speedMps');
    if (!isFiniteNumber(speedMps) || speedMps < 0) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${samplePath}.speedMps` };
    }
    const hasVx = item.has('vx') && item.get('vx') !== null;
    const hasVz = item.has('vz') && item.get('vz') !== null;
    if (hasVx !== hasVz) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_SAMPLE, field: `${samplePath}.vx` };
    }
    let vx = null;
    let vz = null;
    if (hasVx) {
      vx = item.get('vx');
      vz = item.get('vz');
      if (!isFiniteNumber(vx) || !isFiniteNumber(vz)) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${samplePath}.vx` };
      }
    }
    samples.push({ tick, speedMps: cleanZero(speedMps), vx, vz });
  }
  return { ok: true, samples };
}

function validateSegments(rawSegments) {
  if (!Array.isArray(rawSegments)) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: 'segments' };
  }
  if (rawSegments.length === 0) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENTS_EMPTY, field: 'segments' };
  }
  if (rawSegments.length > COMFORT_OBJECTIVE_LIMITS.maxSegments) {
    return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENT_LIMIT, field: 'segments' };
  }
  const segments = [];
  const seenIds = new Set();
  let totalSamples = 0;
  let previousEndTick = null;
  for (let index = 0; index < rawSegments.length; index += 1) {
    const path = `segments[${index}]`;
    const inspected = validateSubRecord(rawSegments[index], SEGMENT_KEYS, COMFORT_OBJECTIVE_REFUSAL_REASONS, path);
    if (!inspected.ok) return inspected;
    const item = inspected.fields;
    for (const name of ['segmentId', 'rideId', 'ridePhase', 'controlMode', 'learningEligible', 'startTick', 'endTick', 'samples']) {
      if (!item.has(name)) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
      }
    }
    const segmentId = item.get('segmentId');
    if (!isBoundedId(segmentId, COMFORT_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.segmentId` };
    }
    if (seenIds.has(segmentId)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_SEGMENT_ID, field: `${path}.segmentId` };
    }
    seenIds.add(segmentId);
    const rideId = item.get('rideId');
    if (!isBoundedId(rideId, COMFORT_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.rideId` };
    }
    const ridePhase = item.get('ridePhase');
    if (typeof ridePhase !== 'string' || !RIDE_PHASE_SET.has(ridePhase)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_RIDE_PHASE, field: `${path}.ridePhase` };
    }
    const passengerAboardByPhase = PASSENGER_PHASE_SET.has(ridePhase);
    if (item.has('passengerAboard')) {
      const declared = item.get('passengerAboard');
      if (typeof declared !== 'boolean') {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.passengerAboard` };
      }
      if (declared !== passengerAboardByPhase) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.PASSENGER_FLAG_MISMATCH, field: `${path}.passengerAboard` };
      }
    }
    const controlMode = item.get('controlMode');
    if (typeof controlMode !== 'string' || !CONTROL_MODE_SET.has(controlMode)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_CONTROL_MODE, field: `${path}.controlMode` };
    }
    const learningEligible = item.get('learningEligible');
    if (typeof learningEligible !== 'boolean') {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_LEARNING_ELIGIBLE, field: `${path}.learningEligible` };
    }
    const startTick = item.get('startTick');
    const endTick = item.get('endTick');
    if (!isNonNegativeSafeInteger(startTick) || !isNonNegativeSafeInteger(endTick)) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.startTick` };
    }
    if (endTick < startTick) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.OUT_OF_ORDER, field: `${path}.endTick` };
    }
    if (previousEndTick !== null) {
      if (startTick < previousEndTick) {
        return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.SEGMENT_OVERLAP, field: `${path}.startTick` };
      }
    }
    previousEndTick = endTick;
    if (!item.has('samples') || !Array.isArray(item.get('samples'))) {
      return {
        ok: false,
        reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_SAMPLE,
        field: `${path}.samples`,
      };
    }
    const rawSamples = item.get('samples');
    if (totalSamples + rawSamples.length > COMFORT_OBJECTIVE_LIMITS.maxSamples) {
      return { ok: false, reason: COMFORT_OBJECTIVE_REFUSAL_REASONS.SAMPLE_LIMIT, field: `${path}.samples` };
    }
    const samplesResult = validateSamples(rawSamples, path, startTick, endTick);
    if (!samplesResult.ok) return samplesResult;
    totalSamples += samplesResult.samples.length;
    segments.push({
      segmentId,
      rideId,
      ridePhase,
      passengerAboard: passengerAboardByPhase,
      controlMode,
      learningEligible,
      startTick,
      endTick,
      samples: samplesResult.samples,
    });
  }
  return { ok: true, segments, totalSamples };
}

function zeroCounters() {
  return {
    TELEPORT: 0,
    RECOVERY: 0,
    COLLISION: 0,
    PAUSE: 0,
  };
}

/**
 * Evaluate the comfort mission objective from real passenger telemetry and
 * exclusion windows. Pure and deterministic; never mutates input.
 */
export function evaluateComfortObjective(input) {
  const inspected = validateInputRecord(input, INPUT_KEYS, COMFORT_OBJECTIVE_REFUSAL_REASONS);
  if (!inspected.ok) return refuse(inspected.reason, inspected.field);
  const fields = inspected.fields;

  let thresholds = { ...COMFORT_OBJECTIVE_THRESHOLDS };
  if (fields.has('thresholdSource')) {
    const value = fields.get('thresholdSource');
    if (value !== COMFORT_THRESHOLD_SOURCE) {
      return refuse(COMFORT_OBJECTIVE_REFUSAL_REASONS.THRESHOLD_SOURCE_REFUSED, 'thresholdSource');
    }
  }
  const topSource = fields.has('thresholdSource') ? fields.get('thresholdSource') : null;
  if (fields.has('thresholds') && fields.get('thresholds') !== undefined && fields.get('thresholds') !== null) {
    const thresholdRecord = validateSubRecord(
      fields.get('thresholds'),
      THRESHOLD_KEYS,
      COMFORT_OBJECTIVE_REFUSAL_REASONS,
      'thresholds',
    );
    if (!thresholdRecord.ok) return refuse(thresholdRecord.reason, thresholdRecord.field);
    const validated = validateThresholdsObject(thresholdRecord.fields, topSource);
    if (!validated.ok) return refuse(validated.reason, validated.field);
    thresholds = validated.thresholds;
  }
  if (!fields.has('segments')) {
    return refuse(COMFORT_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, 'segments');
  }
  const windowsResult = validateArtifactWindows(fields);
  if (!windowsResult.ok) return refuse(windowsResult.reason, windowsResult.field);
  const segmentsResult = validateSegments(fields.get('segments'));
  if (!segmentsResult.ok) return refuse(segmentsResult.reason, segmentsResult.field);

  const windows = windowsResult.windows;
  const segments = segmentsResult.segments;
  const windowStartTick = segments[0].startTick;
  const windowEndTick = segments[segments.length - 1].endTick;
  const windowTicks = windowEndTick - windowStartTick;
  const windowExceeded = windowTicks > COMFORT_OBJECTIVE_MAX_WINDOW_TICKS;
  const thresholdsApplied = deepFreeze({
    ...thresholds,
    toleranceMps2: COMFORT_OBJECTIVE_TOLERANCE_MPS2,
  });
  const tolerance = COMFORT_OBJECTIVE_TOLERANCE_MPS2;
  const accelThreshold = thresholds.comfortDecelerationMps2;
  const jerkThreshold = thresholds.accelerationJerkMps3;

  const exclusions = emptyExclusions();
  exclusions.artifactWindowCount = windows.length;
  exclusions.excludedSpanCount = windows.length;
  for (const span of windows) exclusions.byKind[span.kind] += 1;
  exclusions.teleports = exclusions.byKind.TELEPORT;
  exclusions.recoveries = exclusions.byKind.RECOVERY;
  exclusions.collisions = exclusions.byKind.COLLISION;
  exclusions.pauses = exclusions.byKind.PAUSE;
  exclusions.total = windows.length;

  let intervals = 0;
  let passengerTicks = 0;
  let absAccelerationSum = 0;
  let peakAcceleration = null;
  let peakJerk = null;
  let accelerationOverruns = 0;
  let jerkOverruns = 0;
  let usableSampleCount = 0;
  let excludedSampleCount = 0;
  let excludedIntervalCount = 0;
  let passengerSegmentCount = 0;
  let effectiveSpanCount = 0;
  const segmentFacts = [];

  for (const span of windows) {
    const relevant = segments.some((segment) => segment.passengerAboard
      && span.startTick <= segment.endTick
      && span.endTick >= segment.startTick);
    if (relevant) effectiveSpanCount += 1;
  }

  for (const segment of segments) {
    let segmentUsable = 0;
    let segmentExcluded = 0;
    let segmentIntervals = 0;
    if (segment.passengerAboard) {
      passengerSegmentCount += 1;
      const filtered = [];
      for (const sample of segment.samples) {
        let suppressed = false;
        for (const span of windows) {
          if (span.startTick <= sample.tick && sample.tick <= span.endTick) {
            suppressed = true;
            break;
          }
        }
        if (suppressed) {
          segmentExcluded += 1;
        } else {
          filtered.push(sample);
        }
      }
      segmentUsable = filtered.length;
      usableSampleCount += segmentUsable;
      excludedSampleCount += segmentExcluded;
      exclusions.excludedSamples += segmentExcluded;

      let previousA = null;
      let previousT2 = null;
      for (let index = 1; index < filtered.length; index += 1) {
        const first = filtered[index - 1];
        const second = filtered[index];
        let crosses = false;
        for (const span of windows) {
          if (span.startTick <= second.tick && span.endTick >= first.tick) {
            crosses = true;
            break;
          }
        }
        if (crosses) {
          excludedIntervalCount += 1;
          exclusions.excludedIntervals += 1;
          previousA = null;
          previousT2 = null;
          continue;
        }
        const deltaTicks = second.tick - first.tick;
        if (!(deltaTicks > 0)) {
          previousA = null;
          previousT2 = null;
          continue;
        }
        const deltaT = deltaTicks / COMFORT_OBJECTIVE_DEFAULT_TICK_HZ;
        const acceleration = (second.speedMps - first.speedMps) / deltaT;
        if (!isFiniteNumber(acceleration)) {
          return refuse(COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, 'segments');
        }
        const absAcceleration = Math.abs(acceleration);
        intervals += 1;
        segmentIntervals += 1;
        passengerTicks += deltaTicks;
        absAccelerationSum += absAcceleration;
        if (peakAcceleration === null || absAcceleration > peakAcceleration) {
          peakAcceleration = absAcceleration;
        }
        if (absAcceleration - accelThreshold > tolerance) {
          accelerationOverruns += 1;
        }
        if (previousA !== null && previousT2 === first.tick) {
          const jerk = (acceleration - previousA) / deltaT;
          if (!isFiniteNumber(jerk)) {
            return refuse(COMFORT_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, 'segments');
          }
          const absJerk = Math.abs(jerk);
          if (peakJerk === null || absJerk > peakJerk) peakJerk = absJerk;
          if (absJerk - jerkThreshold > tolerance) {
            jerkOverruns += 1;
          }
        }
        previousA = acceleration;
        previousT2 = second.tick;
      }
    } else {
      segmentUsable = 0;
      segmentExcluded = 0;
    }
    segmentFacts.push({
      segmentId: segment.segmentId,
      rideId: segment.rideId,
      ridePhase: segment.ridePhase,
      passengerAboard: segment.passengerAboard,
      controlMode: segment.controlMode,
      learningEligible: segment.learningEligible,
      startTick: segment.startTick,
      endTick: segment.endTick,
      sampleCount: segment.samples.length,
      usableSampleCount: segmentUsable,
      excludedSampleCount: segmentExcluded,
      intervals: segmentIntervals,
      evaluated: segment.passengerAboard && !windowExceeded,
    });
  }

  exclusions.effectiveSpanCount = effectiveSpanCount;
  const meanAbsAccelerationMps2 = intervals > 0 ? absAccelerationSum / intervals : null;
  const peaks = deepFreeze({
    accelerationMps2: peakAcceleration,
    jerkMps3: peakJerk,
    meanAbsAccelerationMps2,
  });
  const frozenExclusions = deepFreeze({
    artifactWindowCount: exclusions.artifactWindowCount,
    excludedSpanCount: exclusions.excludedSpanCount,
    effectiveSpanCount: exclusions.effectiveSpanCount,
    excludedSamples: exclusions.excludedSamples,
    excludedIntervals: exclusions.excludedIntervals,
    teleports: exclusions.teleports,
    recoveries: exclusions.recoveries,
    collisions: exclusions.collisions,
    pauses: exclusions.pauses,
    byKind: exclusions.byKind,
    total: exclusions.total,
  });

  let state;
  let reason = null;
  let failureReason = null;
  if (passengerSegmentCount === 0) {
    state = COMFORT_OBJECTIVE_STATES.NO_PASSENGER;
    reason = 'NO_PASSENGER';
  } else if (windowExceeded) {
    state = COMFORT_OBJECTIVE_STATES.WINDOW_EXCEEDED;
    reason = 'MAX_WINDOW_EXCEEDED';
  } else if (intervals < COMFORT_OBJECTIVE_MIN_INTERVALS) {
    state = COMFORT_OBJECTIVE_STATES.INSUFFICIENT_DATA;
    reason = 'INSUFFICIENT_DATA';
  } else {
    const accelFailed = accelerationOverruns > 0;
    const jerkFailed = jerkOverruns > 0;
    if (accelFailed && jerkFailed) {
      state = COMFORT_OBJECTIVE_STATES.FAILED;
      failureReason = COMFORT_OBJECTIVE_FAILURE_REASONS.BOTH_LIMITS;
      reason = failureReason;
    } else if (accelFailed) {
      state = COMFORT_OBJECTIVE_STATES.FAILED;
      failureReason = COMFORT_OBJECTIVE_FAILURE_REASONS.ACCELERATION_LIMIT;
      reason = failureReason;
    } else if (jerkFailed) {
      state = COMFORT_OBJECTIVE_STATES.FAILED;
      failureReason = COMFORT_OBJECTIVE_FAILURE_REASONS.JERK_LIMIT;
      reason = failureReason;
    } else {
      state = COMFORT_OBJECTIVE_STATES.PASSED;
    }
  }

  const observationLinks = passengerSegmentCount > 0
    ? [makeObservationLink(MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE, {
      segmentIds: segmentFacts.filter((segment) => segment.passengerAboard).map((segment) => segment.segmentId),
      rideIds: [...new Set(segmentFacts.filter((segment) => segment.passengerAboard).map((segment) => segment.rideId))],
      sampleCount: usableSampleCount,
      intervalCount: intervals,
      passengerTicks,
      excludedSampleCount,
      excludedIntervalCount,
    })]
    : [];

  const gate = state === COMFORT_OBJECTIVE_STATES.PASSED
    && !windowExceeded
    && accelerationOverruns === 0
    && jerkOverruns === 0
    ? 'PROGRESS'
    : 'NO_PROGRESS';

  return deepFreeze({
    schema: COMFORT_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    ok: true,
    state,
    reason,
    failureReason,
    thresholds: thresholdsApplied,
    thresholdSource: COMFORT_THRESHOLD_SOURCE,
    toleranceMps2: tolerance,
    minIntervals: COMFORT_OBJECTIVE_MIN_INTERVALS,
    maxWindowTicks: COMFORT_OBJECTIVE_MAX_WINDOW_TICKS,
    windowStartTick,
    windowEndTick,
    windowTicks,
    windowExceeded,
    styleFidelity: 'NOT_USED',
    styleScoreUsed: false,
    sampleCount: segmentsResult.totalSamples,
    usableSampleCount,
    excludedSampleCount,
    excludedIntervalCount,
    intervals,
    passengerTicks,
    passengerSeconds: passengerTicks / COMFORT_OBJECTIVE_DEFAULT_TICK_HZ,
    peakAccelerationMps2: peakAcceleration,
    meanAbsAccelerationMps2,
    peakJerkMps3: peakJerk,
    accelerationOverruns,
    jerkOverruns,
    peaks,
    segmentCount: segments.length,
    passengerSegmentCount,
    segments: segmentFacts,
    exclusions: frozenExclusions,
    exclusionCounters: frozenExclusions,
    observationLinks,
    missionObservationEvent: MISSION_OBSERVATION_EVENT_TYPES.COMFORT_SAMPLE,
    gate,
    gateReason: gate === 'PROGRESS' ? null : (failureReason ?? reason),
  });
}

/** Pure mission gate helper: only a real `PASSED` comfort result progresses. */
export function comfortObjectiveGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({ gate: 'NO_PROGRESS', reason: 'INVALID_RESULT', completed: false });
  }
  const completed = result.ok === true
    && result.schema === COMFORT_OBJECTIVE_SCHEMA
    && result.state === COMFORT_OBJECTIVE_STATES.PASSED
    && result.styleFidelity === 'NOT_USED'
    && result.styleScoreUsed === false
    && result.windowExceeded === false
    && result.accelerationOverruns === 0
    && result.jerkOverruns === 0;
  return deepFreeze({
    gate: completed ? 'PROGRESS' : 'NO_PROGRESS',
    reason: completed ? null : (result.gateReason ?? result.reason ?? result.state ?? 'NOT_PASSED'),
    completed,
  });
}
