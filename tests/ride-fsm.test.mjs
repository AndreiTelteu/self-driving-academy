/**
 * Deterministic tests for PBI 316: closed ride lifecycle FSM over the PBI 315
 * dispatcher claim/release port. Covers the full TO_PICKUP -> PICKUP ->
 * TO_DROPOFF -> DROPOFF -> COMPLETED path, FAILED/CANCELLED terminal reasons,
 * invalid-transition refusal without state changes, stable ride/transition IDs,
 * eventId replay/conflict idempotency, monotonic ticks, exact claim ownership,
 * verified active-only snapshot/restore, bounded limits, reset/dispose, read
 * models, fleet-health lifecycle port compatibility and determinism.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  RIDE_ACTIVE_STATES,
  RIDE_CANCELLATION_REASONS,
  RIDE_EVENTS,
  RIDE_EVENT_LIST,
  RIDE_FAILURE_REASONS,
  RIDE_FSM_DEFAULTS,
  RIDE_FSM_ERROR_REASONS,
  RIDE_FSM_LIMITS,
  RIDE_FSM_SCHEMA_VERSION,
  RIDE_FSM_TICK_HZ,
  RIDE_FSM_UNITS,
  RIDE_FSM_VERSION,
  RIDE_PROGRESS_TRANSITIONS,
  RIDE_RELEASE_REASONS,
  RIDE_STATES,
  RIDE_STATE_LIST,
  RIDE_TERMINAL_STATES,
  RIDE_TRANSITION_TABLE,
  RideFsmError,
  createRideFsm,
  rideFsmId,
  rideTransitionId,
} from '../src/sim/ride-fsm.js';
import { createDispatcher, dispatchAssignmentId } from '../src/sim/dispatcher.js';
import { createRideDemand, rideRequestId } from '../src/sim/ride-demand.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import { createFleetRegistry, fleetVehicleId } from '../src/sim/fleet-registry.js';
import { createFleetHealth } from '../src/sim/fleet-health.js';
import {
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Assertions and fixture helpers                                             */
/* -------------------------------------------------------------------------- */

function expectFsmError(fn, reason, message) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RideFsmError, `expected RideFsmError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(RIDE_FSM_ERROR_REASONS).includes(caught.reason));
  if (message !== undefined) assert.equal(caught.message, message);
  return caught;
}

function makeRoute(lanes = ['A0', 'A1'], costSeconds = 2) {
  return {
    status: 'READY',
    originLaneId: lanes[0] ?? null,
    destinationKind: 'ZONE',
    destinationId: 'zone:test:dropoff-b',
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
  const namespace = options.namespace ?? 'test';
  const requestId = options.requestId ?? 'req-1';
  const taxiId = options.taxiId ?? 'taxi-1';
  const pickupCostSeconds = options.pickupCostSeconds ?? 2;
  const tripCostSeconds = options.tripCostSeconds ?? 3;
  const pickupRoute = options.pickupRoute ?? makeRoute(options.pickupLanes ?? ['A0', 'A1'], pickupCostSeconds);
  const tripRoute = options.tripRoute ?? makeRoute(options.tripLanes ?? ['A1', 'B0'], tripCostSeconds);
  const assignmentId = options.assignmentId ?? `assign:${taxiId}:${requestId}`;
  return {
    assignmentId,
    requestId,
    taxiId,
    namespace,
    status: 'ASSIGNED',
    assignedTick: options.assignedTick ?? 0,
    originZoneId: options.originZoneId ?? 'zone:test:pickup-a',
    destinationZoneId: options.destinationZoneId ?? 'zone:test:dropoff-b',
    pickupZoneId: options.pickupZoneId ?? 'zone:test:pickup-a',
    dropoffZoneId: options.dropoffZoneId ?? 'zone:test:dropoff-b',
    pickupRoute,
    tripRoute,
    pickupCostSeconds: options.pickupCostSeconds ?? pickupRoute.costSeconds,
    tripCostSeconds: options.tripCostSeconds ?? tripRoute.costSeconds,
    totalCostSeconds: options.totalCostSeconds
      ?? ((options.pickupCostSeconds ?? pickupRoute.costSeconds) + (options.tripCostSeconds ?? tripRoute.costSeconds)),
    graphVersion: options.graphVersion ?? 'graph-v1',
    costVersion: options.costVersion ?? 'cost-v1',
    ...(options.extra ?? {}),
  };
}

function createFakeDispatcher(initialTick = 0) {
  const claims = new Map();
  const releaseCalls = [];
  let lastTick = initialTick;
  let releaseOverride = null;
  let releaseThrows = null;

  const port = {
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    release(taxiId, reason, tick) {
      releaseCalls.push({ taxiId, reason, tick });
      if (releaseThrows !== null) {
        const error = releaseThrows;
        releaseThrows = null;
        throw error;
      }
      if (releaseOverride !== null) {
        const override = releaseOverride;
        releaseOverride = null;
        return override({ claim: claims.get(taxiId) ?? null, taxiId, reason, tick });
      }
      const claim = claims.get(taxiId);
      if (claim === undefined) return null;
      if (tick < lastTick || tick < claim.assignedTick) {
        throw new Error('Stale fake dispatcher release tick');
      }
      claims.delete(taxiId);
      lastTick = tick;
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
    releaseCalls,
    setReleaseOverride(fn) {
      releaseOverride = fn;
    },
    setReleaseThrows(error) {
      releaseThrows = error;
    },
    tick() {
      return lastTick;
    },
    setTick(value) {
      lastTick = value;
    },
  };
}

function startFakeRide(index, options = {}) {
  const fake = createFakeDispatcher(options.dispatcherTick ?? 0);
  const namespace = options.namespace ?? 'test';
  const requestId = options.requestId ?? `req-${index}`;
  const taxiId = options.taxiId ?? `taxi-${index}`;
  const assignmentId = options.assignmentId ?? `assign-${index}`;
  const assignment = makeAssignment({
    namespace,
    requestId,
    taxiId,
    assignmentId,
    assignedTick: options.assignedTick ?? 0,
  });
  fake.addClaim(assignment);
  const fsm = createRideFsm({ dispatcher: fake.port, namespace, tick: options.tick ?? 0 });
  const begin = fsm.begin({
    assignment,
    eventId: options.beginEventId ?? `begin-${index}`,
    tick: options.beginTick ?? options.tick ?? 0,
  });
  return {
    fake,
    fsm,
    assignment,
    begin,
    rideId: begin.rideId,
    namespace,
    requestId,
    taxiId,
    assignmentId,
  };
}

/* -------------------------------------------------------------------------- */
/* Real dispatcher / fleet-health fixture (mirrors PBI 315 test lanes)        */
/* -------------------------------------------------------------------------- */

const NS = 'ride-fsm-fixture';
const BOUNDS = Object.freeze({ minX: -10, maxX: 60, minZ: -10, maxZ: 80 });
const PICKUP_A = 'zone:test:pickup-a';
const DROPOFF_B = 'zone:test:dropoff-b';
const BOTH_C = 'zone:test:both-c';
const PICKUP_D = 'zone:test:pickup-d';
const DROPOFF_E = 'zone:test:dropoff-e';

function taxiId(slot) {
  return fleetVehicleId(NS, 'TAXI', slot);
}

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
    mapId: 'ride-fsm-fixture',
    units: 'SI',
    lanes: [
      lane('A0', [0, 0, 0], [20, 0, 0]),
      lane('A1', [20, 0, 0], [40, 0, 0]),
      lane('B0', [40, 0, 0], [40, 0, 40]),
      lane('C0', [40, 0, 40], [20, 0, 40]),
      lane('D0', [20, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 0]),
      lane('CIV0', [0, 0, 60], [20, 0, 60], ['CIVIL']),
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
      authoredZone(PICKUP_D, 'PICKUP', 'D0', [10, 0, 40], [[7, 38.5], [13, 38.5], [13, 41.5], [7, 41.5]]),
      authoredZone(DROPOFF_E, 'DROPOFF', 'E0', [0, 0, 20], [[-1.5, 17], [1.5, 17], [1.5, 23], [-1.5, 23]]),
    ],
    worldBounds: BOUNDS,
  });
}

function registryConfig() {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-316',
    worldEpoch: 1,
    scenarioId: 'scenario-316',
    seed: 20261218,
    namespace: NS,
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
  };
}

function windowFor(windowId, originZoneId, destinationZoneId) {
  return {
    windowId,
    startTick: 0,
    endTick: 120,
    demandLevel: 'NORMAL',
    requestCount: 1,
    originZoneId,
    destinationZoneId,
  };
}

function createRealFixture(options = {}) {
  const zones = makeZones();
  const registry = createFleetRegistry(registryConfig());
  const windows = options.windows ?? [windowFor('w:01', PICKUP_A, DROPOFF_B)];
  const plan = {
    schemaVersion: 1,
    units: 'SI',
    scenarioId: 'scenario-316',
    domainId: 'domain-316',
    seed: 20261218,
    namespace: options.demandNamespace ?? 'test',
    windows,
  };
  const demand = createRideDemand(plan, { serviceZones: zones, tick: 0 });
  demand.advance(0);
  const positionsMap = new Map();
  const dispatcherOptions = {
    registry,
    serviceZones: zones,
    demand,
    positions: (id) => positionsMap.get(id) ?? null,
    tick: 0,
  };
  if (options.assignmentsPerStep !== undefined) {
    dispatcherOptions.assignmentsPerStep = options.assignmentsPerStep;
  }
  const dispatcher = createDispatcher(dispatcherOptions);
  return { zones, registry, demand, dispatcher, positionsMap };
}

function assignRealRide(fixture, slot = 1, laneId = 'D0') {
  const id = taxiId(slot);
  fixture.positionsMap.set(id, { laneId });
  const step = fixture.dispatcher.step(0);
  assert.equal(step.assignments.length, 1, 'fixture must produce one real assignment');
  return step.assignments[0];
}

/* -------------------------------------------------------------------------- */
/* 1. Constants, closed states/events/reasons, limits and identity helpers    */
/* -------------------------------------------------------------------------- */

test('constants, closed state/event/reason vocabularies and limits match TAXI.md §6', () => {
  assert.equal(RIDE_FSM_VERSION, '316-ride-fsm-v1');
  assert.equal(RIDE_FSM_SCHEMA_VERSION, 1);
  assert.equal(RIDE_FSM_UNITS, 'SI');
  assert.equal(RIDE_FSM_TICK_HZ, 120);
  assert.deepEqual({ ...RIDE_FSM_DEFAULTS }, { namespace: 'shuto', tick: 0 });
  assert.deepEqual(Object.values(RIDE_STATES), [
    'TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF', 'COMPLETED', 'FAILED', 'CANCELLED',
  ]);
  assert.deepEqual([...RIDE_STATE_LIST], [
    'TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF', 'COMPLETED', 'FAILED', 'CANCELLED',
  ]);
  assert.deepEqual([...RIDE_ACTIVE_STATES], ['TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF']);
  assert.deepEqual([...RIDE_TERMINAL_STATES], ['COMPLETED', 'FAILED', 'CANCELLED']);
  assert.deepEqual([...RIDE_EVENT_LIST], [
    'ASSIGNED', 'ARRIVED_PICKUP', 'PICKUP_COMPLETE', 'ARRIVED_DROPOFF', 'DROPOFF_COMPLETE',
    'CANCELLED', 'FAILED',
  ]);
  assert.deepEqual({ ...RIDE_EVENTS }, {
    ASSIGNED: 'ASSIGNED',
    ARRIVED_PICKUP: 'ARRIVED_PICKUP',
    PICKUP_COMPLETE: 'PICKUP_COMPLETE',
    ARRIVED_DROPOFF: 'ARRIVED_DROPOFF',
    DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  });
  assert.deepEqual({ ...RIDE_PROGRESS_TRANSITIONS }, {
    ARRIVED_PICKUP: { from: 'TO_PICKUP', to: 'PICKUP' },
    PICKUP_COMPLETE: { from: 'PICKUP', to: 'TO_DROPOFF' },
    ARRIVED_DROPOFF: { from: 'TO_DROPOFF', to: 'DROPOFF' },
    DROPOFF_COMPLETE: { from: 'DROPOFF', to: 'COMPLETED' },
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(RIDE_TRANSITION_TABLE).map(([state, row]) => [state, { ...row }])),
    {
      TO_PICKUP: { ARRIVED_PICKUP: 'PICKUP', CANCELLED: 'CANCELLED', FAILED: 'FAILED' },
      PICKUP: { PICKUP_COMPLETE: 'TO_DROPOFF', CANCELLED: 'CANCELLED', FAILED: 'FAILED' },
      TO_DROPOFF: { ARRIVED_DROPOFF: 'DROPOFF', CANCELLED: 'CANCELLED', FAILED: 'FAILED' },
      DROPOFF: { DROPOFF_COMPLETE: 'COMPLETED', FAILED: 'FAILED' },
      COMPLETED: {},
      FAILED: {},
      CANCELLED: {},
    },
  );
  assert.deepEqual({ ...RIDE_FAILURE_REASONS }, {
    TAXI_BLOCKED: 'TAXI_BLOCKED',
    TAXI_DAMAGED: 'TAXI_DAMAGED',
    TAXI_REMOVED: 'TAXI_REMOVED',
    ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
    SERVICE_TIMEOUT: 'SERVICE_TIMEOUT',
    PLAYER_ABANDONED: 'PLAYER_ABANDONED',
    SCENARIO_RESET: 'SCENARIO_RESET',
    RECOVERED_WITH_PASSENGER: 'RECOVERED_WITH_PASSENGER',
  });
  assert.deepEqual({ ...RIDE_CANCELLATION_REASONS }, {
    PLAYER_CANCELLED: 'PLAYER_CANCELLED',
    PASSENGER_CANCELLED: 'PASSENGER_CANCELLED',
    DISPATCH_WITHDRAWN: 'DISPATCH_WITHDRAWN',
  });
  assert.deepEqual({ ...RIDE_RELEASE_REASONS }, {
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
    CANCELLED: 'CANCELLED',
  });
  assert.equal(RIDE_FSM_LIMITS.tickRateHz, 120);
  assert.equal(RIDE_FSM_LIMITS.activeRides, 64);
  assert.equal(RIDE_FSM_LIMITS.retainedTerminalRides, 128);
  assert.equal(RIDE_FSM_LIMITS.eventsPerRide, 16);
  assert.equal(RIDE_FSM_LIMITS.requestIdCodeUnits, 256);
  assert.equal(RIDE_FSM_LIMITS.eventIdCodeUnits, 256);
  assert.equal(RIDE_FSM_LIMITS.rideIdCodeUnits, 512);
  assert.equal(RIDE_FSM_LIMITS.transitionIdCodeUnits, 512);
  assert.ok(Object.isFrozen(RIDE_STATES));
  assert.ok(Object.isFrozen(RIDE_TRANSITION_TABLE));
  assert.ok(Object.isFrozen(RIDE_FAILURE_REASONS));
  assert.ok(Object.isFrozen(RIDE_FSM_LIMITS));
  for (const row of Object.values(RIDE_TRANSITION_TABLE)) assert.ok(Object.isFrozen(row));
});

test('stable semantic ride and transition IDs are deterministic, bounded and validated', () => {
  const rideId = rideFsmId('test', 'req-1');
  assert.equal(typeof rideId, 'string');
  assert.ok(rideId.length <= 512);
  assert.equal(rideId, rideFsmId('test', 'req-1'));
  assert.notEqual(rideId, rideFsmId('test', 'req-2'));
  assert.notEqual(rideId, rideFsmId('other', 'req-1'));
  assert.notEqual(rideFsmId('a', 'b:c'), rideFsmId('a:b', 'c'));

  const longNamespace = 'n'.repeat(256);
  const longRequest = 'r'.repeat(256);
  const hashedRide = rideFsmId(longNamespace, longRequest);
  assert.ok(hashedRide.length <= 512);
  assert.equal(hashedRide, rideFsmId(longNamespace, longRequest));
  assert.notEqual(hashedRide, rideFsmId(longNamespace, `${'r'.repeat(255)}x`));

  const transitionId = rideTransitionId(rideId, 'begin:req-1');
  assert.equal(typeof transitionId, 'string');
  assert.ok(transitionId.length <= 512);
  assert.equal(transitionId, rideTransitionId(rideId, 'begin:req-1'));
  assert.notEqual(transitionId, rideTransitionId(rideId, 'other-event'));
  assert.notEqual(transitionId, rideTransitionId(rideFsmId('test', 'req-2'), 'begin:req-1'));
  const hashedTransition = rideTransitionId(rideId, 'e'.repeat(256));
  assert.ok(hashedTransition.length <= 512);
  assert.equal(hashedTransition, rideTransitionId(rideId, 'e'.repeat(256)));
  assert.equal(hashedRide, rideFsmId(longNamespace, longRequest));

  expectFsmError(() => rideFsmId('', 'req'), 'INVALID_ID');
  expectFsmError(() => rideFsmId('   ', 'req'), 'INVALID_ID');
  expectFsmError(() => rideFsmId('test', ''), 'INVALID_ID');
  expectFsmError(() => rideFsmId('test', 'r'.repeat(257)), 'INVALID_ID');
  expectFsmError(() => rideFsmId('n'.repeat(257), 'req'), 'INVALID_ID');
  expectFsmError(() => rideFsmId('test', 'bad\u0000id'), 'INVALID_ID');
  expectFsmError(() => rideTransitionId('ride', ''), 'INVALID_EVENT_ID');
  expectFsmError(() => rideTransitionId('ride', 'e'.repeat(257)), 'INVALID_EVENT_ID');
  expectFsmError(() => rideTransitionId('r'.repeat(513), 'e'), 'INVALID_ID');
});

/* -------------------------------------------------------------------------- */
/* 2. Factory options, validation and disposal                                */
/* -------------------------------------------------------------------------- */

test('factory validates options and dispatcher port, then rejects mutations after dispose', () => {
  const fake = createFakeDispatcher();
  expectFsmError(() => createRideFsm(), 'INVALID_INPUT');
  expectFsmError(() => createRideFsm(null), 'INVALID_INPUT');
  expectFsmError(() => createRideFsm([]), 'INVALID_INPUT');
  expectFsmError(() => createRideFsm({}), 'PORT_INVALID');
  expectFsmError(() => createRideFsm({ dispatcher: { claim() {} } }), 'PORT_INVALID');
  expectFsmError(() => createRideFsm({ dispatcher: { release() {} } }), 'PORT_INVALID');
  expectFsmError(() => createRideFsm({ dispatcher: fake.port, extra: true }), 'UNKNOWN_OPTION');
  expectFsmError(() => createRideFsm({ dispatcher: fake.port, namespace: '' }), 'INVALID_INPUT');
  expectFsmError(() => createRideFsm({ dispatcher: fake.port, tick: -1 }), 'INVALID_TICK');
  expectFsmError(() => createRideFsm({ dispatcher: fake.port, tick: 1.5 }), 'INVALID_TICK');

  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test' });
  assert.equal(fsm.version, RIDE_FSM_VERSION);
  assert.equal(fsm.schemaVersion, RIDE_FSM_SCHEMA_VERSION);
  assert.equal(fsm.units, RIDE_FSM_UNITS);
  assert.equal(fsm.tick(), 0);
  assert.equal(fsm.stats().disposed, false);
  assert.deepEqual(fsm.activeRides(), []);
  assert.deepEqual(fsm.terminalRides(), []);
  assert.deepEqual(fsm.listRides(), []);
  assert.equal(fsm.getRide('ride:test:req-1'), null);
  assert.equal(fsm.rideForTaxi('taxi-1'), null);
  assert.equal(fsm.rideForRequest('req-1'), null);
  assert.equal(fsm.history('ride:test:req-1'), null);
  assert.equal(fsm.explain('ride:test:req-1'), null);
  assert.deepEqual(fsm.snapshot(), {
    version: RIDE_FSM_VERSION,
    schemaVersion: RIDE_FSM_SCHEMA_VERSION,
    units: RIDE_FSM_UNITS,
    tick: 0,
    rides: [],
  });
  expectFsmError(() => fsm.reset(), 'INVALID_INPUT');
  expectFsmError(() => fsm.reset({}), 'INVALID_INPUT');
  expectFsmError(() => fsm.reset({ tick: 0, extra: true }), 'UNKNOWN_FIELD');
  expectFsmError(() => fsm.reset({ tick: 0, preserveStats: 'yes' }), 'INVALID_INPUT');

  fsm.dispose();
  fsm.dispose();
  assert.equal(fsm.tick(), 0);
  assert.equal(fsm.stats().disposed, true);
  assert.equal(fsm.stats().activeRides, 0);
  assert.equal(fsm.snapshot().rides.length, 0);
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.getRide('ride:test:req-1'), null);
  const assignment = makeAssignment();
  fake.addClaim(assignment);
  expectFsmError(() => fsm.begin({ assignment, eventId: 'begin', tick: 0 }), 'DISPOSED');
  expectFsmError(() => fsm.applyEvent({
    rideId: rideFsmId('test', 'req-1'),
    event: RIDE_EVENTS.ARRIVED_PICKUP,
    eventId: 'e',
    tick: 0,
  }), 'DISPOSED');
  expectFsmError(() => fsm.closeRide(rideFsmId('test', 'req-1'), {
    event: RIDE_EVENTS.FAILED,
    reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
    eventId: 'close',
    tick: 0,
  }), 'DISPOSED');
  expectFsmError(() => fsm.restore(fsm.snapshot()), 'DISPOSED');
  expectFsmError(() => fsm.reset({ tick: 0 }), 'DISPOSED');
});

/* -------------------------------------------------------------------------- */
/* 3. Begin, assignment copying, claim requirements and begin idempotency     */
/* -------------------------------------------------------------------------- */

test('begin copies the real dispatcher assignment, starts TO_PICKUP and freezes all data', () => {
  const fixture = createRealFixture();
  const assignment = assignRealRide(fixture);
  const fsm = createRideFsm({ dispatcher: fixture.dispatcher, namespace: 'test', tick: 0 });
  const requestId = rideRequestId('test', 'w:01', 0);
  const rideId = rideFsmId('test', requestId);
  assert.equal(assignment.requestId, requestId);

  const result = fsm.begin({ assignment, eventId: `begin:${requestId}`, tick: 0 });
  assert.equal(result.rideId, rideId);
  assert.equal(result.transitionId, rideTransitionId(rideId, `begin:${requestId}`));
  assert.equal(result.eventId, `begin:${requestId}`);
  assert.equal(result.event, RIDE_EVENTS.ASSIGNED);
  assert.equal(result.fromState, null);
  assert.equal(result.toState, RIDE_STATES.TO_PICKUP);
  assert.equal(result.state, RIDE_STATES.TO_PICKUP);
  assert.equal(result.reason, null);
  assert.equal(result.tick, 0);
  assert.equal(result.duplicate, false);
  assert.equal(result.terminal, false);
  assert.equal(result.release, null);
  assert.equal(result.taxiId, assignment.taxiId);
  assert.equal(result.assignmentId, assignment.assignmentId);
  assert.equal(result.requestId, assignment.requestId);

  const ride = fsm.getRide(rideId);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(ride));
  assert.equal(ride.state, 'TO_PICKUP');
  assert.equal(ride.terminal, false);
  assert.equal(ride.startedTick, 0);
  assert.equal(ride.updatedTick, 0);
  assert.equal(ride.taxiId, assignment.taxiId);
  assert.equal(ride.assignmentId, assignment.assignmentId);
  assert.equal(ride.requestId, assignment.requestId);
  assert.equal(ride.originZoneId, assignment.originZoneId);
  assert.equal(ride.destinationZoneId, assignment.destinationZoneId);
  assert.equal(ride.pickupZoneId, assignment.pickupZoneId);
  assert.equal(ride.dropoffZoneId, assignment.dropoffZoneId);
  assert.deepEqual(ride.pickupRoute, assignment.pickupRoute);
  assert.deepEqual(ride.tripRoute, assignment.tripRoute);
  assert.equal(ride.pickupCostSeconds, assignment.pickupCostSeconds);
  assert.equal(ride.tripCostSeconds, assignment.tripCostSeconds);
  assert.equal(ride.totalCostSeconds, assignment.totalCostSeconds);
  assert.equal(ride.graphVersion, assignment.graphVersion);
  assert.equal(ride.costVersion, assignment.costVersion);
  assert.deepEqual(ride.assignment, assignment);
  assert.deepEqual(ride.appliedEventIds, [`begin:${requestId}`]);
  assert.equal(ride.history.length, 1);
  assert.equal(ride.history[0].event, 'ASSIGNED');
  assert.deepEqual(fsm.activeRides(), [ride]);
  assert.equal(fsm.rideForTaxi(assignment.taxiId), ride);
  assert.equal(fsm.rideForRequest(requestId), ride);
  assert.equal(fsm.rideForRequest(requestId, 'test'), ride);
  assert.equal(fsm.tick(), 0);
  assert.equal(fsm.stats().activeRides, 1);
  assert.equal(fsm.stats().counters.begins, 1);
  assert.equal(fsm.stats().counters.transitions, 1);
  assert.equal(fsm.snapshot().rides.length, 1);
  assert.ok(Object.isFrozen(fsm.snapshot()));
  assert.ok(Object.isFrozen(fsm.snapshot().rides));
  assert.ok(Object.isFrozen(fsm.snapshot().rides[0]));
  assert.throws(() => {
    ride.state = 'PICKUP';
  }, TypeError);
});

test('begin requires a real matching claim and never creates or revives a ride on refusal', () => {
  const fake = createFakeDispatcher();
  const assignment = makeAssignment();
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const rideId = rideFsmId('test', 'req-1');
  const request = { assignment, eventId: 'begin:req-1', tick: 0 };

  expectFsmError(() => fsm.begin(request), 'CLAIM_MISSING', 'Ride taxi claim is missing');
  assert.equal(fsm.getRide(rideId), null);
  assert.equal(fsm.stats().activeRides, 0);

  fake.addClaim({ ...assignment, assignmentId: 'other-assignment' });
  expectFsmError(() => fsm.begin(request), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');

  fake.addClaim({ ...assignment, requestId: 'other-request' });
  expectFsmError(() => fsm.begin(request), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');

  fake.addClaim({ ...assignment, taxiId: 'other-taxi' });
  expectFsmError(() => fsm.begin(request), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');
  assert.equal(fsm.stats().activeRides, 0);
  assert.equal(fsm.tick(), 0);

  fake.addClaim(assignment);
  const ok = fsm.begin(request);
  assert.equal(ok.state, 'TO_PICKUP');

  // Second begin for the same request with a different eventId is refused.
  expectFsmError(
    () => fsm.begin({ assignment, eventId: 'begin:req-1:again', tick: 1 }),
    'RIDE_ALREADY_EXISTS',
  );
  // One taxi cannot serve two active rides, and one assignmentId cannot be reused.
  const secondAssignment = makeAssignment({
    requestId: 'req-2',
    taxiId: assignment.taxiId,
    assignmentId: 'assign-2',
  });
  expectFsmError(
    () => fsm.begin({ assignment: secondAssignment, eventId: 'begin:req-2', tick: 1 }),
    'RIDE_ALREADY_EXISTS',
  );
  const otherTaxi = makeAssignment({
    requestId: 'req-2',
    taxiId: 'taxi-2',
    assignmentId: assignment.assignmentId,
  });
  expectFsmError(
    () => fsm.begin({ assignment: otherTaxi, eventId: 'begin:req-2', tick: 1 }),
    'RIDE_ALREADY_EXISTS',
  );
  assert.equal(fsm.activeRides().length, 1);
  assert.equal(fsm.tick(), 0);
});

test('begin is idempotent by eventId, conflicts on changed payload and validates assignment/ticks', () => {
  const fake = createFakeDispatcher();
  const assignment = makeAssignment();
  fake.addClaim(assignment);
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 5 });
  const request = { assignment, eventId: 'begin:req-1', tick: 5 };
  const first = fsm.begin(request);
  assert.equal(first.duplicate, false);

  const replay = fsm.begin({ ...request, tick: 0 });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.rideId, first.rideId);
  assert.equal(replay.transitionId, first.transitionId);
  assert.equal(replay.state, 'TO_PICKUP');
  assert.equal(replay.tick, 5);
  assert.equal(fsm.stats().counters.duplicates, 1);
  assert.equal(fsm.stats().counters.begins, 1);
  assert.equal(fsm.activeRides().length, 1);
  assert.equal(fsm.tick(), 5);

  // Same begin eventId with a different route/cost/assignment payload is a conflict.
  const changedRoute = makeAssignment({ pickupCostSeconds: 9 });
  expectFsmError(
    () => fsm.begin({ assignment: changedRoute, eventId: 'begin:req-1', tick: 5 }),
    'EVENT_ID_CONFLICT',
    'Ride event id conflict',
  );
  // Same eventId for another request or another event is a conflict.
  const other = makeAssignment({ requestId: 'req-2', taxiId: 'taxi-2', assignmentId: 'assign-2' });
  fake.addClaim(other);
  expectFsmError(
    () => fsm.begin({ assignment: other, eventId: 'begin:req-1', tick: 5 }),
    'EVENT_ID_CONFLICT',
  );
  expectFsmError(
    () => fsm.begin({ assignment: other, eventId: 'begin:req-2', tick: 4 }),
    'STALE_TICK',
  );
  expectFsmError(
    () => fsm.begin({ assignment: other, eventId: 'begin:req-2', tick: 5, extra: true }),
    'UNKNOWN_FIELD',
  );

  // Invalid options/assignment/ticks fail closed with closed reasons.
  expectFsmError(() => fsm.begin({ assignment, eventId: '', tick: 5 }), 'INVALID_EVENT_ID');
  expectFsmError(() => fsm.begin({ assignment, eventId: 'e', tick: -1 }), 'INVALID_TICK');
  expectFsmError(() => fsm.begin({ assignment, eventId: 'e', tick: '5' }), 'INVALID_TICK');
  expectFsmError(() => fsm.begin({ assignment: null, eventId: 'e', tick: 5 }), 'INVALID_ASSIGNMENT');
  expectFsmError(
    () => fsm.begin({
      assignment: { ...other, pickupRoute: { ...other.pickupRoute, status: 'BLOCKED' } },
      eventId: 'e',
      tick: 5,
    }),
    'INVALID_ROUTE',
  );
  expectFsmError(
    () => fsm.begin({
      assignment: { ...other, pickupCostSeconds: 999 },
      eventId: 'e',
      tick: 5,
    }),
    'INVALID_ASSIGNMENT',
  );
  expectFsmError(
    () => fsm.begin({
      assignment: { ...other, tripRoute: { ...other.tripRoute, laneCount: 99 } },
      eventId: 'e',
      tick: 5,
    }),
    'INVALID_ROUTE',
  );
  expectFsmError(
    () => fsm.begin({
      assignment: { ...other, totalCostSeconds: 999 },
      eventId: 'e',
      tick: 5,
    }),
    'INVALID_ASSIGNMENT',
  );
  expectFsmError(
    () => fsm.begin({
      assignment: { ...other, assignedTick: 6 },
      eventId: 'e',
      tick: 5,
    }),
    'STALE_TICK',
  );
  assert.equal(fsm.activeRides().length, 1);
  assert.equal(fsm.tick(), 5);
});

/* -------------------------------------------------------------------------- */
/* 4. Full lifecycle path, terminal reasons, invalid transitions and ticks    */
/* -------------------------------------------------------------------------- */

test('full path TO_PICKUP -> PICKUP -> TO_DROPOFF -> DROPOFF -> COMPLETED releases the exact claim once', () => {
  const fixture = createRealFixture();
  const assignment = assignRealRide(fixture);
  const fsm = createRideFsm({ dispatcher: fixture.dispatcher, namespace: 'test', tick: 0 });
  const requestId = assignment.requestId;
  const rideId = rideFsmId('test', requestId);
  fsm.begin({ assignment, eventId: `assign:${requestId}`, tick: 0 });
  assert.equal(fixture.dispatcher.status(assignment.taxiId), 'ASSIGNED');

  const steps = [
    ['ARRIVED_PICKUP', 60, 'PICKUP', 'TO_PICKUP'],
    ['PICKUP_COMPLETE', 120, 'TO_DROPOFF', 'PICKUP'],
    ['ARRIVED_DROPOFF', 180, 'DROPOFF', 'TO_DROPOFF'],
    ['DROPOFF_COMPLETE', 240, 'COMPLETED', 'DROPOFF'],
  ];
  const transitions = [];
  for (const [event, tick, expectedState, expectedFrom] of steps) {
    const eventId = `${event.toLowerCase()}:${requestId}`;
    const result = fsm.applyEvent({ rideId, event, eventId, tick });
    assert.equal(result.fromState, expectedFrom);
    assert.equal(result.toState, expectedState);
    assert.equal(result.state, expectedState);
    assert.equal(result.tick, tick);
    assert.equal(result.duplicate, false);
    assert.equal(result.terminal, event === 'DROPOFF_COMPLETE');
    assert.equal(result.reason, null);
    transitions.push(result);
    if (event !== 'DROPOFF_COMPLETE') {
      assert.equal(result.release, null);
      assert.equal(fixture.dispatcher.status(assignment.taxiId), 'ASSIGNED');
      assert.equal(fixture.dispatcher.claim(assignment.taxiId).assignmentId, assignment.assignmentId);
    }
  }

  const terminal = transitions.at(-1);
  assert.ok(Object.isFrozen(terminal.release));
  assert.equal(terminal.release.rideId, rideId);
  assert.equal(terminal.release.assignmentId, assignment.assignmentId);
  assert.equal(terminal.release.requestId, assignment.requestId);
  assert.equal(terminal.release.taxiId, assignment.taxiId);
  assert.equal(terminal.release.reason, 'COMPLETED');
  assert.equal(terminal.release.released, true);
  assert.equal(terminal.release.releasedAtTick, 240);
  assert.equal(fixture.dispatcher.claim(assignment.taxiId), null);
  assert.equal(fixture.dispatcher.status(assignment.taxiId), 'AVAILABLE');
  assert.equal(fixture.dispatcher.releases().length, 1);
  assert.equal(fixture.dispatcher.releases()[0].reason, 'COMPLETED');
  assert.equal(fixture.dispatcher.releases()[0].tick, 240);

  const ride = fsm.getRide(rideId);
  assert.equal(ride.state, 'COMPLETED');
  assert.equal(ride.terminal, true);
  assert.equal(ride.terminalReason, null);
  assert.equal(ride.releaseReason, 'COMPLETED');
  assert.equal(ride.releasedAtTick, 240);
  assert.deepEqual(ride.release, terminal.release);
  assert.equal(ride.history.length, 5);
  assert.deepEqual(ride.appliedEventIds, [
    `assign:${requestId}`,
    `arrived_pickup:${requestId}`,
    `pickup_complete:${requestId}`,
    `arrived_dropoff:${requestId}`,
    `dropoff_complete:${requestId}`,
  ]);
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.terminalRides().length, 1);
  assert.equal(fsm.rideForTaxi(assignment.taxiId), null);
  assert.equal(fsm.rideForRequest(requestId), ride);
  assert.equal(fsm.tick(), 240);
  assert.equal(fsm.stats().counters.completed, 1);
  assert.equal(fsm.stats().counters.claimReleases, 1);
  assert.equal(fsm.stats().counters.transitions, 5);
  assert.equal(fsm.explain(rideId).state, 'COMPLETED');
  assert.equal(fsm.explain(rideId).release.reason, 'COMPLETED');
  assert.equal(fsm.history(rideId).length, 5);
});

test('terminal rides never revive and replayed terminal events never release twice', () => {
  const { fake, fsm, rideId, requestId, taxiId: rideTaxiId } = startFakeRide(1);
  const path = [
    ['ARRIVED_PICKUP', 1],
    ['PICKUP_COMPLETE', 2],
    ['ARRIVED_DROPOFF', 3],
    ['DROPOFF_COMPLETE', 4],
  ];
  let terminalResult;
  for (const [event, tick] of path) {
    terminalResult = fsm.applyEvent({
      rideId,
      event,
      eventId: `${event}:${requestId}`,
      tick,
    });
  }
  assert.equal(terminalResult.state, 'COMPLETED');
  assert.equal(fake.releaseCalls.length, 1);
  assert.equal(fake.claim(rideTaxiId), null);

  const before = canonicalJSON({
    ride: fsm.getRide(rideId),
    stats: fsm.stats(),
    snapshot: fsm.snapshot(),
  });

  // Same terminal eventId replays the original transition with no release/state change.
  const replay = fsm.applyEvent({
    rideId,
    event: 'DROPOFF_COMPLETE',
    eventId: `DROPOFF_COMPLETE:${requestId}`,
    tick: 5,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.transitionId, terminalResult.transitionId);
  assert.equal(replay.state, 'COMPLETED');
  assert.equal(replay.tick, 4);
  assert.deepEqual(replay.release, terminalResult.release);
  assert.equal(fake.releaseCalls.length, 1);

  // Every new event is refused on a terminal ride, including second terminal closures.
  const attempts = [
    ['ARRIVED_PICKUP', undefined],
    ['PICKUP_COMPLETE', undefined],
    ['ARRIVED_DROPOFF', undefined],
    ['DROPOFF_COMPLETE', undefined],
    ['CANCELLED', 'PLAYER_CANCELLED'],
    ['FAILED', 'TAXI_BLOCKED'],
  ];
  for (const [event, reason] of attempts) {
    const request = {
      rideId,
      event,
      eventId: `after-terminal:${event}`,
      tick: 5,
    };
    if (reason !== undefined) request.reason = reason;
    expectFsmError(() => fsm.applyEvent(request), 'RIDE_TERMINAL');
  }
  expectFsmError(() => fsm.closeRide(rideId, {
    event: 'FAILED',
    reason: 'TAXI_BLOCKED',
    eventId: 'after-terminal:close',
    tick: 5,
  }), 'RIDE_TERMINAL');
  // A second begin for the same request with a different eventId is refused.
  const assignment = makeAssignment({
    namespace: 'test',
    requestId,
    taxiId: rideTaxiId,
    assignmentId: 'assign-1',
  });
  fake.addClaim(assignment);
  expectFsmError(
    () => fsm.begin({ assignment, eventId: 'rebirth', tick: 5 }),
    'RIDE_ALREADY_EXISTS',
  );

  assert.equal(canonicalJSON({
    ride: fsm.getRide(rideId),
    snapshot: fsm.snapshot(),
  }), canonicalJSON({
    ride: JSON.parse(before).ride,
    snapshot: JSON.parse(before).snapshot,
  }));
  assert.equal(fsm.stats().counters.duplicates, 1);
  assert.equal(fsm.stats().counters.claimReleases, 1);
});

test('every illegal edge and closed reason is refused without mutating ride state or tick', () => {
  const cases = [
    { state: 0, event: 'PICKUP_COMPLETE' },
    { state: 0, event: 'ARRIVED_DROPOFF' },
    { state: 0, event: 'DROPOFF_COMPLETE' },
    { state: 1, event: 'ARRIVED_PICKUP' },
    { state: 1, event: 'ARRIVED_DROPOFF' },
    { state: 1, event: 'DROPOFF_COMPLETE' },
    { state: 2, event: 'ARRIVED_PICKUP' },
    { state: 2, event: 'PICKUP_COMPLETE' },
    { state: 2, event: 'DROPOFF_COMPLETE' },
    { state: 3, event: 'ARRIVED_PICKUP' },
    { state: 3, event: 'PICKUP_COMPLETE' },
    { state: 3, event: 'ARRIVED_DROPOFF' },
    { state: 3, event: 'CANCELLED', reason: 'PLAYER_CANCELLED' },
  ];
  const progress = [
    ['ARRIVED_PICKUP', 1],
    ['PICKUP_COMPLETE', 2],
    ['ARRIVED_DROPOFF', 3],
  ];

  for (const scenario of cases) {
    const { fake, fsm, rideId, requestId } = startFakeRide(1);
    for (let index = 0; index < scenario.state; index += 1) {
      const [event, tick] = progress[index];
      fsm.applyEvent({ rideId, event, eventId: `${event}:${requestId}`, tick });
    }
    const before = canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() });
    const request = {
      rideId,
      event: scenario.event,
      eventId: `illegal:${scenario.state}:${scenario.event}`,
      tick: 10,
    };
    if (scenario.reason !== undefined) request.reason = scenario.reason;
    expectFsmError(() => fsm.applyEvent(request), 'INVALID_TRANSITION');
    assert.equal(canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() }), before);
    assert.equal(fsm.getRide(rideId).state, RIDE_ACTIVE_STATES[scenario.state]);
    assert.equal(fsm.tick(), scenario.state);
    assert.notEqual(fsm.stats().counters.transitions, 0);
    assert.equal(fake.releaseCalls.length, 0);
  }

  // Closed reason vocabularies and event validation.
  const { fsm, rideId, requestId } = startFakeRide(2);
  const before = canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() });
  const rejected = [
    [{ event: 'FAILED', reason: 'PLAYER_CANCELLED' }, 'INVALID_REASON'],
    [{ event: 'FAILED' }, 'INVALID_REASON'],
    [{ event: 'FAILED', reason: null }, 'INVALID_REASON'],
    [{ event: 'CANCELLED', reason: 'TAXI_BLOCKED' }, 'INVALID_REASON'],
    [{ event: 'CANCELLED' }, 'INVALID_REASON'],
    [{ event: 'CANCELLED', reason: null }, 'INVALID_REASON'],
    [{ event: 'ARRIVED_PICKUP', reason: 'TAXI_BLOCKED' }, 'INVALID_REASON'],
    [{ event: 'PICKUP_COMPLETE', reason: '' }, 'INVALID_REASON'],
    [{ event: 'ASSIGNED' }, 'INVALID_EVENT'],
    [{ event: 'UNKNOWN_EVENT' }, 'INVALID_EVENT'],
    [{ event: 42 }, 'INVALID_EVENT'],
    [{ event: 'ARRIVED_PICKUP', extra: true }, 'UNKNOWN_FIELD'],
    [{ event: 'ARRIVED_PICKUP', taxiId: 'taxi-other' }, 'UNKNOWN_FIELD'],
  ];
  for (let index = 0; index < rejected.length; index += 1) {
    const [patch, reason] = rejected[index];
    const request = {
      rideId,
      eventId: `bad:${requestId}:${index}`,
      tick: 1,
      ...patch,
    };
    expectFsmError(() => fsm.applyEvent(request), reason);
  }
  assert.equal(canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() }), before);

  // Unknown rides, invalid IDs/ticks and missing fields.
  expectFsmError(() => fsm.applyEvent({
    rideId: rideFsmId('test', 'missing'),
    event: 'ARRIVED_PICKUP',
    eventId: 'e-missing',
    tick: 1,
  }), 'UNKNOWN_RIDE');
  expectFsmError(() => fsm.applyEvent({
    rideId: '',
    event: 'ARRIVED_PICKUP',
    eventId: 'e-id',
    tick: 1,
  }), 'INVALID_ID');
  expectFsmError(() => fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: '',
    tick: 1,
  }), 'INVALID_EVENT_ID');
  expectFsmError(() => fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'e-tick',
    tick: 1.5,
  }), 'INVALID_TICK');
  expectFsmError(() => fsm.applyEvent({ rideId, event: 'ARRIVED_PICKUP', tick: 1 }), 'INVALID_INPUT');
  expectFsmError(() => fsm.closeRide(rideId, {
    event: 'COMPLETED',
    eventId: 'close:bad',
    tick: 1,
  }), 'INVALID_EVENT');
  expectFsmError(() => fsm.closeRide(rideId, {
    event: 'FAILED',
    reason: 'TAXI_BLOCKED',
    eventId: 'close:missing-tick',
  }), 'INVALID_INPUT');
});

test('FAILED and CANCELLED honor every closed reason and release the exact claim with that outcome', () => {
  const failureReasons = Object.values(RIDE_FAILURE_REASONS);
  const progress = [
    ['ARRIVED_PICKUP', 1],
    ['PICKUP_COMPLETE', 2],
    ['ARRIVED_DROPOFF', 3],
  ];
  let index = 0;
  for (let stateIndex = 0; stateIndex < 4; stateIndex += 1) {
    for (const reason of failureReasons) {
      index += 1;
      const { fake, fsm, rideId, requestId, taxiId: rideTaxiId } = startFakeRide(index);
      for (let step = 0; step < stateIndex; step += 1) {
        const [event, tick] = progress[step];
        fsm.applyEvent({ rideId, event, eventId: `${event}:${requestId}`, tick });
      }
      const result = fsm.applyEvent({
        rideId,
        event: 'FAILED',
        reason,
        eventId: `fail:${requestId}`,
        tick: 10,
      });
      assert.equal(result.fromState, RIDE_ACTIVE_STATES[stateIndex]);
      assert.equal(result.toState, 'FAILED');
      assert.equal(result.state, 'FAILED');
      assert.equal(result.terminal, true);
      assert.equal(result.reason, reason);
      assert.equal(result.release.reason, 'FAILED');
      assert.equal(result.release.releasedAtTick, 10);
      assert.equal(fake.claim(rideTaxiId), null);
      assert.equal(fake.releaseCalls.length, 1);
      assert.equal(fake.releaseCalls[0].reason, 'FAILED');
      assert.equal(fsm.getRide(rideId).terminalReason, reason);
      assert.equal(fsm.getRide(rideId).releaseReason, 'FAILED');
      assert.equal(fsm.stats().counters.failed, 1);
    }
  }

  const cancelReasons = Object.values(RIDE_CANCELLATION_REASONS);
  for (let stateIndex = 0; stateIndex < 3; stateIndex += 1) {
    for (const reason of cancelReasons) {
      index += 1;
      const { fake, fsm, rideId, requestId, taxiId: rideTaxiId } = startFakeRide(index);
      for (let step = 0; step < stateIndex; step += 1) {
        const [event, tick] = progress[step];
        fsm.applyEvent({ rideId, event, eventId: `${event}:${requestId}`, tick });
      }
      const result = fsm.applyEvent({
        rideId,
        event: 'CANCELLED',
        reason,
        eventId: `cancel:${requestId}`,
        tick: 10,
      });
      assert.equal(result.fromState, RIDE_ACTIVE_STATES[stateIndex]);
      assert.equal(result.toState, 'CANCELLED');
      assert.equal(result.state, 'CANCELLED');
      assert.equal(result.reason, reason);
      assert.equal(result.release.reason, 'CANCELLED');
      assert.equal(fake.claim(rideTaxiId), null);
      assert.equal(fake.releaseCalls[0].reason, 'CANCELLED');
      assert.equal(fsm.getRide(rideId).terminalReason, reason);
      assert.equal(fsm.getRide(rideId).releaseReason, 'CANCELLED');
      assert.equal(fsm.stats().counters.cancelled, 1);
    }
  }

  // DROPOFF cannot be cancelled; it can still complete or fail.
  index += 1;
  const dropoff = startFakeRide(index);
  for (const [event, tick] of progress) {
    dropoff.fsm.applyEvent({
      rideId: dropoff.rideId,
      event,
      eventId: `${event}:${dropoff.requestId}`,
      tick,
    });
  }
  expectFsmError(() => dropoff.fsm.applyEvent({
    rideId: dropoff.rideId,
    event: 'CANCELLED',
    reason: 'PASSENGER_CANCELLED',
    eventId: `cancel:${dropoff.requestId}`,
    tick: 10,
  }), 'INVALID_TRANSITION');
  assert.equal(dropoff.fsm.getRide(dropoff.rideId).state, 'DROPOFF');
  assert.equal(dropoff.fake.releaseCalls.length, 0);
  const failed = dropoff.fsm.closeRide(dropoff.rideId, {
    event: 'FAILED',
    reason: RIDE_FAILURE_REASONS.PLAYER_ABANDONED,
    eventId: `close:${dropoff.requestId}`,
    tick: 11,
  });
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.reason, 'PLAYER_ABANDONED');
  assert.equal(failed.release.reason, 'FAILED');
  assert.equal(dropoff.fake.releaseCalls[0].reason, 'FAILED');
});

test('monotonic ticks reject stale new events but recognize idempotent replays first', () => {
  const { fsm, rideId, requestId } = startFakeRide(1);
  const progress = fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${requestId}`,
    tick: 10,
  });
  assert.equal(progress.state, 'PICKUP');
  const before = canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() });

  expectFsmError(() => fsm.applyEvent({
    rideId,
    event: 'PICKUP_COMPLETE',
    eventId: `complete:${requestId}`,
    tick: 9,
  }), 'STALE_TICK');
  assert.equal(canonicalJSON({ ride: fsm.getRide(rideId), stats: fsm.stats() }), before);

  // Idempotent replay with an older tick returns duplicate and does not advance/rewind tick.
  const replay = fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${requestId}`,
    tick: 1,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.tick, 10);
  assert.equal(fsm.tick(), 10);

  // Equal tick to the authoritative tick is allowed (non-decreasing).
  const equalTick = fsm.applyEvent({
    rideId,
    event: 'PICKUP_COMPLETE',
    eventId: `complete:${requestId}`,
    tick: 10,
  });
  assert.equal(equalTick.state, 'TO_DROPOFF');
  assert.equal(fsm.tick(), 10);

  // Global tick is monotonic across rides: another ride cannot emit an older tick.
  const sharedFake = createFakeDispatcher();
  const sharedFsm = createRideFsm({ dispatcher: sharedFake.port, namespace: 'test' });
  for (let i = 1; i <= 2; i += 1) {
    const assignment = makeAssignment({
      namespace: 'test',
      requestId: `shared-${i}`,
      taxiId: `shared-taxi-${i}`,
      assignmentId: `shared-assign-${i}`,
    });
    sharedFake.addClaim(assignment);
    sharedFsm.begin({ assignment, eventId: `shared-begin-${i}`, tick: 0 });
  }
  const rideA = rideFsmId('test', 'shared-1');
  const rideB = rideFsmId('test', 'shared-2');
  sharedFsm.applyEvent({
    rideId: rideA,
    event: 'ARRIVED_PICKUP',
    eventId: 'shared-a-1',
    tick: 20,
  });
  expectFsmError(() => sharedFsm.applyEvent({
    rideId: rideB,
    event: 'ARRIVED_PICKUP',
    eventId: 'shared-b-stale',
    tick: 19,
  }), 'STALE_TICK');
  const ok = sharedFsm.applyEvent({
    rideId: rideB,
    event: 'ARRIVED_PICKUP',
    eventId: 'shared-b-ok',
    tick: 20,
  });
  assert.equal(ok.state, 'PICKUP');
  assert.equal(sharedFsm.tick(), 20);
});

/* -------------------------------------------------------------------------- */
/* 5. Claim ownership, missing/mismatched claim and release atomicity         */
/* -------------------------------------------------------------------------- */

test('a ride without a claim cannot progress or close and is never silently dropped', () => {
  const { fake, fsm, rideId, requestId, taxiId: rideTaxiId } = startFakeRide(1);
  fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${requestId}`,
    tick: 1,
  });
  fsm.applyEvent({
    rideId,
    event: 'PICKUP_COMPLETE',
    eventId: `complete:${requestId}`,
    tick: 2,
  });
  fsm.applyEvent({
    rideId,
    event: 'ARRIVED_DROPOFF',
    eventId: `dropoff:${requestId}`,
    tick: 3,
  });
  assert.equal(fsm.getRide(rideId).state, 'DROPOFF');
  assert.equal(fake.releaseCalls.length, 0);

  fake.removeClaim(rideTaxiId);
  const before = canonicalJSON({
    ride: fsm.getRide(rideId),
    snapshot: fsm.snapshot(),
    stats: fsm.stats(),
  });
  expectFsmError(() => fsm.applyEvent({
    rideId,
    event: 'DROPOFF_COMPLETE',
    eventId: `dropoff-complete:${requestId}`,
    tick: 4,
  }), 'CLAIM_MISSING', 'Ride taxi claim is missing');
  assert.equal(fsm.getRide(rideId).state, 'DROPOFF');
  assert.equal(fsm.getRide(rideId).terminal, false);
  assert.ok(fsm.activeRides().some((ride) => ride.rideId === rideId));
  assert.equal(fsm.rideForTaxi(rideTaxiId).rideId, rideId);
  assert.equal(fsm.stats().activeRides, 1);
  assert.equal(fake.releaseCalls.length, 0);
  assert.equal(fsm.stats().counters.claimReleases, 0);
  assert.equal(canonicalJSON({
    ride: fsm.getRide(rideId),
    snapshot: fsm.snapshot(),
  }), canonicalJSON({
    ride: JSON.parse(before).ride,
    snapshot: JSON.parse(before).snapshot,
  }));

  // Non-terminal progress is refused while the claim is missing as well.
  const fresh = startFakeRide(2);
  fresh.fake.removeClaim(fresh.taxiId);
  expectFsmError(() => fresh.fsm.applyEvent({
    rideId: fresh.rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${fresh.requestId}`,
    tick: 1,
  }), 'CLAIM_MISSING', 'Ride taxi claim is missing');
  assert.equal(fresh.fsm.getRide(fresh.rideId).state, 'TO_PICKUP');
  assert.equal(fresh.fsm.activeRides().length, 1);
  assert.equal(fresh.fsm.stats().counters.transitions, 1);
});

test('mismatched claim/release responses, thrown or missing releases leave the ride active and unchanged', () => {
  // Claim mismatch before progress.
  const mismatched = startFakeRide(1);
  const originalClaim = mismatched.fake.claim(mismatched.taxiId);
  mismatched.fake.addClaim({ ...originalClaim, assignmentId: 'wrong-assignment' });
  expectFsmError(() => mismatched.fsm.applyEvent({
    rideId: mismatched.rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'arrived-mismatch',
    tick: 1,
  }), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');
  assert.equal(mismatched.fsm.getRide(mismatched.rideId).state, 'TO_PICKUP');

  // Mismatched release result after the claim port actually released: state stays active.
  const lowRelease = startFakeRide(2);
  lowRelease.fake.removeClaim(lowRelease.taxiId);
  lowRelease.fake.setReleaseOverride(() => null);
  expectFsmError(() => lowRelease.fsm.applyEvent({
    rideId: lowRelease.rideId,
    event: 'CANCELLED',
    reason: 'PLAYER_CANCELLED',
    eventId: 'cancel-null-release',
    tick: 1,
  }), 'CLAIM_MISSING', 'Ride taxi claim is missing');
  assert.equal(lowRelease.fsm.getRide(lowRelease.rideId).state, 'TO_PICKUP');
  assert.equal(lowRelease.fsm.activeRides().length, 1);

  const wrongRelease = startFakeRide(4);
  wrongRelease.fake.setReleaseOverride(({ claim, reason, tick }) => {
    wrongRelease.fake.removeClaim(claim.taxiId);
    return {
      ...claim,
      assignmentId: 'not-ours',
      status: 'AVAILABLE',
      released: true,
      reason,
      releasedAtTick: tick,
    };
  });
  expectFsmError(() => wrongRelease.fsm.applyEvent({
    rideId: wrongRelease.rideId,
    event: 'CANCELLED',
    reason: 'PLAYER_CANCELLED',
    eventId: 'cancel-wrong-release',
    tick: 1,
  }), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');
  assert.equal(wrongRelease.fsm.getRide(wrongRelease.rideId).state, 'TO_PICKUP');
  assert.equal(wrongRelease.fsm.activeRides().length, 1);
  assert.equal(wrongRelease.fsm.getRide(wrongRelease.rideId).release, null);
  assert.equal(wrongRelease.fsm.stats().counters.claimReleases, 0);

  const wrongReason = startFakeRide(5);
  wrongReason.fake.setReleaseOverride(({ claim, tick }) => {
    wrongReason.fake.removeClaim(claim.taxiId);
    return {
      ...claim,
      status: 'AVAILABLE',
      released: true,
      reason: 'COMPLETED',
      releasedAtTick: tick,
    };
  });
  expectFsmError(() => wrongReason.fsm.applyEvent({
    rideId: wrongReason.rideId,
    event: 'CANCELLED',
    reason: 'PLAYER_CANCELLED',
    eventId: 'cancel-wrong-reason',
    tick: 1,
  }), 'CLAIM_MISMATCH', 'Ride taxi release reason mismatch');
  assert.equal(wrongReason.fsm.getRide(wrongReason.rideId).state, 'TO_PICKUP');

  // A dispatcher release failure (stale dispatcher tick) propagates without mutating ride state.
  const stale = startFakeRide(6);
  stale.fake.setTick(500);
  assert.throws(() => stale.fsm.applyEvent({
    rideId: stale.rideId,
    event: 'FAILED',
    reason: 'SERVICE_TIMEOUT',
    eventId: 'fail-stale-dispatcher',
    tick: 1,
  }), /Stale fake dispatcher release tick/);
  assert.equal(stale.fsm.getRide(stale.rideId).state, 'TO_PICKUP');
  assert.equal(stale.fsm.tick(), 0);
  assert.equal(stale.fake.claim(stale.taxiId).assignmentId, 'assign-6');
});

test('claims are not released by reset() or dispose(), and one claim serves one active ride', () => {
  const { fake, fsm, rideId, requestId, taxiId: rideTaxiId, assignment } = startFakeRide(1);
  const reset = fsm.reset({ tick: 5, preserveStats: false });
  assert.equal(reset.tick, 5);
  assert.equal(reset.discardedActive, 1);
  assert.equal(reset.clearedTerminal, 0);
  assert.equal(reset.clearedEvents, 1);
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.getRide(rideId), null);
  assert.equal(fsm.tick(), 5);
  assert.equal(fake.claim(rideTaxiId).assignmentId, assignment.assignmentId);
  assert.equal(fake.releaseCalls.length, 0);

  // After reset the same semantic identity and eventId can start again while the claim is real.
  const restarted = fsm.begin({ assignment, eventId: `begin-1`, tick: 5 });
  assert.equal(restarted.duplicate, false);
  assert.equal(restarted.state, 'TO_PICKUP');
  assert.equal(fsm.activeRides().length, 1);
  assert.equal(fsm.tick(), 5);

  const beforeDispose = fsm.getRide(rideId);
  assert.equal(beforeDispose.rideId, rideId);
  assert.equal(beforeDispose.requestId, requestId);
  fsm.dispose();
  assert.equal(fake.claim(rideTaxiId).assignmentId, assignment.assignmentId);
  assert.equal(fake.releaseCalls.length, 0);
  assert.equal(fsm.activeRides().length, 0);
});

/* -------------------------------------------------------------------------- */
/* 6. Reset policies, counters, read models, bounds and disposal              */
/* -------------------------------------------------------------------------- */

test('reset clears retained rides/event memory, keeps tick monotonic and respects preserveStats', () => {
  const { fake, fsm, rideId, requestId, taxiId: rideTaxiId } = startFakeRide(1);
  for (const [event, tick] of [
    ['ARRIVED_PICKUP', 1],
    ['PICKUP_COMPLETE', 2],
    ['ARRIVED_DROPOFF', 3],
    ['DROPOFF_COMPLETE', 4],
  ]) {
    fsm.applyEvent({ rideId, event, eventId: `${event}:${requestId}`, tick });
  }
  assert.equal(fsm.terminalRides().length, 1);
  assert.equal(fake.releaseCalls.length, 1);

  expectFsmError(() => fsm.reset({ tick: 3 }), 'STALE_TICK');
  assert.equal(fsm.terminalRides().length, 1);

  const preserved = fsm.reset({ tick: 4, preserveStats: true });
  assert.equal(preserved.tick, 4);
  assert.equal(preserved.discardedActive, 0);
  assert.equal(preserved.clearedTerminal, 1);
  assert.equal(preserved.clearedEvents, 5);
  assert.equal(preserved.preserveStats, true);
  assert.equal(fsm.terminalRides().length, 0);
  assert.equal(fsm.snapshot().rides.length, 0);
  assert.equal(fsm.tick(), 4);
  assert.equal(fsm.stats().counters.completed, 1);
  assert.equal(fsm.stats().counters.resets, 1);
  assert.equal(fsm.stats().counters.claimReleases, 1);
  assert.equal(fsm.stats().knownRides, 0);
  assert.equal(fsm.stats().eventMemoryEntries, 0);

  // Replaying the old completed eventId after reset is no longer recognized as duplicate.
  expectFsmError(() => fsm.applyEvent({
    rideId,
    event: 'DROPOFF_COMPLETE',
    eventId: `DROPOFF_COMPLETE:${requestId}`,
    tick: 5,
  }), 'UNKNOWN_RIDE');
  assert.equal(fsm.tick(), 4);
  assert.equal(fake.claim(rideTaxiId), null);

  // Reset with preserveStats false zeroes counters but records this reset and discardedActive.
  const second = startFakeRide(2);
  const cleared = second.fsm.reset({ tick: 0, preserveStats: false });
  assert.equal(cleared.tick, 0);
  assert.equal(cleared.discardedActive, 1);
  assert.equal(second.fsm.stats().counters.begins, 0);
  assert.equal(second.fsm.stats().counters.transitions, 0);
  assert.equal(second.fsm.stats().counters.resets, 1);
  assert.equal(second.fsm.stats().counters.discardedActive, 1);
  assert.equal(second.fake.releaseCalls.length, 0);

  const activeReset = fsm.reset({ tick: 5, preserveStats: false });
  assert.equal(activeReset.discardedActive, 0);
  expectFsmError(() => fsm.reset({ tick: 4 }), 'STALE_TICK');
});

test('read models expose frozen active/terminal/list/history/explain records and counters', () => {
  const { fake, fsm, rideId, requestId, assignmentId, taxiId: rideTaxiId } = startFakeRide(1);
  fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${requestId}`,
    tick: 1,
  });
  fsm.applyEvent({
    rideId,
    event: 'PICKUP_COMPLETE',
    eventId: `complete:${requestId}`,
    tick: 2,
  });
  const active = fsm.getRide(rideId);
  assert.equal(active.state, 'TO_DROPOFF');
  assert.ok(Object.isFrozen(active));
  assert.ok(Object.isFrozen(fsm.activeRides()));
  assert.ok(Object.isFrozen(fsm.listRides()));
  assert.equal(fsm.activeRides().length, 1);
  assert.equal(fsm.terminalRides().length, 0);
  assert.equal(fsm.listRides().length, 1);
  assert.equal(fsm.rideForTaxi(rideTaxiId).rideId, rideId);
  assert.equal(fsm.rideForRequest(requestId).rideId, rideId);
  assert.equal(fsm.history(rideId).length, 3);
  const explained = fsm.explain(rideId);
  assert.ok(Object.isFrozen(explained));
  assert.equal(explained.state, 'TO_DROPOFF');
  assert.equal(explained.terminal, false);
  assert.equal(explained.terminalReason, null);
  assert.equal(explained.releaseReason, null);
  assert.equal(explained.release, null);
  assert.equal(explained.updatedTick, 2);
  assert.deepEqual(explained.appliedEventIds, [`begin-1`, `arrived:${requestId}`, `complete:${requestId}`]);
  assert.equal(explained.transitions.length, 3);
  assert.equal(explained.assignmentId, assignmentId);
  assert.equal(explained.requestId, requestId);
  assert.equal(explained.taxiId, rideTaxiId);

  const stats = fsm.stats();
  assert.ok(Object.isFrozen(stats));
  assert.equal(stats.version, RIDE_FSM_VERSION);
  assert.equal(stats.schemaVersion, RIDE_FSM_SCHEMA_VERSION);
  assert.equal(stats.units, RIDE_FSM_UNITS);
  assert.equal(stats.tickHz, RIDE_FSM_TICK_HZ);
  assert.equal(stats.tick, 2);
  assert.equal(stats.disposed, false);
  assert.equal(stats.activeRides, 1);
  assert.equal(stats.retainedTerminalRides, 0);
  assert.equal(stats.knownRides, 1);
  assert.equal(stats.eventMemoryEntries, 3);
  assert.equal(stats.activeCapacity, 64);
  assert.equal(stats.retainedTerminalCapacity, 128);
  assert.equal(stats.eventsPerRideLimit, 16);
  assert.equal(stats.droppedTerminal, 0);
  assert.deepEqual({ ...stats.counters }, {
    begins: 1,
    transitions: 3,
    duplicates: 0,
    claimReleases: 0,
    droppedTerminal: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    resets: 0,
    discardedActive: 0,
  });
  assert.equal(fake.releaseCalls.length, 0);
});

test('requests with the same requestId in different namespaces stay distinct rides', () => {
  const fake = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher: fake.port });
  const assignmentA = makeAssignment({
    namespace: 'ns-a',
    requestId: 'shared-request',
    taxiId: 'taxi-a',
    assignmentId: 'assign-a',
  });
  const assignmentB = makeAssignment({
    namespace: 'ns-b',
    requestId: 'shared-request',
    taxiId: 'taxi-b',
    assignmentId: 'assign-b',
  });
  fake.addClaim(assignmentA);
  fake.addClaim(assignmentB);
  const a = fsm.begin({ assignment: assignmentA, eventId: 'begin:a', tick: 0 });
  const b = fsm.begin({ assignment: assignmentB, eventId: 'begin:b', tick: 0 });
  assert.notEqual(a.rideId, b.rideId);
  assert.equal(fsm.activeRides().length, 2);
  assert.equal(fsm.rideForRequest('shared-request', 'ns-a').rideId, a.rideId);
  assert.equal(fsm.rideForRequest('shared-request', 'ns-b').rideId, b.rideId);
  assert.equal(fsm.rideForRequest('shared-request').rideId, rideFsmId('ns-a', 'shared-request'));
  // Namespace keys cannot collide even with colon-containing names.
  const collisionA = makeAssignment({
    namespace: 'a',
    requestId: 'b:c',
    taxiId: 'taxi-c1',
    assignmentId: 'assign-c1',
  });
  const collisionB = makeAssignment({
    namespace: 'a:b',
    requestId: 'c',
    taxiId: 'taxi-c2',
    assignmentId: 'assign-c2',
  });
  assert.notEqual(rideFsmId('a', 'b:c'), rideFsmId('a:b', 'c'));
  fake.addClaim(collisionA);
  fake.addClaim(collisionB);
  const c1 = fsm.begin({ assignment: collisionA, eventId: 'begin:c1', tick: 0 });
  const c2 = fsm.begin({ assignment: collisionB, eventId: 'begin:c2', tick: 0 });
  assert.notEqual(c1.rideId, c2.rideId);
  assert.equal(fsm.activeRides().length, 4);
});

/* -------------------------------------------------------------------------- */
/* 7. Snapshot and restore                                                    */
/* -------------------------------------------------------------------------- */

test('snapshot contains only active rides in stable rideId order plus authoritative tick', () => {
  const fake = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const ids = ['req-z', 'req-a', 'req-m'];
  for (let index = 0; index < ids.length; index += 1) {
    const assignment = makeAssignment({
      requestId: ids[index],
      taxiId: `taxi-${index}`,
      assignmentId: `assign-${index}`,
    });
    fake.addClaim(assignment);
    fsm.begin({ assignment, eventId: `begin-${index}`, tick: 0 });
  }
  // Complete the middle ride so it leaves the snapshot.
  const completedId = rideFsmId('test', 'req-a');
  for (const [event, tick] of [
    ['ARRIVED_PICKUP', 1],
    ['PICKUP_COMPLETE', 2],
    ['ARRIVED_DROPOFF', 3],
    ['DROPOFF_COMPLETE', 4],
  ]) {
    fsm.applyEvent({ rideId: completedId, event, eventId: `${event}:req-a`, tick });
  }
  const snapshot = fsm.snapshot();
  assert.ok(Object.isFrozen(snapshot));
  assert.equal(snapshot.version, RIDE_FSM_VERSION);
  assert.equal(snapshot.schemaVersion, RIDE_FSM_SCHEMA_VERSION);
  assert.equal(snapshot.units, RIDE_FSM_UNITS);
  assert.equal(snapshot.tick, 4);
  assert.deepEqual(snapshot.rides.map((ride) => ride.requestId), ['req-m', 'req-z']);
  for (const ride of snapshot.rides) {
    assert.equal(ride.terminal, false);
    assert.ok(!RIDE_TERMINAL_STATES.includes(ride.state));
    assert.ok(Object.isFrozen(ride));
  }
  assert.deepEqual(snapshot, {
    version: RIDE_FSM_VERSION,
    schemaVersion: RIDE_FSM_SCHEMA_VERSION,
    units: RIDE_FSM_UNITS,
    tick: 4,
    rides: snapshot.rides,
  });
});

test('restore verifies and atomically restores active rides with real claims and continues lifecycle', () => {
  const fake = createFakeDispatcher();
  const source = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const rides = [];
  for (let index = 0; index < 2; index += 1) {
    const assignment = makeAssignment({
      requestId: `restore-${index}`,
      taxiId: `taxi-r${index}`,
      assignmentId: `assign-r${index}`,
      assignedTick: 0,
    });
    fake.addClaim(assignment);
    const rideId = rideFsmId('test', assignment.requestId);
    source.begin({ assignment, eventId: `begin-r${index}`, tick: 0 });
    rides.push({ rideId, assignment });
  }
  source.applyEvent({
    rideId: rides[0].rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'arrived-r0',
    tick: 10,
  });
  source.applyEvent({
    rideId: rides[1].rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'arrived-r1',
    tick: 11,
  });
  source.applyEvent({
    rideId: rides[1].rideId,
    event: 'PICKUP_COMPLETE',
    eventId: 'complete-r1',
    tick: 20,
  });
  const snapshot = source.snapshot();
  const snapshotJSON = canonicalJSON(snapshot);
  const plainSnapshot = JSON.parse(snapshotJSON);

  const restored = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const result = restored.restore(plainSnapshot);
  assert.deepEqual(result, { restored: true, tick: 20, rides: 2 });
  assert.ok(Object.isFrozen(result));
  assert.equal(restored.tick(), 20);
  assert.equal(restored.activeRides().length, 2);
  assert.equal(restored.stats().activeRides, 2);
  assert.equal(restored.stats().eventMemoryEntries, 5);
  assert.equal(restored.stats().counters.begins, 0);
  assert.equal(restored.stats().counters.transitions, 0);
  assert.deepEqual(restored.snapshot(), source.snapshot());
  assert.equal(canonicalJSON(restored.snapshot()), snapshotJSON);
  assert.equal(restored.getRide(rides[0].rideId).state, 'PICKUP');
  assert.equal(restored.getRide(rides[1].rideId).state, 'TO_DROPOFF');

  // Unsorted or duplicate-ride snapshots are refused atomically.
  const unsorted = JSON.parse(snapshotJSON);
  unsorted.rides.reverse();
  const unsortedTarget = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  expectFsmError(() => unsortedTarget.restore(unsorted), 'SNAPSHOT_INVALID');
  assert.equal(unsortedTarget.activeRides().length, 0);
  const duplicateSnapshot = JSON.parse(snapshotJSON);
  duplicateSnapshot.rides[1] = canonicalClone(duplicateSnapshot.rides[0]);
  const duplicateTarget = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  expectFsmError(() => duplicateTarget.restore(duplicateSnapshot), 'SNAPSHOT_INVALID');
  assert.equal(duplicateTarget.activeRides().length, 0);

  // Replaying a pre-snapshot event after restore is idempotent (recognized by eventId).
  const replay = restored.applyEvent({
    rideId: rides[0].rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'arrived-r0',
    tick: 1,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.tick, 10);
  assert.equal(restored.tick(), 20);
  assert.equal(restored.stats().counters.duplicates, 1);

  // New transitions continue normally and release the exact claims.
  const next = restored.applyEvent({
    rideId: rides[0].rideId,
    event: 'PICKUP_COMPLETE',
    eventId: 'restored-continue-r0',
    tick: 25,
  });
  assert.equal(next.state, 'TO_DROPOFF');
  assert.equal(restored.tick(), 25);
  for (const ride of rides) {
    restored.applyEvent({
      rideId: ride.rideId,
      event: 'ARRIVED_DROPOFF',
      eventId: `restored-dropoff-r-${ride.rideId}`,
      tick: 30,
    });
  }
  for (const ride of rides) {
    const completed = restored.applyEvent({
      rideId: ride.rideId,
      event: 'DROPOFF_COMPLETE',
      eventId: `restored-complete-r-${ride.rideId}`,
      tick: 40,
    });
    assert.equal(completed.state, 'COMPLETED');
    assert.equal(completed.release.reason, 'COMPLETED');
    assert.equal(fake.claim(ride.assignment.taxiId), null);
  }
  assert.equal(restored.activeRides().length, 0);
  assert.equal(restored.terminalRides().length, 2);
});

test('restore requires an empty lifecycle and rejects terminal, corrupt, mismatched and missing-claim snapshots atomically', () => {
  const { fake, fsm, rideId, requestId, taxiId: rideTaxiId, assignment } = startFakeRide(1);
  fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `arrived:${requestId}`,
    tick: 5,
  });
  const snapshot = fsm.snapshot();
  const plain = () => JSON.parse(canonicalJSON(snapshot));

  // Non-empty lifecycle refuses restore without changing anything.
  const nonEmpty = createRideFsm({ dispatcher: fake.port, namespace: 'test' });
  const idleAssignment = makeAssignment({
    requestId: 'other',
    taxiId: 'taxi-other',
    assignmentId: 'assign-other',
  });
  fake.addClaim(idleAssignment);
  nonEmpty.begin({ assignment: idleAssignment, eventId: 'begin-other', tick: 0 });
  const before = canonicalJSON(nonEmpty.snapshot());
  expectFsmError(() => nonEmpty.restore(plain()), 'LIFECYCLE_NOT_EMPTY');
  assert.equal(canonicalJSON(nonEmpty.snapshot()), before);
  assert.equal(nonEmpty.activeRides().length, 1);

  const mutations = [
    ['missing key', (s) => { delete s.rides; }, 'SNAPSHOT_INVALID'],
    ['unknown key', (s) => { s.extra = 1; }, 'SNAPSHOT_INVALID'],
    ['wrong version', (s) => { s.version = 'other'; }, 'SNAPSHOT_VERSION'],
    ['wrong schema', (s) => { s.schemaVersion = 2; }, 'SNAPSHOT_VERSION'],
    ['wrong units', (s) => { s.units = 'IMPERIAL'; }, 'SNAPSHOT_VERSION'],
    ['invalid tick', (s) => { s.tick = -1; }, 'SNAPSHOT_INVALID'],
    ['fractional tick', (s) => { s.tick = 1.5; }, 'SNAPSHOT_INVALID'],
    ['rides not array', (s) => { s.rides = {}; }, 'SNAPSHOT_INVALID'],
    ['too many rides', (s) => { s.rides = new Array(65).fill(0); }, 'SNAPSHOT_INVALID'],
    ['terminal ride state', (s) => { s.rides[0].state = 'COMPLETED'; }, 'SNAPSHOT_TERMINAL_RIDE'],
    ['terminal ride flag', (s) => { s.rides[0].terminal = true; }, 'SNAPSHOT_TERMINAL_RIDE'],
    ['ride field missing', (s) => { delete s.rides[0].taxiId; }, 'SNAPSHOT_INVALID'],
    ['ride unknown field', (s) => { s.rides[0].extra = true; }, 'SNAPSHOT_INVALID'],
    ['ride id mismatch', (s) => { s.rides[0].rideId = 'ride:test:wrong'; }, 'SNAPSHOT_INVALID'],
    ['assignment mismatch', (s) => { s.rides[0].taxiId = 'other-taxi'; }, 'SNAPSHOT_INVALID'],
    ['summary cost mismatch', (s) => { s.rides[0].totalCostSeconds = 999; }, 'SNAPSHOT_INVALID'],
    ['route mismatch', (s) => {
      s.rides[0].pickupRoute.path = ['Z9'];
      s.rides[0].pickupRoute.laneCount = 1;
    }, 'SNAPSHOT_INVALID'],
    ['state invalid', (s) => { s.rides[0].state = 'AVAILABLE'; }, 'SNAPSHOT_INVALID'],
    ['started after updated', (s) => { s.rides[0].startedTick = 6; }, 'SNAPSHOT_INVALID'],
    ['updated beyond tick', (s) => { s.rides[0].updatedTick = 99; }, 'SNAPSHOT_INVALID'],
    ['applied ids empty', (s) => { s.rides[0].appliedEventIds = []; }, 'SNAPSHOT_INVALID'],
    ['applied ids duplicate', (s) => {
      s.rides[0].appliedEventIds.push(s.rides[0].appliedEventIds[0]);
    }, 'SNAPSHOT_INVALID'],
    ['history length mismatch', (s) => { s.rides[0].history.pop(); }, 'SNAPSHOT_INVALID'],
    ['history first not ASSIGNED', (s) => {
      s.rides[0].history[0].event = 'ARRIVED_PICKUP';
    }, 'SNAPSHOT_INVALID'],
    ['history broken chain', (s) => {
      s.rides[0].history[1].fromState = 'TO_DROPOFF';
    }, 'SNAPSHOT_INVALID'],
    ['history wrong toState', (s) => {
      s.rides[0].history[1].toState = 'TO_DROPOFF';
    }, 'SNAPSHOT_INVALID'],
    ['history wrong transitionId', (s) => {
      s.rides[0].history[1].transitionId = 'ride-transition:forged';
    }, 'SNAPSHOT_INVALID'],
    ['history terminal transition', (s) => {
      s.rides[0].state = 'CANCELLED';
      s.rides[0].history[1].event = 'CANCELLED';
      s.rides[0].history[1].toState = 'CANCELLED';
      s.rides[0].history[1].reason = 'PLAYER_CANCELLED';
    }, 'SNAPSHOT_TERMINAL_RIDE'],
    ['history release not null', (s) => {
      s.rides[0].history[1].release = {};
    }, 'SNAPSHOT_INVALID'],
    ['history event unknown', (s) => {
      s.rides[0].history[1].event = 'NOPE';
    }, 'SNAPSHOT_INVALID'],
    ['history reason on progress', (s) => {
      s.rides[0].history[1].reason = 'TAXI_BLOCKED';
    }, 'SNAPSHOT_INVALID'],
    ['history tick backwards', (s) => {
      s.rides[0].history[1].tick = 4;
      s.rides[0].history[0].tick = 5;
      s.rides[0].startedTick = 5;
      s.rides[0].updatedTick = 4;
    }, 'SNAPSHOT_INVALID'],
    ['applied eventId mismatch', (s) => {
      s.rides[0].appliedEventIds[1] = 'other-event';
    }, 'SNAPSHOT_INVALID'],
    ['duplicate ride', (s) => {
      s.rides.push(canonicalClone(s.rides[0]));
    }, 'SNAPSHOT_INVALID'],
  ];

  for (const [label, mutate, reason] of mutations) {
    const candidate = plain();
    mutate(candidate);
    const target = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
    expectFsmError(() => target.restore(candidate), reason);
    assert.equal(target.activeRides().length, 0, label);
    assert.equal(target.tick(), 0, label);
    assert.equal(target.snapshot().rides.length, 0, label);
    // A valid snapshot still restores into the target after the corruption refusal.
    const valid = JSON.parse(canonicalJSON(snapshot));
    const ok = target.restore(valid);
    assert.equal(ok.rides, 1, label);
  }

  // Stale snapshot tick relative to the target authoritative tick.
  const staleTarget = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 10 });
  expectFsmError(() => staleTarget.restore(plain()), 'STALE_TICK');
  assert.equal(staleTarget.activeRides().length, 0);

  // Snapshot with a missing claim or mismatched claim is refused atomically.
  const missingTarget = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  fake.removeClaim(rideTaxiId);
  expectFsmError(() => missingTarget.restore(plain()), 'CLAIM_MISSING', 'Ride taxi claim is missing');
  assert.equal(missingTarget.activeRides().length, 0);
  fake.addClaim({ ...assignment, assignmentId: 'other-assignment' });
  expectFsmError(() => missingTarget.restore(plain()), 'CLAIM_MISMATCH', 'Ride taxi claim mismatch');
  assert.equal(missingTarget.activeRides().length, 0);

  // A pre-terminal snapshot cannot be restored after the claim was really released.
  fake.addClaim(assignment);
  const preTerminalSnapshot = plain();
  for (const [event, tick] of [
    ['PICKUP_COMPLETE', 6],
    ['ARRIVED_DROPOFF', 7],
    ['DROPOFF_COMPLETE', 8],
  ]) {
    fsm.applyEvent({ rideId, event, eventId: `${event}:${requestId}`, tick });
  }
  assert.equal(fsm.getRide(rideId).state, 'COMPLETED');
  const afterTerminal = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  expectFsmError(() => afterTerminal.restore(preTerminalSnapshot), 'CLAIM_MISSING');
  assert.equal(afterTerminal.activeRides().length, 0);

  // Terminal ride records in a snapshot are refused even if they carry a release.
  const withTerminal = plain();
  withTerminal.tick = 8;
  withTerminal.rides = [fsm.getRide(rideId)];
  expectFsmError(() => createRideFsm({ dispatcher: fake.port }).restore(withTerminal), 'SNAPSHOT_TERMINAL_RIDE');
});

/* -------------------------------------------------------------------------- */
/* 8. Bounded limits: active capacity, retained terminal FIFO, ID lengths     */
/* -------------------------------------------------------------------------- */

test('active ride capacity is 64 and snapshot/restore handles a full active set', () => {
  const fake = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  for (let index = 0; index < RIDE_FSM_LIMITS.activeRides; index += 1) {
    const assignment = makeAssignment({
      requestId: `cap-${String(index).padStart(2, '0')}`,
      taxiId: `cap-taxi-${index}`,
      assignmentId: `cap-assign-${index}`,
    });
    fake.addClaim(assignment);
    const result = fsm.begin({
      assignment,
      eventId: `cap-begin-${index}`,
      tick: 0,
    });
    assert.equal(result.state, 'TO_PICKUP');
  }
  assert.equal(fsm.activeRides().length, 64);

  const overflow = makeAssignment({
    requestId: 'cap-overflow',
    taxiId: 'cap-taxi-overflow',
    assignmentId: 'cap-assign-overflow',
  });
  fake.addClaim(overflow);
  expectFsmError(
    () => fsm.begin({ assignment: overflow, eventId: 'cap-overflow', tick: 0 }),
    'ACTIVE_CAPACITY',
  );
  assert.equal(fsm.activeRides().length, 64);
  assert.equal(fsm.getRide(rideFsmId('test', 'cap-overflow')), null);
  assert.equal(fake.claim('cap-taxi-overflow').assignmentId, 'cap-assign-overflow');

  const snapshot = fsm.snapshot();
  assert.equal(snapshot.rides.length, 64);
  const restored = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const result = restored.restore(JSON.parse(canonicalJSON(snapshot)));
  assert.equal(result.rides, 64);
  assert.equal(restored.activeRides().length, 64);
  assert.equal(canonicalJSON(restored.snapshot()), canonicalJSON(snapshot));
});

test('retained terminal rides drop the oldest in FIFO order and count droppedTerminal', () => {
  const fake = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const total = RIDE_FSM_LIMITS.retainedTerminalRides + 1;
  const rideIds = [];
  const order = [
    ['ARRIVED_PICKUP', undefined],
    ['PICKUP_COMPLETE', undefined],
    ['ARRIVED_DROPOFF', undefined],
    ['DROPOFF_COMPLETE', undefined],
  ];
  for (let index = 0; index < total; index += 1) {
    const requestId = `term-${String(index).padStart(3, '0')}`;
    const assignment = makeAssignment({
      requestId,
      taxiId: `term-taxi-${index}`,
      assignmentId: `term-assign-${index}`,
    });
    fake.addClaim(assignment);
    const eventIdBase = `term-${index}`;
    fsm.begin({ assignment, eventId: `${eventIdBase}:begin`, tick: index });
    const rideId = rideFsmId('test', requestId);
    rideIds.push(rideId);
    for (const [event] of order) {
      fsm.applyEvent({
        rideId,
        event,
        eventId: `${eventIdBase}:${event}`,
        tick: index,
      });
    }
  }
  assert.equal(fsm.terminalRides().length, RIDE_FSM_LIMITS.retainedTerminalRides);
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.stats().retainedTerminalRides, 128);
  assert.equal(fsm.stats().counters.droppedTerminal, 1);
  assert.equal(fsm.stats().knownRides, 128);
  assert.equal(fsm.stats().eventMemoryEntries, 128 * 5);
  assert.equal(fsm.getRide(rideIds[0]), null);
  assert.equal(fsm.getRide(rideIds[1]).state, 'COMPLETED');
  assert.equal(fsm.getRide(rideIds.at(-1)).state, 'COMPLETED');
  assert.equal(fsm.terminalRides()[0].requestId, 'term-001');
  assert.equal(fsm.terminalRides().at(-1).requestId, 'term-128');
  assert.equal(fake.releaseCalls.length, total);
  // Replaying the evicted oldest ride eventId is no longer in event memory.
  expectFsmError(() => fsm.applyEvent({
    rideId: rideIds[0],
    event: 'DROPOFF_COMPLETE',
    eventId: `${'term-0'}:DROPOFF_COMPLETE`,
    tick: total,
  }), 'UNKNOWN_RIDE');
});

test('ID code-unit bounds are enforced for requestId, eventId and derived IDs', () => {
  const fake = createFakeDispatcher();
  const fsm = createRideFsm({ dispatcher: fake.port, namespace: 'test', tick: 0 });
  const maxRequest = 'r'.repeat(RIDE_FSM_LIMITS.requestIdCodeUnits);
  const assignment = makeAssignment({
    requestId: maxRequest,
    taxiId: 'long-taxi',
    assignmentId: 'long-assign',
  });
  fake.addClaim(assignment);
  const result = fsm.begin({
    assignment,
    eventId: 'e'.repeat(RIDE_FSM_LIMITS.eventIdCodeUnits),
    tick: 0,
  });
  assert.equal(result.rideId, rideFsmId('test', maxRequest));
  assert.ok(result.rideId.length <= RIDE_FSM_LIMITS.rideIdCodeUnits);
  assert.ok(result.transitionId.length <= RIDE_FSM_LIMITS.transitionIdCodeUnits);

  const tooLongRequest = 'r'.repeat(RIDE_FSM_LIMITS.requestIdCodeUnits + 1);
  const badAssignment = makeAssignment({
    requestId: tooLongRequest,
    taxiId: 'too-long-taxi',
    assignmentId: 'too-long-assign',
  });
  fake.addClaim(badAssignment);
  expectFsmError(
    () => fsm.begin({ assignment: badAssignment, eventId: 'begin-too-long', tick: 0 }),
    'INVALID_ASSIGNMENT',
  );
  expectFsmError(
    () => fsm.applyEvent({
      rideId: result.rideId,
      event: 'ARRIVED_PICKUP',
      eventId: 'e'.repeat(RIDE_FSM_LIMITS.eventIdCodeUnits + 1),
      tick: 1,
    }),
    'INVALID_EVENT_ID',
  );
  assert.equal(fsm.getRide(result.rideId).state, 'TO_PICKUP');
});

/* -------------------------------------------------------------------------- */
/* 9. Fleet-health lifecycle port and scenario reset integration              */
/* -------------------------------------------------------------------------- */

test('ride FSM satisfies the fleet-health lifecycle port and releases claims on health close', () => {
  const fixture = createRealFixture();
  const assignment = assignRealRide(fixture);
  const fsm = createRideFsm({ dispatcher: fixture.dispatcher, namespace: 'test', tick: 0 });
  const rideId = rideFsmId('test', assignment.requestId);
  fsm.begin({ assignment, eventId: `assign:${assignment.requestId}`, tick: 0 });
  const health = createFleetHealth({
    registry: fixture.registry,
    dispatcher: fixture.dispatcher,
    lifecycle: fsm,
    demand: fixture.demand,
  });
  assert.equal(health.report().consistent, true);
  assert.equal(fsm.activeRides().length, 1);

  const blocked = health.applyFact(assignment.taxiId, 'TRAFFIC_BLOCK', {
    factId: 'health:316:block',
    tick: 1,
  });
  assert.equal(blocked.duplicate, false);
  assert.equal(blocked.state, 'BLOCKED');
  assert.equal(blocked.claimReleased, true);
  assert.equal(blocked.reason, 'TAXI_BLOCKED');
  assert.equal(blocked.releaseReason, 'FAILED');
  assert.equal(blocked.rideClosed, true);
  assert.equal(blocked.rideId, rideId);
  assert.equal(blocked.releasedAssignmentId, assignment.assignmentId);
  assert.equal(fixture.dispatcher.claim(assignment.taxiId), null);
  assert.equal(fixture.dispatcher.status(assignment.taxiId), 'BLOCKED');
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.tick(), 1);
  const failed = fsm.getRide(rideId);
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.terminalReason, 'TAXI_BLOCKED');
  assert.equal(failed.releaseReason, 'FAILED');
  assert.equal(failed.release.reason, 'FAILED');
  assert.equal(failed.release.assignmentId, assignment.assignmentId);
  assert.equal(failed.release.taxiId, assignment.taxiId);
  assert.equal(failed.release.releasedAtTick, 1);
  assert.equal(fsm.stats().counters.failed, 1);
  assert.equal(fsm.stats().counters.claimReleases, 1);
  assert.equal(health.report().consistent, true);
  assert.deepEqual([...health.report().violations], []);
});

test('fleet-health scenario reset closes active rides with SCENARIO_RESET, then resets lifecycle idempotently', () => {
  const fixture = createRealFixture();
  const assignment = assignRealRide(fixture);
  const fsm = createRideFsm({ dispatcher: fixture.dispatcher, namespace: 'test', tick: 0 });
  const rideId = rideFsmId('test', assignment.requestId);
  fsm.begin({ assignment, eventId: `assign:${assignment.requestId}`, tick: 0 });
  fsm.applyEvent({
    rideId,
    event: 'ARRIVED_PICKUP',
    eventId: `pickup-arrived:${assignment.requestId}`,
    tick: 10,
  });
  const health = createFleetHealth({
    registry: fixture.registry,
    dispatcher: fixture.dispatcher,
    lifecycle: fsm,
    demand: fixture.demand,
  });

  const reset = health.reset({ tick: 20, stats: 'RESET', profiles: 'RESET' });
  assert.equal(reset.closedRides, 1);
  assert.deepEqual([...reset.discardedRides], []);
  assert.equal(reset.releasedAssignments, 1);
  assert.equal(fixture.dispatcher.claim(assignment.taxiId), null);
  assert.equal(facetStatus(fixture), 'AVAILABLE');
  assert.equal(fsm.tick(), 20);
  assert.equal(fsm.activeRides().length, 0);
  assert.equal(fsm.terminalRides().length, 0);
  assert.equal(fsm.stats().eventMemoryEntries, 0);
  assert.equal(fsm.stats().knownRides, 0);
  assert.equal(fsm.stats().counters.discardedActive, 0);
  assert.equal(fsm.stats().counters.resets, 1);
  assert.equal(health.report().consistent, true);

  const second = health.reset({ tick: 20, stats: 'RESET', profiles: 'RESET' });
  assert.equal(second.closedRides, 0);
  assert.equal(second.releasedAssignments, 0);
  assert.equal(second.clearedHealth, 0);
  assert.equal(fsm.tick(), 20);
  assert.equal(facetStatus(fixture), 'AVAILABLE');
});

function facetStatus(fixture) {
  return fixture.dispatcher.status(taxiId(1));
}

/* -------------------------------------------------------------------------- */
/* 10. Determinism and no wall-clock/random primitives                        */
/* -------------------------------------------------------------------------- */

test('identical event/tick sequences produce identical transitions, snapshots and read models', () => {
  const run = () => {
    const { fake, fsm, rideId, requestId } = startFakeRide(9, { tick: 0 });
    const transitions = [];
    transitions.push(fsm.begin({
      assignment: makeAssignment({
        requestId,
        taxiId: 'taxi-9',
        assignmentId: 'assign-9',
      }),
      eventId: 'begin-9',
      tick: 0,
    }));
    transitions.push(fsm.applyEvent({
      rideId,
      event: 'ARRIVED_PICKUP',
      eventId: 'arrived-9',
      tick: 12,
    }));
    transitions.push(fsm.applyEvent({
      rideId,
      event: 'PICKUP_COMPLETE',
      eventId: 'complete-9',
      tick: 24,
    }));
    const snap = fsm.snapshot();
    transitions.push(fsm.applyEvent({
      rideId,
      event: 'ARRIVED_DROPOFF',
      eventId: 'dropoff-9',
      tick: 36,
    }));
    transitions.push(fsm.applyEvent({
      rideId,
      event: 'DROPOFF_COMPLETE',
      eventId: 'done-9',
      tick: 48,
    }));
    return {
      transitions,
      snapshotBefore: JSON.parse(canonicalJSON(snap)),
      snapshotAfter: fsm.snapshot(),
      stats: fsm.stats(),
      explain: fsm.explain(rideId),
      releases: fake.releaseCalls,
      claims: fake.claims(),
    };
  };
  const first = assertDeterministic(run, 'ride-fsm lifecycle');
  assert.equal(first.transitions.length, 5);
  assert.equal(first.transitions.at(-1).state, 'COMPLETED');
  assert.equal(first.snapshotBefore.rides.length, 1);
  assert.equal(first.snapshotAfter.rides.length, 0);
  assert.equal(first.releases.length, 1);
  assert.equal(first.claims.length, 0);
});

test('ride-fsm source uses no wall clock, timers, DOM, renderer or unseeded randomness', () => {
  const source = readSource('src/sim/ride-fsm.js');
  for (const token of [
    'Date',
    'performance',
    'setTimeout',
    'setInterval',
    'requestAnimationFrame',
    'Math.random',
    'window',
    'document',
    'THREE',
  ]) {
    assert.equal(new RegExp(`\\b${token.replace('.', '\\.')}\\b`).test(source), false, token);
  }
});

function readSource(relativePath) {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}
