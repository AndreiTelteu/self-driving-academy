/**
 * Deterministic tests for the PBI 291 telemetry foundation.
 *
 * Covers the 20 Hz fixed-tick sample recorder (columnar bounded storage,
 * overflow policies, exact authoritative ticks), segment headers/lifecycle/
 * eligibility/deduplication, artifact filtering with usable prefixes and
 * fail-closed partiality, vehicle-class normalization with saturation bounds
 * and projection, snapshot/restore and disposal. No DOM, browser, wall clock
 * or unseeded randomness is used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACT_KINDS,
  ARTIFACT_LIMITS,
  ARTIFACT_REASONS,
  ARTIFACT_WINDOW_REASONS,
  COMPLETENESS_DEGREES,
  ELIGIBILITY_CLASSES,
  ELIGIBILITY_LABELS,
  NORMALIZATION_REASONS,
  NORMALIZATION_STATUS,
  OVERFLOW_POLICIES,
  RECORDER_LIMITS,
  SAMPLE_CADENCE_TICKS,
  SAMPLE_DENSE_BYTES,
  SAMPLE_HZ,
  TELEMETRY_REASONS,
  TELEMETRY_TICK_HZ,
  TELEMETRY_VERSION,
  classifyArtifactWindow,
  createArtifactFilter,
  createTickRecorder,
  isSampleTick,
  normalizeTelemetryWindow,
  projectNormalizedDemand,
  secondsToTicks,
  ticksToSeconds,
} from '../src/sim/telemetry.js';
import {
  SEGMENT_CLOSE_REASONS,
  SEGMENT_STATES,
  createSegmentHeader,
  createSegmentLedger,
  deriveSegmentId,
  segmentChangeReason,
} from '../src/sim/segments.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
  nearlyEqual,
} from './helpers/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function frame(overrides = {}) {
  return {
    tick: 0,
    x: 1.5,
    z: -2.5,
    yaw: 0.25,
    vx: 3.25,
    vz: -4.5,
    speed: 12.5,
    longAccel: 1.25,
    latAccel: -0.75,
    rawInput: { gas: 0.5, brake: 0, turn: 0.12, handbrake: 0 },
    command: { gas: 0.45, brake: 0, turn: 0.1, handbrake: 0 },
    classId: 'sedan',
    classMaxAcceleration: 4.2,
    classMaxBraking: 8.4,
    classMaxLateralAcceleration: 12.5,
    wheelbaseM: 2.72,
    trackM: 1.56,
    laneId: 'lane:1',
    roadKind: 'URBAN',
    postedSpeedLimitMps: 14,
    curveRadiusM: 120,
    leaderId: 'vehicle:leader',
    leaderGapM: 18.5,
    headwayS: 1.5,
    signalId: 'signal:1',
    signalMovementId: 'movement:1',
    signalPhase: 'GREEN',
    stopLineId: 'stop-line:1',
    stopLineDistanceM: 22,
    conflictId: 'conflict:1',
    ridePhase: 'TO_PICKUP',
    mode: 'MANUAL',
    inputSource: 'PLAYER',
    ...overrides,
  };
}

function segmentInput(overrides = {}) {
  return {
    sessionId: 'session:telemetry',
    worldEpoch: 2,
    playerId: 'player:1',
    profileId: 'city-profile',
    learningEpoch: 3,
    baseVersionId: 'base:0',
    vehicleId: 'vehicle:1',
    incarnation: 1,
    classId: 'sedan',
    inputSource: 'PLAYER',
    mode: 'MANUAL',
    learningEligible: false,
    engineVersion: 'engine-v1',
    mapVersion: 'map-v1',
    catalogVersion: 'catalog-v1',
    controlPreferencesVersion: 'prefs-v1',
    openTick: 0,
    ...overrides,
  };
}

function normalizeCaps(overrides = {}) {
  return {
    classId: 'sedan',
    classMaxAcceleration: 4,
    classMaxBraking: 8,
    classMaxLateralAcceleration: 10,
    ...overrides,
  };
}

function requestSample(tick, acceleration, deceleration, lateral) {
  return {
    tick,
    requestedAcceleration: acceleration,
    requestedDeceleration: deceleration,
    lateralAcceleration: lateral,
  };
}

function assertFrozen(value) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (value[key] && typeof value[key] === 'object') assertFrozen(value[key]);
    }
  }
}

function assertRecordedFrameClose(actual, expected) {
  for (const name of ['x', 'z', 'yaw', 'vx', 'vz', 'speed', 'longAccel', 'latAccel']) {
    assert.ok(nearlyEqual(actual[name], expected[name], 1e-5), `${name}: ${actual[name]} vs ${expected[name]}`);
  }
  for (const name of ['gas', 'brake', 'turn', 'handbrake']) {
    assert.ok(nearlyEqual(actual.rawInput[name], expected.rawInput[name], 1e-6));
    assert.ok(nearlyEqual(actual.command[name], expected.command[name], 1e-6));
  }
  for (const name of [
    'classMaxAcceleration', 'classMaxBraking', 'classMaxLateralAcceleration',
    'wheelbaseM', 'trackM', 'postedSpeedLimitMps', 'curveRadiusM',
    'leaderGapM', 'headwayS', 'stopLineDistanceM',
  ]) {
    if (actual[name] === null || expected[name] === null) {
      assert.equal(actual[name], expected[name], name);
    } else {
      assert.ok(nearlyEqual(actual[name], expected[name], 1e-5), `${name}: ${actual[name]} vs ${expected[name]}`);
    }
  }
  for (const name of [
    'tick', 'classId', 'laneId', 'roadKind', 'leaderId', 'signalId',
    'signalMovementId', 'signalPhase', 'stopLineId', 'conflictId', 'ridePhase',
    'mode', 'inputSource',
  ]) {
    assert.equal(actual[name], expected[name], name);
  }
}

test('cadence, conversions and recorder defaults match the 120 Hz target contract', () => {
  assert.equal(TELEMETRY_VERSION, '291-telemetry-v1');
  assert.equal(TELEMETRY_TICK_HZ, 120);
  assert.equal(SAMPLE_CADENCE_TICKS, 6);
  assert.equal(SAMPLE_HZ, 20);
  assert.equal(SAMPLE_DENSE_BYTES, 114);
  assert.equal(RECORDER_LIMITS.defaultSamples, 4096);
  assert.equal(RECORDER_LIMITS.defaultSegments, 8);
  assert.equal(RECORDER_LIMITS.defaultBytes, 8 * 1024 * 1024);
  assert.equal(OVERFLOW_POLICIES.DROP_OLDEST, 'DROP_OLDEST');
  assert.equal(OVERFLOW_POLICIES.DROP_NEWEST, 'DROP_NEWEST');

  assert.equal(ticksToSeconds(120), 1);
  assert.equal(ticksToSeconds(6), 0.05);
  assert.equal(ticksToSeconds(0), 0);
  assert.equal(secondsToTicks(0), 0);
  assert.equal(secondsToTicks(1 / 120), 1);
  assert.equal(secondsToTicks(0.1), 12);
  assert.equal(secondsToTicks(0.1001), 13);
  assert.throws(() => ticksToSeconds(-1), RangeError);
  assert.throws(() => ticksToSeconds(1.5), RangeError);
  assert.throws(() => secondsToTicks(Number.NaN), RangeError);
  assert.throws(() => secondsToTicks(-0.1), RangeError);

  assert.equal(isSampleTick(0), true);
  assert.equal(isSampleTick(6), true);
  assert.equal(isSampleTick(120), true);
  assert.equal(isSampleTick(1), false);
  assert.equal(isSampleTick(5), false);
  assert.equal(isSampleTick(-6), false);
  assert.equal(isSampleTick(6, { anchorTick: 3 }), false);
  assert.equal(isSampleTick(9, { anchorTick: 3 }), true);
  assert.equal(isSampleTick(4, { cadenceTicks: 4 }), true);
  assert.equal(isSampleTick(4, { cadenceTicks: 0 }), false);
  assert.equal(isSampleTick('6'), false);

  const recorder = createTickRecorder();
  const stats = recorder.stats();
  assert.equal(stats.capacity, 4096);
  assert.equal(stats.overflowPolicy, 'DROP_OLDEST');
  assert.equal(stats.sampleCadenceTicks, 6);
  assert.equal(stats.sampleHz, 20);
  assert.equal(stats.memory.sampleBytes, 114);
  assert.equal(stats.memory.denseBytes, 4096 * 114);
  assert.equal(stats.memory.typedArrayBytes, 4096 * 114);
  assert.equal(stats.memory.withinBudget, true);
  assert.equal(stats.memory.budgetBytes, 8 * 1024 * 1024);
  assertFrozen(stats);
  assert.throws(() => createTickRecorder({ maxSamples: 0 }), RangeError);
  assert.throws(() => createTickRecorder({ maxSamples: 50000, maxBytes: 1024 * 1024 }), RangeError);
  assert.throws(() => createTickRecorder({ overflowPolicy: 'DROP_SOMETHING' }), TypeError);
  assert.throws(() => createTickRecorder({ nope: true }), TypeError);
});

test('recorder stores 20 Hz exact-tick samples in bounded columns and decodes every field', () => {
  const recorder = createTickRecorder({ maxSamples: 8, maxSegments: 2 });
  assert.equal(recorder.openSegment(segmentInput({ mode: 'MANUAL', openTick: 0 })).ok, true);

  const first = frame({ tick: 0 });
  const second = frame({ tick: 6 });
  const third = frame({
    tick: 12,
    laneId: null,
    roadKind: 'RESIDENTIAL',
    postedSpeedLimitMps: null,
    curveRadiusM: null,
    leaderId: null,
    leaderGapM: null,
    headwayS: null,
    signalId: null,
    signalMovementId: null,
    signalPhase: 'NONE',
    stopLineId: null,
    stopLineDistanceM: null,
    conflictId: null,
    ridePhase: 'UNKNOWN',
    wheelbaseM: null,
    trackM: null,
  });

  assert.equal(recorder.record(first), 0);
  assert.equal(recorder.record(second), 1);
  assert.equal(recorder.record(third), 2);
  assert.equal(recorder.stats().samplesRecorded, 3);
  assert.equal(recorder.stats().rowCount, 3);
  assert.equal(recorder.stats().memory.typedArrayBytes, 8 * 114);
  assert.equal(recorder.stats().memory.retainedSampleBytes, 3 * 114);

  const readFirst = recorder.readRow(0);
  assertFrozen(readFirst);
  assertRecordedFrameClose(readFirst, first);
  const readThird = recorder.readRow(2);
  assertFrozen(readThird);
  assertRecordedFrameClose(readThird, third);
  assert.equal(readThird.laneId, null);
  assert.equal(readThird.leaderId, null);
  assert.equal(readThird.signalId, null);
  assert.equal(readThird.stopLineId, null);
  assert.equal(readThird.conflictId, null);
  assert.equal(readThird.postedSpeedLimitMps, null);
  assert.equal(recorder.readRow(3), null);
  assert.equal(recorder.readRow(-1), null);
  assert.equal(recorder.readRow(1.5), null);
  assert.equal(recorder.readRetainedSamples().length, 3);

  // Off-cadence and out-of-order ticks are refused without inventing samples.
  const offCadence = recorder.recordChecked(frame({ tick: 13 }));
  assert.equal(offCadence.ok, false);
  assert.equal(offCadence.row, -1);
  assert.equal(offCadence.reason, TELEMETRY_REASONS.OFF_CADENCE);
  assert.equal(recorder.record(frame({ tick: 18 })), 3);
  const duplicateTick = recorder.recordChecked(frame({ tick: 18 }));
  assert.equal(duplicateTick.ok, false);
  assert.equal(duplicateTick.reason, TELEMETRY_REASONS.TICK_ORDER);
  assert.equal(recorder.record(frame({ tick: 12 })), -1);
  assert.equal(recorder.stats().samplesRefused, 3);
  assert.equal(recorder.stats().lastRefusal.reason, TELEMETRY_REASONS.TICK_ORDER);
  assert.equal(recorder.stats().samplesRecorded, 4);
  assert.equal(recorder.stats().rowCount, 4);

  // Sample/segment reads are frozen copies and disposal affects access only.
  const samples = recorder.readSegmentSamples(recorder.getOpenSegment().segmentId);
  assert.equal(samples.length, 4);
  assertFrozen(samples);
  assert.throws(() => { samples[0].x = 99; }, TypeError);
  const disposed = recorder.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(recorder.dispose().alreadyDisposed, true);
  assert.equal(recorder.readRow(0), null);
  assert.equal(recorder.record(frame({ tick: 24 })), -1);
  assert.equal(recorder.recordChecked(frame({ tick: 24 })).reason, TELEMETRY_REASONS.DISPOSED);
  const afterDispose = recorder.stats();
  assert.equal(afterDispose.disposed, true);
  assert.equal(afterDispose.samplesRecorded, 4);
  assert.equal(afterDispose.samplesRefused, 3);
  assert.equal(afterDispose.memory.typedArrayBytes, 0);
  assert.equal(afterDispose.memory.denseBytes, 8 * 114);
});

test('segment headers freeze identity, eligibility, close states and duplicate reporting', () => {
  const identityBase = {
    sessionId: 'session:1',
    worldEpoch: 1,
    learningEpoch: 0,
    profileId: 'profile:1',
    baseVersionId: 'base:0',
    vehicleId: 'vehicle:1',
    incarnation: 1,
    classId: 'sedan',
    inputSource: 'PLAYER',
    mode: 'LEARNING',
    engineVersion: 'engine-v1',
    mapVersion: 'map-v1',
    catalogVersion: 'catalog-v1',
    controlPreferencesVersion: 'prefs-v1',
    openTick: 0,
  };
  assert.notEqual(deriveSegmentId(identityBase, 1), deriveSegmentId(identityBase, 2));
  assert.equal(deriveSegmentId(identityBase, 1), deriveSegmentId(identityBase, 1));
  assert.notEqual(deriveSegmentId({ ...identityBase, vehicleId: 'vehicle:2' }, 1), deriveSegmentId(identityBase, 1));
  assert.throws(() => deriveSegmentId(identityBase, -1), RangeError);

  const eligibleHeader = createSegmentHeader(segmentInput({
    segmentId: 'seg:fixed:1', mode: 'LEARNING', learningEligible: true, baseVersionId: 'base:0',
  }));
  assert.equal(eligibleHeader.ok, true);
  assertFrozen(eligibleHeader.header);
  assert.equal(eligibleHeader.header.learningEligible, true);
  assert.equal(eligibleHeader.header.eligibilityReason, 'ELIGIBLE');
  assert.equal(eligibleHeader.header.state, SEGMENT_STATES.OPEN);
  assert.equal(eligibleHeader.header.closeReason, null);
  assert.equal(eligibleHeader.header.openTick, 0);

  assert.equal(createSegmentHeader(segmentInput({ mode: 'LEARNING', baseVersionId: null })).reason, 'INVALID_BASE_VERSION');
  assert.equal(createSegmentHeader(segmentInput({ mode: 'BOGUS' })).reason, 'INVALID_MODE');
  assert.equal(createSegmentHeader(segmentInput({ inputSource: 'BOGUS' })).reason, 'INVALID_INPUT_SOURCE');
  assert.equal(createSegmentHeader(segmentInput({ learningEligible: 'yes' })).reason, 'INVALID_LEARNING_ELIGIBILITY');
  assert.equal(createSegmentHeader(segmentInput({ extra: 1 })).reason, 'UNKNOWN_FIELD');
  assert.equal(createSegmentHeader(segmentInput({ openTick: -1 })).reason, 'INVALID_TICK');
  assert.equal(createSegmentHeader(null).reason, 'NON_PLAIN_OBJECT');

  let getterCalls = 0;
  const withAccessor = segmentInput();
  Object.defineProperty(withAccessor, 'sessionId', {
    enumerable: true,
    get() { getterCalls += 1; return 'session:telemetry'; },
  });
  assert.equal(createSegmentHeader(withAccessor).reason, 'ACCESSOR_FIELD');
  assert.equal(getterCalls, 0, 'validation must not invoke accessors');

  assert.equal(segmentChangeReason(
    { ...identityBase, mode: 'MANUAL' },
    { ...identityBase, mode: 'LEARNING' },
  ), SEGMENT_CLOSE_REASONS.MODE_CHANGE);
  assert.equal(segmentChangeReason(identityBase, { ...identityBase, vehicleId: 'vehicle:2' }), SEGMENT_CLOSE_REASONS.VEHICLE_SWITCH);
  assert.equal(segmentChangeReason(identityBase, { ...identityBase, profileId: 'profile:2' }), SEGMENT_CLOSE_REASONS.PROFILE_CHANGE);
  assert.equal(segmentChangeReason(identityBase, { ...identityBase, worldEpoch: 2 }), SEGMENT_CLOSE_REASONS.WORLD_CHANGE);
  assert.equal(segmentChangeReason(identityBase, { ...identityBase, controlPreferencesVersion: 'prefs-v2' }), SEGMENT_CLOSE_REASONS.ASSIST_CHANGE);
  assert.equal(segmentChangeReason(identityBase, identityBase), null);

  const recorder = createTickRecorder({ maxSamples: 8, maxSegments: 3 });
  // MANUAL never becomes learning-eligible even when requested.
  const openedManual = recorder.openSegment(segmentInput({ mode: 'MANUAL', learningEligible: true, openTick: 0 }));
  assert.equal(openedManual.ok, true);
  assert.equal(openedManual.segment.learningEligible, false);
  assert.equal(openedManual.segment.eligibilityReason, 'MODE_NOT_LEARNING');
  assert.equal(openedManual.segment.inputSource, 'PLAYER');
  assert.equal(openedManual.segment.profileId, 'city-profile');
  assert.equal(openedManual.segment.worldEpoch, 2);
  assert.equal(openedManual.segment.engineVersion, 'engine-v1');
  assert.equal(openedManual.segment.controlPreferencesVersion, 'prefs-v1');

  recorder.record(frame({ tick: 0 }));
  // Opening a new segment closes the previous at the same accepted tick with default MODE_CHANGE.
  const openedLearning = recorder.openSegment(segmentInput({
    mode: 'LEARNING',
    learningEligible: true,
    openTick: 6,
    segmentId: 'seg:learning:1',
  }));
  assert.equal(openedLearning.ok, true);
  assert.equal(openedLearning.closedSegment.segmentId, openedManual.segment.segmentId);
  assert.equal(openedLearning.closedSegment.state, SEGMENT_STATES.CLOSED);
  assert.equal(openedLearning.closedSegment.closeReason, SEGMENT_CLOSE_REASONS.MODE_CHANGE);
  assert.equal(openedLearning.closedSegment.closeTick, 6);
  assert.equal(openedLearning.segment.learningEligible, true);
  assert.equal(openedLearning.segment.eligibilityReason, 'ELIGIBLE');

  // Duplicate explicit segment ID is refused without closing the current open segment.
  const duplicate = recorder.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 12, segmentId: 'seg:learning:1',
  }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'DUPLICATE_SEGMENT_ID');
  assert.equal(duplicate.duplicate, true);
  assert.equal(recorder.getOpenSegment().segmentId, 'seg:learning:1');
  assert.equal(recorder.stats().duplicateSegments, 1);

  // Ineligible LEARNING is recorded explicitly and refused for learning access.
  const ineligible = recorder.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: false, openTick: 12, segmentId: 'seg:learning:ineligible',
  }));
  assert.equal(ineligible.ok, true);
  assert.equal(ineligible.segment.learningEligible, false);
  assert.equal(ineligible.segment.eligibilityReason, 'HOST_NOT_ELIGIBLE');
  assert.equal(recorder.stats().ineligibleSegments >= 2, true);
  assert.equal(recorder.stats().eligibleSegments, 1);

  const readIneligible = recorder.readClosedSegment('seg:learning:1', { requireLearningEligible: true });
  assert.equal(readIneligible.ok, true);
  assert.equal(readIneligible.samples, null);
  assert.equal(readIneligible.eligibleForLearning, true);
  assert.equal(readIneligible.segment.sampleCount, 0);
  const ineligibleOpen = recorder.readClosedSegment('seg:learning:ineligible');
  assert.equal(ineligibleOpen.reason, TELEMETRY_REASONS.SEGMENT_NOT_CLOSED);
  assert.equal(recorder.closeSegment(SEGMENT_CLOSE_REASONS.RETURN_TO_AUTO, 12).ok, true);
  const readIneligibleClosed = recorder.readClosedSegment('seg:learning:ineligible', {
    requireLearningEligible: true,
  });
  assert.equal(readIneligibleClosed.ok, false);
  assert.equal(readIneligibleClosed.reason, TELEMETRY_REASONS.SEGMENT_INELIGIBLE);
  assert.equal(readIneligibleClosed.learningEligible, false);
  assert.equal(readIneligibleClosed.eligibilityReason, 'HOST_NOT_ELIGIBLE');

  const closedManual = recorder.readClosedSegment(openedManual.segment.segmentId, {
    includeSamples: true,
    requireLearningEligible: true,
  });
  assert.equal(closedManual.ok, false);
  assert.equal(closedManual.reason, TELEMETRY_REASONS.SEGMENT_INELIGIBLE);

  // INCOMPLETE state is distinct from CLOSED and refuses learning access.
  assert.equal(recorder.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 18, segmentId: 'seg:incomplete:1',
  })).ok, true);
  recorder.record(frame({ tick: 18, mode: 'LEARNING' }));
  const incomplete = recorder.incompleteSegment(undefined, 18);
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.segment.state, SEGMENT_STATES.INCOMPLETE);
  assert.equal(incomplete.segment.closeReason, SEGMENT_CLOSE_REASONS.INCOMPLETE);
  const readIncomplete = recorder.readClosedSegment('seg:incomplete:1', { requireLearningEligible: true });
  assert.equal(readIncomplete.ok, false);
  assert.equal(readIncomplete.reason, TELEMETRY_REASONS.SEGMENT_INCOMPLETE);

  // Retained segments cap evicts the oldest record but keeps cumulative counters.
  assert.equal(recorder.stats().retainedSegments, 3);
  assert.equal(recorder.stats().segmentsEvicted >= 1, true);
  assert.equal(recorder.readClosedSegment(openedManual.segment.segmentId).reason, TELEMETRY_REASONS.SEGMENT_NOT_FOUND);
  assert.equal(recorder.stats().segmentsOpened, 4);

  // Closing without an open segment is explicit.
  assert.equal(recorder.closeSegment(SEGMENT_CLOSE_REASONS.SHUTDOWN, 24).reason, TELEMETRY_REASONS.NO_OPEN_SEGMENT);
  assert.equal(recorder.incompleteSegment('BOGUS', 24).reason, 'INVALID_CLOSE_REASON');

  // New segments must open at or after the last recorded sample tick and
  // close ticks cannot precede the last recorded sample.
  const orderRecorder = createTickRecorder({ maxSamples: 8 });
  orderRecorder.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 0, segmentId: 'seg:order:a',
  }));
  assert.equal(orderRecorder.record(frame({ tick: 0, mode: 'LEARNING' })), 0);
  assert.equal(orderRecorder.record(frame({ tick: 6, mode: 'LEARNING' })), 1);
  assert.equal(orderRecorder.record(frame({ tick: 12, mode: 'LEARNING' })), 2);
  const backwards = orderRecorder.openSegment(segmentInput({
    mode: 'MANUAL', openTick: 0, segmentId: 'seg:order:b',
  }));
  assert.equal(backwards.ok, false);
  assert.equal(backwards.reason, TELEMETRY_REASONS.TICK_ORDER);
  assert.equal(orderRecorder.getOpenSegment().segmentId, 'seg:order:a');
  assert.equal(orderRecorder.closeSegment(SEGMENT_CLOSE_REASONS.SHUTDOWN, 6).reason, TELEMETRY_REASONS.TICK_ORDER);
  assert.equal(orderRecorder.closeSegment(SEGMENT_CLOSE_REASONS.SHUTDOWN, 12).ok, true);
  assert.equal(orderRecorder.getOpenSegment(), null);
  assert.equal(orderRecorder.readClosedSegment('seg:order:a').segment.closeTick, 12);
  assert.equal(orderRecorder.openSegment(segmentInput({
    mode: 'MANUAL', openTick: 12, segmentId: 'seg:order:b',
  })).ok, true);
  assert.equal(orderRecorder.record(frame({ tick: 18, mode: 'MANUAL' })), 3);

  const closedEligible = recordCloseWithSamples();
  function recordCloseWithSamples() {
    const local = createTickRecorder({ maxSamples: 8 });
    local.openSegment(segmentInput({
      mode: 'LEARNING', learningEligible: true, openTick: 0, segmentId: 'seg:learning:closed',
    }));
    assert.equal(local.record(frame({ tick: 0, mode: 'LEARNING' })), 0);
    assert.equal(local.record(frame({ tick: 6, mode: 'LEARNING' })), 1);
    assert.equal(local.closeSegment(SEGMENT_CLOSE_REASONS.RIDE_COMPLETED, 6).ok, true);
    const read = local.readClosedSegment('seg:learning:closed', {
      includeSamples: true,
      requireLearningEligible: true,
    });
    assert.equal(read.ok, true);
    assert.equal(read.eligibleForLearning, true);
    assert.equal(read.samples.length, 2);
    assert.equal(read.samples[0].tick, 0);
    assert.equal(read.samples[1].tick, 6);
    assert.equal(read.segment.sampleCount, 2);
    assert.equal(read.segment.samplesTruncated, false);
    assertFrozen(read);
    return read;
  }
  assert.equal(closedEligible.samples[1].mode, 'LEARNING');
});

test('recorder validates frame shape, enum/identity facts, segment consistency and bounded identity tables', () => {
  const recorder = createTickRecorder({ maxSamples: 4 });
  assert.equal(recorder.record(frame({ tick: 0 })), -1);
  assert.equal(recorder.stats().lastRefusal.reason, TELEMETRY_REASONS.NO_OPEN_SEGMENT);
  recorder.openSegment(segmentInput({ mode: 'MANUAL' }));
  assert.equal(recorder.record(frame({ tick: 0 })), 0);

  const cases = [
    [frame({ tick: 6, mode: 'LEARNING' }), TELEMETRY_REASONS.MODE_MISMATCH],
    [frame({ tick: 6, inputSource: 'AUTONOMY' }), TELEMETRY_REASONS.INPUT_SOURCE_MISMATCH],
    [frame({ tick: 6, classId: 'compact' }), TELEMETRY_REASONS.CLASS_MISMATCH],
    [frame({ tick: 6, classMaxAcceleration: 0 }), TELEMETRY_REASONS.INVALID_CAPABILITY],
    [frame({ tick: 6, classMaxBraking: Number.NaN }), TELEMETRY_REASONS.INVALID_CAPABILITY],
    [frame({ tick: 6, x: Number.POSITIVE_INFINITY }), TELEMETRY_REASONS.INVALID_FIELD],
    [frame({ tick: 6, roadKind: 'MOON' }), TELEMETRY_REASONS.INVALID_ROAD_KIND],
    [frame({ tick: 6, signalPhase: 'BLUE' }), TELEMETRY_REASONS.INVALID_SIGNAL_PHASE],
    [frame({ tick: 6, ridePhase: 'FLYING' }), TELEMETRY_REASONS.INVALID_RIDE_PHASE],
    [frame({ tick: 6, extra: 1 }), TELEMETRY_REASONS.UNKNOWN_FIELD],
    [frame({ tick: 6, rawInput: { gas: 0.5 } }), TELEMETRY_REASONS.MISSING_FIELD],
    [frame({ tick: 6, command: { gas: 0.5, brake: 0, turn: 0, handbrake: 0, extra: 1 } }), TELEMETRY_REASONS.UNKNOWN_FIELD],
    [frame({ tick: 6, leaderId: null }), TELEMETRY_REASONS.MISSING_FIELD],
    [frame({ tick: 6, signalId: null }), TELEMETRY_REASONS.MISSING_FIELD],
    [frame({ tick: 6, stopLineId: null }), TELEMETRY_REASONS.MISSING_FIELD],
    [frame({ tick: 6, leaderGapM: -1 }), TELEMETRY_REASONS.INVALID_FIELD],
    [frame({ tick: -6 }), TELEMETRY_REASONS.INVALID_TICK],
    [frame({ tick: 6, position: 1 }), TELEMETRY_REASONS.UNKNOWN_FIELD],
    [null, TELEMETRY_REASONS.NON_PLAIN_OBJECT],
    [[], TELEMETRY_REASONS.NON_PLAIN_OBJECT],
  ];
  for (const [input, reason] of cases) {
    const result = recorder.recordChecked(input);
    assert.equal(result.ok, false, reason);
    assert.equal(result.reason, reason, `expected ${reason}, got ${result.reason}`);
    assert.equal(result.row, -1);
  }
  assert.equal(recorder.stats().samplesRecorded, 1);
  assert.equal(recorder.stats().rowCount, 1);

  let getterCalls = 0;
  const accessorFrame = frame({ tick: 6 });
  Object.defineProperty(accessorFrame, 'speed', {
    enumerable: true,
    get() { getterCalls += 1; return 1; },
  });
  assert.equal(recorder.recordChecked(accessorFrame).reason, TELEMETRY_REASONS.ACCESSOR_FIELD);
  assert.equal(getterCalls, 0);

  const symbolFrame = frame({ tick: 6 });
  symbolFrame[Symbol('extra')] = true;
  assert.equal(recorder.recordChecked(symbolFrame).reason, TELEMETRY_REASONS.SYMBOL_FIELD);

  // Close tick cannot precede the last recorded sample tick.
  assert.equal(recorder.closeSegment('SHUTDOWN', 0 - 6).ok, false);
  assert.equal(recorder.closeSegment('SHUTDOWN', -6).reason, 'INVALID_TICK');

  // Bounded identity table refuses additions beyond 255 identities.
  const identityRecorder = createTickRecorder({ maxSamples: 1024 });
  identityRecorder.openSegment(segmentInput({ mode: 'MANUAL', openTick: 0 }));
  let lastRow = -1;
  for (let index = 0; index < 256; index += 1) {
    lastRow = identityRecorder.record(frame({ tick: index * 6, laneId: `lane:${index}` }));
  }
  assert.equal(lastRow, -1);
  assert.equal(identityRecorder.stats().lastRefusal.reason, TELEMETRY_REASONS.IDENTITY_LIMIT);
  assert.equal(identityRecorder.stats().samplesRefused, 1);
  assert.equal(identityRecorder.stats().retainedRows, 255);
  assert.equal(identityRecorder.stats().memory.identityEntries.lanes, 255);
  assert.equal(identityRecorder.stats().memory.withinBudget, true);
});

test('DROP_NEWEST and DROP_OLDEST overflow policies are explicit, bounded and countable', () => {
  const newest = createTickRecorder({ maxSamples: 2, overflowPolicy: OVERFLOW_POLICIES.DROP_NEWEST });
  newest.openSegment(segmentInput({ mode: 'MANUAL' }));
  assert.equal(newest.record(frame({ tick: 0 })), 0);
  assert.equal(newest.record(frame({ tick: 6 })), 1);
  const refused = newest.recordChecked(frame({ tick: 12, speed: 99 }));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, TELEMETRY_REASONS.OVERFLOW_DROP_NEWEST);
  assert.equal(refused.row, -1);
  assert.equal(refused.dropped, true);
  assert.equal(newest.record(frame({ tick: 18 })), -1);
  assert.equal(newest.stats().droppedNewest, 2);
  assert.equal(newest.stats().droppedOldest, 0);
  assert.equal(newest.stats().overflowEvents, 2);
  assert.equal(newest.stats().rowCount, 2);
  assert.equal(newest.readRow(0).tick, 0);
  assert.equal(newest.readRow(1).tick, 6);
  assert.equal(newest.readRow(2), null);
  assert.equal(newest.stats().lastDrop.reason, TELEMETRY_REASONS.OVERFLOW_DROP_NEWEST);
  assert.equal(newest.stats().lastDrop.policy, 'DROP_NEWEST');
  assert.equal(newest.stats().memory.typedArrayBytes, 2 * 114);

  const oldest = createTickRecorder({ maxSamples: 2, overflowPolicy: OVERFLOW_POLICIES.DROP_OLDEST });
  oldest.openSegment(segmentInput({ mode: 'MANUAL' }));
  assert.equal(oldest.record(frame({ tick: 0, speed: 10 })), 0);
  assert.equal(oldest.record(frame({ tick: 6, speed: 11 })), 1);
  const overflowed = oldest.recordChecked(frame({ tick: 12, speed: 12 }));
  assert.equal(overflowed.ok, true);
  assert.equal(overflowed.row, 2);
  assert.equal(overflowed.droppedOldest, true);
  assert.equal(overflowed.evictedRow, 0);
  assert.equal(oldest.record(frame({ tick: 18, speed: 13 })), 3);
  assert.equal(oldest.stats().baseRow, 2);
  assert.equal(oldest.stats().nextRow, 4);
  assert.equal(oldest.stats().rowCount, 2);
  assert.equal(oldest.stats().droppedOldest, 2);
  assert.equal(oldest.stats().droppedNewest, 0);
  assert.equal(oldest.stats().overflowEvents, 2);
  assert.equal(oldest.readRow(0), null);
  assert.equal(oldest.readRow(1), null);
  assert.equal(oldest.readRow(2).tick, 12);
  assert.equal(oldest.readRow(3).tick, 18);
  assert.equal(oldest.stats().lastDrop.droppedOldest, true);
  assert.equal(oldest.stats().lastDrop.evictedRow, 1);
  assert.equal(oldest.stats().memory.retainedSampleBytes, 2 * 114);

  const segmentSamples = oldest.readSegmentSamples(oldest.getOpenSegment().segmentId);
  assert.equal(segmentSamples.length, 2);
  assert.equal(segmentSamples[0].tick, 12);
  assert.equal(oldest.getOpenSegment().sampleCount, 4);
  assert.equal(oldest.getOpenSegment().retainedSampleCount, 2);
  assert.equal(oldest.getOpenSegment().samplesTruncated, true);
});

test('artifact filter keeps only the usable pre-artifact prefix and never silently completes', () => {
  const samples = [0, 6, 12, 18].map((tick) => ({ tick, value: tick / 6 }));
  const complete = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples,
    artifacts: [],
    eligible: true,
  });
  assert.equal(complete.ok, true);
  assertFrozen(complete);
  assert.equal(complete.degree, 'COMPLETE');
  assert.equal(complete.reason, ARTIFACT_WINDOW_REASONS.NO_ARTIFACT);
  assert.equal(complete.prefix.usable, true);
  assert.equal(complete.prefix.artifactFree, true);
  assert.equal(complete.prefix.evidenceUsable, true);
  assert.equal(complete.prefix.sampleCount, 4);
  assert.equal(complete.prefix.fromTick, 0);
  assert.equal(complete.prefix.toTick, 18);
  assert.equal(complete.prefix.durationTicks, 18);
  assertClose(complete.prefix.durationSeconds, 0.15, 1e-12);
  assert.equal(complete.suppressed, null);
  assert.equal(complete.window.spanTicks, 18);
  assert.equal(complete.evidenceUsable, true);

  const partial = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples,
    eligible: true,
    artifacts: [
      {
        kind: 'COLLISION',
        artifactId: 'collision:1',
        tick: 12,
        incidentId: 'incident:1',
        impulseNs: 1500,
        otherEntityId: 'vehicle:2',
      },
    ],
  });
  assert.equal(partial.degree, 'PARTIAL');
  assert.equal(partial.reason, ARTIFACT_WINDOW_REASONS.ARTIFACT_PREFIX_USABLE);
  assert.equal(partial.firstArtifact.kind, ARTIFACT_KINDS.COLLISION);
  assert.equal(partial.firstArtifact.artifactId, 'collision:1');
  assert.equal(partial.prefix.sampleCount, 2);
  assert.equal(partial.prefix.fromTick, 0);
  assert.equal(partial.prefix.toTick, 6);
  assert.equal(partial.prefix.evidenceUsable, true);
  assert.equal(partial.prefix.samples.length, 2);
  assert.equal(partial.suppressed.fromTick, 12);
  assert.equal(partial.suppressed.toTick, 18);
  assert.deepEqual(partial.suppressed.artifactIds, ['collision:1']);
  assert.deepEqual(partial.causes, ['COLLISION']);
  assert.equal(partial.evidenceUsable, true);

  // Artifact active at window start suppresses the whole window.
  const suppressed = classifyArtifactWindow({
    startTick: 12,
    endTick: 18,
    samples: samples.filter((sample) => sample.tick >= 12),
    eligible: true,
    artifacts: [{
      kind: 'PAUSE',
      artifactId: 'pause:1',
      tick: 6,
      endTick: 24,
      source: 'FOCUS_LOST',
    }],
  });
  assert.equal(suppressed.degree, 'TRUNCATED');
  assert.equal(suppressed.reason, ARTIFACT_WINDOW_REASONS.SUPPRESSED_AT_START);
  assert.equal(suppressed.prefix.usable, false);
  assert.equal(suppressed.prefix.sampleCount, 0);
  assert.equal(suppressed.prefix.evidenceUsable, false);
  assert.equal(suppressed.evidenceUsable, false);
  assert.equal(suppressed.suppressed.fromTick, 12);

  // Artifact after window start but before the first sample: no usable prefix.
  const noPrefix = classifyArtifactWindow({
    startTick: 0,
    endTick: 24,
    samples: samples.filter((sample) => sample.tick <= 12).map((sample) => ({ ...sample, tick: sample.tick + 12 })),
    artifacts: [{ kind: 'TELEPORT', artifactId: 'teleport:1', tick: 6, operationId: 'op:1' }],
  });
  assert.equal(noPrefix.degree, 'TRUNCATED');
  assert.equal(noPrefix.reason, ARTIFACT_WINDOW_REASONS.NO_USABLE_PREFIX);
  assert.equal(noPrefix.prefix.usable, false);

  // An artifact that ended before the window is irrelevant.
  const endedBefore = classifyArtifactWindow({
    startTick: 12,
    endTick: 18,
    samples: samples.filter((sample) => sample.tick >= 12),
    artifacts: [{ kind: 'PAUSE', artifactId: 'pause:old', tick: 0, endTick: 6 }],
  });
  assert.equal(endedBefore.degree, 'COMPLETE');

  // Ineligible windows keep their prefix copy but never mark it evidence-usable.
  const ineligible = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples,
    eligible: false,
    artifacts: [{ kind: 'COLLISION', artifactId: 'collision:2', tick: 12 }],
  });
  assert.equal(ineligible.degree, 'PARTIAL');
  assert.equal(ineligible.prefix.usable, true);
  assert.equal(ineligible.prefix.evidenceUsable, false);
  assert.equal(ineligible.evidenceUsable, false);

  // Missing observations / incomplete sources fail closed.
  const empty = classifyArtifactWindow({ startTick: 0, endTick: 18, samples: [], artifacts: [] });
  assert.equal(empty.degree, 'TRUNCATED');
  assert.equal(empty.reason, ARTIFACT_WINDOW_REASONS.EMPTY_WINDOW);
  assert.equal(empty.evidenceUsable, false);

  const incomplete = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples,
    artifacts: [],
    incompleteSource: true,
  });
  assert.equal(incomplete.degree, 'PARTIAL');
  assert.equal(incomplete.reason, ARTIFACT_WINDOW_REASONS.INCOMPLETE_SOURCE);
  assert.equal(incomplete.incompleteSource, true);
  assert.equal(incomplete.prefix.evidenceUsable, false);
  assert.equal(incomplete.causes.includes('INCOMPLETE_SOURCE'), true);

  const missing = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples,
    artifacts: [],
    expectedSampleCount: 5,
  });
  assert.equal(missing.degree, 'PARTIAL');
  assert.equal(missing.reason, ARTIFACT_WINDOW_REASONS.MISSING_SAMPLES);
  assert.equal(missing.missingSamples, true);
  assert.equal(missing.prefix.evidenceUsable, false);

  // Invalid inputs are refused explicitly.
  assert.equal(classifyArtifactWindow({
    startTick: 6,
    endTick: 0,
    samples: [],
    artifacts: [],
  }).reason, ARTIFACT_REASONS.INVALID_WINDOW);
  assert.equal(classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples: [{ tick: 6 }, { tick: 6 }],
    artifacts: [],
  }).reason, ARTIFACT_REASONS.INVALID_SAMPLES);
  assert.equal(classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples: [{ tick: 24 }],
    artifacts: [],
  }).reason, ARTIFACT_REASONS.INVALID_SAMPLES);
  assert.equal(classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples: [],
    artifacts: [{ kind: 'COLLISION', artifactId: 'c', tick: 6 }, { kind: 'COLLISION', artifactId: 'c', tick: 12 }],
  }).reason, ARTIFACT_REASONS.DUPLICATE_ARTIFACT_ID);
  assert.equal(classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples: [],
    artifacts: [{ kind: 'BOGUS', artifactId: 'c', tick: 6 }],
  }).reason, ARTIFACT_REASONS.INVALID_KIND);
  assert.equal(classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    samples: [],
    artifacts: [{ kind: 'COLLISION', artifactId: 'c', tick: 6, endTick: 3 }],
  }).reason, ARTIFACT_REASONS.INVALID_END_TICK);
  assert.equal(classifyArtifactWindow({ startTick: 0, endTick: 18, samples: [], artifacts: 'none' }).reason, ARTIFACT_REASONS.INVALID_FIELD);
});

test('artifact filter factory deduplicates, bounds, snapshots/restores and disposes explicitly', () => {
  const filter = createArtifactFilter({ maxArtifacts: 16 });
  const added = filter.addArtifact({
    kind: 'TELEPORT',
    artifactId: 'teleport:1',
    tick: 12,
    endTick: 18,
    operationId: 'op:42',
    mapId: 'map:1',
    laneId: 'lane:3',
    validatedTick: 12,
    mode: 'MANUAL',
    pointX: 10.5,
    pointZ: -4.25,
  });
  assert.equal(added.ok, true);
  assertFrozen(added.artifact);
  assert.equal(filter.addArtifact({ kind: 'TELEPORT', artifactId: 'teleport:1', tick: 18 }).reason, 'DUPLICATE_ARTIFACT_ID');
  assert.equal(filter.stats().duplicates, 1);
  assert.equal(filter.addArtifact({ kind: 'COLLISION', artifactId: 'bad tick', tick: -1 }).reason, ARTIFACT_REASONS.INVALID_TICK);
  assert.equal(filter.stats().refused, 1);
  assert.equal(filter.addArtifact({ kind: 'COLLISION', artifactId: 'c:limit', tick: 0 }).ok, true);
  for (let index = 2; index < 16; index += 1) {
    assert.equal(filter.addArtifact({ kind: 'INCOMPLETE_SAMPLE', artifactId: `incomplete:${index}`, tick: index * 6 }).ok, true);
  }
  const over = filter.addArtifact({ kind: 'INCOMPLETE_SAMPLE', artifactId: 'incomplete:over', tick: 120 });
  assert.equal(over.ok, false);
  assert.equal(over.reason, ARTIFACT_REASONS.ARTIFACT_LIMIT);
  assert.equal(over.maxArtifacts, 16);
  assert.equal(filter.stats().limitRejections, 1);
  assert.equal(filter.stats().retainedArtifacts, 16);
  assertFrozen(filter.stats());
  assert.equal(filter.listArtifacts().length, 16);

  const evaluated = filter.evaluate({
    startTick: 0,
    endTick: 24,
    eligible: true,
    samples: [{ tick: 0 }, { tick: 6 }, { tick: 12 }, { tick: 18 }, { tick: 24 }],
  });
  // The earliest artifact is c:limit at tick 0, before any usable sample.
  assert.equal(evaluated.degree, 'TRUNCATED');
  assert.equal(evaluated.reason, ARTIFACT_WINDOW_REASONS.SUPPRESSED_AT_START);
  assert.equal(evaluated.firstArtifact.artifactId, 'c:limit');
  assert.equal(evaluated.firstArtifact.kind, 'COLLISION');
  assert.equal(evaluated.firstArtifact.tick, 0);
  assert.equal(evaluated.prefix.usable, false);
  assert.equal(evaluated.suppressed.artifactIds.includes('teleport:1'), true);

  const laterWindow = filter.evaluate({
    startTick: 24,
    endTick: 30,
    eligible: true,
    samples: [{ tick: 24 }, { tick: 30 }],
  });
  // Artifacts at tick 12..24 overlap tick 24 only at the first sample; no prefix.
  assert.equal(laterWindow.degree, 'TRUNCATED');
  assert.equal(laterWindow.reason, ARTIFACT_WINDOW_REASONS.SUPPRESSED_AT_START);

  const snapshot = filter.snapshot();
  const restored = createArtifactFilter({ maxArtifacts: 16 });
  assert.equal(restored.restore(snapshot).ok, true);
  assertCanonicalEqual(restored.snapshot(), snapshot, 'artifact filter snapshot round-trip');
  assert.equal(restored.stats().duplicates, 1);
  assert.equal(restored.stats().refused, 1);
  assert.equal(restored.addArtifact({ kind: 'COLLISION', artifactId: 'teleport:1', tick: 0 }).reason, 'DUPLICATE_ARTIFACT_ID');

  const bad = createArtifactFilter({ maxArtifacts: 16 });
  assert.equal(bad.restore({ ...snapshot, version: 'other' }).reason, ARTIFACT_REASONS.INVALID_SNAPSHOT);
  assert.equal(bad.restore({
    ...snapshot,
    config: { maxArtifacts: 32 },
  }).reason, ARTIFACT_REASONS.INVALID_SNAPSHOT);
  assert.equal(bad.restore({
    ...snapshot,
    artifacts: [
      { kind: 'COLLISION', artifactId: 'dup', tick: 0 },
      { kind: 'COLLISION', artifactId: 'dup', tick: 6 },
    ],
  }).reason, ARTIFACT_REASONS.INVALID_SNAPSHOT);
  assert.equal(bad.stats().retainedArtifacts, 0, 'failed restore must be atomic');

  assert.equal(filter.dispose().ok, true);
  assert.equal(filter.dispose().alreadyDisposed, true);
  assert.equal(filter.evaluate({ startTick: 0, endTick: 6, samples: [] }).reason, ARTIFACT_REASONS.DISPOSED);
  assert.equal(filter.addArtifact({ kind: 'COLLISION', artifactId: 'x', tick: 0 }).reason, ARTIFACT_REASONS.DISPOSED);
  assert.equal(filter.stats().accepted >= 16, true);
  assert.equal(filter.stats().disposed, true);
  assert.throws(() => createArtifactFilter({ maxArtifacts: 2 }), RangeError);
  assert.throws(() => createArtifactFilter({ other: true }), TypeError);
});

test('normalizer divides by own class ceilings, reports p90/raw/intent features and refuses missing data', () => {
  const samples = [
    requestSample(0, 1, -1, 0.5),
    requestSample(6, 2, -2, 1),
    requestSample(12, 3, -3, 1.5),
    requestSample(18, 4, -4, 2),
  ];
  const caps = normalizeCaps({ classId: 'sedan', classMaxAcceleration: 4, classMaxBraking: 8, classMaxLateralAcceleration: 10 });
  const normalized = normalizeTelemetryWindow({
    completeness: COMPLETENESS_DEGREES.COMPLETE,
    eligibility: 'FREE_TRAFFIC',
    classCapabilities: caps,
    samples,
  });
  assert.equal(normalized.ok, true);
  assertFrozen(normalized);
  assert.equal(normalized.status, NORMALIZATION_STATUS.NORMALIZED);
  assert.equal(normalized.reason, null);
  assert.equal(normalized.eligibility.label, 'FREE_TRAFFIC');
  assert.equal(normalized.eligibility.class, ELIGIBILITY_CLASSES.ELIGIBLE);
  assert.equal(normalized.classId, 'sedan');
  assert.equal(normalized.sampleCount, 4);
  assert.equal(normalized.fromTick, 0);
  assert.equal(normalized.toTick, 18);
  assert.equal(normalized.durationTicks, 18);
  assertClose(normalized.durationSeconds, 0.15, 1e-12);
  const feature = normalized.feature;
  assertClose(feature.p90.accelerationFraction, 1, 1e-12);
  assertClose(feature.p90.decelerationFraction, 0.5, 1e-12);
  assertClose(feature.p90.lateralFraction, 0.2, 1e-12);
  assertClose(feature.intentFractions.accelerationFraction, 1, 1e-12);
  assertClose(feature.intentFractions.decelerationFraction, 0.5, 1e-12);
  assertClose(feature.intentFractions.lateralFraction, 0.2, 1e-12);
  assertClose(feature.rawSi.accelerationMps2, 4, 1e-12);
  assertClose(feature.rawSi.decelerationMps2, 4, 1e-12);
  assertClose(feature.rawSi.lateralAccelerationMps2, 2, 1e-12);
  assertClose(feature.aggressiveness, 1, 1e-12);
  assert.equal(feature.capabilityLimited, false);
  assert.deepEqual(feature.limitingChannels, []);
  assert.equal(feature.preferenceUsable, true);
  assert.equal(feature.evidenceUse, 'PREFERENCE');
  assert.equal(feature.channels.acceleration.sampleCount, 4);
  assert.equal(feature.channels.acceleration.saturatedSampleCount, 1);
  assert.equal(feature.channels.acceleration.longestSaturationTicks, 6);

  // Sustained saturation is a lower bound, never a preference value.
  const limited = normalizeTelemetryWindow({
    completeness: 'COMPLETE',
    eligibility: 'FREE_TRAFFIC',
    classCapabilities: caps,
    samples: [requestSample(0, 4, 0, 1), requestSample(6, 4, 0, 1)],
  });
  assert.equal(limited.ok, true);
  assert.equal(limited.status, NORMALIZATION_STATUS.CAPABILITY_LIMITED);
  assert.equal(limited.feature.capabilityLimited, true);
  assert.deepEqual(limited.feature.limitingChannels, ['acceleration']);
  assert.equal(limited.feature.preferenceUsable, false);
  assert.equal(limited.feature.evidenceUse, 'LOWER_BOUND_ONLY');
  assertClose(limited.feature.p90.accelerationFraction, 1, 1e-12);
  assert.equal(limited.feature.channels.acceleration.longestSaturationTicks, 12);

  // Ineligible labels refuse with closed reasons and no feature.
  for (const label of ['LEADER', 'BLOCKED_GREEN', 'MECHANICAL_LIMIT', 'IMPACT', 'PAUSE', 'FOCUS_LOST', 'MANUAL_SEGMENT', 'AUTO_SEGMENT', 'NOT_OBSERVABLE']) {
    const refused = normalizeTelemetryWindow({
      completeness: 'COMPLETE',
      eligibility: label,
      classCapabilities: caps,
      samples,
    });
    assert.equal(refused.ok, false, label);
    assert.equal(refused.status, 'REFUSED');
    assert.equal(refused.reason, NORMALIZATION_REASONS.WINDOW_INELIGIBLE, label);
    assert.equal(refused.feature, null);
  }
  assert.equal(ELIGIBILITY_LABELS.FREE_TRAFFIC.class, 'ELIGIBLE');
  assert.equal(ELIGIBILITY_LABELS.LEADER.class, 'EXTERNAL_CONSTRAINT');
  assert.equal(ELIGIBILITY_LABELS.PAUSE.class, 'EXCLUDED');
  assert.equal(normalizeTelemetryWindow({
    completeness: 'COMPLETE', eligibility: 'UNKNOWN_LABEL', classCapabilities: caps, samples,
  }).reason, NORMALIZATION_REASONS.INVALID_ELIGIBILITY);
  assert.equal(normalizeTelemetryWindow({
    completeness: 'COMPLETE', eligibility: { label: 'FREE_TRAFFIC', class: 'EXCLUDED' }, classCapabilities: caps, samples,
  }).reason, NORMALIZATION_REASONS.INVALID_ELIGIBILITY);

  // Truncated / uncertified partial windows are refused.
  assert.equal(normalizeTelemetryWindow({
    completeness: 'TRUNCATED', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples,
  }).reason, NORMALIZATION_REASONS.WINDOW_TRUNCATED);
  assert.equal(normalizeTelemetryWindow({
    completeness: 'PARTIAL', prefixUsable: false, eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples,
  }).reason, NORMALIZATION_REASONS.WINDOW_PARTIAL);
  const certifiedPartial = normalizeTelemetryWindow({
    completeness: 'PARTIAL', prefixUsable: true, eligibility: 'FREE_TRAFFIC', classCapabilities: caps,
    samples: samples.slice(0, 3),
  });
  assert.equal(certifiedPartial.ok, true);
  assert.equal(certifiedPartial.sampleCount, 3);

  // Normalization consumes a filtered window and keeps only its prefix.
  const filtered = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    eligible: true,
    samples,
    artifacts: [{ kind: 'COLLISION', artifactId: 'collision:9', tick: 12 }],
  });
  const fromFilter = normalizeTelemetryWindow({
    filteredWindow: filtered,
    eligibility: 'FREE_TRAFFIC',
    classCapabilities: caps,
  });
  assert.equal(fromFilter.ok, true);
  assert.equal(fromFilter.sampleCount, 2);
  assert.equal(fromFilter.toTick, 6);
  assertClose(fromFilter.feature.p90.accelerationFraction, 0.5, 1e-12);
  assertClose(fromFilter.feature.p90.decelerationFraction, 0.25, 1e-12);
  const truncatedFiltered = classifyArtifactWindow({
    startTick: 0,
    endTick: 18,
    eligible: true,
    samples,
    artifacts: [{ kind: 'PAUSE', artifactId: 'pause:0', tick: 0, endTick: 18 }],
  });
  assert.equal(normalizeTelemetryWindow({
    filteredWindow: truncatedFiltered, eligibility: 'FREE_TRAFFIC', classCapabilities: caps,
  }).reason, NORMALIZATION_REASONS.WINDOW_TRUNCATED);
  const incompleteFiltered = classifyArtifactWindow({
    startTick: 0, endTick: 18, eligible: true, samples, artifacts: [], incompleteSource: true,
  });
  assert.equal(normalizeTelemetryWindow({
    filteredWindow: incompleteFiltered, eligibility: 'FREE_TRAFFIC', classCapabilities: caps,
  }).reason, NORMALIZATION_REASONS.WINDOW_PARTIAL);

  // Missing channels stay null (never invented as zero); no data refuses.
  const accelOnly = normalizeTelemetryWindow({
    completeness: 'COMPLETE',
    eligibility: 'FREE_TRAFFIC',
    classCapabilities: caps,
    samples: [
      { tick: 0, requestedAcceleration: 2 },
      { tick: 6, requestedAcceleration: 3 },
    ],
  });
  assert.equal(accelOnly.ok, true);
  assertClose(accelOnly.feature.p90.accelerationFraction, 0.75, 1e-12);
  assert.equal(accelOnly.feature.p90.decelerationFraction, null);
  assert.equal(accelOnly.feature.p90.lateralFraction, null);
  assert.equal(accelOnly.feature.rawSi.decelerationMps2, null);
  assert.equal(accelOnly.feature.channels.deceleration.available, false);
  assertClose(accelOnly.feature.aggressiveness, 0.75, 1e-12);
  const none = normalizeTelemetryWindow({
    completeness: 'COMPLETE',
    eligibility: 'FREE_TRAFFIC',
    classCapabilities: caps,
    samples: [{ tick: 0 }, { tick: 6 }],
  });
  assert.equal(none.reason, NORMALIZATION_REASONS.NO_CHANNEL_DATA);

  // Invalid capabilities/samples/options are refused explicitly.
  for (const [input, reason] of [
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: { ...caps, classId: null }, samples }, NORMALIZATION_REASONS.CLASS_UNKNOWN],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: { ...caps, classMaxAcceleration: 0 }, samples }, NORMALIZATION_REASONS.ZERO_CAPABILITY],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: { ...caps, classMaxBraking: Number.NaN }, samples }, NORMALIZATION_REASONS.CAPABILITY_UNKNOWN],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples: [] }, NORMALIZATION_REASONS.EMPTY_SAMPLES],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples: [requestSample(6, 1, 0, 0), requestSample(0, 1, 0, 0)] }, NORMALIZATION_REASONS.SAMPLE_TICK_ORDER],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples: [requestSample(0, Number.NaN, 0, 0)] }, NORMALIZATION_REASONS.NON_FINITE_REQUEST],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples: [{ tick: 0, bogus: 1 }] }, NORMALIZATION_REASONS.SAMPLE_INVALID],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples, options: { sustainedSaturationTicks: 0 } }, NORMALIZATION_REASONS.INVALID_INPUT],
    [{ completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: caps, samples, filteredWindow: filtered }, NORMALIZATION_REASONS.INVALID_INPUT],
  ]) {
    const result = normalizeTelemetryWindow(input);
    assert.equal(result.ok, false, reason);
    assert.equal(result.status, 'REFUSED');
    assert.equal(result.reason, reason);
    assert.equal(result.feature, null);
  }
});

test('normalization is deterministic and equal normalized demand projects to equal SI across classes', () => {
  const sedanCaps = normalizeCaps({ classId: 'sedan', classMaxAcceleration: 4, classMaxBraking: 8, classMaxLateralAcceleration: 10 });
  const compactCaps = normalizeCaps({ classId: 'compact', classMaxAcceleration: 3, classMaxBraking: 6, classMaxLateralAcceleration: 12 });
  const referenceCaps = normalizeCaps({ classId: 'reference', classMaxAcceleration: 5, classMaxBraking: 9, classMaxLateralAcceleration: 11 });

  const fractions = { acceleration: 0.5, deceleration: 0.25, lateral: 0.5 };
  const sedanSamples = [
    requestSample(0, 4 * fractions.acceleration, -8 * fractions.deceleration, 10 * fractions.lateral),
    requestSample(6, 4 * fractions.acceleration, -8 * fractions.deceleration, 10 * fractions.lateral),
  ];
  const compactSamples = [
    requestSample(0, 3 * fractions.acceleration, -6 * fractions.deceleration, 12 * fractions.lateral),
    requestSample(6, 3 * fractions.acceleration, -6 * fractions.deceleration, 12 * fractions.lateral),
  ];

  const run = () => ({
    sedan: normalizeTelemetryWindow({
      completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: sedanCaps, samples: sedanSamples,
    }),
    compact: normalizeTelemetryWindow({
      completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: compactCaps, samples: compactSamples,
    }),
    sedanProjected: projectNormalizedDemand(normalizeTelemetryWindow({
      completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: sedanCaps, samples: sedanSamples,
    }), referenceCaps),
    compactProjected: projectNormalizedDemand(normalizeTelemetryWindow({
      completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: compactCaps, samples: compactSamples,
    }), referenceCaps),
  });
  const first = assertDeterministic(run, 'normalization determinism');
  assertCanonicalEqual(run(), first, 'normalization replay');
  assert.equal(first.sedan.status, 'NORMALIZED');
  assert.equal(first.compact.status, 'NORMALIZED');
  assertClose(first.sedan.feature.p90.accelerationFraction, fractions.acceleration, 1e-12);
  assertClose(first.compact.feature.p90.accelerationFraction, fractions.acceleration, 1e-12);
  assertClose(first.sedan.feature.p90.decelerationFraction, fractions.deceleration, 1e-12);
  assertClose(first.compact.feature.p90.decelerationFraction, fractions.deceleration, 1e-12);
  assertClose(first.sedan.feature.p90.lateralFraction, fractions.lateral, 1e-12);
  assertClose(first.compact.feature.p90.lateralFraction, fractions.lateral, 1e-12);
  // Raw SI diagnostics remain class-specific.
  assertClose(first.sedan.feature.rawSi.accelerationMps2, 2, 1e-12);
  assertClose(first.compact.feature.rawSi.accelerationMps2, 1.5, 1e-12);
  // Projection onto the same reference class is identical.
  assert.equal(first.sedanProjected.ok, true);
  assert.equal(first.compactProjected.ok, true);
  assertCanonicalEqual(first.sedanProjected.values, first.compactProjected.values, 'equal demand must project equally');
  assertClose(first.sedanProjected.values.accelerationMps2, 5 * fractions.acceleration, 1e-12);
  assertClose(first.sedanProjected.values.decelerationMps2, 9 * fractions.deceleration, 1e-12);
  assertClose(first.sedanProjected.values.lateralAccelerationMps2, 11 * fractions.lateral, 1e-12);
  assert.equal(projectNormalizedDemand({ ok: false }, referenceCaps).reason, NORMALIZATION_REASONS.NORMALIZED_FEATURE_REQUIRED);
  assert.equal(projectNormalizedDemand(first.sedan, { ...referenceCaps, classMaxAcceleration: 0 }).reason, NORMALIZATION_REASONS.INVALID_REFERENCE_CLASS);
  assert.equal(projectNormalizedDemand(first.sedan, { ...referenceCaps, classId: null }).reason, NORMALIZATION_REASONS.INVALID_REFERENCE_CLASS);

  // Null channels project to null, not zero.
  const accelOnly = normalizeTelemetryWindow({
    completeness: 'COMPLETE', eligibility: 'FREE_TRAFFIC', classCapabilities: sedanCaps,
    samples: [{ tick: 0, requestedAcceleration: 2 }],
  });
  const projected = projectNormalizedDemand(accelOnly, referenceCaps);
  assertClose(projected.values.accelerationMps2, 2 / 4 * 5, 1e-12);
  assert.equal(projected.values.decelerationMps2, null);
  assert.equal(projected.values.lateralAccelerationMps2, null);
});

test('recorder snapshot/restore is exact, bounded and atomic; segment ledger dedup survives restore', () => {
  const recorder = createTickRecorder({
    maxSamples: 4,
    maxSegments: 3,
    overflowPolicy: 'DROP_OLDEST',
  });
  recorder.openSegment(segmentInput({ mode: 'MANUAL', openTick: 0, segmentId: 'seg:manual:snap' }));
  assert.equal(recorder.record(frame({ tick: 0, speed: 10 })), 0);
  assert.equal(recorder.record(frame({ tick: 6, speed: 11 })), 1);
  const learning = recorder.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 12, segmentId: 'seg:learning:snap',
  }));
  assert.equal(learning.ok, true);
  assert.equal(recorder.record(frame({ tick: 12, mode: 'LEARNING', speed: 12 })), 2);
  assert.equal(recorder.record(frame({ tick: 18, mode: 'LEARNING', speed: 13 })), 3);
  // Overflow oldest drops row 0 and advances baseRow.
  assert.equal(recorder.record(frame({ tick: 24, mode: 'LEARNING', speed: 14 })), 4);
  assert.equal(recorder.closeSegment('RIDE_COMPLETED', 24).ok, true);

  const originalStats = recorder.stats();
  const snapshot = recorder.snapshot();
  assertFrozen(snapshot);
  assert.equal(snapshot.rows.baseRow, 1);
  assert.equal(snapshot.rows.nextRow, 5);
  assert.equal(snapshot.rows.rowCount, 4);
  assert.equal(snapshot.samples.length, 4);
  assert.equal(snapshot.samples[0].tick, 6);
  assert.equal(snapshot.samples[3].tick, 24);

  const restored = createTickRecorder({
    maxSamples: 4,
    maxSegments: 3,
    overflowPolicy: 'DROP_OLDEST',
  });
  const restoredResult = restored.restore(snapshot);
  assert.equal(restoredResult.ok, true, restoredResult.reason);
  assert.equal(restoredResult.restored, true);
  assertCanonicalEqual(restored.snapshot(), snapshot, 'recorder snapshot round-trip');
  assertCanonicalEqual(restored.stats(), originalStats, 'recorder stats round-trip');
  assert.equal(restored.readRow(0), null);
  assert.equal(restored.readRow(1).tick, 6);
  assert.equal(restored.readRow(4).tick, 24);
  assert.equal(restored.stats().droppedOldest, 1);
  assert.equal(restored.stats().memory.identityEntries.lanes, 1);

  // Duplicate segment ID remains refused after restore (seen-ID ledger restored).
  const duplicate = restored.openSegment(segmentInput({
    mode: 'MANUAL', openTick: 30, segmentId: 'seg:manual:snap',
  }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'DUPLICATE_SEGMENT_ID');
  assert.equal(restored.stats().duplicateSegments, 1);
  assert.equal(restored.stats().segmentsOpened, 2);

  // Invalid snapshots are refused atomically without mutating live state.
  const beforeInvalid = restored.snapshot();
  const tampered = canonicalClone(snapshot);
  tampered.version = 'other';
  assert.equal(restored.restore(tampered).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  const badTicks = canonicalClone(snapshot);
  badTicks.samples[1].tick = 6;
  assert.equal(restored.restore(badTicks).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  const badRange = canonicalClone(snapshot);
  badRange.rows.nextRow = 999;
  assert.equal(restored.restore(badRange).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  const badConfig = canonicalClone(snapshot);
  badConfig.config.maxSamples = 8;
  assert.equal(restored.restore(badConfig).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  const badIdentity = canonicalClone(snapshot);
  badIdentity.identities.classes = ['x'.repeat(100)];
  assert.equal(restored.restore(badIdentity).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  const badLedger = canonicalClone(snapshot);
  badLedger.ledger.counter = 1;
  assert.equal(restored.restore(badLedger).reason, TELEMETRY_REASONS.INVALID_SNAPSHOT);
  assertCanonicalEqual(restored.snapshot(), beforeInvalid, 'failed restore must be atomic');

  // Standalone segment ledger snapshot/restore preserves dedup and counters.
  const ledger = createSegmentLedger({ maxRetained: 2, maxSeen: 16 });
  const opened = ledger.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 0, segmentId: 'seg:ledger:1',
  }));
  assert.equal(opened.ok, true);
  assert.equal(ledger.closeSegment('RIDE_COMPLETED', 6).ok, true);
  const ledgerSnap = ledger.snapshot();
  const ledgerRestored = createSegmentLedger({ maxRetained: 2, maxSeen: 16 });
  assert.equal(ledgerRestored.restore(ledgerSnap).ok, true);
  assertCanonicalEqual(ledgerRestored.snapshot(), ledgerSnap, 'segment ledger snapshot round-trip');
  assert.equal(ledgerRestored.openSegment(segmentInput({
    mode: 'LEARNING', learningEligible: true, openTick: 6, segmentId: 'seg:ledger:1',
  })).reason, 'DUPLICATE_SEGMENT_ID');
  assert.equal(ledgerRestored.stats().duplicateSegments, 1);
  assert.equal(ledgerRestored.restore({ ...ledgerSnap, version: 'nope' }).reason, 'INVALID_SNAPSHOT');
  assert.throws(() => createSegmentLedger({ maxRetained: 9 }), RangeError);
  assert.throws(() => createSegmentLedger({ maxRetained: 0 }), RangeError);
});

test('telemetry and segments modules remain pure deterministic ES modules', async () => {
  for (const relativePath of ['src/sim/telemetry.js', 'src/sim/segments.js']) {
    const source = await readFile(join(ROOT, relativePath), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(code.includes('Math.random'), false, `${relativePath} must not use Math.random`);
    assert.equal(/\bDate\b/.test(code), false, `${relativePath} must not use Date`);
    assert.equal(code.includes('performance.now'), false, `${relativePath} must not use performance.now`);
    assert.equal(code.includes('setTimeout'), false, `${relativePath} must not use timers`);
    assert.equal(/\bwindow\s*[.[]/.test(code), false, `${relativePath} must not touch window`);
    assert.equal(/\bdocument\s*[.[]/.test(code), false, `${relativePath} must not touch document`);
    assert.equal(code.includes('globalThis'), false, `${relativePath} must not touch globalThis`);
    assert.equal(code.includes('JSON.stringify'), false, `${relativePath} must not serialize per tick`);
    assert.equal(code.includes('JSON.parse'), false, `${relativePath} must not parse on the tick path`);
  }
  // The recorder preserves exact authoritative ticks across an arbitrary replay.
  const run = () => {
    const recorder = createTickRecorder({ maxSamples: 32, maxSegments: 4 });
    recorder.openSegment(segmentInput({ mode: 'MANUAL', openTick: 0 }));
    const ticks = [];
    for (let index = 0; index < 12; index += 1) {
      const tick = index * 6;
      assert.equal(recorder.record(frame({ tick, speed: 10 + index })), index);
      ticks.push(tick);
    }
    return {
      ticks,
      samples: recorder.readRetainedSamples(),
      summaries: recorder.segmentSummaries(),
      stats: recorder.stats(),
    };
  };
  const first = assertDeterministic(run, 'recorder replay');
  assertCanonicalEqual(run(), first, 'recorder replay determinism');
  assert.deepEqual(first.ticks, [0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 60, 66]);
  assert.equal(first.samples.every((sample, index) => sample.tick === first.ticks[index]), true);
  assert.equal(ARTIFACT_LIMITS.maxWindowSamples >= RECORDER_LIMITS.defaultSamples, true);
});
