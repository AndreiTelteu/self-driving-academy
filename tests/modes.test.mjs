/**
 * Deterministic tests for control authority and AUTO / MANUAL / LEARNING
 * modes (PBI 290).
 *
 * Covers all six transitions for both vehicle classes, exact-tick atomic
 * segment close/open, learning eligibility, single PLAYER seat with
 * simultaneous/duplicate claim refusal, selection/camera separation, vehicle
 * switch, pause/focus/IME/dialog/remap input gates, input-filter handoff,
 * keyboard-clear/actuation faults, remappable abstract actions without base
 * key collisions or listeners, event-bus envelopes, bounds, and seeded replay
 * determinism. No DOM, browser, wall clock or unseeded randomness is used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASE_COMMAND_BINDINGS,
  BASE_COMMAND_CODES,
  BASE_RESERVED_KEYS,
  CONTROL_MODES,
  CONTROL_MODE,
  HOST_CONTEXT_FIELDS,
  INPUT_CLEAR_REASONS,
  MODE_ACTION,
  MODE_ACTIONS,
  MODE_DIAGNOSTICS,
  MODE_EVENT_TYPE,
  MODE_HUD_LABELS,
  MODE_LIMITS,
  MODE_REASONS,
  MODE_TRANSITIONS,
  MODES_FIXED_DT,
  MODES_SCHEMA_VERSION,
  MODES_TICK_HZ,
  MODES_UNITS,
  MODES_VERSION,
  PROPOSED_MODE_BINDINGS,
  SEAT_KINDS,
  SEGMENT_CLOSE_REASONS,
  SEGMENT_STATES,
  VEHICLE_SWITCH_ACTION,
  canTransition,
  createControlAuthority,
  evaluateModeKey,
  hudLabelForMode,
  resolveModeAction,
  resolveTransition,
  seatKindForMode,
  validateModeBindings,
} from '../src/sim/modes.js';
import { createDriver } from '../src/sim/driver.js';
import { createEventBus } from '../src/sim/events.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
  createFixture,
  nearlyEqual,
} from './helpers/index.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));

function createAuthority(overrides = {}) {
  return createControlAuthority({
    sessionId: 'session:modes',
    worldEpoch: 2,
    learningEpoch: 3,
    startTick: 0,
    vehicles: [
      {
        vehicleId: 'vehicle:1',
        incarnation: 1,
        classId: 'sedan',
        playerId: 'player:1',
        profileId: 'city-profile',
        baseVersionId: 'base:0',
      },
      {
        vehicleId: 'vehicle:2',
        incarnation: 2,
        classId: 'compact',
        playerId: 'player:1',
        profileId: 'city-profile',
        baseVersionId: 'base:0',
      },
    ],
    ...overrides,
  });
}

function submitAndStep(authority, tick, vehicleId, action) {
  const submitted = authority.submitIntent({ tick, vehicleId, action });
  assert.equal(submitted.ok, true, `submit ${action} refused: ${submitted.reason}`);
  return authority.step(tick);
}

function assertSeatInvariants(authority) {
  const snap = authority.snapshot();
  const nonAuto = snap.vehicles.filter((vehicle) => vehicle.mode !== 'AUTO');
  assert.ok(nonAuto.length <= 1, 'at most one PLAYER seat vehicle');
  assert.equal(snap.seat === null, nonAuto.length === 0);
  assert.equal(snap.openSegments.length, nonAuto.length);
  if (snap.seat !== null) {
    assert.equal(snap.seat.kind, SEAT_KINDS.PLAYER);
    assert.equal(snap.seat.vehicleId, nonAuto[0].vehicleId);
    assert.equal(snap.seat.mode, nonAuto[0].mode);
    assert.equal(nonAuto[0].seatKind, SEAT_KINDS.PLAYER);
    assert.equal(snap.openSegments[0].vehicleId, nonAuto[0].vehicleId);
    assert.equal(snap.openSegments[0].mode, nonAuto[0].mode);
    assert.equal(snap.openSegments[0].state, SEGMENT_STATES.OPEN);
    assert.equal(snap.seat.segmentId, snap.openSegments[0].segmentId);
    assert.equal(snap.filter.vehicleId, snap.seat.vehicleId);
    assert.equal(snap.seat.filterId, snap.filter.filterId);
  } else {
    assert.equal(snap.filter, null);
  }
  for (const vehicle of snap.vehicles) {
    if (vehicle.mode === 'AUTO') {
      assert.equal(vehicle.openSegment, null);
      assert.equal(vehicle.seatKind, SEAT_KINDS.AUTONOMY);
    } else {
      assert.ok(vehicle.openSegment);
      assert.equal(vehicle.openSegment.mode, vehicle.mode);
      assert.equal(vehicle.openSegment.state, SEGMENT_STATES.OPEN);
    }
  }
}

function assertClosedVocabulary(value, codeSet, label) {
  assert.ok(codeSet.has(value), `${label} must use a closed code, got ${value}`);
}

const ALL_TRANSITION_SEQUENCE = Object.freeze([
  Object.freeze({
    action: 'TAKE_MANUAL', from: 'AUTO', to: 'MANUAL',
    closed: null, opened: 'MANUAL', eligible: false,
  }),
  Object.freeze({
    action: 'REQUEST_LEARNING', from: 'MANUAL', to: 'LEARNING',
    closed: { mode: 'MANUAL', reason: 'MODE_CHANGE' }, opened: 'LEARNING', eligible: true,
  }),
  Object.freeze({
    action: 'LEAVE_LEARNING', from: 'LEARNING', to: 'MANUAL',
    closed: { mode: 'LEARNING', reason: 'MODE_CHANGE' }, opened: 'MANUAL', eligible: false,
  }),
  Object.freeze({
    action: 'REQUEST_LEARNING', from: 'MANUAL', to: 'LEARNING',
    closed: { mode: 'MANUAL', reason: 'MODE_CHANGE' }, opened: 'LEARNING', eligible: true,
  }),
  Object.freeze({
    action: 'RETURN_TO_AUTO', from: 'LEARNING', to: 'AUTO',
    closed: { mode: 'LEARNING', reason: 'RETURN_TO_AUTO' }, opened: null, eligible: null,
  }),
  Object.freeze({
    action: 'REQUEST_LEARNING', from: 'AUTO', to: 'LEARNING',
    closed: null, opened: 'LEARNING', eligible: true,
  }),
  Object.freeze({
    action: 'RETURN_TO_AUTO', from: 'LEARNING', to: 'AUTO',
    closed: { mode: 'LEARNING', reason: 'RETURN_TO_AUTO' }, opened: null, eligible: null,
  }),
  Object.freeze({
    action: 'TAKE_MANUAL', from: 'AUTO', to: 'MANUAL',
    closed: null, opened: 'MANUAL', eligible: false,
  }),
  Object.freeze({
    action: 'RETURN_TO_AUTO', from: 'MANUAL', to: 'AUTO',
    closed: { mode: 'MANUAL', reason: 'RETURN_TO_AUTO' }, opened: null, eligible: null,
  }),
]);

test('constants, closed transition table and HUD labels match the target contract', () => {
  assert.equal(MODES_TICK_HZ, 120);
  assert.equal(MODES_FIXED_DT, 1 / 120);
  assert.equal(MODES_VERSION, '290-control-authority-v1');
  assert.equal(MODES_SCHEMA_VERSION, 1);
  assert.equal(MODES_UNITS, 'SI');
  assert.equal(MODE_LIMITS.maxVehicles, 110);
  assert.equal(MODE_LIMITS.maxRequests, 110);
  assert.equal(MODE_LIMITS.idCodeUnits, 256);
  assert.deepEqual([...CONTROL_MODES], ['AUTO', 'MANUAL', 'LEARNING']);
  assert.deepEqual([...MODE_ACTIONS], [
    'TAKE_MANUAL', 'REQUEST_LEARNING', 'RETURN_TO_AUTO', 'LEAVE_LEARNING',
  ]);
  assert.equal(MODE_ACTION.TAKE_MANUAL, 'TAKE_MANUAL');
  assert.deepEqual([...Object.keys(MODE_TRANSITIONS.AUTO)], ['TAKE_MANUAL', 'REQUEST_LEARNING']);
  assert.deepEqual([...Object.keys(MODE_TRANSITIONS.MANUAL)], ['RETURN_TO_AUTO', 'REQUEST_LEARNING']);
  assert.deepEqual([...Object.keys(MODE_TRANSITIONS.LEARNING)], ['RETURN_TO_AUTO', 'LEAVE_LEARNING']);

  let legal = 0;
  for (const from of CONTROL_MODES) {
    for (const action of MODE_ACTIONS) {
      const spec = resolveTransition(from, action);
      if (spec) {
        legal += 1;
        assert.equal(canTransition(from, action), true);
        assert.ok(Object.isFrozen(spec));
      } else {
        assert.equal(canTransition(from, action), false);
      }
    }
  }
  assert.equal(legal, 6, 'exactly six legal transitions');

  const expected = [
    ['AUTO', 'TAKE_MANUAL', 'MANUAL', null, true, false, false],
    ['AUTO', 'REQUEST_LEARNING', 'LEARNING', null, true, false, true],
    ['MANUAL', 'RETURN_TO_AUTO', 'AUTO', 'RETURN_TO_AUTO', false, false, false],
    ['MANUAL', 'REQUEST_LEARNING', 'LEARNING', 'MODE_CHANGE', true, false, true],
    ['LEARNING', 'RETURN_TO_AUTO', 'AUTO', 'RETURN_TO_AUTO', false, false, false],
    ['LEARNING', 'LEAVE_LEARNING', 'MANUAL', 'MODE_CHANGE', true, false, false],
  ];
  for (const [from, action, to, closeReason, opensSegment, learningEligible, fromHost] of expected) {
    const spec = resolveTransition(from, action);
    assert.equal(spec.to, to);
    assert.equal(spec.closeReason, closeReason);
    assert.equal(spec.opensSegment, opensSegment);
    assert.equal(spec.learningEligible, learningEligible);
    assert.equal(spec.fromHost, fromHost);
  }
  for (const [from, action] of [
    ['AUTO', 'RETURN_TO_AUTO'],
    ['AUTO', 'LEAVE_LEARNING'],
    ['MANUAL', 'TAKE_MANUAL'],
    ['MANUAL', 'LEAVE_LEARNING'],
    ['LEARNING', 'TAKE_MANUAL'],
    ['LEARNING', 'REQUEST_LEARNING'],
  ]) {
    assert.equal(resolveTransition(from, action), null);
    assert.equal(canTransition(from, action), false);
  }
  assert.equal(resolveTransition('BOGUS', 'TAKE_MANUAL'), null);
  assert.equal(resolveTransition('AUTO', 'BOGUS'), null);
  assert.equal(resolveTransition(null, 'TAKE_MANUAL'), null);

  assert.ok(Object.isFrozen(MODE_HUD_LABELS));
  assert.equal(hudLabelForMode('AUTO'), MODE_HUD_LABELS.AUTO);
  assert.match(hudLabelForMode('AUTO'), /AI DRIVING/);
  assert.match(hudLabelForMode('MANUAL'), /HUMAN DRIVING.*LEARNING OFF/);
  assert.match(hudLabelForMode('LEARNING'), /HUMAN DRIVING.*CITY LEARNING/);
  assert.notEqual(hudLabelForMode('AUTO'), hudLabelForMode('MANUAL'));
  assert.notEqual(hudLabelForMode('MANUAL'), hudLabelForMode('LEARNING'));
  assert.equal(hudLabelForMode('INVALID'), null);
  assert.equal(seatKindForMode('AUTO'), SEAT_KINDS.AUTONOMY);
  assert.equal(seatKindForMode('MANUAL'), SEAT_KINDS.PLAYER);
  assert.equal(seatKindForMode('LEARNING'), SEAT_KINDS.PLAYER);
  assert.equal(seatKindForMode('INVALID'), null);

  for (const reason of [
    'RETURN_TO_AUTO', 'MODE_CHANGE', 'VEHICLE_SWITCH', 'RIDE_COMPLETED', 'SHUTDOWN',
  ]) {
    assert.equal(SEGMENT_CLOSE_REASONS[reason], reason);
  }
  assert.equal(SEGMENT_STATES.OPEN, 'OPEN');
  assert.equal(SEGMENT_STATES.CLOSED, 'CLOSED');
  assert.deepEqual({ ...MODE_DIAGNOSTICS }, {
    PHYSICS_POSITION_STEP: 'PHYSICS_POSITION_STEP',
    PHYSICS_SPEED: 'PHYSICS_SPEED',
    PHYSICS_HEADING: 'PHYSICS_HEADING',
    PHYSICS_TICK: 'PHYSICS_TICK',
    PLAYER_SEAT_IDENTITY: 'PLAYER_SEAT_IDENTITY',
    PLAYER_SEAT_MODE: 'PLAYER_SEAT_MODE',
    MULTIPLE_PLAYER_SEATS: 'MULTIPLE_PLAYER_SEATS',
    MISSING_CLOSED_SEGMENT: 'MISSING_CLOSED_SEGMENT',
    WRONG_CLOSED_SEGMENT: 'WRONG_CLOSED_SEGMENT',
  });
  assert.ok(Object.values(MODE_REASONS).every((value) => typeof value === 'string' && value.length > 0));
  assert.ok(Object.values(MODE_REASONS).every((value) => /^[A-Z][A-Z0-9_]*$/.test(value)));
});

function runClassSequence(classId, classIndex) {
  const vehicleId = `vehicle:${classId}`;
  const fixture = createFixture({ seed: `modes:290:${classId}`, tick: 0 });
  const authority = createControlAuthority({
    sessionId: `session:${classId}`,
    worldEpoch: 2,
    learningEpoch: 3,
    startTick: 0,
    vehicles: [{
      vehicleId,
      incarnation: classIndex + 1,
      classId,
      playerId: 'player:1',
      profileId: 'city-profile',
      baseVersionId: 'base:0',
    }],
  });
  assert.equal(authority.setLearningEligibility(vehicleId, true).ok, true);
  const driver = createDriver(classIndex);
  driver.reset(-3 - classIndex, 68, classIndex);
  const controls = { gas: 0.55, brake: 0, turn: classIndex === 0 ? 0.05 : -0.05, handbrake: 0 };
  const kinematic = { x: 4, z: 16, yaw: 0.25 + classIndex * 0.1, speed: 11 + classIndex };
  const segmentIds = [];
  const openedIds = new Set();
  const receipts = [];
  const trace = [];
  const physicsFields = ['x', 'z', 'yaw', 'speed', 'vx', 'vz', 'yawRate', 'steer', 'heave'];

  fixture.advance(10, ({ tick, dt }) => {
    const beforeDriver = {};
    for (const name of physicsFields) beforeDriver[name] = driver.state[name];
    const beforeKinematic = { ...kinematic };

    let result;
    if (tick === 0) {
      result = authority.step(0);
      assert.equal(result.ok, true);
      assert.equal(result.stepAccepted, true);
      assert.equal(result.batchAccepted, true);
      assert.equal(result.transitions.length, 0);
      assert.equal(authority.seat, null);
    } else {
      const expected = ALL_TRANSITION_SEQUENCE[tick - 1];
      assert.ok(expected);
      const submitted = authority.submitIntent({
        tick,
        vehicleId,
        action: expected.action,
        sessionId: `session:${classId}`,
        worldEpoch: 2,
        learningEpoch: 3,
        incarnation: classIndex + 1,
      });
      assert.equal(submitted.ok, true, `submit tick ${tick}: ${submitted.reason}`);
      result = authority.step(tick);
      assert.equal(result.ok, true, `step tick ${tick}: ${result.reason}`);
      assert.equal(result.stepAccepted, true);
      assert.equal(result.batchAccepted, true);
      assert.equal(result.tick, tick);
      assert.equal(result.expectedTick, tick + 1);
      assert.equal(result.acceptedTick, tick);
      assert.equal(result.transitions.length, 1);
      assert.equal(result.transitions[0].action, expected.action);
      assert.equal(result.transitions[0].fromMode, expected.from);
      assert.equal(result.transitions[0].toMode, expected.to);
      assert.equal(result.transitions[0].acceptedTick, tick);
      assert.equal(result.transitions[0].vehicleId, vehicleId);
      assert.equal(result.transitions[0].seatVehicleId, expected.to === 'AUTO' ? null : vehicleId);
      assert.equal(Object.isFrozen(result.transitions[0]), true);
      assert.equal(Object.isFrozen(result.transitions), true);
      receipts.push(result);
    }

    // The authority never touches vehicle physics state.
    for (const name of physicsFields) {
      assert.equal(Object.is(driver.state[name], beforeDriver[name]), true, `physics ${name} changed at tick ${tick}`);
    }
    assert.deepEqual(kinematic, beforeKinematic);

    // Exact kinematic step tolerance: speed/heading unchanged <= 1e-9 and
    // displacement equals v * dt within 1e-6 m.
    const speedBefore = kinematic.speed;
    const yawBefore = kinematic.yaw;
    const xBefore = kinematic.x;
    const zBefore = kinematic.z;
    kinematic.x += kinematic.speed * Math.sin(kinematic.yaw) * dt;
    kinematic.z -= kinematic.speed * Math.cos(kinematic.yaw) * dt;
    const stepDistance = Math.hypot(kinematic.x - xBefore, kinematic.z - zBefore);
    assertClose(stepDistance, speedBefore * dt, 1e-6, `tick ${tick} position step`);
    assert.ok(nearlyEqual(kinematic.speed, speedBefore, 1e-9));
    assert.ok(nearlyEqual(kinematic.yaw, yawBefore, 1e-9));

    if (tick > 0) {
      const expected = ALL_TRANSITION_SEQUENCE[tick - 1];
      const transition = result.transitions[0];
      assert.equal(result.closedSegments.length, expected.closed ? 1 : 0);
      assert.equal(result.openedSegments.length, expected.opened ? 1 : 0);
      if (expected.closed) {
        const closed = result.closedSegments[0];
        assert.equal(closed.mode, expected.closed.mode);
        assert.equal(closed.closeReason, expected.closed.reason);
        assert.equal(closed.state, SEGMENT_STATES.CLOSED);
        assert.equal(closed.closeTick, tick);
        assert.ok(closed.openTick < tick);
        assert.equal(transition.closedSegment.segmentId, closed.segmentId);
        segmentIds.push(closed.segmentId);
      } else {
        assert.equal(transition.closedSegment, null);
      }
      if (expected.opened) {
        const opened = result.openedSegments[0];
        assert.equal(opened.mode, expected.opened);
        assert.equal(opened.learningEligible, expected.eligible);
        assert.equal(opened.hostLearningEligible, expected.opened === 'LEARNING' ? true : false);
        assert.equal(opened.state, SEGMENT_STATES.OPEN);
        assert.equal(opened.openTick, tick);
        assert.equal(opened.closeTick, null);
        assert.equal(opened.closeReason, null);
        assert.equal(opened.sessionId, `session:${classId}`);
        assert.equal(opened.worldEpoch, 2);
        assert.equal(opened.learningEpoch, 3);
        assert.equal(opened.vehicleId, vehicleId);
        assert.equal(opened.incarnation, classIndex + 1);
        assert.equal(opened.classId, classId);
        assert.equal(opened.playerId, 'player:1');
        assert.equal(opened.profileId, 'city-profile');
        assert.equal(opened.baseVersionId, 'base:0');
        if (expected.closed) {
          assert.equal(opened.openTick, result.closedSegments[0].closeTick);
          assert.notEqual(opened.segmentId, result.closedSegments[0].segmentId);
        }
        assert.ok(opened.segmentId.length <= MODE_LIMITS.idCodeUnits);
        segmentIds.push(opened.segmentId);
        openedIds.add(opened.segmentId);
        const stored = authority.getOpenSegment(vehicleId);
        assert.equal(stored.segmentId, opened.segmentId);
        assert.equal(Object.isFrozen(stored), true);
        assert.throws(() => { stored.mode = 'AUTO'; }, TypeError);
      } else {
        assert.equal(transition.openedSegment, null);
        assert.equal(authority.getOpenSegment(vehicleId), null);
      }
      if (expected.closed && expected.opened) {
        assert.equal(result.closedSegments[0].closeTick, result.openedSegments[0].openTick);
        assert.equal(result.closedSegments[0].closeTick, tick);
      }
      assertSeatInvariants(authority);
      const seat = authority.seat;
      if (expected.to === 'AUTO') {
        assert.equal(seat, null);
      } else {
        assert.equal(seat.kind, 'PLAYER');
        assert.equal(seat.vehicleId, vehicleId);
        assert.equal(seat.mode, expected.to);
      }
    }

    driver.step(dt, controls, 0.25, []);
    trace.push({
      tick,
      mode: authority.readModel(vehicleId).mode,
      driver: {
        x: driver.state.x,
        z: driver.state.z,
        yaw: driver.state.yaw,
        speed: driver.state.speed,
      },
    });
  });

  assert.equal(authority.tick, 9);
  assert.equal(authority.nextTick, 10);
  assert.equal(new Set(segmentIds).size, openedIds.size, 'segment ids are unique and closes reuse their open id');
  assert.equal(openedIds.size, 6);
  assert.equal(segmentIds.every((id) => id.length <= MODE_LIMITS.idCodeUnits), true);
  const finalSnap = authority.snapshot();
  assert.equal(finalSnap.seat, null);
  assert.equal(finalSnap.openSegments.length, 0);
  assert.equal(finalSnap.resources, undefined);
  assert.equal(authority.stats().retainedBatches, 0);
  assert.equal(authority.stats().historyRetained, 0);
  assert.equal(authority.stats().transitionsApplied, ALL_TRANSITION_SEQUENCE.length);
  assert.equal(authority.stats().segmentsOpened, 6);
  assert.equal(authority.stats().segmentsClosed, 6);
  assertSeatInvariants(authority);

  return {
    classId,
    receipts,
    trace,
    snapshot: finalSnap,
    stats: authority.stats(),
    segmentIds,
  };
}

test('all six transitions cover two vehicle classes with same-tick segments, eligibility and physics continuity', () => {
  for (const [classIndex, classId] of [[0, 'sedan'], [1, 'compact']]) {
    const first = assertDeterministic(
      () => runClassSequence(classId, classIndex),
      `mode sequence ${classId}`,
    );
    assert.equal(first.receipts.length, ALL_TRANSITION_SEQUENCE.length);
    assert.equal(first.trace.length, 10);
    // Every trace tick keeps the real base driver state finite and progressing.
    for (const entry of first.trace) {
      assert.ok(Number.isFinite(entry.driver.x));
      assert.ok(Number.isFinite(entry.driver.z));
      assert.ok(Number.isFinite(entry.driver.yaw));
      assert.ok(entry.driver.speed >= -1e-6);
    }
  }
});

test('invalid, off-tick, foreign-context and malformed requests are refused with no effects', () => {
  const authority = createAuthority();
  authority.step(0);
  const baseSnapshot = authority.snapshot();
  const baseJSON = canonicalJSON(baseSnapshot);
  const assertSnapshotUnchanged = (label) => {
    assert.equal(canonicalJSON(authority.snapshot()), baseJSON, `${label} must not mutate authority state`);
  };

  // Invalid transitions from AUTO.
  for (const action of ['RETURN_TO_AUTO', 'LEAVE_LEARNING']) {
    const result = authority.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action });
    assert.equal(result.ok, false);
    assert.equal(result.reason, MODE_REASONS.INVALID_TRANSITION);
    assertSnapshotUnchanged(`invalid AUTO->${action}`);
  }
  assert.equal(authority.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TELEPORT' }).reason, MODE_REASONS.INVALID_ACTION);
  assert.equal(authority.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: null }).reason, MODE_REASONS.INVALID_ACTION);
  assertSnapshotUnchanged('unknown action');

  // Off-tick / invalid tick.
  for (const [tick, expected] of [
    [0, MODE_REASONS.TICK_NOT_NEXT],
    [2, MODE_REASONS.TICK_NOT_NEXT],
    [-1, MODE_REASONS.INVALID_TICK],
    [1.5, MODE_REASONS.INVALID_TICK],
    ['1', MODE_REASONS.INVALID_TICK],
  ]) {
    const refused = authority.submitIntent({ tick, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, expected, `tick ${String(tick)}`);
    assertSnapshotUnchanged(`off-tick ${String(tick)}`);
  }

  // Off-tick steps and snapshots remain unchanged.
  for (const [tick, expected] of [
    [0, MODE_REASONS.TICK_NOT_CURRENT],
    [2, MODE_REASONS.TICK_NOT_NEXT],
    [-1, MODE_REASONS.INVALID_TICK],
    [1.25, MODE_REASONS.INVALID_TICK],
  ]) {
    const refused = authority.step(tick);
    assert.equal(refused.ok, false);
    assert.equal(refused.stepAccepted, false);
    assert.equal(refused.reason, expected);
    assertSnapshotUnchanged(`off-tick step ${String(tick)}`);
  }

  // Foreign context.
  for (const [field, value, expected] of [
    ['sessionId', 'session:other', MODE_REASONS.FOREIGN_SESSION],
    ['worldEpoch', 99, MODE_REASONS.FOREIGN_WORLD_EPOCH],
    ['learningEpoch', 99, MODE_REASONS.FOREIGN_LEARNING_EPOCH],
    ['incarnation', 77, MODE_REASONS.STALE_INCARNATION],
  ]) {
    const refused = authority.submitIntent({
      tick: 1,
      vehicleId: 'vehicle:1',
      action: 'TAKE_MANUAL',
      [field]: value,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, expected, field);
    assertSnapshotUnchanged(`foreign ${field}`);
  }

  // Malformed requests: non-plain values, accessors without invocation,
  // symbols, non-enumerable fields, extra fields (including physics writes).
  let getterCalls = 0;
  const accessorRequest = { tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' };
  Object.defineProperty(accessorRequest, 'tick', {
    enumerable: true,
    get() { getterCalls += 1; return 1; },
  });
  const symbolRequest = { tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' };
  symbolRequest[Symbol('extra')] = true;
  const hiddenRequest = { tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' };
  Object.defineProperty(hiddenRequest, 'extra', { enumerable: false, value: 1 });
  class Malformed {}
  const malformed = [
    [null, MODE_REASONS.NON_PLAIN_OBJECT],
    [42, MODE_REASONS.NON_PLAIN_OBJECT],
    [[], MODE_REASONS.NON_PLAIN_OBJECT],
    [new Malformed(), MODE_REASONS.NON_PLAIN_OBJECT],
    [accessorRequest, MODE_REASONS.ACCESSOR_FIELD],
    [symbolRequest, MODE_REASONS.SYMBOL_FIELD],
    [hiddenRequest, MODE_REASONS.NON_ENUMERABLE_FIELD],
    [{ vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }, MODE_REASONS.MISSING_FIELD],
    [{ tick: 1, action: 'TAKE_MANUAL' }, MODE_REASONS.MISSING_FIELD],
    [{ tick: 1, vehicleId: 'vehicle:1' }, MODE_REASONS.MISSING_FIELD],
    [{ tick: 1, vehicleId: '', action: 'TAKE_MANUAL' }, MODE_REASONS.INVALID_VEHICLE_ID],
    [{ tick: 1, vehicleId: 'x'.repeat(257), action: 'TAKE_MANUAL' }, MODE_REASONS.INVALID_VEHICLE_ID],
    [{ tick: 1, vehicleId: 'bad\u0000id', action: 'TAKE_MANUAL' }, MODE_REASONS.INVALID_VEHICLE_ID],
    [{ tick: 1, vehicleId: 'vehicle:missing', action: 'TAKE_MANUAL' }, MODE_REASONS.UNKNOWN_VEHICLE],
    [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', extra: true }, MODE_REASONS.UNKNOWN_FIELD],
    [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', x: 10 }, MODE_REASONS.UNKNOWN_FIELD],
    [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', speed: 5 }, MODE_REASONS.UNKNOWN_FIELD],
    [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', teleport: true }, MODE_REASONS.UNKNOWN_FIELD],
  ];
  for (const [request, expected] of malformed) {
    const refused = authority.submitIntent(request);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, expected, `malformed request expected ${expected}`);
    assertClosedVocabulary(refused.reason, new Set(Object.values(MODE_REASONS)), 'refusal');
    assertSnapshotUnchanged(`malformed ${String(expected)}`);
  }
  assert.equal(getterCalls, 0, 'accessor getters must never be invoked');

  // Step direct malformed / foreign / off-tick requests are rejected before
  // physical advancement with zero effects.
  for (const request of [
    { tick: 2, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' },
    { tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', sessionId: 'other' },
    { tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL', teleport: true },
    accessorRequest,
    symbolRequest,
  ]) {
    const refused = authority.step(1, { requests: [request] });
    assert.equal(refused.ok, false);
    assert.equal(refused.stepAccepted, false, 'malformed batch rejected before physical advancement');
    assertSnapshotUnchanged('pre-advance refusal');
  }

  // Semantic transition refusal at a valid tick advances physical time but
  // leaves modes, seat, filters and segments unchanged.
  const before = authority.snapshot();
  const semantic = authority.step(1, {
    requests: [{ tick: 1, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }],
  });
  assert.equal(semantic.ok, false);
  assert.equal(semantic.stepAccepted, true);
  assert.equal(semantic.batchAccepted, false);
  assert.equal(semantic.reason, MODE_REASONS.INVALID_TRANSITION);
  assert.deepEqual(semantic.transitions, []);
  assert.deepEqual(semantic.openedSegments, []);
  assert.deepEqual(semantic.closedSegments, []);
  const after = authority.snapshot();
  assert.equal(after.tick, 1);
  assert.equal(canonicalJSON(after.vehicles), canonicalJSON(before.vehicles));
  assert.equal(canonicalJSON(after.seat), canonicalJSON(before.seat));
  assert.equal(canonicalJSON(after.openSegments), canonicalJSON(before.openSegments));
  assert.equal(after.revision, before.revision);
  assert.equal(after.counters.batchesRefused, 1);
});

test('exactly one PLAYER seat exists; simultaneous and duplicate claims reject without last-writer-wins', () => {
  const authority = createAuthority({
    vehicles: [
      { vehicleId: 'vehicle:a', classId: 'sedan' },
      { vehicleId: 'vehicle:b', classId: 'compact' },
      { vehicleId: 'vehicle:c', classId: 'sedan' },
    ],
  });
  authority.step(0);
  assertSeatInvariants(authority);

  // Simultaneous claims on two vehicles in one batch: reject whole batch.
  assert.equal(authority.submitIntent({ tick: 1, vehicleId: 'vehicle:a', action: 'TAKE_MANUAL' }).ok, true);
  assert.equal(authority.submitIntent({ tick: 1, vehicleId: 'vehicle:b', action: 'REQUEST_LEARNING' }).ok, true);
  let result = authority.step(1);
  assert.equal(result.ok, false);
  assert.equal(result.stepAccepted, true);
  assert.equal(result.batchAccepted, false);
  assert.equal(result.reason, MODE_REASONS.CONTRADICTORY_CLAIMS);
  assert.equal(result.transitions.length, 0);
  assert.equal(authority.seat, null);
  assert.equal(authority.getVehicle('vehicle:a').mode, 'AUTO');
  assert.equal(authority.getVehicle('vehicle:b').mode, 'AUTO');
  assert.equal(authority.stats().pendingIntents, 0);
  assert.equal(authority.stats().batchesRefused, 1);
  assertSeatInvariants(authority);

  // Duplicate requests for the same vehicle reject the whole batch.
  assert.equal(authority.submitIntent({ tick: 2, vehicleId: 'vehicle:a', action: 'TAKE_MANUAL' }).ok, true);
  assert.equal(authority.submitIntent({ tick: 2, vehicleId: 'vehicle:a', action: 'TAKE_MANUAL' }).ok, true);
  result = authority.step(2);
  assert.equal(result.ok, false);
  assert.equal(result.batchAccepted, false);
  assert.equal(result.reason, MODE_REASONS.DUPLICATE_REQUEST);
  assert.equal(authority.seat, null);
  assert.equal(authority.getVehicle('vehicle:a').mode, 'AUTO');
  assert.equal(authority.getOpenSegment('vehicle:a'), null);

  // Differing actions for the same vehicle in one tick are duplicates too.
  assert.equal(authority.submitIntent({ tick: 3, vehicleId: 'vehicle:a', action: 'TAKE_MANUAL' }).ok, true);
  assert.equal(authority.submitIntent({ tick: 3, vehicleId: 'vehicle:a', action: 'REQUEST_LEARNING' }).ok, true);
  result = authority.step(3);
  assert.equal(result.ok, false);
  assert.equal(result.reason, MODE_REASONS.DUPLICATE_REQUEST);
  assert.equal(authority.seat, null);
  assert.equal(authority.getVehicle('vehicle:a').mode, 'AUTO');

  // Claiming another vehicle while one seat is already held is refused whole.
  result = submitAndStep(authority, 4, 'vehicle:a', 'TAKE_MANUAL');
  assert.equal(result.ok, true);
  assert.equal(authority.seat.vehicleId, 'vehicle:a');
  assert.equal(authority.getVehicle('vehicle:a').mode, 'MANUAL');
  const aSegment = authority.getOpenSegment('vehicle:a');
  const before = authority.snapshot();
  assert.equal(authority.submitIntent({ tick: 5, vehicleId: 'vehicle:b', action: 'TAKE_MANUAL' }).ok, true);
  result = authority.step(5);
  assert.equal(result.ok, false);
  assert.equal(result.reason, MODE_REASONS.MULTIPLE_PLAYER_SEATS);
  assert.equal(result.transitions.length, 0);
  assert.equal(authority.seat.vehicleId, 'vehicle:a');
  assert.equal(authority.seat.mode, 'MANUAL');
  assert.equal(authority.getVehicle('vehicle:b').mode, 'AUTO');
  assert.equal(authority.getOpenSegment('vehicle:a').segmentId, aSegment.segmentId);
  assert.equal(authority.getOpenSegment('vehicle:b'), null);
  assert.equal(canonicalJSON(authority.snapshot().vehicles), canonicalJSON(before.vehicles));
  assertSeatInvariants(authority);

  // Releasing the old seat and claiming a new vehicle in the same batch is
  // accepted and order-independent (no last-writer-wins).
  function runHandoffScenario(order) {
    const local = createAuthority({
      vehicles: [
        { vehicleId: 'vehicle:a', classId: 'sedan' },
        { vehicleId: 'vehicle:b', classId: 'compact' },
      ],
    });
    local.step(0);
    local.step(1, { requests: [{ tick: 1, vehicleId: 'vehicle:a', action: 'TAKE_MANUAL' }] });
    const requests = [
      { tick: 2, vehicleId: 'vehicle:a', action: 'RETURN_TO_AUTO' },
      { tick: 2, vehicleId: 'vehicle:b', action: 'TAKE_MANUAL' },
    ];
    if (order === 'reverse') requests.reverse();
    for (const request of requests) assert.equal(local.submitIntent(request).ok, true);
    const handoff = local.step(2);
    assert.equal(handoff.ok, true);
    assert.equal(handoff.reason, null);
    assert.equal(handoff.transitions.length, 2);
    assert.deepEqual(handoff.transitions.map((entry) => entry.vehicleId), ['vehicle:a', 'vehicle:b']);
    assert.equal(local.seat.vehicleId, 'vehicle:b');
    assert.equal(local.seat.mode, 'MANUAL');
    assert.equal(local.getVehicle('vehicle:a').mode, 'AUTO');
    assert.equal(local.getVehicle('vehicle:b').mode, 'MANUAL');
    assert.equal(handoff.closedSegments.length, 1);
    assert.equal(handoff.closedSegments[0].vehicleId, 'vehicle:a');
    assert.equal(handoff.closedSegments[0].closeReason, 'RETURN_TO_AUTO');
    assert.equal(handoff.openedSegments.length, 1);
    assert.equal(handoff.openedSegments[0].vehicleId, 'vehicle:b');
    assert.equal(handoff.openedSegments[0].learningEligible, false);
    assertSeatInvariants(local);
    return { snapshot: local.snapshot(), handoff };
  }
  const forward = assertDeterministic(() => runHandoffScenario('forward'), 'handoff forward');
  const reverse = assertDeterministic(() => runHandoffScenario('reverse'), 'handoff reverse');
  assertCanonicalEqual(reverse, forward, 'release+claim batch must be request-order independent');
});

test('selection/camera stays separate from seat; vehicle change releases seat with VEHICLE_SWITCH', () => {
  const clearCalls = [];
  const authority = createAuthority({
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  authority.step(0);
  assertSeatInvariants(authority);

  // Selection before any seat never claims authority.
  assert.deepEqual(canonicalClone(authority.selectVehicle('vehicle:2')), {
    ok: true,
    selectedVehicleId: 'vehicle:2',
  });
  assert.equal(authority.selectedVehicleId, 'vehicle:2');
  assert.equal(authority.seat, null);
  assert.equal(authority.getVehicle('vehicle:1').mode, 'AUTO');
  assert.equal(authority.getVehicle('vehicle:2').mode, 'AUTO');
  assert.equal(clearCalls.length, 0);

  assert.equal(authority.selectVehicle('vehicle:missing').reason, MODE_REASONS.UNKNOWN_VEHICLE);
  assert.equal(authority.selectVehicle('').reason, MODE_REASONS.INVALID_VEHICLE_ID);
  assert.equal(authority.selectedVehicleId, 'vehicle:2');

  // Camera selection while driving writes no seat/segment/filter state.
  const claimed = submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL');
  assert.equal(claimed.ok, true);
  const beforeSelection = authority.snapshot();
  const beforeFilter = canonicalClone(authority.inputFilter);
  assert.equal(authority.selectVehicle('vehicle:2').ok, true);
  const afterSelection = authority.snapshot();
  assert.equal(afterSelection.selectedVehicleId, 'vehicle:2');
  assert.equal(afterSelection.activeVehicleId, beforeSelection.activeVehicleId);
  assert.equal(canonicalJSON(afterSelection.vehicles), canonicalJSON(beforeSelection.vehicles));
  assert.equal(canonicalJSON(afterSelection.seat), canonicalJSON(beforeSelection.seat));
  assert.equal(canonicalJSON(afterSelection.openSegments), canonicalJSON(beforeSelection.openSegments));
  assert.equal(canonicalJSON(afterSelection.filter), canonicalJSON(beforeSelection.filter));
  assert.equal(canonicalJSON(authority.inputFilter), canonicalJSON(beforeFilter));
  assert.equal(afterSelection.revision, beforeSelection.revision);
  assert.equal(clearCalls.length, 0);
  assert.equal(authority.selectVehicle(null).ok, true);
  assert.equal(authority.selectedVehicleId, null);

  // Explicit vehicle change while driving closes the old segment on the
  // accepted tick with VEHICLE_SWITCH and releases the seat; new stays AUTO.
  assert.equal(authority.submitVehicleChange({ tick: 2, vehicleId: 'vehicle:2' }).ok, true);
  const switched = authority.step(2);
  assert.equal(switched.ok, true);
  assert.equal(switched.stepAccepted, true);
  assert.equal(switched.batchAccepted, true);
  assert.equal(switched.transitions.length, 1);
  assert.equal(switched.transitions[0].action, VEHICLE_SWITCH_ACTION);
  assert.equal(switched.transitions[0].vehicleId, 'vehicle:1');
  assert.equal(switched.transitions[0].fromMode, 'MANUAL');
  assert.equal(switched.transitions[0].toMode, 'AUTO');
  assert.equal(switched.transitions[0].targetVehicleId, 'vehicle:2');
  assert.equal(switched.transitions[0].acceptedTick, 2);
  assert.equal(switched.closedSegments.length, 1);
  assert.equal(switched.closedSegments[0].vehicleId, 'vehicle:1');
  assert.equal(switched.closedSegments[0].mode, 'MANUAL');
  assert.equal(switched.closedSegments[0].closeReason, SEGMENT_CLOSE_REASONS.VEHICLE_SWITCH);
  assert.equal(switched.closedSegments[0].closeTick, 2);
  assert.equal(switched.openedSegments.length, 0);
  assert.equal(authority.seat, null);
  assert.equal(authority.inputFilter, null);
  assert.equal(authority.getVehicle('vehicle:1').mode, 'AUTO');
  assert.equal(authority.getVehicle('vehicle:2').mode, 'AUTO');
  assert.equal(authority.getOpenSegment('vehicle:2'), null);
  assert.equal(authority.activeVehicleId, 'vehicle:2');
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].reason, INPUT_CLEAR_REASONS.SEAT_RELEASE);
  assert.equal(clearCalls[0].tick, 2);
  assert.equal(clearCalls[0].seat.vehicleId, 'vehicle:1');
  assert.equal(clearCalls[0].seat.filterId, beforeFilter.filterId);
  assertSeatInvariants(authority);

  // Vehicle change without a seat changes no mode/segment/authority state.
  const idleBefore = authority.snapshot();
  assert.equal(authority.submitVehicleChange({ tick: 3, vehicleId: 'vehicle:1' }).ok, true);
  const idleSwitch = authority.step(3);
  assert.equal(idleSwitch.ok, true);
  assert.equal(idleSwitch.transitions.length, 0);
  assert.equal(authority.activeVehicleId, 'vehicle:1');
  assert.equal(canonicalJSON(authority.snapshot().vehicles), canonicalJSON(idleBefore.vehicles));
  assert.equal(authority.snapshot().revision, idleBefore.revision);

  // Switching to the already driven vehicle is a no-op for authority.
  const claimedAgain = submitAndStep(authority, 4, 'vehicle:2', 'TAKE_MANUAL');
  assert.equal(claimedAgain.ok, true);
  assert.equal(authority.seat.vehicleId, 'vehicle:2');
  const sameBefore = authority.snapshot();
  assert.equal(authority.submitVehicleChange({ tick: 5, vehicleId: 'vehicle:2' }).ok, true);
  const sameSwitch = authority.step(5);
  assert.equal(sameSwitch.ok, true);
  assert.equal(sameSwitch.transitions.length, 0);
  assert.equal(authority.seat.vehicleId, 'vehicle:2');
  assert.equal(authority.getOpenSegment('vehicle:2').segmentId, sameBefore.seat.segmentId);
  assert.equal(authority.snapshot().revision, sameBefore.revision);

  // Vehicle switch plus explicit claim of the new vehicle in one batch is
  // atomic: old segment closes VEHICLE_SWITCH, new segment opens same tick.
  assert.equal(authority.submitVehicleChange({ tick: 6, vehicleId: 'vehicle:1' }).ok, true);
  assert.equal(authority.submitIntent({ tick: 6, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).ok, true);
  const combo = authority.step(6);
  assert.equal(combo.ok, true);
  assert.equal(combo.transitions.length, 2);
  assert.equal(combo.transitions[0].vehicleId, 'vehicle:2');
  assert.equal(combo.transitions[0].action, VEHICLE_SWITCH_ACTION);
  assert.equal(combo.transitions[0].closedSegment.closeReason, 'VEHICLE_SWITCH');
  assert.equal(combo.transitions[1].vehicleId, 'vehicle:1');
  assert.equal(combo.transitions[1].action, 'TAKE_MANUAL');
  assert.equal(combo.openedSegments.length, 1);
  assert.equal(combo.openedSegments[0].vehicleId, 'vehicle:1');
  assert.equal(combo.openedSegments[0].openTick, 6);
  assert.equal(combo.openedSegments[0].learningEligible, false);
  assert.equal(authority.seat.vehicleId, 'vehicle:1');
  assert.equal(clearCalls[clearCalls.length - 1].reason, INPUT_CLEAR_REASONS.HANDOFF);
  assertSeatInvariants(authority);
});

test('pause, focus loss, hidden/pagehide and blocked host states clear input, reject transitions and preserve open segments', () => {
  const clearCalls = [];
  const authority = createAuthority({
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  authority.setLearningEligibility('vehicle:1', true);
  authority.step(0);
  assert.equal(submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  assert.equal(submitAndStep(authority, 2, 'vehicle:1', 'REQUEST_LEARNING').ok, true);
  const openBefore = authority.getOpenSegment('vehicle:1');
  assert.equal(openBefore.mode, 'LEARNING');
  assert.equal(openBefore.learningEligible, true);

  // Pause during LEARNING clears a pending intent with no physics step and no
  // segment loss; pausing twice does not clear twice.
  assert.equal(authority.submitIntent({ tick: 3, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }).ok, true);
  assert.equal(authority.stats().pendingIntents, 1);
  const paused = authority.syncHost({ paused: true });
  assert.equal(paused.ok, true);
  assert.equal(paused.clearedIntents, 1);
  assert.equal(paused.clearReason, INPUT_CLEAR_REASONS.PAUSE);
  assert.equal(authority.stats().pendingIntents, 0);
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].reason, INPUT_CLEAR_REASONS.PAUSE);
  assert.equal(clearCalls[0].tick, 2);
  assert.equal(authority.seat.mode, 'LEARNING');
  assert.equal(authority.getOpenSegment('vehicle:1').segmentId, openBefore.segmentId);
  assert.equal(authority.snapshot().revision, 2);

  const pausedSnapshot = authority.snapshot();
  const blockedStep = authority.step(3);
  assert.equal(blockedStep.ok, false);
  assert.equal(blockedStep.stepAccepted, false);
  assert.equal(blockedStep.reason, MODE_REASONS.PAUSED);
  assertCanonicalEqual(authority.snapshot(), pausedSnapshot, 'paused step must be inert');
  const blockedSubmit = authority.submitIntent({ tick: 3, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' });
  assert.equal(blockedSubmit.ok, false);
  assert.equal(blockedSubmit.reason, MODE_REASONS.PAUSED);
  assert.equal(authority.syncHost({ paused: true }).changed, false);
  assert.equal(clearCalls.length, 1);
  assertCanonicalEqual(authority.snapshot(), pausedSnapshot, 'duplicate pause must not mutate');

  // Resume must continue at the exact next tick; skipping ticks is refused.
  assert.equal(authority.syncHost({ paused: false }).ok, true);
  assert.equal(authority.step(5).reason, MODE_REASONS.TICK_NOT_NEXT);
  assert.equal(authority.tick, 2, 'skipped resume tick does not advance');
  const resumed = authority.step(3);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.tick, 3);
  assert.equal(resumed.transitions.length, 0, 'cleared pending intent must not apply after resume');
  assert.equal(authority.seat.mode, 'LEARNING');
  assert.equal(authority.getOpenSegment('vehicle:1').segmentId, openBefore.segmentId);
  assert.equal(authority.getOpenSegment('vehicle:1').openTick, 2);
  assertSeatInvariants(authority);

  // Closing later happens on the exact accepted tick, with no skipped ticks.
  const closed = submitAndStep(authority, 4, 'vehicle:1', 'RETURN_TO_AUTO');
  assert.equal(closed.ok, true);
  assert.equal(closed.closedSegments[0].segmentId, openBefore.segmentId);
  assert.equal(closed.closedSegments[0].closeTick, 4);
  assert.equal(closed.closedSegments[0].closeReason, 'RETURN_TO_AUTO');
  assert.equal(authority.seat, null);
  assertSeatInvariants(authority);

  // Editable/dialog/IME/modifier/blocked host facts reject transitions and
  // clear held/pending input without touching an open MANUAL segment.
  assert.equal(submitAndStep(authority, 5, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  const manualOpen = authority.getOpenSegment('vehicle:1');
  const hostCases = [
    ['editableFocus', MODE_REASONS.EDITABLE_FOCUS, INPUT_CLEAR_REASONS.BLOCKED],
    ['dialogOpen', MODE_REASONS.DIALOG_OPEN, INPUT_CLEAR_REASONS.DIALOG],
    ['panelOpen', MODE_REASONS.PANEL_OPEN, INPUT_CLEAR_REASONS.DIALOG],
    ['imeComposing', MODE_REASONS.IME_COMPOSING, INPUT_CLEAR_REASONS.IME],
    ['modifierOnly', MODE_REASONS.MODIFIER_ONLY, INPUT_CLEAR_REASONS.BLOCKED],
    ['inputBlocked', MODE_REASONS.INPUT_BLOCKED, INPUT_CLEAR_REASONS.BLOCKED],
    ['focusLost', MODE_REASONS.FOCUS_LOST, INPUT_CLEAR_REASONS.FOCUS_LOST],
    ['remapInProgress', MODE_REASONS.REMAP_IN_PROGRESS, INPUT_CLEAR_REASONS.REMAP],
  ];
  let nextTick = 6;
  for (const [field, expectedReason, expectedClear] of hostCases) {
    const callsBefore = clearCalls.length;
    const snapBefore = authority.snapshot();
    const sync = authority.syncHost({ [field]: true });
    assert.equal(sync.ok, true, field);
    assert.equal(clearCalls.length, callsBefore + 1, `${field} clears once`);
    assert.equal(clearCalls[clearCalls.length - 1].reason, expectedClear, field);
    const submitRefused = authority.submitIntent({
      tick: nextTick,
      vehicleId: 'vehicle:1',
      action: 'RETURN_TO_AUTO',
    });
    assert.equal(submitRefused.ok, false, field);
    assert.equal(submitRefused.reason, expectedReason, field);
    const direct = authority.step(nextTick, {
      requests: [{ tick: nextTick, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }],
    });
    assert.equal(direct.ok, false, field);
    assert.equal(direct.reason, expectedReason, field);
    assert.equal(direct.stepAccepted, true, `${field} only rejects the transition batch`);
    assert.equal(direct.batchAccepted, false);
    assert.equal(authority.seat.vehicleId, 'vehicle:1');
    assert.equal(authority.seat.mode, 'MANUAL');
    assert.equal(authority.getOpenSegment('vehicle:1').segmentId, manualOpen.segmentId);
    assert.equal(authority.snapshot().revision, snapBefore.revision);
    nextTick += 1;
    assert.equal(authority.syncHost({ [field]: false }).ok, true, field);
    assert.equal(authority.seat.mode, 'MANUAL');
    assertSeatInvariants(authority);
  }

  // Hidden page and pagehide transition blocks are suspending steps as well.
  for (const [field, expectedReason, expectedClear] of [
    ['hiddenPage', MODE_REASONS.PAGE_HIDDEN, INPUT_CLEAR_REASONS.PAGE_HIDDEN],
    ['pageHide', MODE_REASONS.PAGE_HIDE, INPUT_CLEAR_REASONS.PAGE_HIDE],
  ]) {
    const callsBefore = clearCalls.length;
    assert.equal(authority.syncHost({ [field]: true }).ok, true);
    assert.equal(clearCalls.length, callsBefore + 1);
    assert.equal(clearCalls[clearCalls.length - 1].reason, expectedClear);
    const refusedStep = authority.step(nextTick);
    assert.equal(refusedStep.ok, false);
    assert.equal(refusedStep.stepAccepted, false);
    assert.equal(refusedStep.reason, expectedReason);
    assert.equal(authority.seat.mode, 'MANUAL');
    assert.equal(authority.getOpenSegment('vehicle:1').segmentId, manualOpen.segmentId);
    assert.equal(authority.syncHost({ [field]: false }).ok, true);
    const resumedStep = authority.step(nextTick);
    assert.equal(resumedStep.ok, true);
    nextTick += 1;
  }

  // Multiple blockers clear once with deterministic priority (paused first).
  const beforeCombo = clearCalls.length;
  assert.equal(authority.syncHost({ dialogOpen: true, paused: true, imeComposing: true }).ok, true);
  assert.equal(clearCalls.length, beforeCombo + 1);
  assert.equal(clearCalls[clearCalls.length - 1].reason, INPUT_CLEAR_REASONS.PAUSE);
  assert.equal(authority.syncHost({ dialogOpen: false, paused: false, imeComposing: false }).ok, true);
  assert.equal(authority.syncHost({ unknownFlag: true }).reason, MODE_REASONS.UNKNOWN_FIELD);
  assert.equal(authority.syncHost({ paused: 'yes' }).reason, MODE_REASONS.INVALID_FIELD);
  assert.equal(authority.syncHost(null).reason, MODE_REASONS.NON_PLAIN_OBJECT);
  assert.equal(authority.syncHost({ paused: false }).ok, true);
  assert.equal(authority.step(nextTick).ok, true);
  nextTick += 1;
  assert.equal(HOST_CONTEXT_FIELDS.length, 11);
});

test('MANUAL never becomes learning-eligible; LEARNING eligibility is frozen from the host fact at open', () => {
  const authority = createAuthority();
  authority.setLearningEligibility('vehicle:1', true);
  authority.step(0);

  // AUTO has no segment.
  assert.equal(authority.getOpenSegment('vehicle:1'), null);
  assert.equal(authority.snapshot().openSegments.length, 0);

  // MANUAL is never learning eligible even with a true host fact.
  const manual = submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL');
  assert.equal(manual.openedSegments[0].learningEligible, false);
  assert.equal(manual.openedSegments[0].hostLearningEligible, false);
  assert.equal(authority.readModel('vehicle:1').learningEligible, false);
  assert.equal(authority.readModel('vehicle:1').mode, 'MANUAL');
  assert.equal(authority.readModel('vehicle:1').label, MODE_HUD_LABELS.MANUAL);

  // LEARNING eligible when host fact is true at open.
  const eligible = submitAndStep(authority, 2, 'vehicle:1', 'REQUEST_LEARNING');
  assert.equal(eligible.openedSegments[0].learningEligible, true);
  assert.equal(eligible.openedSegments[0].hostLearningEligible, true);
  assert.equal(authority.readModel('vehicle:1').learningEligible, true);
  assert.equal(authority.readModel('vehicle:1').mode, 'LEARNING');
  assert.equal(authority.readModel('vehicle:1').label, MODE_HUD_LABELS.LEARNING);

  // Changing the host fact while open does not rewrite the frozen segment.
  assert.equal(authority.setLearningEligibility('vehicle:1', false).ok, true);
  const frozen = authority.getOpenSegment('vehicle:1');
  assert.equal(frozen.learningEligible, true);
  assert.equal(frozen.hostLearningEligible, true);
  assert.equal(Object.isFrozen(frozen), true);
  assert.throws(() => { frozen.learningEligible = false; }, TypeError);
  assert.equal(authority.readModel('vehicle:1').learningEligible, true);
  assert.equal(authority.readModel('vehicle:1').hostLearningEligible, false);

  // New LEARNING segment after reopening uses the newer host fact (false).
  const leave = submitAndStep(authority, 3, 'vehicle:1', 'LEAVE_LEARNING');
  assert.equal(leave.closedSegments[0].learningEligible, true);
  assert.equal(leave.closedSegments[0].closeReason, 'MODE_CHANGE');
  assert.equal(leave.openedSegments[0].mode, 'MANUAL');
  assert.equal(leave.openedSegments[0].learningEligible, false);
  const ineligible = submitAndStep(authority, 4, 'vehicle:1', 'REQUEST_LEARNING');
  assert.equal(ineligible.openedSegments[0].mode, 'LEARNING');
  assert.equal(ineligible.openedSegments[0].learningEligible, false);
  assert.equal(ineligible.openedSegments[0].hostLearningEligible, false);
  assert.equal(authority.readModel('vehicle:1').learningEligible, false);
  assert.equal(authority.readModel('vehicle:1').label, MODE_HUD_LABELS.LEARNING);

  // Invalid eligibility facts are refused without mutation.
  assert.equal(authority.setLearningEligibility('vehicle:1', 'yes').reason, MODE_REASONS.INVALID_ELIGIBILITY);
  assert.equal(authority.setLearningEligibility('missing', true).reason, MODE_REASONS.UNKNOWN_VEHICLE);
  assert.equal(authority.setLearningEligibility('', true).reason, MODE_REASONS.INVALID_VEHICLE_ID);
  assert.equal(authority.getVehicle('vehicle:1').hostLearningEligible, false);

  // Read model does not change optimistically before a submitted intent is
  // accepted at the exact tick.
  const before = authority.readModel('vehicle:1');
  assert.equal(authority.submitIntent({ tick: 5, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }).ok, true);
  assertCanonicalEqual(authority.readModel('vehicle:1'), before, 'pending intent must not change label');
  assert.equal(authority.readModel('vehicle:1').mode, 'LEARNING');
  assert.equal(authority.seat.mode, 'LEARNING');
  const after = authority.step(5);
  assert.equal(after.ok, true);
  assert.equal(after.transitions.length, 1);
  assert.equal(authority.readModel('vehicle:1').mode, 'AUTO');
  assert.equal(authority.readModel('vehicle:1').label, MODE_HUD_LABELS.AUTO);
  assert.equal(authority.readModel('vehicle:1').learningEligible, false);
  assert.equal(authority.readModel('vehicle:1').openSegmentId, null);
  assert.equal(authority.readModel('vehicle:1').subjectIdentity, 'vehicle:1#1');
  assert.equal(authority.readModel('vehicle:1').incarnation, 1);
  assert.equal(authority.readModel('vehicle:1').playerSeat, false);
  assert.equal(authority.readModel('vehicle:1').seatKind, 'AUTONOMY');
  assert.equal(authority.readModel('missing').ok, false);
  assert.equal(authority.readModel('missing').reason, MODE_REASONS.UNKNOWN_VEHICLE);
  assertSeatInvariants(authority);
});

test('input filter is preserved across MANUAL<->LEARNING and disposed/not retargeted on handoff', () => {
  const clearCalls = [];
  const authority = createAuthority({
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  authority.step(0);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: 'f', tick: 1 }).reason, MODE_REASONS.NO_PLAYER_SEAT);

  assert.equal(submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  const filter1 = canonicalClone(authority.inputFilter);
  assert.equal(filter1.vehicleId, 'vehicle:1');
  assert.equal(filter1.filterId, 'filter-v1:1');
  assert.equal(filter1.generation, 1);
  assert.equal(authority.seat.filterId, filter1.filterId);
  assert.equal(clearCalls.length, 0, 'first claim from empty seat needs no handoff clear');

  // Valid packet for the current filter/tick is accepted; stale or foreign
  // packets are ignored without retargeting.
  let packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 1 });
  assert.equal(packet.ok, true);
  assert.equal(packet.accepted, true);
  assert.equal(packet.ignored, false);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: 'filter-v1:999', tick: 1 });
  assert.equal(packet.ok, false);
  assert.equal(packet.ignored, true);
  assert.equal(packet.reason, MODE_REASONS.STALE_INPUT_FILTER);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:2', filterId: filter1.filterId, tick: 1 });
  assert.equal(packet.ok, false);
  assert.equal(packet.ignored, true);
  assert.equal(packet.reason, MODE_REASONS.FOREIGN_VEHICLE);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 0 });
  assert.equal(packet.ok, false);
  assert.equal(packet.ignored, true);
  assert.equal(packet.reason, MODE_REASONS.STALE_INPUT_TICK);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 2 });
  assert.equal(packet.ok, true);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 1, extra: 1 }).reason, MODE_REASONS.UNKNOWN_FIELD);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: -1 }).reason, MODE_REASONS.INVALID_TICK);

  // Same-body MANUAL <-> LEARNING preserves the filter/ramps (no clear).
  assert.equal(submitAndStep(authority, 2, 'vehicle:1', 'REQUEST_LEARNING').ok, true);
  assertCanonicalEqual(authority.inputFilter, filter1, 'MANUAL->LEARNING preserves filter');
  assert.equal(clearCalls.length, 0);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 2 }).ok, true);
  assert.equal(submitAndStep(authority, 3, 'vehicle:1', 'LEAVE_LEARNING').ok, true);
  assertCanonicalEqual(authority.inputFilter, filter1, 'LEARNING->MANUAL preserves filter');
  assert.equal(clearCalls.length, 0);
  assert.equal(authority.seat.filterId, filter1.filterId);

  // RETURN_TO_AUTO disposes the filter with a SEAT_RELEASE clear.
  assert.equal(submitAndStep(authority, 4, 'vehicle:1', 'RETURN_TO_AUTO').ok, true);
  assert.equal(authority.inputFilter, null);
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].reason, INPUT_CLEAR_REASONS.SEAT_RELEASE);
  assert.equal(clearCalls[0].filterId, filter1.filterId);
  assert.equal(clearCalls[0].seat.vehicleId, 'vehicle:1');
  assert.equal(clearCalls[0].tick, 4);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 4 });
  assert.equal(packet.ok, false);
  assert.equal(packet.reason, MODE_REASONS.NO_PLAYER_SEAT);

  // New claim after AUTO gets a fresh filter/generation; old packets ignored.
  assert.equal(submitAndStep(authority, 5, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  const filter2 = canonicalClone(authority.inputFilter);
  assert.notEqual(filter2.filterId, filter1.filterId);
  assert.ok(filter2.generation > filter1.generation);
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter1.filterId, tick: 5 });
  assert.equal(packet.ok, false);
  assert.equal(packet.reason, MODE_REASONS.STALE_INPUT_FILTER);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter2.filterId, tick: 5 }).ok, true);

  // Handoff to another vehicle replaces the filter and clears the old address
  // after physical acceptance; old packets are ignored, never retargeted.
  assert.equal(authority.submitIntent({ tick: 6, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }).ok, true);
  assert.equal(authority.submitIntent({ tick: 6, vehicleId: 'vehicle:2', action: 'TAKE_MANUAL' }).ok, true);
  const handoff = authority.step(6);
  assert.equal(handoff.ok, true);
  assert.equal(handoff.transitions.length, 2);
  assert.equal(clearCalls.length, 2);
  assert.equal(clearCalls[1].reason, INPUT_CLEAR_REASONS.HANDOFF);
  assert.equal(clearCalls[1].filterId, filter2.filterId);
  assert.equal(clearCalls[1].seat.vehicleId, 'vehicle:1');
  assert.equal(clearCalls[1].tick, 6);
  const filter3 = canonicalClone(authority.inputFilter);
  assert.equal(filter3.vehicleId, 'vehicle:2');
  assert.notEqual(filter3.filterId, filter2.filterId);
  assert.equal(authority.seat.vehicleId, 'vehicle:2');
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:2', filterId: filter2.filterId, tick: 6 });
  assert.equal(packet.ok, false);
  assert.equal(packet.reason, MODE_REASONS.STALE_INPUT_FILTER, 'old filter never retargets to new vehicle');
  packet = authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter2.filterId, tick: 6 });
  assert.equal(packet.ok, false);
  assert.equal(packet.reason, MODE_REASONS.STALE_INPUT_FILTER);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:2', filterId: filter3.filterId, tick: 6 }).ok, true);
  assert.equal(authority.acceptPlayerPacket({ vehicleId: 'vehicle:1', filterId: filter3.filterId, tick: 6 }).reason, MODE_REASONS.FOREIGN_VEHICLE);
  assertSeatInvariants(authority);
});

test('keyboard-clear and controller-actuation faults are reported honestly with reset rules', () => {
  let failClear = false;
  const authority = createAuthority({
    keyboardClear: () => {
      if (failClear) throw new Error('native keyboard clear failed');
    },
  });
  authority.step(0);
  assert.equal(submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  const segment = authority.getOpenSegment('vehicle:1');
  failClear = true;
  assert.equal(authority.submitIntent({ tick: 2, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }).ok, true);
  const faulted = authority.step(2);
  assert.equal(faulted.ok, false);
  assert.equal(faulted.reason, MODE_REASONS.KEYBOARD_CLEAR_FAULT);
  assert.equal(faulted.stepAccepted, true);
  assert.equal(faulted.batchAccepted, true);
  assert.equal(faulted.acceptedTick, 2);
  assert.equal(faulted.requiresHostPause, true);
  assert.equal(faulted.transitions.length, 1);
  assert.equal(faulted.transitions[0].toMode, 'AUTO');
  assert.equal(faulted.closedSegments.length, 1);
  assert.equal(faulted.closedSegments[0].segmentId, segment.segmentId);
  assert.equal(faulted.closedSegments[0].closeReason, 'RETURN_TO_AUTO');
  assert.equal(faulted.closedSegments[0].closeTick, 2);
  assert.equal(faulted.fault.code, MODE_REASONS.KEYBOARD_CLEAR_FAULT);
  assert.equal(faulted.fault.requiresHostPause, true);
  assert.equal(faulted.fault.tick, 2);
  // Physical acceptance is not rolled back.
  assert.equal(authority.getVehicle('vehicle:1').mode, 'AUTO');
  assert.equal(authority.seat, null);
  assert.equal(authority.tick, 2);
  assert.equal(authority.stats().keyboardClearFaults, 1);
  assert.equal(authority.stats().requiresHostPause, true);
  // Subsequent steps/transitions require a real reset/new controller.
  assert.equal(authority.step(3).reason, MODE_REASONS.FAULTED);
  assert.equal(authority.submitIntent({ tick: 3, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).reason, MODE_REASONS.FAULTED);
  assert.equal(authority.reset({ sessionId: 'session:modes', worldEpoch: 2 }).reason, MODE_REASONS.RESET_REQUIRES_NEW_SESSION_OR_EPOCH);
  failClear = false;
  const reset = authority.reset({ sessionId: 'session:modes:new', worldEpoch: 2, learningEpoch: 0, startTick: 10 });
  assert.equal(reset.ok, true);
  assert.equal(authority.fault, null);
  assert.equal(authority.tick, null);
  assert.equal(authority.nextTick, 10);
  assert.equal(authority.getVehicle('vehicle:1'), null, 'reset clears vehicle registry; host re-registers');
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:new', classId: 'sedan' }).ok, true);
  assert.equal(authority.step(10).ok, true);

  // Actuation native failure reports the tick as not accepted with no effects.
  let failActuate = false;
  const actuationCalls = [];
  const actuationAuthority = createAuthority({
    controllerActuate: (payload) => {
      actuationCalls.push(canonicalClone(payload));
      if (failActuate) throw new Error('native controller actuation failed');
    },
  });
  actuationAuthority.step(0);
  failActuate = true;
  const refused = actuationAuthority.step(1, {
    requests: [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }],
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.stepAccepted, false);
  assert.equal(refused.batchAccepted, false);
  assert.equal(refused.reason, MODE_REASONS.CONTROLLER_ACTUATION_FAULT);
  assert.equal(refused.tick, 0);
  assert.equal(actuationAuthority.tick, 0, 'tick is not accepted on actuation failure');
  assert.equal(actuationAuthority.seat, null);
  assert.equal(actuationAuthority.getVehicle('vehicle:1').mode, 'AUTO');
  assert.equal(actuationAuthority.getOpenSegment('vehicle:1'), null);
  assert.equal(actuationAuthority.stats().actuationCalls, 1);
  assert.equal(actuationAuthority.stats().actuationFaults, 1);
  assert.equal(actuationCalls[0].vehicleId, 'vehicle:1');
  assert.equal(actuationCalls[0].action, 'TAKE_MANUAL');
  assert.equal(actuationAuthority.step(1).reason, MODE_REASONS.FAULTED);

  // Reset must require a new session or later world epoch; fresh controller
  // works immediately after disposal.
  assert.equal(actuationAuthority.reset({ sessionId: 'session:modes', worldEpoch: 2 }).reason, MODE_REASONS.RESET_REQUIRES_NEW_SESSION_OR_EPOCH);
  failActuate = false;
  const epochReset = actuationAuthority.reset({
    sessionId: 'session:modes',
    worldEpoch: 3,
    learningEpoch: 3,
    startTick: 0,
  });
  assert.equal(epochReset.ok, true);
  assert.equal(actuationAuthority.registerVehicle({ vehicleId: 'vehicle:1', classId: 'sedan' }).ok, true);
  assert.equal(actuationAuthority.step(0).ok, true);
  assert.equal(submitAndStep(actuationAuthority, 1, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  assert.equal(actuationAuthority.seat.vehicleId, 'vehicle:1');
});

test('abstract actions remap without base key collisions and new actions install no listeners', async () => {
  assert.deepEqual([...BASE_COMMAND_CODES], Object.keys(BASE_COMMAND_BINDINGS));
  for (const code of ['KeyM', 'KeyL', 'KeyG', 'KeyR', 'KeyP', 'KeyK', 'Escape', 'Tab']) {
    assert.ok(BASE_RESERVED_KEYS.includes(code), `${code} must be reserved`);
  }
  for (const action of MODE_ACTIONS) {
    const code = PROPOSED_MODE_BINDINGS[action];
    if (code !== null) {
      assert.equal(BASE_COMMAND_CODES.includes(code), false, `${code} must not be a base command`);
      assert.equal(BASE_RESERVED_KEYS.includes(code), false, `${code} must not collide with base keys`);
    }
  }
  assert.equal(resolveModeAction('KeyE', PROPOSED_MODE_BINDINGS), 'TAKE_MANUAL');
  assert.equal(resolveModeAction('KeyU', PROPOSED_MODE_BINDINGS), 'REQUEST_LEARNING');
  assert.equal(resolveModeAction('KeyZ', PROPOSED_MODE_BINDINGS), 'RETURN_TO_AUTO');
  assert.equal(resolveModeAction('KeyM', PROPOSED_MODE_BINDINGS), null);
  assert.equal(resolveModeAction(null, PROPOSED_MODE_BINDINGS), null);

  const valid = validateModeBindings(PROPOSED_MODE_BINDINGS);
  assert.equal(valid.ok, true);
  assert.equal(valid.bindings.TAKE_MANUAL, 'KeyE');
  assert.equal(valid.bindings.LEAVE_LEARNING, null);
  assert.equal(Object.isFrozen(valid.bindings), true);
  assert.ok(validateModeBindings(PROPOSED_MODE_BINDINGS, { requireAll: true }).ok);

  for (const [bindings, expected] of [
    [{ TAKE_MANUAL: 'KeyM' }, MODE_REASONS.RESERVED_KEY_COLLISION],
    [{ TAKE_MANUAL: 'KeyL' }, MODE_REASONS.RESERVED_KEY_COLLISION],
    [{ TAKE_MANUAL: 'KeyG' }, MODE_REASONS.RESERVED_KEY_COLLISION],
    [{ TAKE_MANUAL: 'KeyR' }, MODE_REASONS.RESERVED_KEY_COLLISION],
    [{ TAKE_MANUAL: 'Escape' }, MODE_REASONS.RESERVED_KEY_COLLISION],
    [{ TAKE_MANUAL: 'KeyE', REQUEST_LEARNING: 'KeyE' }, MODE_REASONS.DUPLICATE_BINDING],
    [{ TAKE_MANUAL: 'ShiftLeft' }, MODE_REASONS.MODIFIER_KEY_FORBIDDEN],
    [{ TAKE_MANUAL: 'MetaLeft' }, MODE_REASONS.MODIFIER_KEY_FORBIDDEN],
    [{ TAKE_MANUAL: 'has space' }, MODE_REASONS.INVALID_KEY_CODE],
    [{ TAKE_MANUAL: 'x'.repeat(65) }, MODE_REASONS.INVALID_KEY_CODE],
    [{ BOGUS: 'KeyE' }, MODE_REASONS.UNKNOWN_ACTION],
    [[], MODE_REASONS.NON_PLAIN_OBJECT],
    [null, MODE_REASONS.NON_PLAIN_OBJECT],
  ]) {
    const refused = validateModeBindings(bindings);
    assert.equal(refused.ok, false, JSON.stringify(bindings));
    assert.equal(refused.reason, expected, JSON.stringify(bindings));
  }
  const accessorBindings = {};
  Object.defineProperty(accessorBindings, 'TAKE_MANUAL', {
    enumerable: true,
    get() { return 'Digit9'; },
  });
  assert.equal(validateModeBindings(accessorBindings).reason, MODE_REASONS.ACCESSOR_FIELD);
  const symbolBindings = { TAKE_MANUAL: 'Digit9' };
  symbolBindings[Symbol('x')] = 1;
  assert.equal(validateModeBindings(symbolBindings).reason, MODE_REASONS.SYMBOL_FIELD);
  assert.equal(
    validateModeBindings({ TAKE_MANUAL: 'KeyK' }, { reservedKeys: ['KeyK'] }).reason,
    MODE_REASONS.RESERVED_KEY_COLLISION,
  );
  const remapped = validateModeBindings({
    TAKE_MANUAL: 'KeyE',
    REQUEST_LEARNING: 'KeyU',
    RETURN_TO_AUTO: 'KeyZ',
    LEAVE_LEARNING: 'Digit9',
  }, { requireAll: true });
  assert.equal(remapped.ok, true);
  assert.equal(remapped.bindings.LEAVE_LEARNING, 'Digit9');

  // Pure key evaluation rejects blocked context and resolves remapped actions.
  assert.equal(evaluateModeKey({ code: 'KeyE' }).action, 'TAKE_MANUAL');
  const remappedEval = evaluateModeKey({
    code: 'Digit9',
    bindings: remapped.bindings,
  });
  assert.equal(remappedEval.ok, true);
  assert.equal(remappedEval.action, 'LEAVE_LEARNING');
  assert.equal(evaluateModeKey({ code: 'KeyQ' }).action, null);
  assert.equal(evaluateModeKey({ code: 'KeyE', repeat: true }).reason, MODE_REASONS.REPEAT_IGNORED);
  assert.equal(evaluateModeKey({ code: 'KeyE', metaKey: true }).reason, MODE_REASONS.MODIFIER_SHORTCUT_REJECTED);
  assert.equal(evaluateModeKey({ code: 'KeyE', ctrlKey: true }).reason, MODE_REASONS.MODIFIER_SHORTCUT_REJECTED);
  assert.equal(evaluateModeKey({ code: 'KeyE', altKey: true }).reason, MODE_REASONS.MODIFIER_SHORTCUT_REJECTED);
  assert.equal(evaluateModeKey({ code: 'MetaLeft', modifierOnly: true }).reason, MODE_REASONS.MODIFIER_ONLY);
  assert.equal(evaluateModeKey({ code: 'KeyE', imeComposing: true }).reason, MODE_REASONS.IME_COMPOSING);
  assert.equal(evaluateModeKey({ code: 'KeyE', editableFocus: true }).reason, MODE_REASONS.EDITABLE_FOCUS);
  assert.equal(evaluateModeKey({ code: 'KeyE', dialogOpen: true }).reason, MODE_REASONS.DIALOG_OPEN);
  assert.equal(evaluateModeKey({ code: 'KeyE', panelOpen: true }).reason, MODE_REASONS.PANEL_OPEN);
  assert.equal(evaluateModeKey({ code: 'KeyE', paused: true }).reason, MODE_REASONS.PAUSED);
  assert.equal(evaluateModeKey({ code: 'KeyE', inputBlocked: true }).reason, MODE_REASONS.INPUT_BLOCKED);
  assert.equal(evaluateModeKey({ code: 'KeyE', parity: 1 }).reason, MODE_REASONS.UNKNOWN_FIELD);

  const clearCalls = [];
  const authority = createAuthority({
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  authority.step(0);
  assert.equal(authority.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).ok, true);
  assert.equal(authority.stats().pendingIntents, 1);
  const badRemap = authority.remapBindings({ TAKE_MANUAL: 'KeyM' });
  assert.equal(badRemap.ok, false);
  assert.equal(badRemap.reason, MODE_REASONS.RESERVED_KEY_COLLISION);
  assert.equal(authority.bindings.TAKE_MANUAL, 'KeyE');
  assert.equal(authority.stats().pendingIntents, 1, 'failed remap must not clear pending input');
  const remap = authority.remapBindings({
    TAKE_MANUAL: 'KeyE',
    REQUEST_LEARNING: 'KeyU',
    RETURN_TO_AUTO: 'KeyZ',
    LEAVE_LEARNING: 'Digit9',
  });
  assert.equal(remap.ok, true);
  assert.equal(remap.bindings.LEAVE_LEARNING, 'Digit9');
  assert.equal(authority.resolveAction('Digit9'), 'LEAVE_LEARNING');
  assert.equal(authority.stats().pendingIntents, 0);
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].reason, INPUT_CLEAR_REASONS.REMAP);
  assert.equal(authority.stats().retainedBatches, 0);
  assert.equal(authority.remapBindings({ UNKNOWN: 'KeyK' }).reason, MODE_REASONS.UNKNOWN_ACTION);
  assert.equal(authority.remapBindings({ TAKE_MANUAL: 'KeyM' }).reason, MODE_REASONS.RESERVED_KEY_COLLISION);

  // Source invariants: pure domain (no DOM/listeners/wall clock/random/renderer)
  // and base command keys untouched in main.js (no new global listeners added).
  const source = await readFile(join(ROOT, '..', 'src', 'sim', 'modes.js'), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bDate\b/, /\bperformance\b/, /\bMath\.random\b/, /\bsetTimeout\b/,
    /\bsetInterval\b/, /\baddEventListener\b/, /\bremoveEventListener\b/,
    /\brequestAnimationFrame\b/, /\bwindow\./, /\bdocument\./, /\bTHREE\b/,
    /\blocalStorage\b/, /\bfetch\b/,
  ]) {
    assert.equal(pattern.test(code), false, `modes.js must not contain ${pattern}`);
  }
  const mainSource = await readFile(join(ROOT, '..', 'src', 'main.js'), 'utf8');
  const commandMatch = mainSource.match(/const commands = \{([^}]+)\};/);
  assert.ok(commandMatch, 'base commands map must remain in src/main.js');
  const commandCodes = [...commandMatch[1].matchAll(/([A-Za-z0-9]+)\s*:/g)].map((match) => match[1]);
  for (const expected of ['KeyM', 'KeyL', 'KeyG', 'KeyI', 'KeyX', 'KeyK', 'F3', 'Home']) {
    assert.ok(commandCodes.includes(expected), `${expected} base binding must remain`);
  }
  for (const codeName of commandCodes) {
    assert.ok(BASE_RESERVED_KEYS.includes(codeName), `${codeName} must be reserved`);
  }
  for (const action of MODE_ACTIONS) {
    assert.equal(commandCodes.includes(PROPOSED_MODE_BINDINGS[action]), false);
  }
  // No mode action/global key handler was added to main.js by PBI 290.
  assert.equal(/TAKE_MANUAL|REQUEST_LEARNING|RETURN_TO_AUTO|LEAVE_LEARNING/.test(mainSource), false);
});

test('validated event bus receives frozen exact-tick and deterministic mode events', () => {
  const bus = createEventBus({ sessionId: 'session:bus', worldEpoch: 4, learningEpoch: 5, tick: 0 });
  const events = [];
  bus.subscribe((event) => events.push(event));
  const authority = createControlAuthority({
    bus,
    startTick: 0,
    vehicles: [
      { vehicleId: 'vehicle:1', classId: 'sedan' },
      { vehicleId: 'vehicle:2', classId: 'compact' },
    ],
  });
  assert.equal(bus.hasEventType(MODE_EVENT_TYPE), true);
  assert.equal(authority.sessionId, 'session:bus');
  assert.equal(authority.worldEpoch, 4);
  assert.equal(authority.learningEpoch, 5);
  assert.equal(bus.stats().entityCount, 2);

  authority.step(0);
  assert.equal(events.length, 0);
  assert.equal(submitAndStep(authority, 1, 'vehicle:1', 'TAKE_MANUAL').ok, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, MODE_EVENT_TYPE);
  assert.equal(events[0].tick, 1);
  assert.equal(events[0].sessionId, 'session:bus');
  assert.equal(events[0].worldEpoch, 4);
  assert.equal(events[0].learningEpoch, 5);
  assert.deepEqual([...events[0].entities], ['vehicle:1']);
  assert.equal(events[0].payload.vehicleId, 'vehicle:1');
  assert.equal(events[0].payload.action, 'TAKE_MANUAL');
  assert.equal(events[0].payload.fromMode, 'AUTO');
  assert.equal(events[0].payload.toMode, 'MANUAL');
  assert.equal(events[0].payload.closedSegmentId, null);
  assert.equal(events[0].payload.learningEligible, false);
  const openedId = events[0].payload.openedSegmentId;
  assert.ok(openedId && openedId.length <= 256);
  assert.equal(Object.isFrozen(events[0]), true);
  assert.equal(Object.isFrozen(events[0].payload), true);

  authority.setLearningEligibility('vehicle:1', true);
  assert.equal(submitAndStep(authority, 2, 'vehicle:1', 'REQUEST_LEARNING').ok, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].tick, 2);
  assert.equal(events[1].payload.action, 'REQUEST_LEARNING');
  assert.equal(events[1].payload.fromMode, 'MANUAL');
  assert.equal(events[1].payload.toMode, 'LEARNING');
  assert.equal(events[1].payload.closedSegmentId, openedId);
  assert.equal(events[1].payload.learningEligible, true);
  const learningId = events[1].payload.openedSegmentId;
  assert.notEqual(learningId, openedId);

  assert.equal(authority.submitIntent({ tick: 3, vehicleId: 'vehicle:1', action: 'RETURN_TO_AUTO' }).ok, true);
  assert.equal(authority.submitVehicleChange({ tick: 3, vehicleId: 'vehicle:2' }).ok, true);
  // vehicleChange releases the seat via VEHICLE_SWITCH; the request on the old
  // holder conflicts with the switch and rejects the whole batch atomically.
  const conflict = authority.step(3);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.batchAccepted, false);
  assert.equal(authority.seat.vehicleId, 'vehicle:1');
  assert.equal(events.length, 2);

  assert.equal(authority.submitVehicleChange({ tick: 4, vehicleId: 'vehicle:2' }).ok, true);
  const switched = authority.step(4);
  assert.equal(switched.ok, true);
  assert.equal(events.length, 3);
  assert.equal(events[2].tick, 4);
  assert.equal(events[2].payload.vehicleId, 'vehicle:1');
  assert.equal(events[2].payload.action, 'VEHICLE_SWITCH');
  assert.equal(events[2].payload.fromMode, 'LEARNING');
  assert.equal(events[2].payload.toMode, 'AUTO');
  assert.equal(events[2].payload.closedSegmentId, learningId);
  assert.equal(events[2].payload.openedSegmentId, null);
  assert.equal(events[2].payload.learningEligible, true);

  // Replaying the same scenario creates byte-identical events and ids.
  function replay() {
    const localBus = createEventBus({ sessionId: 'session:bus', worldEpoch: 4, learningEpoch: 5, tick: 0 });
    const localEvents = [];
    localBus.subscribe((event) => localEvents.push(event));
    const local = createControlAuthority({
      bus: localBus,
      startTick: 0,
      vehicles: [
        { vehicleId: 'vehicle:1', classId: 'sedan' },
        { vehicleId: 'vehicle:2', classId: 'compact' },
      ],
    });
    local.step(0);
    local.step(1, { requests: [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }] });
    local.setLearningEligibility('vehicle:1', true);
    local.step(2, { requests: [{ tick: 2, vehicleId: 'vehicle:1', action: 'REQUEST_LEARNING' }] });
    local.step(3);
    local.step(4, { vehicleChange: { tick: 4, vehicleId: 'vehicle:2' } });
    return { events: localEvents, snapshot: local.snapshot() };
  }
  const first = assertDeterministic(replay, 'bus replay');
  assert.equal(first.events.length, 3);
  assertCanonicalEqual(canonicalClone(events), canonicalClone(first.events), 'event stream deterministic');

  assert.throws(() => createControlAuthority({
    bus,
    sessionId: 'session:other',
    vehicles: [],
  }), RangeError);
  assert.throws(() => createControlAuthority({
    bus,
    worldEpoch: 9,
    vehicles: [],
  }), RangeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', bus: { nope: true } }), TypeError);
});

test('capacity, identity bounds, context checks and disposal are finite and fail closed', () => {
  assert.equal(MODE_LIMITS.maxVehicles, 110);
  assert.equal(MODE_LIMITS.maxRequests, 110);
  const authority = createAuthority();
  authority.step(0);
  const snapshotBefore = authority.snapshot();
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:1' }).reason, MODE_REASONS.DUPLICATE_VEHICLE_ID);
  assert.equal(authority.registerVehicle({ vehicleId: '' }).reason, MODE_REASONS.INVALID_VEHICLE_ID);
  assert.equal(authority.registerVehicle({ vehicleId: 'x'.repeat(257) }).reason, MODE_REASONS.INVALID_VEHICLE_ID);
  assert.equal(authority.registerVehicle({ vehicleId: 'bad\nid' }).reason, MODE_REASONS.INVALID_VEHICLE_ID);
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:x', incarnation: -1 }).reason, MODE_REASONS.INVALID_INCARNATION);
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:x', classId: 4 }).reason, MODE_REASONS.INVALID_IDENTITY);
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:x', extra: 1 }).reason, MODE_REASONS.UNKNOWN_FIELD);
  assert.equal(authority.registerVehicle({ vehicleId: 'vehicle:x', classId: null, playerId: 'p', profileId: 'pr', baseVersionId: 'b' }).ok, true);
  assert.equal(authority.registerVehicle({ vehicleId: 'v'.repeat(256) }).ok, true);
  assert.equal(authority.snapshot().vehicles.length, 4);

  // 110 vehicle limit.
  const many = createControlAuthority({ sessionId: 'session:many' });
  for (let index = 0; index < MODE_LIMITS.maxVehicles; index += 1) {
    const result = many.registerVehicle({ vehicleId: `vehicle:${String(index).padStart(3, '0')}` });
    assert.equal(result.ok, true, `register ${index}`);
  }
  const over = many.registerVehicle({ vehicleId: 'vehicle:over' });
  assert.equal(over.ok, false);
  assert.equal(over.reason, MODE_REASONS.VEHICLE_LIMIT);

  // 110 request capacity: pending queue and direct batch limits are bounded.
  const queue = createControlAuthority({
    sessionId: 'session:queue',
    vehicles: [{ vehicleId: 'vehicle:1' }],
  });
  queue.step(0);
  for (let index = 0; index < MODE_LIMITS.maxRequests; index += 1) {
    assert.equal(queue.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).ok, true);
  }
  const queueOver = queue.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' });
  assert.equal(queueOver.ok, false);
  assert.equal(queueOver.reason, MODE_REASONS.REQUEST_LIMIT);
  assert.equal(queue.stats().pendingIntents, MODE_LIMITS.maxRequests);
  assert.equal(queue.step(1, { requests: [{ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }] }).reason, MODE_REASONS.REQUEST_LIMIT);
  assert.equal(queue.tick, 0, 'over-limit request batch rejected before physical advancement');

  // Direct request array over 110 rejected before physical advancement.
  const overBatch = queue.step(1, {
    requests: Array.from({ length: MODE_LIMITS.maxRequests + 1 }, () => ({
      tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL',
    })),
  });
  assert.equal(overBatch.reason, MODE_REASONS.REQUEST_LIMIT);
  assert.equal(overBatch.stepAccepted, false);

  // Session ID bound at controller construction (256 ok, 257 refused).
  const exactSession = createControlAuthority({ sessionId: 's'.repeat(256) });
  assert.equal(exactSession.sessionId.length, 256);
  assert.throws(() => createControlAuthority({ sessionId: 's'.repeat(257) }), TypeError);
  assert.throws(() => createControlAuthority({}), TypeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', unknownOption: true }), TypeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', maxVehicles: 111 }), RangeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', maxRequests: 0 }), RangeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', bindings: { TAKE_MANUAL: 'KeyM' } }), TypeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', keyboardClear: 5 }), TypeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', vehicles: [{ vehicleId: '' }] }), TypeError);
  assert.throws(() => createControlAuthority({ sessionId: 's', vehicles: 'no' }), TypeError);

  // Non-zero startTick accepts only the start tick first and then consecutive.
  const late = createControlAuthority({ sessionId: 'session:late', startTick: 10, vehicles: [{ vehicleId: 'v' }] });
  assert.equal(late.tick, null);
  assert.equal(late.nextTick, 10);
  assert.equal(late.step(9).reason, MODE_REASONS.TICK_NOT_NEXT);
  assert.equal(late.submitIntent({ tick: 10, vehicleId: 'v', action: 'TAKE_MANUAL' }).ok, true);
  const lateStep = late.step(10);
  assert.equal(lateStep.ok, true);
  assert.equal(late.seat.mode, 'MANUAL');
  assert.equal(late.seat.segmentId.length <= 256, true);

  // Snapshot is deeply frozen and carries no references to internal state.
  assert.equal(Object.isFrozen(snapshotBefore), true);
  assert.equal(Object.isFrozen(snapshotBefore.vehicles), true);
  assert.equal(Object.isFrozen(snapshotBefore.vehicles[0]), true);
  assert.throws(() => { snapshotBefore.vehicles[0].mode = 'LEARNING'; }, TypeError);
  assert.throws(() => { snapshotBefore.host.paused = true; }, TypeError);
  assert.equal(authority.snapshot().counters.batchesRetained, undefined);
  assert.equal(authority.stats().retainedBatches, 0);
  assert.equal(authority.stats().historyRetained, 0);

  // Disposal clears held/pending input once, is idempotent and fails closed.
  const independentBefore = canonicalClone(authority.snapshot());
  const clearCalls = [];
  const disposable = createAuthority({
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  disposable.step(0);
  assert.equal(disposable.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).ok, true);
  const disposed = disposable.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.clearedIntents, 1);
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].reason, INPUT_CLEAR_REASONS.DISPOSE);
  assert.equal(disposable.disposed, true);
  assert.equal(disposable.snapshot().vehicles.length, 0);
  assert.equal(disposable.snapshot().seat, null);
  const disposedAgain = disposable.dispose();
  assert.equal(disposedAgain.ok, true);
  assert.equal(disposedAgain.alreadyDisposed, true);
  assert.equal(clearCalls.length, 1, 'idempotent dispose does not re-clear');
  assert.equal(disposable.registerVehicle({ vehicleId: 'x' }).reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.submitIntent({ tick: 1, vehicleId: 'vehicle:1', action: 'TAKE_MANUAL' }).reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.step(1).reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.selectVehicle('vehicle:1').reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.syncHost({ paused: true }).reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.remapBindings({ TAKE_MANUAL: 'Digit9' }).reason, MODE_REASONS.DISPOSED);
  assert.equal(disposable.clearInput(INPUT_CLEAR_REASONS.PAUSE).reason, MODE_REASONS.DISPOSED);
  assertCanonicalEqual(authority.snapshot(), independentBefore, 'other controllers remain independent');
});

test('seeded fixtures run timestamp-free, deterministic pause/resume physics and replay snapshots', () => {
  const fixture = createFixture({ seed: 'modes:290:replay', tick: 0, data: { z: 0, speed: 18 } });
  const clearCalls = [];
  const authority = createControlAuthority({
    sessionId: 'session:replay',
    startTick: 0,
    learningEpoch: 1,
    vehicles: [{ vehicleId: 'vehicle:replay', classId: 'compact', incarnation: 7 }],
    keyboardClear: (payload) => clearCalls.push(canonicalClone(payload)),
  });
  authority.setLearningEligibility('vehicle:replay', true);
  const fixedDt = 1 / 120;
  const actionsByTick = {
    1: 'TAKE_MANUAL',
    2: 'REQUEST_LEARNING',
    5: 'LEAVE_LEARNING',
    7: 'RETURN_TO_AUTO',
  };
  const ticks = [];
  let pausedAttempt = null;

  const advanceController = (controllerTick, dt) => {
    const action = actionsByTick[controllerTick];
    let result;
    if (action) {
      result = authority.step(controllerTick, {
        requests: [{
          tick: controllerTick,
          vehicleId: 'vehicle:replay',
          action,
          sessionId: 'session:replay',
          worldEpoch: 0,
          learningEpoch: 1,
          incarnation: 7,
        }],
      });
      assert.equal(result.ok, true, `tick ${controllerTick} ${action}: ${result.reason}`);
    } else {
      result = authority.step(controllerTick);
      assert.equal(result.ok, true, `tick ${controllerTick}: ${result.reason}`);
    }
    const beforeStep = fixture.data.z;
    fixture.data.z -= fixture.data.speed * dt;
    assertClose(fixture.data.z - beforeStep, -fixture.data.speed * dt, 1e-6);
    ticks.push({
      tick: controllerTick,
      dataZ: fixture.data.z,
      mode: authority.readModel('vehicle:replay').mode,
      learningEligible: authority.readModel('vehicle:replay').learningEligible,
      seat: authority.seat ? authority.seat.vehicleId : null,
      ok: result.ok,
      transitions: result.transitions.map((entry) => ({
        action: entry.action,
        fromMode: entry.fromMode,
        toMode: entry.toMode,
        acceptedTick: entry.acceptedTick,
        closed: entry.closedSegment && entry.closedSegment.segmentId,
        opened: entry.openedSegment && entry.openedSegment.segmentId,
      })),
    });
  };

  // Ticks 0..2: AUTO -> MANUAL -> LEARNING.
  fixture.advance(3, ({ tick, dt }) => {
    assert.equal(dt, fixedDt);
    advanceController(tick, dt);
  });
  // One paused fixture span: no tick is accepted and physics does not move.
  authority.syncHost({ paused: true });
  const beforePausedAttemptZ = fixture.data.z;
  fixture.advance(1, ({ tick, dt }) => {
    assert.equal(tick, 3);
    assert.equal(dt, fixedDt);
    pausedAttempt = authority.step(3);
    assert.equal(pausedAttempt.ok, false);
    assert.equal(pausedAttempt.stepAccepted, false);
    assert.equal(pausedAttempt.reason, MODE_REASONS.PAUSED);
    assert.equal(fixture.data.z, beforePausedAttemptZ);
  });
  // Resume and run controller ticks 3..8 on consecutive fixed ticks.
  authority.syncHost({ paused: false });
  fixture.advance(6, ({ dt }) => {
    assert.equal(dt, fixedDt);
    advanceController(authority.nextTick, dt);
  });

  assert.equal(authority.tick, 8);
  assert.equal(authority.seat, null);
  assert.equal(authority.getOpenSegment('vehicle:replay'), null);
  assert.equal(ticks.length, 9);
  assert.equal(pausedAttempt.reason, MODE_REASONS.PAUSED);
  assert.deepEqual(ticks.map((entry) => entry.tick), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ticks[3].mode, 'LEARNING', 'resume first tick keeps the open LEARNING segment');
  assert.equal(ticks[4].mode, 'LEARNING');
  assert.equal(ticks[4].learningEligible, true);
  assert.equal(ticks[5].mode, 'MANUAL');
  assert.equal(ticks[5].learningEligible, false);
  assert.equal(ticks[6].mode, 'MANUAL');
  assert.equal(ticks[7].mode, 'AUTO');
  assert.equal(ticks[8].mode, 'AUTO');
  assert.equal(fixture.tick, 10);
  assert.equal(fixture.time, 10 / 120);
  assert.ok(nearlyEqual(fixture.data.z, -18 * 9 / 120, 1e-6), 'paused span contributes no physics movement');
  const clearReasons = clearCalls.map((call) => call.reason);
  assert.equal(clearReasons.includes(INPUT_CLEAR_REASONS.PAUSE), true);
  assert.equal(clearReasons.includes(INPUT_CLEAR_REASONS.SEAT_RELEASE), true);
  assert.equal(clearCalls.length, 2);

  // Replaying the scenario produces canonical-identical snapshots, receipts
  // and clear events; no wall clock or unseeded randomness is involved.
  const replayResult = {
    snapshot: authority.snapshot(),
    stats: authority.stats(),
    ticks,
    clears: clearCalls,
  };
  const replayScenario = () => {
    const localClears = [];
    const local = createControlAuthority({
      sessionId: 'session:replay',
      startTick: 0,
      learningEpoch: 1,
      vehicles: [{ vehicleId: 'vehicle:replay', classId: 'compact', incarnation: 7 }],
      keyboardClear: (payload) => localClears.push(canonicalClone(payload)),
    });
    local.setLearningEligibility('vehicle:replay', true);
    const localTicks = [];
    local.step(0);
    localTicks.push(0);
    local.step(1, { requests: [{ tick: 1, vehicleId: 'vehicle:replay', action: 'TAKE_MANUAL' }] });
    local.step(2, { requests: [{ tick: 2, vehicleId: 'vehicle:replay', action: 'REQUEST_LEARNING' }] });
    localTicks.push(1, 2);
    local.syncHost({ paused: true });
    assert.equal(local.step(3).reason, MODE_REASONS.PAUSED);
    local.syncHost({ paused: false });
    local.step(3);
    local.step(4);
    local.step(5, { requests: [{ tick: 5, vehicleId: 'vehicle:replay', action: 'LEAVE_LEARNING' }] });
    local.step(6);
    local.step(7, { requests: [{ tick: 7, vehicleId: 'vehicle:replay', action: 'RETURN_TO_AUTO' }] });
    local.step(8);
    localTicks.push(3, 4, 5, 6, 7, 8);
    return {
      snapshot: local.snapshot(),
      stats: local.stats(),
      ticksSeen: localTicks,
      clears: localClears,
    };
  };
  const replayed = assertDeterministic(replayScenario, 'seeded mode replay');
  assertCanonicalEqual(replayed.snapshot, replayResult.snapshot, 'snapshot replay');
  assertCanonicalEqual(replayed.stats, replayResult.stats, 'stats replay');
  assertCanonicalEqual(replayed.clears, replayResult.clears, 'clear replay');
  assert.deepEqual(replayed.ticksSeen, ticks.map((entry) => entry.tick));
  assert.equal(replayed.snapshot.counters.acceptedSteps, 9);
  assert.equal(replayed.snapshot.tick, 8);
  assert.equal(replayed.snapshot.revision, replayResult.snapshot.revision);
});
