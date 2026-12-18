/**
 * Deterministic tests for PBI 317: physical pickup/dropoff gates over the real
 * ride lifecycle FSM and service zones. Covers XZ boundary-inclusive zone
 * evaluation, speed magnitude threshold, 120 Hz dwell proof at exactly 360
 * intervals, proof resets (leave/wrong zone/speed/displacement/gap/stale),
 * same-tick replay idempotency, closed reasons and check order, one-shot
 * lifecycle events, completion retention/replay, claim release on dropoff,
 * missing-claim refusal, reset/dispose, limits, determinism and manual==auto
 * single-function evaluation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PICKUP_DROPOFF_ERROR_REASONS,
  PICKUP_DROPOFF_EVENT_KINDS,
  PICKUP_DROPOFF_EVENT_NAMES,
  PICKUP_DROPOFF_LIMITS,
  PICKUP_DROPOFF_REASONS,
  PICKUP_DROPOFF_RULES,
  PICKUP_DROPOFF_SCHEMA_VERSION,
  PICKUP_DROPOFF_STAGES,
  PICKUP_DROPOFF_STAGE_LIST,
  PICKUP_DROPOFF_STATUSES,
  PICKUP_DROPOFF_TICK_HZ,
  PICKUP_DROPOFF_UNITS,
  PICKUP_DROPOFF_VERSION,
  PickupDropoffError,
  createPickupDropoffGates,
  pickupDropoffEventId,
} from '../src/sim/pickup-dropoff.js';
import {
  RIDE_FSM_ERROR_REASONS,
  RIDE_STATES,
  RideFsmError,
  createRideFsm,
} from '../src/sim/ride-fsm.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const NS = 'gate-test';
const PICKUP_A = 'zone:test:pickup-a';
const DROPOFF_B = 'zone:test:dropoff-b';
const BOTH_C = 'zone:test:both-c';
const DROPOFF_D = 'zone:test:dropoff-d';
const PICKUP_E = 'zone:test:pickup-e';

function lane(id, start, end, access = ['CIVIL', 'TAXI']) {
  return {
    id,
    access,
    category: 'urban',
    speedLimitMps: 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function customMap() {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'pickup-dropoff-fixture',
    units: 'SI',
    lanes: [
      lane('A0', [0, 0, 0], [20, 0, 0]),
      lane('A1', [20, 0, 0], [40, 0, 0]),
      lane('B0', [40, 0, 0], [40, 0, 40]),
      lane('C0', [40, 0, 40], [20, 0, 40]),
      lane('D0', [20, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 0]),
    ],
    intersections: [],
    connections: [
      continuation('A0', 'A1'),
      continuation('A1', 'B0'),
      continuation('B0', 'C0'),
      continuation('C0', 'D0'),
      continuation('D0', 'E0'),
      continuation('E0', 'A0'),
    ],
    serviceZones: [],
  };
}

function authoredZone(zoneId, kind, laneId, anchorPoint, polygon) {
  return {
    zoneId,
    kind,
    access: ['TAXI'],
    polygon,
    laneIds: [laneId],
    anchor: { point: anchorPoint, laneId },
  };
}

function makeZones() {
  return createServiceZones({
    map: customMap(),
    zones: [
      authoredZone(PICKUP_A, 'PICKUP', 'A0', [10, 0, 0], [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]]),
      authoredZone(DROPOFF_B, 'DROPOFF', 'A1', [30, 0, 0], [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]]),
      authoredZone(BOTH_C, 'BOTH', 'C0', [30, 0, 40], [[27, 38.5], [33, 38.5], [33, 41.5], [27, 41.5]]),
      authoredZone(DROPOFF_D, 'DROPOFF', 'D0', [10, 0, 40], [[7, 38.5], [13, 38.5], [13, 41.5], [7, 41.5]]),
      authoredZone(PICKUP_E, 'PICKUP', 'E0', [0, 0, 20], [[-1.5, 17], [-1.5, 23], [1.5, 23], [1.5, 17]]),
    ],
  });
}

const ZONES = makeZones();

function makeRoute(lanes, costSeconds) {
  return {
    status: 'READY',
    originLaneId: lanes[0] ?? null,
    destinationKind: 'ZONE',
    destinationId: DROPOFF_B,
    destinationLaneId: null,
    path: [...lanes],
    laneCount: lanes.length,
    costSeconds,
    distanceM: costSeconds * 10,
    expansions: 1,
    detail: null,
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
    blockedSignature: null,
    trafficSignature: null,
  };
}

function makeAssignment(options = {}) {
  const requestId = options.requestId ?? 'req-1';
  const taxiId = options.taxiId ?? 'taxi-1';
  const pickupZoneId = options.pickupZoneId ?? PICKUP_A;
  const dropoffZoneId = options.dropoffZoneId ?? DROPOFF_B;
  const pickupCostSeconds = options.pickupCostSeconds ?? 2;
  const tripCostSeconds = options.tripCostSeconds ?? 3;
  const pickupRoute = options.pickupRoute ?? makeRoute(options.pickupLanes ?? ['A0', 'A1'], pickupCostSeconds);
  const tripRoute = options.tripRoute ?? makeRoute(options.tripLanes ?? ['A1', 'B0'], tripCostSeconds);
  return {
    assignmentId: options.assignmentId ?? `assign:${taxiId}:${requestId}`,
    requestId,
    taxiId,
    namespace: options.namespace ?? NS,
    status: 'ASSIGNED',
    assignedTick: options.assignedTick ?? 0,
    originZoneId: pickupZoneId,
    destinationZoneId: dropoffZoneId,
    pickupZoneId,
    dropoffZoneId,
    pickupRoute,
    tripRoute,
    pickupCostSeconds: options.pickupCostSeconds ?? pickupRoute.costSeconds,
    tripCostSeconds: options.tripCostSeconds ?? tripRoute.costSeconds,
    totalCostSeconds: (options.pickupCostSeconds ?? pickupRoute.costSeconds)
      + (options.tripCostSeconds ?? tripRoute.costSeconds),
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
  };
}

function createFakeDispatcher() {
  const claims = new Map();
  const releaseCalls = [];
  const port = {
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    release(taxiId, reason, tick) {
      releaseCalls.push(Object.freeze({ taxiId, reason, tick }));
      const claim = claims.get(taxiId);
      if (claim === undefined) return null;
      claims.delete(taxiId);
      return Object.freeze({
        ...claim,
        status: 'AVAILABLE',
        released: true,
        reason,
        releasedAtTick: tick,
        nextStatus: 'AVAILABLE',
        cause: null,
      });
    },
  };
  return {
    port,
    releaseCalls,
    addClaim(assignment) {
      claims.set(assignment.taxiId, Object.freeze({ ...assignment }));
      return port;
    },
    removeClaim(taxiId) {
      claims.delete(taxiId);
    },
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    claims() {
      return [...claims.values()];
    },
  };
}

function createScenario(options = {}) {
  const zones = options.zones ?? ZONES;
  const fake = createFakeDispatcher();
  const assignment = makeAssignment(options.assignment);
  fake.addClaim(assignment);
  const fsm = createRideFsm({
    dispatcher: fake.port,
    namespace: assignment.namespace,
    tick: options.fsmTick ?? 0,
  });
  const beginTick = options.beginTick ?? 0;
  const begin = fsm.begin({
    assignment,
    eventId: options.beginEventId ?? `begin:${assignment.requestId}`,
    tick: beginTick,
  });
  const gates = createPickupDropoffGates({
    lifecycle: fsm,
    serviceZones: options.gatesZones ?? zones,
    tick: options.gateTick ?? 0,
  });
  return {
    zones,
    fake,
    assignment,
    fsm,
    begin,
    gates,
    rideId: begin.rideId,
    requestId: assignment.requestId,
    taxiId: assignment.taxiId,
  };
}

function observation(scenario, fields = {}) {
  const stage = fields.stage ?? PICKUP_DROPOFF_STAGES.PICKUP;
  return {
    rideId: fields.rideId ?? scenario.rideId,
    taxiId: fields.taxiId ?? scenario.taxiId,
    stage,
    tick: fields.tick ?? 0,
    x: fields.x ?? (stage === PICKUP_DROPOFF_STAGES.PICKUP ? 10 : 30),
    z: fields.z ?? (stage === PICKUP_DROPOFF_STAGES.PICKUP ? 0 : 0),
    speedMps: fields.speedMps ?? 0,
  };
}

function pickup(scenario, fields = {}) {
  return observation(scenario, { ...fields, stage: PICKUP_DROPOFF_STAGES.PICKUP });
}

function dropoff(scenario, fields = {}) {
  return observation(scenario, { ...fields, stage: PICKUP_DROPOFF_STAGES.DROPOFF });
}

function drivePickup(scenario, options = {}) {
  const startTick = options.startTick ?? 0;
  const x = options.x ?? 10;
  const z = options.z ?? 0;
  let last = null;
  for (let offset = 0; offset <= PICKUP_DROPOFF_RULES.dwellTicks; offset += 1) {
    last = scenario.gates.evaluate(pickup(scenario, {
      tick: startTick + offset,
      x,
      z,
      speedMps: options.speedMps ?? 0,
    }));
  }
  return last;
}

function driveDropoff(scenario, options = {}) {
  const startTick = options.startTick ?? 360;
  const x = options.x ?? 30;
  const z = options.z ?? 0;
  let last = null;
  for (let offset = 0; offset <= PICKUP_DROPOFF_RULES.dwellTicks; offset += 1) {
    last = scenario.gates.evaluate(dropoff(scenario, {
      tick: startTick + offset,
      x,
      z,
      speedMps: options.speedMps ?? 0,
    }));
  }
  return last;
}

function expectPickupDropoffError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PickupDropoffError, `expected PickupDropoffError, got ${caught}`);
  assert.equal(caught.reason, reason);
  assert.ok(Object.values(PICKUP_DROPOFF_ERROR_REASONS).includes(caught.reason));
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Contract constants and validation                                          */
/* -------------------------------------------------------------------------- */

test('exports exact provisional rules, closed vocabularies, limits and event IDs', () => {
  assert.equal(PICKUP_DROPOFF_VERSION, '317-pickup-dropoff-v1');
  assert.equal(PICKUP_DROPOFF_SCHEMA_VERSION, 1);
  assert.equal(PICKUP_DROPOFF_UNITS, 'SI');
  assert.equal(PICKUP_DROPOFF_TICK_HZ, 120);
  assert.ok(Object.isFrozen(PICKUP_DROPOFF_RULES));
  assert.deepEqual({ ...PICKUP_DROPOFF_RULES }, {
    tickRateHz: 120,
    speedThresholdMps: 0.3,
    dwellTicks: 360,
    displacementToleranceM: 0.05,
  });
  assert.deepEqual(PICKUP_DROPOFF_STAGE_LIST, ['PICKUP', 'DROPOFF']);
  assert.deepEqual(Object.values(PICKUP_DROPOFF_STAGES), ['PICKUP', 'DROPOFF']);
  assert.deepEqual(Object.values(PICKUP_DROPOFF_STATUSES), ['PENDING', 'ACCEPTED', 'REJECTED']);
  assert.deepEqual(Object.values(PICKUP_DROPOFF_REASONS), [
    'STALE_TICK',
    'WRONG_RIDE',
    'FOREIGN_VEHICLE',
    'RIDE_NOT_ON_TRIP',
    'WRONG_ZONE',
    'NOT_AT_PICKUP',
    'NOT_AT_DROPOFF',
    'TOO_FAST',
    'NOT_STATIONARY',
  ]);
  assert.deepEqual({ ...PICKUP_DROPOFF_EVENT_NAMES }, {
    PICKUP_ARRIVED: 'ARRIVED_PICKUP',
    PICKUP_BOARDED: 'PICKUP_COMPLETE',
    DROPOFF_ARRIVED: 'ARRIVED_DROPOFF',
    DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
  });
  assert.equal(PICKUP_DROPOFF_LIMITS.maxActiveAttempts, 64);
  assert.equal(PICKUP_DROPOFF_LIMITS.maxRetainedCompletions, 128);
  assert.equal(PICKUP_DROPOFF_LIMITS.polygonVertices, 256);
  assert.equal(PICKUP_DROPOFF_LIMITS.maxIdentityCodeUnits, 512);
  assert.ok(Object.isFrozen(PICKUP_DROPOFF_EVENT_KINDS));
  assert.ok(Object.isFrozen(PICKUP_DROPOFF_LIMITS));

  assert.equal(pickupDropoffEventId('PICKUP_ARRIVED', 'req-42'), 'pickup-arrived:req-42');
  assert.equal(pickupDropoffEventId('PICKUP_BOARDED', 'req-42'), 'pickup-boarded:req-42');
  assert.equal(pickupDropoffEventId('DROPOFF_ARRIVED', 'req-42'), 'dropoff-arrived:req-42');
  assert.equal(pickupDropoffEventId('DROPOFF_COMPLETE', 'req-42'), 'dropoff-complete:req-42');
  const longRequest = 'r'.repeat(256);
  const longId = pickupDropoffEventId('PICKUP_ARRIVED', longRequest);
  assert.ok(longId.startsWith('pickup-arrived:'));
  assert.ok(longId.length <= PICKUP_DROPOFF_LIMITS.maxEventIdCodeUnits);
  assert.equal(longId, pickupDropoffEventId('PICKUP_ARRIVED', longRequest));
  expectPickupDropoffError(() => pickupDropoffEventId('UNKNOWN', 'req'), PICKUP_DROPOFF_ERROR_REASONS.INVALID_INPUT);
});

test('factory validates options, ports and observation schema; unknown fields including mode are rejected', () => {
  expectPickupDropoffError(
    () => createPickupDropoffGates({ lifecycle: ZONES, serviceZones: ZONES }),
    PICKUP_DROPOFF_ERROR_REASONS.PORT_INVALID,
  );
  expectPickupDropoffError(
    () => createPickupDropoffGates({ lifecycle: { getRide() {}, applyEvent() {} }, serviceZones: {} }),
    PICKUP_DROPOFF_ERROR_REASONS.PORT_INVALID,
  );
  const scenario = createScenario();
  const unknownOption = expectPickupDropoffError(
    () => createPickupDropoffGates({
      lifecycle: scenario.fsm,
      serviceZones: ZONES,
      mode: 'MANUAL',
    }),
    PICKUP_DROPOFF_ERROR_REASONS.UNKNOWN_OPTION,
  );
  assert.ok(!(unknownOption instanceof RangeError));
  assert.ok(Object.isFrozen(scenario.gates));
  assert.equal(scenario.gates.rules, PICKUP_DROPOFF_RULES);

  expectPickupDropoffError(
    () => scenario.gates.evaluate({ ...pickup(scenario), mode: 'MANUAL' }),
    PICKUP_DROPOFF_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate({ ...pickup(scenario), zoneId: PICKUP_A }),
    PICKUP_DROPOFF_ERROR_REASONS.UNKNOWN_FIELD,
  );
  const missing = pickup(scenario);
  delete missing.speedMps;
  expectPickupDropoffError(
    () => scenario.gates.evaluate(missing),
    PICKUP_DROPOFF_ERROR_REASONS.MISSING_FIELD,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate({ ...pickup(scenario), stage: 'BOTH' }),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_STAGE,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { tick: 1.5 })),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_TICK,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { tick: -1 })),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_TICK,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { x: Number.NaN })),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_COORDINATE,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { speedMps: Number.POSITIVE_INFINITY })),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_SPEED,
  );
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { rideId: '' })),
    PICKUP_DROPOFF_ERROR_REASONS.INVALID_ID,
  );
  // Invalid calls must not have mutated the ride or lifecycle.
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.TO_PICKUP);
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, 1);
  assert.equal(scenario.gates.tick(), 0);
});

/* -------------------------------------------------------------------------- */
/* Zone, speed and dwell proof                                                */
/* -------------------------------------------------------------------------- */

test('visual arrival without slowing and dwelling never completes the pickup stage', () => {
  const scenario = createScenario();
  const speeds = [6, 4, 2, 1, 0.5, 0.31];
  for (let index = 0; index < speeds.length; index += 1) {
    const decision = scenario.gates.evaluate(pickup(scenario, {
      tick: index,
      x: 7.5 + index * 0.8,
      z: 0,
      speedMps: speeds[index],
    }));
    assert.equal(decision.status, PICKUP_DROPOFF_STATUSES.REJECTED);
    assert.equal(decision.reason, PICKUP_DROPOFF_REASONS.TOO_FAST);
    assert.equal(decision.state, RIDE_STATES.TO_PICKUP);
    assert.equal(decision.events.length, 0);
    assert.equal(decision.transition, null);
    assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
  }
  const ride = scenario.fsm.getRide(scenario.rideId);
  assert.equal(ride.state, RIDE_STATES.TO_PICKUP);
  assert.equal(ride.history.length, 1);
  assert.equal(scenario.gates.stats().counters.arrivals, 0);
  assert.equal(scenario.gates.stats().counters.completions, 0);
});

test('first stationary observation writes ARRIVED_PICKUP once and starts proof at zero', () => {
  const scenario = createScenario();
  const decision = scenario.gates.evaluate(pickup(scenario, { tick: 0, speedMps: 0 }));
  assert.equal(decision.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(decision.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
  assert.equal(decision.rideId, scenario.rideId);
  assert.equal(decision.requestId, scenario.requestId);
  assert.equal(decision.taxiId, scenario.taxiId);
  assert.equal(decision.stage, 'PICKUP');
  assert.equal(decision.state, RIDE_STATES.PICKUP);
  assert.equal(decision.tick, 0);
  assert.equal(decision.zoneId, PICKUP_A);
  assert.equal(decision.zoneMatched, true);
  assert.equal(decision.neighborZoneId, null);
  assert.equal(decision.dwellTicks, 0);
  assert.equal(decision.dwellRequiredTicks, 360);
  assert.equal(decision.dwellRemainingTicks, 360);
  assert.equal(decision.dwellDurationS, 0);
  assert.equal(decision.arrived, true);
  assert.equal(decision.completed, false);
  assert.equal(decision.duplicate, false);
  assert.equal(decision.events.length, 1);
  const transition = decision.events[0];
  assert.equal(transition.event, 'ARRIVED_PICKUP');
  assert.equal(transition.eventId, 'pickup-arrived:req-1');
  assert.equal(transition.fromState, RIDE_STATES.TO_PICKUP);
  assert.equal(transition.toState, RIDE_STATES.PICKUP);
  assert.equal(transition.tick, 0);
  assert.equal(decision.transition, transition);
  assert.equal(decision.release, null);
  assert.ok(Object.isFrozen(decision));
  assert.ok(Object.isFrozen(decision.events));
  assert.ok(Object.isFrozen(decision.transition));

  const ride = scenario.fsm.getRide(scenario.rideId);
  assert.equal(ride.state, RIDE_STATES.PICKUP);
  assert.equal(ride.history.length, 2);
  assert.deepEqual([...ride.appliedEventIds], ['begin:req-1', 'pickup-arrived:req-1']);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fake.releaseCalls.length, 0);

  const proof = scenario.gates.getProof(scenario.rideId, 'PICKUP');
  assert.deepEqual(proof, {
    rideId: scenario.rideId,
    stage: 'PICKUP',
    taxiId: scenario.taxiId,
    startedTick: 0,
    lastTick: 0,
    dwellTicks: 0,
    dwellRequiredTicks: 360,
    dwellRemainingTicks: 360,
    dwellDurationS: 0,
    x: 10,
    z: 0,
  });
});

test('359 intervals is insufficient and 360 completes pickup without releasing the claim', () => {
  const scenario = createScenario();
  const first = scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  assert.equal(first.status, PICKUP_DROPOFF_STATUSES.PENDING);
  let last = first;
  for (let tick = 1; tick <= 359; tick += 1) {
    last = scenario.gates.evaluate(pickup(scenario, { tick }));
    assert.equal(last.status, PICKUP_DROPOFF_STATUSES.PENDING);
    assert.equal(last.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
    assert.equal(last.dwellTicks, tick);
    assert.equal(last.events.length, 0);
    assert.equal(last.transition, null);
    assert.equal(last.completed, false);
  }
  assert.equal(last.dwellTicks, 359);
  assert.equal(last.dwellRemainingTicks, 1);
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.PICKUP);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 359);

  const beforeRide = scenario.fsm.getRide(scenario.rideId);
  const completed = scenario.gates.evaluate(pickup(scenario, { tick: 360 }));
  assert.equal(completed.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(completed.reason, null);
  assert.equal(completed.duplicate, false);
  assert.equal(completed.state, RIDE_STATES.TO_DROPOFF);
  assert.equal(completed.dwellTicks, 360);
  assert.equal(completed.dwellRequiredTicks, 360);
  assert.equal(completed.dwellRemainingTicks, 0);
  assert.equal(completed.dwellDurationS, 3);
  assert.equal(completed.arrived, true);
  assert.equal(completed.completed, true);
  assert.equal(completed.events.length, 1);
  assert.equal(completed.transition.event, 'PICKUP_COMPLETE');
  assert.equal(completed.transition.eventId, 'pickup-boarded:req-1');
  assert.equal(completed.transition.fromState, RIDE_STATES.PICKUP);
  assert.equal(completed.transition.toState, RIDE_STATES.TO_DROPOFF);
  assert.equal(completed.transition.tick, 360);
  assert.equal(completed.release, null);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);

  const afterRide = scenario.fsm.getRide(scenario.rideId);
  assert.equal(afterRide.state, RIDE_STATES.TO_DROPOFF);
  assert.equal(afterRide.history.length, 3);
  for (const field of [
    'pickupZoneId', 'dropoffZoneId', 'pickupCostSeconds', 'tripCostSeconds',
    'totalCostSeconds', 'graphVersion', 'costVersion',
  ]) {
    assert.deepEqual(afterRide[field], beforeRide[field], `${field} must not change on completion`);
  }
  assert.deepEqual(afterRide.pickupRoute, beforeRide.pickupRoute);
  assert.deepEqual(afterRide.tripRoute, beforeRide.tripRoute);
  assert.deepEqual(afterRide.assignment, beforeRide.assignment);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fake.releaseCalls.length, 0);
  const stats = scenario.gates.stats();
  assert.equal(stats.activeAttempts, 0);
  assert.equal(stats.retainedCompletions, 1);
  assert.equal(stats.counters.observations, 361);
  assert.equal(stats.counters.pending, 360);
  assert.equal(stats.counters.accepted, 1);
  assert.equal(stats.counters.arrivals, 1);
  assert.equal(stats.counters.completions, 1);
  assert.equal(stats.counters.events, 2);
});

test('pickup zone boundary is inclusive and before/after behavior follows the contract', () => {
  const boundaryPoints = [
    [7, -1.5],
    [13, -1.5],
    [13, 1.5],
    [7, 1.5],
    [7, 0],
    [10, 1.5],
  ];
  for (const [index, [x, z]] of boundaryPoints.entries()) {
    const scenario = createScenario({ assignment: { requestId: `req-boundary-${index}` } });
    const decision = scenario.gates.evaluate(pickup(scenario, { tick: 0, x, z, speedMps: 0.3 }));
    assert.equal(decision.status, PICKUP_DROPOFF_STATUSES.PENDING, `boundary ${x},${z}`);
    assert.equal(decision.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
    assert.equal(decision.zoneMatched, true);
    assert.equal(decision.state, RIDE_STATES.PICKUP);
  }

  const insideRide = createScenario({ assignment: { requestId: 'req-just-outside' } });
  const outside = insideRide.gates.evaluate(pickup(insideRide, {
    tick: 0,
    x: 13.0001,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(outside.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(outside.reason, PICKUP_DROPOFF_REASONS.NOT_AT_PICKUP);
  assert.equal(outside.zoneMatched, false);
  assert.equal(outside.state, RIDE_STATES.TO_PICKUP);
  assert.equal(outside.events.length, 0);

  const neighborRide = createScenario({ assignment: { requestId: 'req-neighbor' } });
  const neighbor = neighborRide.gates.evaluate(pickup(neighborRide, {
    tick: 0,
    x: 30,
    z: 40,
    speedMps: 0,
  }));
  assert.equal(neighbor.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(neighbor.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(neighbor.neighborZoneId, BOTH_C);
  assert.equal(neighbor.zoneId, PICKUP_A);
  assert.equal(neighbor.detail, 'NEIGHBOR_ZONE');
  assert.equal(neighbor.events.length, 0);

  const dropoffOnlyAsPickup = createScenario({
    assignment: {
      requestId: 'req-wrong-kind',
      pickupZoneId: DROPOFF_D,
      dropoffZoneId: DROPOFF_B,
    },
  });
  const wrongKind = dropoffOnlyAsPickup.gates.evaluate(pickup(dropoffOnlyAsPickup, {
    tick: 0,
    x: 10,
    z: 40,
    speedMps: 0,
  }));
  assert.equal(wrongKind.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(wrongKind.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(wrongKind.detail, 'ZONE_INCOMPATIBLE');
  assert.equal(wrongKind.events.length, 0);
  assert.equal(wrongKind.state, RIDE_STATES.TO_PICKUP);

  const missingZone = createScenario({
    assignment: {
      requestId: 'req-missing-zone',
      pickupZoneId: 'zone:missing',
      dropoffZoneId: DROPOFF_B,
    },
  });
  const missing = missingZone.gates.evaluate(pickup(missingZone, { tick: 0, x: 10, z: 0 }));
  assert.equal(missing.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(missing.detail, 'ZONE_MISSING');
  assert.equal(missing.zoneId, 'zone:missing');

  const noTaxiZones = {
    zones: () => ZONES.zones(),
    zone: (zoneId) => {
      const zone = ZONES.zone(zoneId);
      if (zone !== null && zoneId === PICKUP_A) return { ...zone, access: ['CIVIL'] };
      return zone;
    },
  };
  const noAccess = createScenario({
    assignment: { requestId: 'req-no-taxi-access' },
    gatesZones: noTaxiZones,
  });
  const incompatible = noAccess.gates.evaluate(pickup(noAccess, { tick: 0, x: 10, z: 0 }));
  assert.equal(incompatible.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(incompatible.detail, 'ZONE_INCOMPATIBLE');
});

test('speed threshold is inclusive by magnitude; exceeding it resets proof and TOO_FAST is rejected', () => {
  const scenario = createScenario();
  const first = scenario.gates.evaluate(pickup(scenario, { tick: 0, speedMps: 0 }));
  assert.equal(first.status, PICKUP_DROPOFF_STATUSES.PENDING);
  const atPositive = scenario.gates.evaluate(pickup(scenario, { tick: 1, speedMps: 0.3 }));
  assert.equal(atPositive.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(atPositive.dwellTicks, 1);
  const atNegative = scenario.gates.evaluate(pickup(scenario, { tick: 2, speedMps: -0.3 }));
  assert.equal(atNegative.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(atNegative.dwellTicks, 2);
  const tooFast = scenario.gates.evaluate(pickup(scenario, { tick: 3, speedMps: 0.3001 }));
  assert.equal(tooFast.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(tooFast.reason, PICKUP_DROPOFF_REASONS.TOO_FAST);
  assert.equal(tooFast.zoneMatched, true);
  assert.equal(tooFast.events.length, 0);
  assert.equal(tooFast.state, RIDE_STATES.PICKUP);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.PICKUP);

  const restart = scenario.gates.evaluate(pickup(scenario, { tick: 4, speedMps: 0 }));
  assert.equal(restart.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(restart.dwellTicks, 0);
  assert.equal(restart.events.length, 0);
  assert.equal(restart.transition, null);
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, 2);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').startedTick, 4);
  const next = scenario.gates.evaluate(pickup(scenario, { tick: 5, speedMps: 0 }));
  assert.equal(next.dwellTicks, 1);
});

test('displacement tolerance is inclusive between consecutive observations and resets past tolerance', () => {
  const scenario = createScenario();
  scenario.gates.evaluate(pickup(scenario, { tick: 0, x: 10, z: 0 }));
  const exactTolerance = scenario.gates.evaluate(pickup(scenario, { tick: 1, x: 10.05, z: 0 }));
  assert.equal(exactTolerance.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(exactTolerance.dwellTicks, 1);
  const samePlace = scenario.gates.evaluate(pickup(scenario, { tick: 2, x: 10.05, z: 0 }));
  assert.equal(samePlace.dwellTicks, 2);
  const overTolerance = scenario.gates.evaluate(pickup(scenario, { tick: 3, x: 10.13, z: 0 }));
  assert.equal(overTolerance.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(overTolerance.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
  assert.equal(overTolerance.dwellTicks, 0);
  const proof = scenario.gates.getProof(scenario.rideId, 'PICKUP');
  assert.equal(proof.startedTick, 3);
  assert.equal(proof.dwellTicks, 0);
  assert.equal(proof.x, 10.13);
  const continued = scenario.gates.evaluate(pickup(scenario, { tick: 4, x: 10.13, z: 0 }));
  assert.equal(continued.dwellTicks, 1);
  assert.equal(continued.events.length, 0);
});

test('leaving the target zone, entering a neighbor zone or a missing tick resets proof', () => {
  const scenario = createScenario();
  scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  scenario.gates.evaluate(pickup(scenario, { tick: 1 }));
  scenario.gates.evaluate(pickup(scenario, { tick: 2 }));
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 2);

  const left = scenario.gates.evaluate(pickup(scenario, { tick: 3, x: 500, z: 500 }));
  assert.equal(left.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(left.reason, PICKUP_DROPOFF_REASONS.NOT_AT_PICKUP);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);

  const back = scenario.gates.evaluate(pickup(scenario, { tick: 4 }));
  assert.equal(back.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(back.dwellTicks, 0);
  assert.equal(back.events.length, 0);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').startedTick, 4);

  scenario.gates.evaluate(pickup(scenario, { tick: 5 }));
  const neighbor = scenario.gates.evaluate(pickup(scenario, { tick: 6, x: 30, z: 40 }));
  assert.equal(neighbor.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
  const restart = scenario.gates.evaluate(pickup(scenario, { tick: 7 }));
  assert.equal(restart.dwellTicks, 0);
  assert.equal(restart.events.length, 0);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').startedTick, 7);

  scenario.gates.evaluate(pickup(scenario, { tick: 8 }));
  scenario.gates.evaluate(pickup(scenario, { tick: 9 }));
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 2);
  const gap = scenario.gates.evaluate(pickup(scenario, { tick: 11 }));
  assert.equal(gap.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(gap.dwellTicks, 0);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').startedTick, 11);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').lastTick, 11);

  // Completion still requires exactly 360 intervals from the restarted proof.
  let last = gap;
  for (let tick = 12; tick <= 11 + 359; tick += 1) {
    last = scenario.gates.evaluate(pickup(scenario, { tick }));
  }
  assert.equal(last.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(last.dwellTicks, 359);
  const done = scenario.gates.evaluate(pickup(scenario, { tick: 11 + 360 }));
  assert.equal(done.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(done.dwellTicks, 360);
});

test('stale tick is rejected and resets proof; conflicting same-tick observation is stale', () => {
  const scenario = createScenario();
  scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  scenario.gates.evaluate(pickup(scenario, { tick: 1 }));
  scenario.gates.evaluate(pickup(scenario, { tick: 2 }));
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 2);

  const stale = scenario.gates.evaluate(pickup(scenario, { tick: 1 }));
  assert.equal(stale.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(stale.reason, PICKUP_DROPOFF_REASONS.STALE_TICK);
  assert.equal(stale.duplicate, false);
  assert.equal(stale.detail, 'MODULE_TICK');
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
  assert.equal(scenario.gates.tick(), 2);

  const restart = scenario.gates.evaluate(pickup(scenario, { tick: 3 }));
  assert.equal(restart.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(restart.dwellTicks, 0);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').startedTick, 3);

  const conflict = scenario.gates.evaluate(pickup(scenario, { tick: 3, x: 10.2, speedMps: 0 }));
  assert.equal(conflict.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(conflict.reason, PICKUP_DROPOFF_REASONS.STALE_TICK);
  assert.equal(conflict.detail, 'CONFLICTING_REPEAT');
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
});

test('same observation at the same tick returns the previous decision as duplicate without double counting', () => {
  const scenario = createScenario();
  const first = scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  const repeated = scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.status, first.status);
  assert.equal(repeated.reason, first.reason);
  assert.equal(repeated.state, first.state);
  assert.equal(repeated.dwellTicks, first.dwellTicks);
  assert.equal(repeated.events, first.events);
  assert.equal(repeated.transition, first.transition);
  assert.equal(canonicalJSON({ ...first, duplicate: true }), canonicalJSON(repeated));
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, 2);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 0);
  assert.equal(scenario.gates.stats().counters.observations, 1);
  assert.equal(scenario.gates.stats().counters.duplicates, 1);
  assert.equal(scenario.gates.stats().counters.arrivals, 1);
  assert.equal(scenario.gates.stats().counters.events, 1);

  const next = scenario.gates.evaluate(pickup(scenario, { tick: 1 }));
  assert.equal(next.dwellTicks, 1);
  assert.equal(next.duplicate, false);
  const nextRepeat = scenario.gates.evaluate(pickup(scenario, { tick: 1 }));
  assert.equal(nextRepeat.duplicate, true);
  assert.equal(nextRepeat.dwellTicks, 1);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP').dwellTicks, 1);
  assert.equal(scenario.gates.stats().counters.duplicates, 2);
});

/* -------------------------------------------------------------------------- */
/* Check order, terminal states and dropoff gates                             */
/* -------------------------------------------------------------------------- */

test('check order prioritizes tick freshness, ride existence, claimed taxi and trip state', () => {
  const scenario = createScenario({ gateTick: 5 });
  const staleBeforeRide = scenario.gates.evaluate(pickup(scenario, {
    rideId: 'ride:unknown',
    tick: 4,
  }));
  assert.equal(staleBeforeRide.reason, PICKUP_DROPOFF_REASONS.STALE_TICK);
  assert.equal(staleBeforeRide.detail, 'MODULE_TICK');

  const unknown = scenario.gates.evaluate(pickup(scenario, {
    rideId: 'ride:missing',
    tick: 5,
  }));
  assert.equal(unknown.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(unknown.reason, PICKUP_DROPOFF_REASONS.WRONG_RIDE);
  assert.equal(unknown.detail, 'RIDE_UNKNOWN');
  assert.equal(unknown.state, null);

  const freshScenario = createScenario();
  const foreign = freshScenario.gates.evaluate(pickup(freshScenario, {
    tick: 0,
    taxiId: 'taxi-foreign',
  }));
  assert.equal(foreign.reason, PICKUP_DROPOFF_REASONS.FOREIGN_VEHICLE);
  assert.equal(foreign.state, RIDE_STATES.TO_PICKUP);
  assert.equal(freshScenario.gates.getProof(freshScenario.rideId, 'PICKUP'), null);
  assert.equal(freshScenario.fsm.getRide(freshScenario.rideId).state, RIDE_STATES.TO_PICKUP);
  // A foreign taxi did not consume the tick observation for the real taxi.
  const realFirst = freshScenario.gates.evaluate(pickup(freshScenario, { tick: 0 }));
  assert.equal(realFirst.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(realFirst.dwellTicks, 0);
  // Same-tick foreign observation is FOREIGN_VEHICLE, not a same-tick conflict.
  const foreignSameTick = freshScenario.gates.evaluate(pickup(freshScenario, {
    tick: 0,
    taxiId: 'taxi-foreign',
  }));
  assert.equal(foreignSameTick.reason, PICKUP_DROPOFF_REASONS.FOREIGN_VEHICLE);
  assert.equal(freshScenario.gates.getProof(freshScenario.rideId, 'PICKUP').dwellTicks, 0);
  // Replaying the real observation still returns the cached pending decision.
  const realRepeat = freshScenario.gates.evaluate(pickup(freshScenario, { tick: 0 }));
  assert.equal(realRepeat.duplicate, true);
  assert.equal(realRepeat.dwellTicks, 0);
  const foreignMid = freshScenario.gates.evaluate(pickup(freshScenario, {
    tick: 1,
    taxiId: 'taxi-foreign',
  }));
  assert.equal(foreignMid.reason, PICKUP_DROPOFF_REASONS.FOREIGN_VEHICLE);
  assert.equal(freshScenario.gates.getProof(freshScenario.rideId, 'PICKUP').dwellTicks, 0);
  assert.equal(freshScenario.gates.getProof(freshScenario.rideId, 'PICKUP').lastTick, 0);
  const realSecond = freshScenario.gates.evaluate(pickup(freshScenario, { tick: 1 }));
  assert.equal(realSecond.dwellTicks, 1);

  const beforeTrip = createScenario({ assignment: { requestId: 'req-dropoff-early' } });
  const earlyDropoff = beforeTrip.gates.evaluate(dropoff(beforeTrip, {
    tick: 0,
    x: 30,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(earlyDropoff.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(earlyDropoff.reason, PICKUP_DROPOFF_REASONS.RIDE_NOT_ON_TRIP);
  assert.equal(earlyDropoff.state, RIDE_STATES.TO_PICKUP);
  assert.equal(earlyDropoff.events.length, 0);
  assert.equal(beforeTrip.gates.getProof(beforeTrip.rideId, 'DROPOFF'), null);
  // Pickup proof is independent and unaffected by early dropoff observation.
  const pickupFirst = beforeTrip.gates.evaluate(pickup(beforeTrip, { tick: 0 }));
  assert.equal(pickupFirst.events[0].event, 'ARRIVED_PICKUP');
  const earlyWhileBoarding = beforeTrip.gates.evaluate(dropoff(beforeTrip, {
    tick: 1,
    x: 30,
    z: 0,
  }));
  assert.equal(earlyWhileBoarding.reason, PICKUP_DROPOFF_REASONS.RIDE_NOT_ON_TRIP);
  const pickupSecond = beforeTrip.gates.evaluate(pickup(beforeTrip, { tick: 1 }));
  assert.equal(pickupSecond.dwellTicks, 1);
});

test('cancelled or failed rides are terminal and cannot receive pickup/dropoff completion events', () => {
  for (const terminal of [
    { event: 'CANCELLED', reason: 'PLAYER_CANCELLED', label: 'cancel' },
    { event: 'FAILED', reason: 'TAXI_BLOCKED', label: 'fail' },
  ]) {
    const scenario = createScenario({ assignment: { requestId: `req-${terminal.label}` } });
    scenario.fsm.closeRide(scenario.rideId, {
      event: terminal.event,
      reason: terminal.reason,
      tick: 1,
      eventId: `${terminal.label}-1`,
    });
    const releasesBefore = scenario.fake.releaseCalls.length;
    const decision = scenario.gates.evaluate(pickup(scenario, { tick: 2 }));
    assert.equal(decision.status, PICKUP_DROPOFF_STATUSES.REJECTED);
    assert.equal(decision.reason, PICKUP_DROPOFF_REASONS.WRONG_RIDE);
    assert.equal(decision.detail, 'RIDE_TERMINAL');
    assert.equal(decision.state, terminal.event === 'CANCELLED'
      ? RIDE_STATES.CANCELLED
      : RIDE_STATES.FAILED);
    assert.equal(decision.events.length, 0);
    assert.equal(decision.transition, null);
    assert.equal(decision.completed, false);
    assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
    assert.equal(scenario.fake.releaseCalls.length, releasesBefore);
    assert.equal(scenario.fsm.getRide(scenario.rideId).terminal, true);
  }

  // Dropoff observed on a terminal ride is terminal WRONG_RIDE (not RIDE_NOT_ON_TRIP).
  const scenario = createScenario({ assignment: { requestId: 'req-terminal-dropoff' } });
  scenario.fsm.closeRide(scenario.rideId, {
    event: 'FAILED',
    reason: 'TAXI_DAMAGED',
    tick: 1,
    eventId: 'fail-dropoff',
  });
  const decision = scenario.gates.evaluate(dropoff(scenario, { tick: 2 }));
  assert.equal(decision.reason, PICKUP_DROPOFF_REASONS.WRONG_RIDE);
  assert.equal(decision.detail, 'RIDE_TERMINAL');
});

test('full pickup -> dropoff flow emits stable events, releases the exact claim once and preserves metrics', () => {
  const scenario = createScenario();
  const initialRide = scenario.fsm.getRide(scenario.rideId);
  const pickupCompleted = drivePickup(scenario, { startTick: 0 });
  assert.equal(pickupCompleted.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(pickupCompleted.transition.event, 'PICKUP_COMPLETE');
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.TO_DROPOFF);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fake.releaseCalls.length, 0);

  // Dropoff starts at the same tick the pickup completed; same tick is allowed.
  const dropoffArrival = scenario.gates.evaluate(dropoff(scenario, {
    tick: 360,
    x: 30,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(dropoffArrival.status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(dropoffArrival.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
  assert.equal(dropoffArrival.stage, 'DROPOFF');
  assert.equal(dropoffArrival.state, RIDE_STATES.DROPOFF);
  assert.equal(dropoffArrival.zoneId, DROPOFF_B);
  assert.equal(dropoffArrival.dwellTicks, 0);
  assert.equal(dropoffArrival.arrived, true);
  assert.equal(dropoffArrival.events.length, 1);
  assert.equal(dropoffArrival.transition.event, 'ARRIVED_DROPOFF');
  assert.equal(dropoffArrival.transition.eventId, 'dropoff-arrived:req-1');
  assert.equal(dropoffArrival.transition.fromState, RIDE_STATES.TO_DROPOFF);
  assert.equal(dropoffArrival.transition.toState, RIDE_STATES.DROPOFF);
  assert.equal(dropoffArrival.transition.tick, 360);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);

  let lastPending = dropoffArrival;
  for (let tick = 361; tick <= 719; tick += 1) {
    lastPending = scenario.gates.evaluate(dropoff(scenario, { tick, x: 30, z: 0 }));
    assert.equal(lastPending.status, PICKUP_DROPOFF_STATUSES.PENDING);
    assert.equal(lastPending.reason, PICKUP_DROPOFF_REASONS.NOT_STATIONARY);
    assert.equal(lastPending.dwellTicks, tick - 360);
  }
  assert.equal(lastPending.dwellTicks, 359);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fake.releaseCalls.length, 0);

  const completed = scenario.gates.evaluate(dropoff(scenario, { tick: 720, x: 30, z: 0 }));
  assert.equal(completed.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(completed.reason, null);
  assert.equal(completed.completed, true);
  assert.equal(completed.state, RIDE_STATES.COMPLETED);
  assert.equal(completed.transition.event, 'DROPOFF_COMPLETE');
  assert.equal(completed.transition.eventId, 'dropoff-complete:req-1');
  assert.equal(completed.transition.fromState, RIDE_STATES.DROPOFF);
  assert.equal(completed.transition.toState, RIDE_STATES.COMPLETED);
  assert.equal(completed.transition.terminal, true);
  assert.ok(completed.release !== null);
  assert.equal(completed.release.assignmentId, scenario.assignment.assignmentId);
  assert.equal(completed.release.reason, 'COMPLETED');
  assert.equal(completed.release.releasedAtTick, 720);
  assert.equal(completed.release.rideId, scenario.rideId);
  assert.deepEqual(scenario.fake.releaseCalls, [{
    taxiId: scenario.taxiId,
    reason: 'COMPLETED',
    tick: 720,
  }]);
  assert.equal(scenario.fake.claim(scenario.taxiId), null);
  const finalRide = scenario.fsm.getRide(scenario.rideId);
  assert.equal(finalRide.state, RIDE_STATES.COMPLETED);
  assert.equal(finalRide.terminal, true);
  assert.equal(finalRide.releaseReason, 'COMPLETED');
  assert.equal(finalRide.history.length, 5);
  assert.deepEqual([...finalRide.appliedEventIds], [
    'begin:req-1',
    'pickup-arrived:req-1',
    'pickup-boarded:req-1',
    'dropoff-arrived:req-1',
    'dropoff-complete:req-1',
  ]);
  for (const field of [
    'pickupZoneId', 'dropoffZoneId', 'pickupCostSeconds', 'tripCostSeconds',
    'totalCostSeconds', 'graphVersion', 'costVersion',
  ]) {
    assert.deepEqual(finalRide[field], initialRide[field], `${field} must not change`);
  }
  assert.deepEqual(finalRide.pickupRoute, initialRide.pickupRoute);
  assert.deepEqual(finalRide.tripRoute, initialRide.tripRoute);
  assert.deepEqual(finalRide.assignment, initialRide.assignment);

  // Same-tick replay of completion returns duplicate with same transition/release and no second release.
  const replaySameTick = scenario.gates.evaluate(dropoff(scenario, { tick: 720, x: 30, z: 0 }));
  assert.equal(replaySameTick.duplicate, true);
  assert.equal(replaySameTick.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(replaySameTick.completed, true);
  assert.equal(replaySameTick.transition, completed.transition);
  assert.equal(replaySameTick.release, completed.release);
  assert.equal(canonicalJSON(replaySameTick), canonicalJSON({ ...completed, duplicate: true }));
  assert.equal(scenario.fake.releaseCalls.length, 1);
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, 5);

  // Later-tick replay of the completed stage returns the retained transition once.
  const replayLater = scenario.gates.evaluate(dropoff(scenario, { tick: 721, x: 30, z: 0 }));
  assert.equal(replayLater.duplicate, true);
  assert.equal(replayLater.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(replayLater.reason, null);
  assert.equal(replayLater.completed, true);
  assert.equal(replayLater.transition.eventId, 'dropoff-complete:req-1');
  assert.equal(replayLater.transition.transitionId, completed.transition.transitionId);
  assert.equal(replayLater.transition.tick, 720);
  assert.equal(replayLater.release, completed.release);
  assert.equal(scenario.fake.releaseCalls.length, 1);
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, 5);
  assert.equal(scenario.gates.stats().counters.completions, 2);
  assert.equal(scenario.gates.stats().retainedCompletions, 2);
});

test('a completed pickup or dropoff stage cannot be completed twice by either stage replay', () => {
  const scenario = createScenario();
  const pickupDone = drivePickup(scenario, { startTick: 0 });
  assert.equal(pickupDone.completed, true);
  const historyAfterPickup = scenario.fsm.getRide(scenario.rideId).history.length;

  const replayPickup = scenario.gates.evaluate(pickup(scenario, { tick: 361, x: 10, z: 0 }));
  assert.equal(replayPickup.duplicate, true);
  assert.equal(replayPickup.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(replayPickup.completed, true);
  assert.equal(replayPickup.transition.eventId, 'pickup-boarded:req-1');
  assert.equal(replayPickup.transition.transitionId, pickupDone.transition.transitionId);
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, historyAfterPickup);
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.TO_DROPOFF);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);

  const dropoffDone = driveDropoff(scenario, { startTick: 361 });
  assert.equal(dropoffDone.completed, true);
  const historyAfterDropoff = scenario.fsm.getRide(scenario.rideId).history.length;
  const releasesAfterDropoff = scenario.fake.releaseCalls.length;

  const replayPickupAgain = scenario.gates.evaluate(pickup(scenario, { tick: 900, x: 10, z: 0 }));
  assert.equal(replayPickupAgain.duplicate, true);
  assert.equal(replayPickupAgain.transition.eventId, 'pickup-boarded:req-1');
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, historyAfterDropoff);
  assert.equal(scenario.fake.releaseCalls.length, releasesAfterDropoff);

  const replayDropoffAgain = scenario.gates.evaluate(dropoff(scenario, { tick: 901, x: 30, z: 0 }));
  assert.equal(replayDropoffAgain.duplicate, true);
  assert.equal(replayDropoffAgain.transition.eventId, 'dropoff-complete:req-1');
  assert.equal(scenario.fsm.getRide(scenario.rideId).history.length, historyAfterDropoff);
  assert.equal(scenario.fake.releaseCalls.length, releasesAfterDropoff);
  assert.equal(scenario.gates.stats().counters.completions, 2);
});

test('dropoff refuses outside zones, neighbor/wrong-kind/missing target zones with closed reasons', () => {
  const outsideScenario = createScenario({ assignment: { requestId: 'req-dropoff-outside' } });
  drivePickup(outsideScenario, { startTick: 0 });
  const outside = outsideScenario.gates.evaluate(dropoff(outsideScenario, {
    tick: 361,
    x: 500,
    z: 500,
    speedMps: 0,
  }));
  assert.equal(outside.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(outside.reason, PICKUP_DROPOFF_REASONS.NOT_AT_DROPOFF);
  assert.equal(outside.zoneId, DROPOFF_B);
  assert.equal(outside.events.length, 0);

  const neighborScenario = createScenario({ assignment: { requestId: 'req-dropoff-neighbor' } });
  drivePickup(neighborScenario, { startTick: 0 });
  const neighbor = neighborScenario.gates.evaluate(dropoff(neighborScenario, {
    tick: 361,
    x: 10,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(neighbor.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(neighbor.neighborZoneId, PICKUP_A);
  assert.equal(neighbor.detail, 'NEIGHBOR_ZONE');

  const wrongKindScenario = createScenario({
    assignment: {
      requestId: 'req-dropoff-wrong-kind',
      pickupZoneId: PICKUP_A,
      dropoffZoneId: PICKUP_E,
    },
  });
  drivePickup(wrongKindScenario, { startTick: 0 });
  const wrongKind = wrongKindScenario.gates.evaluate(dropoff(wrongKindScenario, {
    tick: 361,
    x: 0,
    z: 20,
    speedMps: 0,
  }));
  assert.equal(wrongKind.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(wrongKind.detail, 'ZONE_INCOMPATIBLE');

  const missingScenario = createScenario({
    assignment: {
      requestId: 'req-dropoff-missing',
      pickupZoneId: PICKUP_A,
      dropoffZoneId: 'zone:missing-dropoff',
    },
  });
  drivePickup(missingScenario, { startTick: 0 });
  const missing = missingScenario.gates.evaluate(dropoff(missingScenario, {
    tick: 361,
    x: 30,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(missing.reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(missing.detail, 'ZONE_MISSING');
});

test('dropoff completion refuses when the claim vanished and leaves the ride in DROPOFF', () => {
  const scenario = createScenario({ assignment: { requestId: 'req-missing-claim' } });
  drivePickup(scenario, { startTick: 0 });
  const arrived = scenario.gates.evaluate(dropoff(scenario, { tick: 360, x: 30, z: 0 }));
  assert.equal(arrived.state, RIDE_STATES.DROPOFF);
  for (let tick = 361; tick <= 719; tick += 1) {
    scenario.gates.evaluate(dropoff(scenario, { tick, x: 30, z: 0 }));
  }
  assert.equal(scenario.gates.getProof(scenario.rideId, 'DROPOFF').dwellTicks, 359);
  scenario.fake.removeClaim(scenario.taxiId);
  assert.equal(scenario.fake.claim(scenario.taxiId), null);

  let caught;
  try {
    scenario.gates.evaluate(dropoff(scenario, { tick: 720, x: 30, z: 0 }));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RideFsmError, `expected RideFsmError, got ${caught}`);
  assert.equal(caught.reason, RIDE_FSM_ERROR_REASONS.CLAIM_MISSING);
  const ride = scenario.fsm.getRide(scenario.rideId);
  assert.equal(ride.state, RIDE_STATES.DROPOFF);
  assert.equal(ride.terminal, false);
  assert.equal(ride.history.length, 4);
  const proof = scenario.gates.getProof(scenario.rideId, 'DROPOFF');
  assert.equal(proof.dwellTicks, 359);
  assert.equal(proof.lastTick, 719);
  assert.equal(scenario.gates.stats().retainedCompletions, 1);
  assert.equal(scenario.gates.stats().counters.completions, 1);
  assert.equal(scenario.fake.releaseCalls.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Bounds, reset/dispose, determinism                                         */
/* -------------------------------------------------------------------------- */

test('active proof capacity is bounded at 64 attempts', () => {
  const rides = new Map();
  const fakeLifecycle = {
    getRide(rideId) {
      return rides.get(rideId) ?? null;
    },
    applyEvent({ rideId, event }) {
      const ride = rides.get(rideId);
      const next = event === 'ARRIVED_PICKUP' ? RIDE_STATES.PICKUP : RIDE_STATES.TO_DROPOFF;
      rides.set(rideId, Object.freeze({ ...ride, state: next }));
      return Object.freeze({
        rideId,
        event,
        eventId: `${event}:${rideId}`,
        fromState: ride.state,
        toState: next,
        state: next,
        tick: 0,
        duplicate: false,
        terminal: false,
        release: null,
      });
    },
  };
  for (let index = 0; index < 64; index += 1) {
    rides.set(`ride-${index}`, Object.freeze({
      rideId: `ride-${index}`,
      requestId: `req-${index}`,
      taxiId: `taxi-${index}`,
      state: RIDE_STATES.TO_PICKUP,
      pickupZoneId: PICKUP_A,
      dropoffZoneId: DROPOFF_B,
      updatedTick: 0,
    }));
  }
  const gates = createPickupDropoffGates({
    lifecycle: fakeLifecycle,
    serviceZones: ZONES,
    tick: 0,
  });
  for (let index = 0; index < 64; index += 1) {
    const decision = gates.evaluate({
      rideId: `ride-${index}`,
      taxiId: `taxi-${index}`,
      stage: 'PICKUP',
      tick: 0,
      x: 10,
      z: 0,
      speedMps: 0,
    });
    assert.equal(decision.status, PICKUP_DROPOFF_STATUSES.PENDING);
  }
  assert.equal(gates.stats().activeAttempts, 64);
  rides.set('ride-64', Object.freeze({
    rideId: 'ride-64',
    requestId: 'req-64',
    taxiId: 'taxi-64',
    state: RIDE_STATES.TO_PICKUP,
    pickupZoneId: PICKUP_A,
    dropoffZoneId: DROPOFF_B,
    updatedTick: 0,
  }));
  expectPickupDropoffError(
    () => gates.evaluate({
      rideId: 'ride-64',
      taxiId: 'taxi-64',
      stage: 'PICKUP',
      tick: 0,
      x: 10,
      z: 0,
      speedMps: 0,
    }),
    PICKUP_DROPOFF_ERROR_REASONS.ACTIVE_ATTEMPT_LIMIT,
  );
  assert.equal(gates.stats().activeAttempts, 64);
});

test('reset clears proofs and retained completions without releasing claims; stale reset is refused', () => {
  const scenario = createScenario();
  drivePickup(scenario, { startTick: 0 });
  assert.equal(scenario.gates.stats().retainedCompletions, 1);
  assert.equal(scenario.gates.stats().counters.resets, 0);

  expectPickupDropoffError(
    () => scenario.gates.reset({ tick: 359 }),
    PICKUP_DROPOFF_ERROR_REASONS.STALE_TICK,
  );
  const beforeStats = scenario.gates.stats();
  const reset = scenario.gates.reset({ tick: 361 });
  assert.deepEqual(reset, {
    tick: 361,
    clearedAttempts: 0,
    clearedRetained: 1,
    clearedObservations: 1,
    preserveStats: false,
  });
  assert.equal(scenario.gates.tick(), 361);
  const stats = scenario.gates.stats();
  assert.equal(stats.activeAttempts, 0);
  assert.equal(stats.retainedCompletions, 0);
  assert.equal(stats.observationCacheEntries, 0);
  assert.equal(stats.counters.resets, 1);
  assert.equal(stats.counters.observations, 0);
  assert.equal(stats.counters.completions, 0);
  assert.equal(scenario.fake.releaseCalls.length, 0);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fsm.getRide(scenario.rideId).state, RIDE_STATES.TO_DROPOFF);

  // Retained replay is gone after reset; pickup phase is wrong for the advanced ride.
  const afterReset = scenario.gates.evaluate(pickup(scenario, { tick: 362 }));
  assert.equal(afterReset.status, PICKUP_DROPOFF_STATUSES.REJECTED);
  assert.equal(afterReset.reason, PICKUP_DROPOFF_REASONS.WRONG_RIDE);
  assert.equal(scenario.fake.releaseCalls.length, 0);
  assert.ok(beforeStats.counters.observations > 0);

  const preserveScenario = createScenario({ assignment: { requestId: 'req-preserve' } });
  preserveScenario.gates.evaluate(pickup(preserveScenario, { tick: 0 }));
  const observationsBefore = preserveScenario.gates.stats().counters.observations;
  const preserved = preserveScenario.gates.reset({ tick: 1, preserveStats: true });
  assert.equal(preserved.preserveStats, true);
  assert.equal(preserved.clearedAttempts, 1);
  assert.equal(preserveScenario.gates.stats().counters.observations, observationsBefore);
  assert.equal(preserveScenario.gates.stats().counters.resets, 1);
});

test('dispose is idempotent, never releases claims and refuses further evaluation', () => {
  const scenario = createScenario();
  scenario.gates.evaluate(pickup(scenario, { tick: 0 }));
  assert.equal(scenario.gates.stats().activeAttempts, 1);
  scenario.gates.dispose();
  scenario.gates.dispose();
  assert.equal(scenario.gates.tick(), 0);
  assert.equal(scenario.gates.getProof(scenario.rideId, 'PICKUP'), null);
  const stats = scenario.gates.stats();
  assert.equal(stats.disposed, true);
  assert.equal(stats.activeAttempts, 0);
  assert.equal(stats.retainedCompletions, 0);
  assert.equal(stats.counters.observations, 0);
  assert.notEqual(scenario.fake.claim(scenario.taxiId), null);
  assert.equal(scenario.fake.releaseCalls.length, 0);
  expectPickupDropoffError(
    () => scenario.gates.evaluate(pickup(scenario, { tick: 1 })),
    PICKUP_DROPOFF_ERROR_REASONS.DISPOSED,
  );
  expectPickupDropoffError(
    () => scenario.gates.reset({ tick: 2 }),
    PICKUP_DROPOFF_ERROR_REASONS.DISPOSED,
  );
});

test('evaluation is deterministic and identical for manual and autonomous control (no mode field)', () => {
  function run() {
    const scenario = createScenario({ assignment: { requestId: 'req-det' } });
    const decisions = [];
    decisions.push(scenario.gates.evaluate(pickup(scenario, { tick: 0, x: 10, z: 0 })));
    decisions.push(scenario.gates.evaluate(pickup(scenario, { tick: 0, x: 10, z: 0 })));
    decisions.push(scenario.gates.evaluate(pickup(scenario, { tick: 1, x: 10.04, z: 0, speedMps: 0.3 })));
    decisions.push(scenario.gates.evaluate(pickup(scenario, { tick: 2, x: 30, z: 40 })));
    decisions.push(scenario.gates.evaluate(pickup(scenario, { tick: 3, x: 10, z: 0, speedMps: 0.31 })));
    for (let tick = 4; tick <= 364; tick += 1) {
      decisions.push(scenario.gates.evaluate(pickup(scenario, { tick, x: 10, z: 0 })));
    }
    for (let tick = 364; tick <= 724; tick += 1) {
      decisions.push(scenario.gates.evaluate(dropoff(scenario, { tick, x: 30, z: 0 })));
    }
    return {
      decisions: decisions.map((decision) => JSON.parse(canonicalJSON(decision))),
      stats: scenario.gates.stats(),
      ride: scenario.fsm.getRide(scenario.rideId),
      releases: scenario.fake.releaseCalls,
    };
  }
  const first = assertDeterministic(run, 'pickup/dropoff gates');
  const second = run();
  assertCanonicalEqual(second, first);
  assert.equal(first.decisions[0].status, PICKUP_DROPOFF_STATUSES.PENDING);
  assert.equal(first.decisions[1].duplicate, true);
  assert.equal(first.decisions[2].dwellTicks, 1);
  assert.equal(first.decisions[3].reason, PICKUP_DROPOFF_REASONS.WRONG_ZONE);
  assert.equal(first.decisions[4].reason, PICKUP_DROPOFF_REASONS.TOO_FAST);
  const last = first.decisions[first.decisions.length - 1];
  assert.equal(last.status, PICKUP_DROPOFF_STATUSES.ACCEPTED);
  assert.equal(last.completed, true);
  assert.equal(last.state, RIDE_STATES.COMPLETED);
  assert.equal(first.releases.length, 1);
});
