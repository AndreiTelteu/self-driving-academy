/**
 * Deterministic tests for PBI 315: taxi dispatcher with real planner cost to
 * pickup, availability filtering, stable tie-break, FIFO head blocking,
 * replanning of both legs, permanent trip rejection, idempotent claims and
 * releases, closed reasons, per-step budgets, bounded journals, reset/dispose,
 * player-driven policy and fleet-health port compatibility.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DISPATCHER_DEFAULTS,
  DISPATCHER_ERROR_REASONS,
  DISPATCHER_LIMITS,
  DISPATCHER_LIVE_DEFAULTS,
  DISPATCHER_SCHEMA_VERSION,
  DISPATCHER_TICK_HZ,
  DISPATCHER_UNITS,
  DISPATCHER_VERSION,
  DISPATCHER_CADENCE_TICKS,
  DISPATCH_LIVE_CAUSES,
  DISPATCH_REASONS,
  DISPATCH_RELEASE_NEXT_STATUS,
  DISPATCH_RELEASE_REASONS,
  DISPATCH_SETTABLE_STATUSES,
  DISPATCH_STATUS_LIST,
  DISPATCH_TAXI_STATUSES,
  DispatcherError,
  createDispatcher,
  dispatchAssignmentId,
} from '../src/sim/dispatcher.js';
import { createRideDemand, rideRequestId } from '../src/sim/ride-demand.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import { createFleetHealth } from '../src/sim/fleet-health.js';
import { createFleetRegistry, fleetVehicleId } from '../src/sim/fleet-registry.js';
import {
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const NS = 'dispatcher-fixture';
const BOUNDS = Object.freeze({ minX: -10, maxX: 60, minZ: -10, maxZ: 80 });
const PICKUP_A = 'zone:test:pickup-a';
const DROPOFF_B = 'zone:test:dropoff-b';
const BOTH_C = 'zone:test:both-c';
const PICKUP_D = 'zone:test:pickup-d';
const DROPOFF_E = 'zone:test:dropoff-e';

function taxiId(slot) {
  return fleetVehicleId(NS, 'TAXI', slot);
}

function civilianId(slot) {
  return fleetVehicleId(NS, 'CIVILIAN', slot);
}

function expectDispatcherError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof DispatcherError, `expected DispatcherError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(DISPATCHER_ERROR_REASONS).includes(caught.reason));
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Fixture: small directed 120 m style loop with real zones, planner, registry */
/* -------------------------------------------------------------------------- */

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
    mapId: 'dispatcher-fixture',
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

function authoredZones() {
  return [
    authoredZone(PICKUP_A, 'PICKUP', 'A0', [10, 0, 0], [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]]),
    authoredZone(DROPOFF_B, 'DROPOFF', 'A1', [30, 0, 0], [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]]),
    authoredZone(BOTH_C, 'BOTH', 'C0', [30, 0, 40], [[27, 38.5], [33, 38.5], [33, 41.5], [27, 41.5]]),
    authoredZone(PICKUP_D, 'PICKUP', 'D0', [10, 0, 40], [[7, 38.5], [13, 38.5], [13, 41.5], [7, 41.5]]),
    authoredZone(DROPOFF_E, 'DROPOFF', 'E0', [0, 0, 20], [[-1.5, 17], [1.5, 17], [1.5, 23], [-1.5, 23]]),
  ];
}

function makeZones() {
  return createServiceZones({
    map: customMap(),
    zones: authoredZones(),
    worldBounds: BOUNDS,
  });
}

function registryConfig() {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-315',
    worldEpoch: 1,
    scenarioId: 'scenario-315',
    seed: 20261217,
    namespace: NS,
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
  };
}

function windowFor(windowId, originZoneId, destinationZoneId, extra = {}) {
  return {
    windowId,
    startTick: 0,
    endTick: 120,
    demandLevel: 'NORMAL',
    requestCount: 1,
    originZoneId,
    destinationZoneId,
    ...extra,
  };
}

function makeDemand(windows, zones, options = {}) {
  const plan = {
    schemaVersion: 1,
    units: 'SI',
    scenarioId: 'scenario-315',
    domainId: 'domain-315',
    seed: 20261217,
    namespace: options.namespace ?? 'test',
    windows,
  };
  const demand = createRideDemand(plan, { serviceZones: zones, tick: 0 });
  if (options.advance !== false) demand.advance(options.advanceTick ?? 0);
  return demand;
}

function wrapPlanner(base) {
  const stats = { calls: 0, requests: [], disposed: 0, invalidated: 0 };
  const wrapped = {
    get graphVersion() {
      return base.graphVersion;
    },
    get costVersion() {
      return base.costVersion;
    },
    findRoute(request) {
      stats.calls += 1;
      stats.requests.push(request);
      return base.findRoute(request);
    },
    setBlocked(laneIds) {
      return base.setBlocked(laneIds);
    },
    setTrafficSeconds(weights) {
      return base.setTrafficSeconds(weights);
    },
    invalidate() {
      stats.invalidated += 1;
      return base.invalidate();
    },
    dispose() {
      stats.disposed += 1;
    },
    stats,
  };
  return wrapped;
}

function createFixture(options = {}) {
  const zones = options.zones ?? makeZones();
  const registry = options.registry ?? createFleetRegistry(registryConfig());
  const basePlanner = options.planner ?? zones.createPlanner();
  const rawPlanner = options.rawPlanner ? basePlanner : wrapPlanner(basePlanner);
  const positionsMap = new Map(options.positionsMap ?? []);
  const positionCalls = { count: 0 };
  const positions = options.positions ?? ((id) => {
    positionCalls.count += 1;
    return positionsMap.get(id) ?? null;
  });
  const demand = options.demand ?? makeDemand(
    options.windows ?? [windowFor('w:01', PICKUP_A, DROPOFF_B)],
    zones,
    options.demandOptions,
  );
  const dispatcherOptions = {
    registry: options.dispatcherRegistry ?? registry,
    serviceZones: zones,
    demand,
    positions,
  };
  if (!options.ownPlanner) dispatcherOptions.planner = rawPlanner;
  if (options.playerVehicleId !== undefined) dispatcherOptions.playerVehicleId = options.playerVehicleId;
  if (options.keepPlayerClaims !== undefined) dispatcherOptions.keepPlayerClaims = options.keepPlayerClaims;
  if (options.assignmentsPerStep !== undefined) dispatcherOptions.assignmentsPerStep = options.assignmentsPerStep;
  if (options.routeSearchesPerStep !== undefined) {
    dispatcherOptions.routeSearchesPerStep = options.routeSearchesPerStep;
  }
  if (options.namespace !== undefined) dispatcherOptions.namespace = options.namespace;
  if (options.tick !== undefined) dispatcherOptions.tick = options.tick;
  const dispatcher = createDispatcher(dispatcherOptions);
  return {
    zones,
    registry,
    planner: rawPlanner,
    basePlanner,
    demand,
    dispatcher,
    positionsMap,
    positionCalls,
    options,
  };
}

function createFakeQueue(initial = []) {
  const items = [...initial];
  const stats = { peeks: 0, dequeues: 0 };
  return {
    push(...requests) {
      items.push(...requests);
    },
    peek() {
      stats.peeks += 1;
      return items[0] ?? null;
    },
    dequeue() {
      stats.dequeues += 1;
      return items.shift() ?? null;
    },
    size() {
      return items.length;
    },
    stats,
  };
}

function fakeRequest(requestId, overrides = {}) {
  return {
    requestId,
    namespace: 'test',
    windowId: requestId,
    spawnTick: 0,
    demandLevel: 'NORMAL',
    priority: 'NORMAL',
    originZoneId: PICKUP_A,
    destinationZoneId: DROPOFF_B,
    ...overrides,
  };
}

function reversedListRegistry(registry) {
  return {
    get: (vehicleId) => registry.get(vehicleId),
    state: (vehicleId) => registry.state(vehicleId),
    list: () => Object.freeze([...registry.list()].reverse()),
    updateState: (vehicleId, patch) => registry.updateState(vehicleId, patch),
    removeVehicle: (vehicleId) => registry.removeVehicle(vehicleId),
    counts: () => registry.counts(),
    dispose: () => registry.dispose(),
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Constants, limits, closed vocabularies and stable assignment identity   */
/* -------------------------------------------------------------------------- */

test('constants, defaults, limits and closed reason vocabularies match TAXI.md §5.4', () => {
  assert.equal(DISPATCHER_VERSION, '315-dispatcher-v1');
  assert.equal(DISPATCHER_SCHEMA_VERSION, 1);
  assert.equal(DISPATCHER_UNITS, 'SI');
  assert.equal(DISPATCHER_TICK_HZ, 120);
  assert.equal(DISPATCHER_CADENCE_TICKS, 12);
  assert.deepEqual(Object.values(DISPATCH_TAXI_STATUSES), [
    'AVAILABLE', 'ASSIGNED', 'BLOCKED', 'DAMAGED', 'OFFLINE',
  ]);
  assert.deepEqual([...DISPATCH_STATUS_LIST], [
    'AVAILABLE', 'ASSIGNED', 'BLOCKED', 'DAMAGED', 'OFFLINE',
  ]);
  assert.deepEqual([...DISPATCH_SETTABLE_STATUSES], [
    'AVAILABLE', 'BLOCKED', 'DAMAGED', 'OFFLINE',
  ]);
  assert.deepEqual(Object.values(DISPATCH_REASONS), [
    'NO_TAXI', 'NO_POSITION', 'PICKUP_UNREACHABLE', 'TRIP_UNREACHABLE', 'ROUTE_BUDGET_EXHAUSTED',
  ]);
  assert.deepEqual(Object.values(DISPATCH_RELEASE_REASONS), [
    'COMPLETED', 'CANCELLED', 'FAILED', 'TAXI_BLOCKED', 'TAXI_DAMAGED', 'TAXI_REMOVED',
  ]);
  assert.deepEqual({ ...DISPATCH_RELEASE_NEXT_STATUS }, {
    COMPLETED: 'AVAILABLE',
    CANCELLED: 'AVAILABLE',
    FAILED: 'AVAILABLE',
    TAXI_BLOCKED: 'BLOCKED',
    TAXI_DAMAGED: 'DAMAGED',
    TAXI_REMOVED: 'OFFLINE',
  });
  assert.deepEqual({ ...DISPATCH_LIVE_CAUSES }, { PLAYER_TAKEOVER: 'PLAYER_TAKEOVER' });
  assert.equal(DISPATCHER_LIMITS.tickRateHz, 120);
  assert.equal(DISPATCHER_LIMITS.dispatchCadenceTicks, 12);
  assert.equal(DISPATCHER_LIMITS.assignmentsPerStepDefault, 4);
  assert.equal(DISPATCHER_LIMITS.assignmentsPerStepLive, 2);
  assert.equal(DISPATCHER_LIMITS.assignmentsPerStepMax, 16);
  assert.equal(DISPATCHER_LIMITS.taxiCandidatesPerRequest, 30);
  assert.equal(DISPATCHER_LIMITS.routeSearchesPerStepDefault, 128);
  assert.equal(DISPATCHER_LIMITS.routeSearchesPerStepMax, 256);
  assert.equal(DISPATCHER_LIMITS.releaseJournalEntries, 128);
  assert.equal(DISPATCHER_LIMITS.rejectionJournalEntries, 128);
  assert.equal(DISPATCHER_LIMITS.planCapacity, 1024);
  assert.equal(DISPATCHER_DEFAULTS.assignmentsPerStep, 4);
  assert.equal(DISPATCHER_DEFAULTS.routeSearchesPerStep, 128);
  assert.equal(DISPATCHER_DEFAULTS.keepPlayerClaims, true);
  assert.equal(DISPATCHER_DEFAULTS.playerVehicleId, null);
  assert.deepEqual({ ...DISPATCHER_LIVE_DEFAULTS }, {
    dispatchCadenceTicks: 12,
    assignmentsPerStep: 2,
    routeSearchesPerStep: 128,
  });

  const id = dispatchAssignmentId('test', rideRequestId('test', 'w:01', 0), 'taxi-1');
  assert.equal(typeof id, 'string');
  assert.ok(id.length <= 256);
  assert.equal(id, dispatchAssignmentId('test', rideRequestId('test', 'w:01', 0), 'taxi-1'));
  assert.notEqual(id, dispatchAssignmentId('test', rideRequestId('test', 'w:01', 0), 'taxi-2'));
  const longNs = 'n'.repeat(200);
  const longRequest = 'r'.repeat(200);
  const longTaxi = 't'.repeat(200);
  const hashed = dispatchAssignmentId(longNs, longRequest, longTaxi);
  assert.ok(hashed.length <= 256);
  assert.equal(hashed, dispatchAssignmentId(longNs, longRequest, longTaxi));
  assert.notEqual(hashed, dispatchAssignmentId(longNs, longRequest, 'u'.repeat(200)));
  assert.throws(() => dispatchAssignmentId('', 'r', 't'), /must not be empty/);
  assert.throws(() => dispatchAssignmentId('ns', '', 't'), /must not be empty/);
  assert.throws(() => dispatchAssignmentId('ns', 'r', 't'.repeat(257)), /exceeds 256/);
});

/* -------------------------------------------------------------------------- */
/* 2. Real planner cost, both legs replanned and reported                     */
/* -------------------------------------------------------------------------- */

test('step assigns the available taxi with minimum real pickup cost and reports both routes and costs', () => {
  const fx = createFixture();
  fx.positionsMap.set(taxiId(1), { laneId: 'A1' });
  fx.positionsMap.set(taxiId(2), { laneId: 'D0' });
  fx.positionsMap.set(taxiId(3), { laneId: 'C0' });
  fx.positionsMap.set(taxiId(4), { laneId: 'E0' });
  const requestId = rideRequestId('test', 'w:01', 0);

  // Available taxis: all registry taxis (civilians never candidates), stable sorted.
  const allAvailable = fx.dispatcher.availableTaxis();
  assert.equal(allAvailable.length, 20);
  assert.equal(new Set(allAvailable).size, 20);
  assert.deepEqual([...allAvailable], [...allAvailable].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(allAvailable.includes(civilianId(1)), false);
  assert.equal(allAvailable.includes(taxiId(20)), true);

  const result = fx.dispatcher.step(0);
  assert.equal(result.tick, 0);
  assert.equal(result.reason, null);
  assert.equal(result.assignments.length, 1);
  assert.equal(result.rejections.length, 0);
  assert.equal(result.releases.length, 0);
  assert.equal(result.routeSearches, 5); // 4 candidates + 1 trip leg
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].outcome, 'ASSIGNED');
  assert.equal(result.attempts[0].reason, null);
  assert.equal(fx.planner.stats.calls, 5);

  const assignment = result.assignments[0];
  assert.equal(assignment.taxiId, taxiId(4));
  assert.equal(assignment.requestId, requestId);
  assert.equal(assignment.assignmentId, dispatchAssignmentId('test', requestId, taxiId(4)));
  assert.equal(assignment.status, 'ASSIGNED');
  assert.equal(assignment.assignedTick, 0);
  assert.equal(assignment.namespace, 'test');
  assert.equal(assignment.originZoneId, PICKUP_A);
  assert.equal(assignment.destinationZoneId, DROPOFF_B);
  assert.equal(assignment.pickupZoneId, PICKUP_A);
  assert.equal(assignment.dropoffZoneId, DROPOFF_B);
  assert.equal(assignment.request.requestId, requestId);
  assert.equal(assignment.request.originZoneId, PICKUP_A);
  assert.equal(assignment.request.destinationZoneId, DROPOFF_B);
  assert.equal(assignment.taxiLaneId, 'E0');
  assert.equal(assignment.pickupCostSeconds, 6); // E0(40m/10=4s) + A0(20m/10=2s)
  assert.equal(assignment.tripCostSeconds, 4);
  assert.equal(assignment.totalCostSeconds, 10);
  assert.equal(assignment.costVersion, 'route-cost-v1');
  assert.equal(assignment.graphVersion, fx.zones.graphVersion);

  // Pickup leg: taxi lane E0 -> pickup zone on A0.
  assert.equal(assignment.pickupRoute.status, 'READY');
  assert.equal(assignment.pickupRoute.originLaneId, 'E0');
  assert.equal(assignment.pickupRoute.destinationId, PICKUP_A);
  assert.equal(assignment.pickupRoute.destinationLaneId, 'A0');
  assert.deepEqual([...assignment.pickupRoute.path], ['E0', 'A0']);
  assert.equal(assignment.pickupRoute.laneCount, 2);
  assert.equal(assignment.pickupRoute.costSeconds, 6);
  assert.equal(assignment.pickupRoute.graphVersion, fx.zones.graphVersion);
  assert.equal(assignment.pickupRoute.costVersion, 'route-cost-v1');

  // Trip leg: pickup anchor lane A0 -> dropoff zone on A1.
  assert.equal(assignment.tripRoute.status, 'READY');
  assert.equal(assignment.tripRoute.originLaneId, 'A0');
  assert.equal(assignment.tripRoute.destinationId, DROPOFF_B);
  assert.equal(assignment.tripRoute.destinationLaneId, 'A1');
  assert.deepEqual([...assignment.tripRoute.path], ['A0', 'A1']);
  assert.equal(assignment.tripRoute.laneCount, 2);
  assert.equal(assignment.tripRoute.costSeconds, 4);

  // Claim bookkeeping and availability.
  assert.equal(fx.dispatcher.claim(taxiId(4)), assignment);
  assert.equal(fx.dispatcher.claim(taxiId(1)), null);
  assert.equal(fx.dispatcher.claimForRequest(requestId), assignment);
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.claims()[0].assignmentId, assignment.assignmentId);
  assert.equal(fx.dispatcher.status(taxiId(4)), 'ASSIGNED');
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');
  assert.equal(fx.dispatcher.availableTaxis().includes(taxiId(4)), false);
  assert.equal(fx.dispatcher.tick(), 0);
  assert.equal(fx.demand.peek(), null);
  assert.equal(fx.demand.pending().length, 0);
  assert.equal(fx.demand.stats().dequeued, 1);

  const stats = fx.dispatcher.stats();
  assert.equal(stats.steps, 1);
  assert.equal(stats.assignments, 1);
  assert.equal(stats.releases, 0);
  assert.equal(stats.routeSearches, 5);
  assert.equal(stats.activeClaims, 1);
  assert.equal(stats.dispatchedRequests, 1);
  assert.equal(stats.maxAssignmentsInStep, 1);
  assert.equal(stats.maxRouteSearchesInStep, 5);
  assert.deepEqual({ ...stats.lastStep }, {
    tick: 0,
    reason: null,
    assignments: 1,
    rejections: 0,
    releases: 0,
    routeSearches: 5,
  });

  // A second step with an empty queue does no work.
  const empty = fx.dispatcher.step(12);
  assert.equal(empty.reason, null);
  assert.equal(empty.assignments.length, 0);
  assert.equal(empty.routeSearches, 0);
  assert.equal(fx.planner.stats.calls, 5);
});

test('position references accept lane IDs, anchor IDs and zone IDs but reject non-TAXI or unknown lanes', () => {
  const zones = makeZones();
  const anchorA = zones.anchor(PICKUP_A);
  const fx = createFixture({
    zones,
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, DROPOFF_B),
    ],
    positionsMap: new Map([
      [taxiId(1), { anchorId: anchorA.anchorId }],
      [taxiId(2), { zoneId: PICKUP_A }],
    ]),
  });
  const invalid = createFixture({
    zones,
    positions: (id) => {
      if (id === taxiId(1)) return { laneId: 'CIV0' };
      if (id === taxiId(2)) return 'UNKNOWN_LANE';
      if (id === taxiId(3)) return { anchorId: 'missing-anchor' };
      if (id === taxiId(4)) return { zoneId: 'missing-zone' };
      return 42;
    },
  });
  const result = fx.dispatcher.step(0);
  assert.equal(result.assignments.length, 2);
  assert.equal(result.assignments[0].taxiId, taxiId(1));
  assert.equal(result.assignments[0].taxiLaneId, 'A0');
  assert.equal(result.assignments[0].pickupCostSeconds, 0);
  assert.equal(result.assignments[0].tripCostSeconds, 4);
  assert.equal(result.assignments[0].totalCostSeconds, 4);
  assert.equal(result.assignments[1].taxiId, taxiId(2));
  assert.equal(result.assignments[1].taxiLaneId, 'A0');
  assert.equal(result.assignments[1].pickupCostSeconds, 0);
  assert.equal(result.assignments[1].tripCostSeconds, 4);
  assert.equal(result.assignments[1].totalCostSeconds, 4);

  const noPosition = invalid.dispatcher.step(0);
  assert.equal(noPosition.reason, 'NO_POSITION');
  assert.equal(noPosition.assignments.length, 0);
  assert.equal(noPosition.routeSearches, 0);
  assert.equal(noPosition.attempts[0].reason, 'NO_POSITION');
  assert.equal(invalid.planner.stats.calls, 0);
  assert.equal(invalid.dispatcher.stats().routeSearches, 0);
  assert.notEqual(invalid.demand.peek(), null);
});

/* -------------------------------------------------------------------------- */
/* 3. Determinism, order independence and stable ID tie-break                 */
/* -------------------------------------------------------------------------- */

test('same request and fleet state produce the same allocation; equal cost breaks to lower vehicleId regardless of order', () => {
  const run = (reverseRegistry) => {
    const fx = createFixture({
      positionsMap: new Map([
        [taxiId(1), { laneId: 'D0' }],
        [taxiId(2), { laneId: 'D0' }],
        [taxiId(3), { laneId: 'C0' }],
      ]),
    });
    const dispatcherRegistry = reverseRegistry ? reversedListRegistry(fx.registry) : fx.registry;
    const registryList = reverseRegistry ? reversedListRegistry(fx.registry) : fx.registry;
    const dispatcher = createDispatcher({
      registry: dispatcherRegistry,
      serviceZones: fx.zones,
      planner: fx.planner,
      demand: fx.demand,
      positions: (id) => fx.positionsMap.get(id) ?? null,
    });
    const result = dispatcher.step(0);
    return {
      registryList,
      result,
      snapshot: dispatcher.snapshot(),
    };
  };
  const first = run(false);
  const reversed = run(true);
  assert.equal(reversed.registryList.list()[0].driverKind, 'CIVILIAN');
  assert.notEqual(
    reversed.registryList.list()[0].vehicleId,
    first.registryList.list()[0].vehicleId,
  );
  assert.equal(first.result.assignments[0].taxiId, taxiId(1));
  assert.equal(reversed.result.assignments[0].taxiId, taxiId(1));
  // taxiId(1) and taxiId(2) share lane D0 (pickup cost 8); slot 0001 < 0002.
  assert.equal(first.result.assignments[0].pickupCostSeconds, 8);
  assert.equal(reversed.result.assignments[0].pickupCostSeconds, 8);
  assert.equal(
    canonicalJSON(first.result),
    canonicalJSON(reversed.result),
  );
  assert.equal(canonicalJSON(first.snapshot), canonicalJSON(reversed.snapshot));

  // Replay the same scenario twice and compare canonical output.
  assertDeterministic(() => {
    const fx = createFixture({
      positionsMap: new Map([
        [taxiId(1), { laneId: 'D0' }],
        [taxiId(2), { laneId: 'D0' }],
      ]),
    });
    return fx.dispatcher.step(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Availability filtering and civilian refusal                             */
/* -------------------------------------------------------------------------- */

test('blocked, damaged, offline and player-driven taxis are never available or assigned', () => {
  const fx = createFixture({
    positionsMap: new Map([
      [taxiId(1), { laneId: 'E0' }], // cheapest (4s)
      [taxiId(2), { laneId: 'D0' }], // 6s
      [taxiId(3), { laneId: 'C0' }], // 8s
      [taxiId(4), { laneId: 'A1' }], // 12s
    ]),
  });
  fx.dispatcher.setTaxiStatus(taxiId(1), 'BLOCKED');
  fx.dispatcher.setTaxiStatus(taxiId(2), 'DAMAGED');
  fx.dispatcher.setTaxiStatus(taxiId(3), 'OFFLINE');
  assert.equal(fx.dispatcher.status(taxiId(1)), 'BLOCKED');
  assert.equal(fx.dispatcher.status(taxiId(2)), 'DAMAGED');
  assert.equal(fx.dispatcher.status(taxiId(3)), 'OFFLINE');
  const available = fx.dispatcher.availableTaxis();
  assert.equal(available.includes(taxiId(1)), false);
  assert.equal(available.includes(taxiId(2)), false);
  assert.equal(available.includes(taxiId(3)), false);
  assert.equal(available.includes(taxiId(4)), true);
  const result = fx.dispatcher.step(0);
  assert.equal(result.assignments.length, 1);
  assert.equal(result.assignments[0].taxiId, taxiId(4));
  assert.equal(result.assignments[0].pickupCostSeconds, 16); // A1->B0->C0->D0->E0->A0
  assert.equal(result.assignments[0].tripCostSeconds, 4);
  assert.equal(result.assignments[0].totalCostSeconds, 20);

  // All unavailable -> NO_TAXI with zero route searches and the head stays queued.
  const none = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'E0' }]]),
  });
  for (let slot = 1; slot <= 20; slot += 1) {
    none.dispatcher.setTaxiStatus(taxiId(slot), 'BLOCKED');
  }
  const refused = none.dispatcher.step(0);
  assert.equal(refused.reason, 'NO_TAXI');
  assert.equal(refused.assignments.length, 0);
  assert.equal(refused.routeSearches, 0);
  assert.equal(refused.attempts[0].reason, 'NO_TAXI');
  assert.equal(none.planner.stats.calls, 0);
  assert.equal(none.demand.peek().requestId, rideRequestId('test', 'w:01', 0));
  assert.equal(none.dispatcher.stats().outcomes.NO_TAXI, 1);

  // Status restoration makes the cheapest taxi available again.
  none.dispatcher.setTaxiStatus(taxiId(1), 'AVAILABLE');
  assert.ok(none.dispatcher.availableTaxis().includes(taxiId(1)));
});

test('playerVehicleId and non-AUTO controlMode exclude taxis from new assignments and player policy respects keepPlayerClaims', () => {
  // playerVehicleId exclusion without any claim.
  const byPlayer = createFixture({
    positionsMap: new Map([
      [taxiId(1), { laneId: 'E0' }],
      [taxiId(2), { laneId: 'D0' }],
    ]),
    playerVehicleId: taxiId(1),
  });
  assert.equal(byPlayer.dispatcher.availableTaxis().includes(taxiId(1)), false);
  const assignedOther = byPlayer.dispatcher.step(0);
  assert.equal(assignedOther.assignments[0].taxiId, taxiId(2));
  assert.equal(assignedOther.assignments[0].pickupCostSeconds, 8);

  // controlMode MANUAL / LEARNING exclusion without playerVehicleId.
  const byMode = createFixture({
    positionsMap: new Map([
      [taxiId(1), { laneId: 'E0' }],
      [taxiId(2), { laneId: 'D0' }],
      [taxiId(3), { laneId: 'C0' }],
    ]),
  });
  byMode.registry.updateState(taxiId(1), { tick: 1, controlMode: 'MANUAL' });
  byMode.registry.updateState(taxiId(2), { tick: 1, controlMode: 'LEARNING' });
  assert.equal(byMode.dispatcher.availableTaxis().some((id) => id === taxiId(1) || id === taxiId(2)), false);
  const modeResult = byMode.dispatcher.step(1);
  assert.equal(modeResult.assignments[0].taxiId, taxiId(3));
  assert.equal(modeResult.assignments[0].pickupCostSeconds, 10);

  // keepPlayerClaims: true (default) keeps an existing claim and excludes the taxi.
  const kept = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'E0' }]]),
    assignmentsPerStep: 1,
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, DROPOFF_B),
    ],
  });
  const firstClaim = kept.dispatcher.step(0).assignments[0];
  for (let slot = 2; slot <= 20; slot += 1) {
    kept.dispatcher.setTaxiStatus(taxiId(slot), 'BLOCKED');
  }
  kept.dispatcher.setPlayerVehicleId(taxiId(1));
  assert.equal(kept.dispatcher.claim(taxiId(1)).assignmentId, firstClaim.assignmentId);
  assert.equal(kept.dispatcher.status(taxiId(1)), 'ASSIGNED');
  assert.equal(kept.dispatcher.availableTaxis().length, 0);
  const keptStep = kept.dispatcher.step(1);
  assert.equal(keptStep.reason, 'NO_TAXI');
  assert.equal(keptStep.assignments.length, 0);
  assert.equal(keptStep.releases.length, 0);
  assert.equal(keptStep.routeSearches, 0);
  assert.equal(kept.dispatcher.claim(taxiId(1)).assignmentId, firstClaim.assignmentId);

  // keepPlayerClaims: false releases with CANCELLED + PLAYER_TAKEOVER at the same tick.
  const releasing = createFixture({
    keepPlayerClaims: false,
    assignmentsPerStep: 1,
    positionsMap: new Map([
      [taxiId(1), { laneId: 'E0' }],
      [taxiId(2), { laneId: 'D0' }],
    ]),
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, DROPOFF_B),
    ],
  });
  const releasedClaim = releasing.dispatcher.step(0).assignments[0];
  assert.equal(releasedClaim.taxiId, taxiId(1));
  releasing.dispatcher.setPlayerVehicleId(taxiId(1));
  const takeOver = releasing.dispatcher.step(1);
  assert.equal(takeOver.releases.length, 1);
  assert.equal(takeOver.releases[0].taxiId, taxiId(1));
  assert.equal(takeOver.releases[0].assignmentId, releasedClaim.assignmentId);
  assert.equal(takeOver.releases[0].reason, 'CANCELLED');
  assert.equal(takeOver.releases[0].cause, 'PLAYER_TAKEOVER');
  assert.equal(takeOver.releases[0].nextStatus, 'AVAILABLE');
  assert.equal(takeOver.releases[0].tick, 1);
  assert.equal(releasing.dispatcher.claim(taxiId(1)), null);
  assert.equal(releasing.dispatcher.status(taxiId(1)), 'AVAILABLE');
  assert.equal(releasing.dispatcher.availableTaxis().includes(taxiId(1)), false);
  assert.equal(takeOver.assignments.length, 1);
  assert.equal(takeOver.assignments[0].taxiId, taxiId(2));
  assert.equal(releasing.dispatcher.releases().length, 1);
  assert.equal(releasing.dispatcher.stats().playerReleases, 1);

  // keepPlayerClaims: false with no alternative taxi: release happens, NO_TAXI, no reassign to player.
  const noAlternative = createFixture({
    keepPlayerClaims: false,
    positionsMap: new Map([[taxiId(1), { laneId: 'E0' }]]),
    assignmentsPerStep: 1,
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, DROPOFF_B),
    ],
  });
  noAlternative.dispatcher.step(0);
  for (let slot = 2; slot <= 20; slot += 1) {
    noAlternative.dispatcher.setTaxiStatus(taxiId(slot), 'BLOCKED');
  }
  noAlternative.registry.updateState(taxiId(1), { tick: 1, controlMode: 'MANUAL' });
  const blockedByPlayer = noAlternative.dispatcher.step(1);
  assert.equal(blockedByPlayer.releases.length, 1);
  assert.equal(blockedByPlayer.releases[0].reason, 'CANCELLED');
  assert.equal(blockedByPlayer.reason, 'NO_TAXI');
  assert.equal(blockedByPlayer.assignments.length, 0);
  assert.equal(blockedByPlayer.routeSearches, 0);
  assert.equal(noAlternative.dispatcher.claim(taxiId(1)), null);
  assert.equal(noAlternative.dispatcher.availableTaxis().length, 0);
});

test('civilian IDs are refused by status/release/status-change APIs and never candidates', () => {
  const fx = createFixture({
    positionsMap: new Map([
      [civilianId(1), { laneId: 'E0' }],
      [taxiId(1), { laneId: 'D0' }],
    ]),
  });
  const civ = civilianId(1);
  expectDispatcherError(() => fx.dispatcher.status(civ), DISPATCHER_ERROR_REASONS.NOT_TAXI);
  expectDispatcherError(
    () => fx.dispatcher.release(civ, 'COMPLETED', 0),
    DISPATCHER_ERROR_REASONS.NOT_TAXI,
  );
  expectDispatcherError(
    () => fx.dispatcher.setTaxiStatus(civ, 'BLOCKED'),
    DISPATCHER_ERROR_REASONS.NOT_TAXI,
  );
  expectDispatcherError(
    () => fx.dispatcher.status('unknown-taxi'),
    DISPATCHER_ERROR_REASONS.UNKNOWN_TAXI,
  );
  expectDispatcherError(
    () => fx.dispatcher.setTaxiStatus(taxiId(1), 'ASSIGNED'),
    DISPATCHER_ERROR_REASONS.INVALID_STATUS,
  );
  expectDispatcherError(
    () => fx.dispatcher.setTaxiStatus(taxiId(1), 'BOGUS'),
    DISPATCHER_ERROR_REASONS.INVALID_STATUS,
  );
  const result = fx.dispatcher.step(0);
  assert.equal(result.assignments[0].taxiId, taxiId(1));
  assert.equal(result.assignments[0].pickupCostSeconds, 8);
  assert.equal(fx.dispatcher.claims().some((claim) => claim.taxiId === civ), false);
});

/* -------------------------------------------------------------------------- */
/* 5. Unique claims, duplicate-request refusal and release table              */
/* -------------------------------------------------------------------------- */

test('one taxi holds one claim and one request can never receive two taxis', () => {
  const fx = createFixture({
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, BOTH_C),
    ],
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  const first = fx.dispatcher.step(0);
  assert.equal(first.assignments.length, 1);
  assert.equal(first.assignments[0].taxiId, taxiId(1));
  assert.equal(first.assignments[0].requestId, rideRequestId('test', 'w:01', 0));
  const searchCountAfterFirst = fx.planner.stats.calls;
  for (let slot = 2; slot <= 20; slot += 1) {
    fx.dispatcher.setTaxiStatus(taxiId(slot), 'BLOCKED');
  }

  // Next request waits: the only unclaimed taxi does not exist, zero searches, still one claim.
  const second = fx.dispatcher.step(12);
  assert.equal(second.reason, 'NO_TAXI');
  assert.equal(second.assignments.length, 0);
  assert.equal(second.routeSearches, 0);
  assert.equal(fx.planner.stats.calls, searchCountAfterFirst);
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.claims()[0].taxiId, taxiId(1));
  assert.equal(fx.dispatcher.claims()[0].requestId, rideRequestId('test', 'w:01', 0));
  assert.equal(new Set(fx.dispatcher.claims().map((claim) => claim.requestId)).size, 1);
  assert.equal(new Set(fx.dispatcher.claims().map((claim) => claim.taxiId)).size, 1);
  assert.equal(fx.dispatcher.claimForRequest(rideRequestId('test', 'w:01', 0)).taxiId, taxiId(1));
  assert.equal(fx.dispatcher.claimForRequest(rideRequestId('test', 'w:02', 0)), null);

  // Release frees the taxi and the queued head can then be assigned.
  const released = fx.dispatcher.release(taxiId(1), 'COMPLETED', 12);
  assert.equal(released.assignmentId, first.assignments[0].assignmentId);
  const third = fx.dispatcher.step(24);
  assert.equal(third.assignments.length, 1);
  assert.equal(third.assignments[0].requestId, rideRequestId('test', 'w:02', 0));
  assert.equal(third.assignments[0].pickupZoneId, PICKUP_A);
  assert.equal(third.assignments[0].dropoffZoneId, BOTH_C);
  assert.equal(third.assignments[0].taxiId, taxiId(1));
  assert.equal(fx.dispatcher.claims().length, 1);
});

test('duplicate queue head for an already-dispatched request is refused without a second claim', () => {
  const zones = makeZones();
  const shared = fakeRequest('request:duplicate');
  const queue = {
    peek: () => shared,
    dequeue: () => shared,
  };
  const fx = createFixture({
    zones,
    demand: queue,
    assignmentsPerStep: 1,
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
  });
  const first = fx.dispatcher.step(0);
  assert.equal(first.assignments.length, 1);
  assert.equal(fx.dispatcher.claims().length, 1);
  expectDispatcherError(
    () => fx.dispatcher.step(1),
    DISPATCHER_ERROR_REASONS.REQUEST_DUPLICATE,
  );
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.claims()[0].assignmentId, first.assignments[0].assignmentId);
  assert.equal(fx.dispatcher.stats().assignments, 1);
});

test('release reasons map to the documented next status, are idempotent and journaled', () => {
  for (const reason of Object.values(DISPATCH_RELEASE_REASONS)) {
    const fx = createFixture({
      positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
    });
    const assigned = fx.dispatcher.step(0).assignments[0];
    const expectedNext = DISPATCH_RELEASE_NEXT_STATUS[reason];
    const released = fx.dispatcher.release(taxiId(1), reason, 0);
    assert.equal(released.assignmentId, assigned.assignmentId);
    assert.equal(released.requestId, assigned.requestId);
    assert.equal(released.taxiId, taxiId(1));
    assert.equal(released.released, true);
    assert.equal(released.reason, reason);
    assert.equal(released.releasedAtTick, 0);
    assert.equal(released.nextStatus, expectedNext);
    assert.equal(released.status, expectedNext);
    assert.equal(released.cause, null);
    assert.equal(fx.dispatcher.claim(taxiId(1)), null);
    assert.equal(fx.dispatcher.claimForRequest(assigned.requestId), null);
    assert.equal(fx.dispatcher.status(taxiId(1)), expectedNext);
    if (expectedNext === 'AVAILABLE') {
      assert.ok(fx.dispatcher.availableTaxis().includes(taxiId(1)));
    } else {
      assert.equal(fx.dispatcher.availableTaxis().includes(taxiId(1)), false);
    }
    assert.equal(fx.dispatcher.releases().length, 1);
    assert.equal(fx.dispatcher.releases()[0].assignmentId, assigned.assignmentId);
    assert.equal(fx.dispatcher.releases()[0].reason, reason);
    assert.equal(fx.dispatcher.releases()[0].nextStatus, expectedNext);
    assert.equal(fx.dispatcher.stats().releases, 1);

    // Idempotent second release returns null and writes no journal entry.
    assert.equal(fx.dispatcher.release(taxiId(1), reason, 0), null);
    assert.equal(fx.dispatcher.release(taxiId(1), 'COMPLETED', 0), null);
    assert.equal(fx.dispatcher.releases().length, 1);
    assert.equal(fx.dispatcher.stats().releases, 1);
  }

  const fx = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  expectDispatcherError(
    () => fx.dispatcher.release(taxiId(1), 'NOT_A_REASON', 0),
    DISPATCHER_ERROR_REASONS.INVALID_RELEASE_REASON,
  );
  assert.equal(fx.dispatcher.release(taxiId(1), 'COMPLETED', 0), null);

  fx.dispatcher.step(10);
  expectDispatcherError(
    () => fx.dispatcher.setTaxiStatus(taxiId(1), 'AVAILABLE'),
    DISPATCHER_ERROR_REASONS.STATUS_LOCKED_CLAIMED,
  );
  assert.equal(fx.dispatcher.status(taxiId(1)), 'ASSIGNED');
  expectDispatcherError(
    () => fx.dispatcher.release(taxiId(1), 'COMPLETED', 9),
    DISPATCHER_ERROR_REASONS.STALE_TICK,
  );
  assert.equal(fx.dispatcher.claim(taxiId(1)).taxiId, taxiId(1));
  assert.equal(fx.dispatcher.stats().releases, 0);
  const ok = fx.dispatcher.release(taxiId(1), 'FAILED', 10);
  assert.equal(ok.releasedAtTick, 10);
});

test('a claim whose taxi was removed from the registry is released explicitly and never silently', () => {
  const fx = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  const assigned = fx.dispatcher.step(0).assignments[0];
  assert.equal(fx.registry.removeVehicle(taxiId(1)), true);
  assert.equal(fx.dispatcher.claim(taxiId(1)).assignmentId, assigned.assignmentId);
  expectDispatcherError(
    () => fx.dispatcher.status(taxiId(1)),
    DISPATCHER_ERROR_REASONS.UNKNOWN_TAXI,
  );
  const next = fx.dispatcher.step(1);
  assert.equal(next.assignments.length, 0);
  assert.equal(next.rejections.length, 0);
  assert.equal(fx.dispatcher.claim(taxiId(1)).assignmentId, assigned.assignmentId);
  const released = fx.dispatcher.release(taxiId(1), 'TAXI_REMOVED', 1);
  assert.equal(released.assignmentId, assigned.assignmentId);
  assert.equal(released.nextStatus, 'OFFLINE');
  assert.equal(released.reason, 'TAXI_REMOVED');
  assert.equal(fx.dispatcher.claim(taxiId(1)), null);
  assert.equal(fx.dispatcher.release(taxiId(1), 'FAILED', 1), null);
});

/* -------------------------------------------------------------------------- */
/* 6. FIFO head blocking, PICKUP_UNREACHABLE and real replanning              */
/* -------------------------------------------------------------------------- */

test('FIFO head blocks later requests on PICKUP_UNREACHABLE and replanning preserves request and zones with fresh real cost', () => {
  const fx = createFixture({
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_D, DROPOFF_E),
    ],
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
    assignmentsPerStep: 1,
    routeSearchesPerStep: 128,
  });
  const request1 = rideRequestId('test', 'w:01', 0);
  const request2 = rideRequestId('test', 'w:02', 0);
  const staleValidation = fx.demand.validation(request1);
  assert.equal(staleValidation.status, 'READY');
  assert.equal(staleValidation.costSeconds, 4);

  // Block cold lane E0: trip A0->A1 stays READY but every taxi->pickup route is BLOCKED.
  fx.planner.setBlocked(['E0']);
  const headBlocked = fx.dispatcher.step(0);
  assert.equal(headBlocked.reason, 'PICKUP_UNREACHABLE');
  assert.equal(headBlocked.assignments.length, 0);
  assert.equal(headBlocked.rejections.length, 0);
  assert.equal(headBlocked.routeSearches, 3); // trip + 2 pickup attempts
  assert.equal(headBlocked.attempts.length, 1);
  assert.equal(headBlocked.attempts[0].reason, 'PICKUP_UNREACHABLE');
  assert.equal(headBlocked.attempts[0].candidateCount, 2);
  assert.equal(fx.demand.peek().requestId, request1);
  assert.equal(fx.dispatcher.claims().length, 0);
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');

  // Unblock and add real traffic cost: assignment replans and uses fresh cost, not the validation snapshot.
  fx.planner.setBlocked([]);
  fx.planner.setTrafficSeconds({ D0: 5, A1: 3 });
  const replanned = fx.dispatcher.step(1);
  assert.equal(replanned.reason, null);
  assert.equal(replanned.assignments.length, 1);
  const assignment = replanned.assignments[0];
  assert.equal(assignment.requestId, request1);
  assert.equal(assignment.assignmentId, dispatchAssignmentId('test', request1, taxiId(1)));
  assert.equal(assignment.originZoneId, PICKUP_A);
  assert.equal(assignment.destinationZoneId, DROPOFF_B);
  assert.equal(assignment.pickupZoneId, PICKUP_A);
  assert.equal(assignment.dropoffZoneId, DROPOFF_B);
  assert.equal(assignment.taxiId, taxiId(1));
  assert.equal(assignment.pickupCostSeconds, 13); // D0(20m/10+5)+E0(40m/10)+A0(2)
  assert.equal(assignment.tripCostSeconds, 7); // A0(2)+A1(2+3)
  assert.equal(assignment.totalCostSeconds, 20);
  assert.notEqual(assignment.tripCostSeconds, staleValidation.costSeconds);
  assert.equal(assignment.pickupRoute.costSeconds, 13);
  assert.equal(assignment.tripRoute.costSeconds, 7);
  assert.equal(assignment.pickupRoute.trafficSignature, assignment.tripRoute.trafficSignature);

  // Head removed by assignment; next head now assigns with its own pickup/dropoff zones preserved.
  assert.equal(fx.demand.peek().requestId, request2);
  const nextStep = fx.dispatcher.step(2);
  assert.equal(nextStep.assignments.length, 1);
  assert.equal(nextStep.assignments[0].requestId, request2);
  assert.equal(nextStep.assignments[0].taxiId, taxiId(2));
  assert.equal(nextStep.assignments[0].originZoneId, PICKUP_D);
  assert.equal(nextStep.assignments[0].destinationZoneId, DROPOFF_E);
  assert.equal(nextStep.assignments[0].tripRoute.originLaneId, 'D0');
  assert.equal(nextStep.assignments[0].tripRoute.destinationLaneId, 'E0');
  assert.equal(fx.dispatcher.claims().length, 2);
});

/* -------------------------------------------------------------------------- */
/* 7. TRIP_UNREACHABLE permanent rejection and rejection journal              */
/* -------------------------------------------------------------------------- */

test('non-READY trip leg permanently rejects the request, records raw routeStatus and lets the next head proceed', () => {
  const fx = createFixture({
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_D, DROPOFF_E),
    ],
    positionsMap: new Map([[taxiId(1), { laneId: 'C0' }]]),
  });
  const request1 = rideRequestId('test', 'w:01', 0);
  const request2 = rideRequestId('test', 'w:02', 0);
  fx.planner.setBlocked(['A0']); // pickup-a anchor lane blocked -> trip origin BLOCKED
  const result = fx.dispatcher.step(0);
  assert.equal(result.assignments.length, 1);
  assert.equal(result.rejections.length, 1);
  assert.equal(result.reason, null); // final attempt was an assignment
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].outcome, 'REJECTED');
  assert.equal(result.attempts[0].reason, 'TRIP_UNREACHABLE');
  assert.equal(result.attempts[0].routeStatus, 'BLOCKED');
  assert.equal(result.attempts[1].outcome, 'ASSIGNED');
  assert.equal(result.assignments[0].requestId, request2);
  assert.equal(result.assignments[0].taxiId, taxiId(1));
  assert.equal(result.assignments[0].originZoneId, PICKUP_D);
  assert.equal(result.assignments[0].destinationZoneId, DROPOFF_E);
  assert.equal(result.routeSearches, 3); // rejected trip(1) + accepted trip(1) + pickup(1)

  const rejection = result.rejections[0];
  assert.equal(rejection.requestId, request1);
  assert.equal(rejection.reason, 'TRIP_UNREACHABLE');
  assert.equal(rejection.routeStatus, 'BLOCKED');
  assert.equal(rejection.tick, 0);
  assert.equal(rejection.originZoneId, PICKUP_A);
  assert.equal(rejection.destinationZoneId, DROPOFF_B);
  assert.equal(rejection.pickupZoneId, PICKUP_A);
  assert.equal(rejection.dropoffZoneId, DROPOFF_B);
  assert.equal(rejection.request.requestId, request1);
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.claims()[0].requestId, request2);

  // Request 1 was removed from the queue and is in the rejection journal; later steps never assign it.
  assert.equal(fx.demand.peek(), null);
  assert.equal(fx.demand.pending().length, 0);
  assert.equal(fx.dispatcher.rejections().length, 1);
  assert.equal(fx.dispatcher.rejections()[0].requestId, request1);
  fx.planner.setBlocked([]);
  const later = fx.dispatcher.step(12);
  assert.equal(later.assignments.length, 0);
  assert.equal(fx.dispatcher.claimForRequest(request1), null);
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.stats().rejections, 1);
  assert.equal(fx.dispatcher.stats().dispatchedRequests, 2);
  assert.equal(fx.dispatcher.stats().outcomes.TRIP_UNREACHABLE, 1);

  // Missing pickup anchor is also a permanent TRIP_UNREACHABLE with raw ORIGIN_UNKNOWN and zero searches.
  const zones = makeZones();
  const queue = createFakeQueue([
    fakeRequest('request:missing-zone', {
      originZoneId: 'zone:missing',
      destinationZoneId: DROPOFF_B,
    }),
  ]);
  const missing = createFixture({
    zones,
    demand: queue,
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  const missingResult = missing.dispatcher.step(0);
  assert.equal(missingResult.assignments.length, 0);
  assert.equal(missingResult.rejections.length, 1);
  assert.equal(missingResult.reason, 'TRIP_UNREACHABLE');
  assert.equal(missingResult.routeSearches, 0);
  assert.equal(missingResult.rejections[0].routeStatus, 'ORIGIN_UNKNOWN');
  assert.equal(missingResult.rejections[0].originZoneId, 'zone:missing');
  assert.equal(missingResult.rejections[0].destinationZoneId, DROPOFF_B);
  assert.equal(missing.dispatcher.stats().rejections, 1);
  assert.equal(missing.demand.size(), 0);
});

/* -------------------------------------------------------------------------- */
/* 8. Per-step budgets: assignments, route searches and all-or-nothing scan   */
/* -------------------------------------------------------------------------- */

test('route-search budget is all-or-nothing per candidate scan and reported when exhausted', () => {
  // 2 candidates + 1 trip leg = 3 searches; budget 2 is insufficient -> zero searches.
  const exhausted = createFixture({
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
    routeSearchesPerStep: 2,
  });
  const requestId = rideRequestId('test', 'w:01', 0);
  const refused = exhausted.dispatcher.step(0);
  assert.equal(refused.reason, 'ROUTE_BUDGET_EXHAUSTED');
  assert.equal(refused.assignments.length, 0);
  assert.equal(refused.routeSearches, 0);
  assert.equal(refused.attempts[0].reason, 'ROUTE_BUDGET_EXHAUSTED');
  assert.equal(refused.attempts[0].requiredSearches, 3);
  assert.equal(refused.attempts[0].remainingSearches, 2);
  assert.equal(exhausted.planner.stats.calls, 0);
  assert.equal(exhausted.dispatcher.stats().routeSearches, 0);
  assert.equal(exhausted.dispatcher.stats().outcomes.ROUTE_BUDGET_EXHAUSTED, 1);
  assert.equal(exhausted.demand.peek().requestId, requestId);
  assert.equal(exhausted.dispatcher.claims().length, 0);

  // Exact budget succeeds.
  const exact = createFixture({
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
    routeSearchesPerStep: 3,
  });
  const accepted = exact.dispatcher.step(0);
  assert.equal(accepted.reason, null);
  assert.equal(accepted.assignments.length, 1);
  assert.equal(accepted.routeSearches, 3);
  assert.equal(exact.planner.stats.calls, 3);
  assert.equal(accepted.assignments[0].taxiId, taxiId(1));

  // Budget shared across assignments in one step: first uses 4 searches, second needs 3.
  const shared = createFixture({
    windows: [
      windowFor('w:01', PICKUP_A, DROPOFF_B),
      windowFor('w:02', PICKUP_A, BOTH_C),
    ],
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
      [taxiId(3), { laneId: 'B0' }],
    ]),
    routeSearchesPerStep: 5,
  });
  const oneAssigned = shared.dispatcher.step(0);
  assert.equal(oneAssigned.assignments.length, 1);
  assert.equal(oneAssigned.assignments[0].taxiId, taxiId(1));
  assert.equal(oneAssigned.routeSearches, 4);
  assert.equal(oneAssigned.reason, 'ROUTE_BUDGET_EXHAUSTED');
  assert.equal(oneAssigned.attempts.length, 2);
  assert.equal(oneAssigned.attempts[1].outcome, 'QUEUED');
  assert.equal(oneAssigned.attempts[1].requiredSearches, 3);
  assert.equal(oneAssigned.attempts[1].remainingSearches, 1);
  assert.equal(shared.planner.stats.calls, 4);
  assert.equal(shared.demand.peek().requestId, rideRequestId('test', 'w:02', 0));
  assert.equal(shared.dispatcher.claims().length, 1);
});

test('assignments per step respects core default, configured limit and max bounds', () => {
  const windows = [
    windowFor('w:01', PICKUP_A, DROPOFF_B),
    windowFor('w:02', PICKUP_A, DROPOFF_B),
  ];
  const single = createFixture({
    windows,
    assignmentsPerStep: 1,
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
  });
  const first = single.dispatcher.step(0);
  assert.equal(first.assignments.length, 1);
  assert.equal(first.routeSearches, 3); // trip + two candidates
  assert.equal(first.reason, null);
  assert.equal(single.demand.peek().requestId, rideRequestId('test', 'w:02', 0));
  assert.equal(single.dispatcher.claims().length, 1);
  assert.equal(single.dispatcher.stats().maxAssignmentsInStep, 1);
  const second = single.dispatcher.step(1);
  assert.equal(second.assignments.length, 1);
  assert.equal(second.assignments[0].requestId, rideRequestId('test', 'w:02', 0));
  assert.equal(single.dispatcher.claims().length, 2);

  const defaultLimit = createFixture({
    windows,
    positionsMap: new Map([
      [taxiId(1), { laneId: 'D0' }],
      [taxiId(2), { laneId: 'C0' }],
    ]),
  });
  const both = defaultLimit.dispatcher.step(0);
  assert.equal(both.assignments.length, 2);
  assert.equal(both.routeSearches, 5); // trip+2 pickups, then trip+1 pickup

  expectDispatcherError(
    () => createDispatcher({
      registry: defaultLimit.registry,
      serviceZones: defaultLimit.zones,
      planner: defaultLimit.planner,
      demand: defaultLimit.demand,
      positions: () => null,
      assignmentsPerStep: 17,
    }),
    DISPATCHER_ERROR_REASONS.INVALID_INPUT,
  );
  expectDispatcherError(
    () => createDispatcher({
      registry: defaultLimit.registry,
      serviceZones: defaultLimit.zones,
      planner: defaultLimit.planner,
      demand: defaultLimit.demand,
      positions: () => null,
      routeSearchesPerStep: 257,
    }),
    DISPATCHER_ERROR_REASONS.INVALID_INPUT,
  );
  expectDispatcherError(
    () => createDispatcher({
      registry: defaultLimit.registry,
      serviceZones: defaultLimit.zones,
      planner: defaultLimit.planner,
      demand: defaultLimit.demand,
      positions: () => null,
      assignmentsPerStep: 0,
    }),
    DISPATCHER_ERROR_REASONS.INVALID_INPUT,
  );
});

/* -------------------------------------------------------------------------- */
/* 9. Bounded release and rejection journals                                  */
/* -------------------------------------------------------------------------- */

test('release journal is bounded to 128 entries with oldest dropped and counted', () => {
  const queue = createFakeQueue();
  const fx = createFixture({
    demand: queue,
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  for (let index = 0; index < 130; index += 1) {
    queue.push(fakeRequest(`request:release-bound:${index}`));
    const step = fx.dispatcher.step(index);
    assert.equal(step.assignments.length, 1);
    assert.equal(step.routeSearches, 2);
    const released = fx.dispatcher.release(taxiId(1), 'COMPLETED', index);
    assert.equal(released.requestId, `request:release-bound:${index}`);
  }
  const journal = fx.dispatcher.releases();
  assert.equal(journal.length, 128);
  assert.equal(journal[0].requestId, 'request:release-bound:2');
  assert.equal(journal[127].requestId, 'request:release-bound:129');
  const stats = fx.dispatcher.stats();
  assert.equal(stats.releases, 130);
  assert.equal(stats.assignments, 130);
  assert.equal(stats.steps, 130);
  assert.equal(stats.droppedReleaseJournalEntries, 2);
  assert.equal(stats.releaseJournalEntries, 128);
});

test('rejection journal is bounded to 128 entries with oldest dropped and counted', () => {
  const requests = [];
  for (let index = 0; index < 130; index += 1) {
    requests.push(fakeRequest(`request:reject-bound:${index}`));
  }
  const fx = createFixture({
    demand: createFakeQueue(requests),
    positionsMap: new Map([[taxiId(1), { laneId: 'C0' }]]),
    routeSearchesPerStep: 256,
  });
  fx.planner.setBlocked(['A0']);
  const result = fx.dispatcher.step(0);
  assert.equal(result.assignments.length, 0);
  assert.equal(result.rejections.length, 130);
  assert.equal(result.reason, 'TRIP_UNREACHABLE');
  assert.equal(result.routeSearches, 130); // each rejection plans only the blocked trip leg
  assert.equal(result.attempts.length, 130);
  assert.equal(fx.demand.size(), 0);
  const journal = fx.dispatcher.rejections();
  assert.equal(journal.length, 128);
  assert.equal(journal[0].requestId, 'request:reject-bound:2');
  assert.equal(journal[127].requestId, 'request:reject-bound:129');
  assert.ok(journal.every((entry) => entry.reason === 'TRIP_UNREACHABLE' && entry.routeStatus === 'BLOCKED'));
  const stats = fx.dispatcher.stats();
  assert.equal(stats.rejections, 130);
  assert.equal(stats.rejectionJournalEntries, 128);
  assert.equal(stats.droppedRejectionJournalEntries, 2);
  assert.equal(stats.dispatchedRequests, 130);
  assert.equal(stats.outcomes.TRIP_UNREACHABLE, 130);
});

/* -------------------------------------------------------------------------- */
/* 10. Reset: zero claims, cleared statuses/dispatched set/journals, stats    */
/* -------------------------------------------------------------------------- */

test('reset requires zero active claims, keeps tick monotonic, clears state/journals and rewinds dispatch memory', () => {
  const queue = createFakeQueue();
  const fx = createFixture({
    demand: queue,
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  queue.push(fakeRequest('request:reset:1'));
  const assigned = fx.dispatcher.step(10).assignments[0];
  expectDispatcherError(
    () => fx.dispatcher.reset({ tick: 10, preserveStats: false }),
    DISPATCHER_ERROR_REASONS.RESET_ACTIVE_CLAIMS,
  );
  assert.equal(fx.dispatcher.claim(taxiId(1)).assignmentId, assigned.assignmentId);
  fx.dispatcher.release(taxiId(1), 'COMPLETED', 10);
  fx.dispatcher.setTaxiStatus(taxiId(1), 'BLOCKED');
  expectDispatcherError(
    () => fx.dispatcher.reset({ tick: 9, preserveStats: false }),
    DISPATCHER_ERROR_REASONS.STALE_TICK,
  );
  assert.equal(fx.dispatcher.status(taxiId(1)), 'BLOCKED');
  expectDispatcherError(
    () => fx.dispatcher.reset({ preserveStats: false }),
    DISPATCHER_ERROR_REASONS.INVALID_INPUT,
  );
  expectDispatcherError(
    () => fx.dispatcher.reset({ tick: 10, preserveStats: 'yes' }),
    DISPATCHER_ERROR_REASONS.INVALID_INPUT,
  );
  const resetStats = fx.dispatcher.reset({ tick: 10, preserveStats: false });
  assert.equal(resetStats.tick, 10);
  assert.equal(resetStats.assignments, 0);
  assert.equal(resetStats.releases, 0);
  assert.equal(resetStats.steps, 0);
  assert.equal(resetStats.routeSearches, 0);
  assert.equal(resetStats.activeClaims, 0);
  assert.equal(resetStats.releaseJournalEntries, 0);
  assert.equal(resetStats.rejectionJournalEntries, 0);
  assert.equal(resetStats.dispatchedRequests, 0);
  assert.equal(fx.dispatcher.tick(), 10);
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');
  assert.ok(fx.dispatcher.availableTaxis().includes(taxiId(1)));
  assert.equal(fx.dispatcher.releases().length, 0);
  assert.equal(fx.dispatcher.rejections().length, 0);

  // Rewound request with the same semantic ID dispatches again without duplicate live allocations.
  queue.push(fakeRequest('request:reset:1'));
  const redispatched = fx.dispatcher.step(10);
  assert.equal(redispatched.assignments.length, 1);
  assert.equal(redispatched.assignments[0].assignmentId, assigned.assignmentId);
  assert.equal(fx.dispatcher.claims().length, 1);
  assert.equal(fx.dispatcher.claims()[0].taxiId, taxiId(1));
  fx.dispatcher.release(taxiId(1), 'COMPLETED', 10);

  // preserveStats keeps cumulative counters while still clearing state/journals.
  fx.dispatcher.setTaxiStatus(taxiId(1), 'DAMAGED');
  const before = fx.dispatcher.stats();
  const preserved = fx.dispatcher.reset({ tick: 11, preserveStats: true });
  assert.equal(preserved.tick, 11);
  assert.equal(preserved.assignments, before.assignments);
  assert.equal(preserved.releases, before.releases);
  assert.equal(preserved.routeSearches, before.routeSearches);
  assert.equal(preserved.steps, before.steps);
  assert.equal(preserved.activeClaims, 0);
  assert.equal(preserved.dispatchedRequests, 0);
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');
  const cleared = fx.dispatcher.reset({ tick: 12, preserveStats: false });
  assert.equal(cleared.assignments, 0);
  assert.equal(cleared.releases, 0);
  assert.equal(cleared.routeSearches, 0);
  assert.equal(cleared.tick, 12);
});

/* -------------------------------------------------------------------------- */
/* 11. Fleet health port integration (PBI 309)                                */
/* -------------------------------------------------------------------------- */

test('dispatcher satisfies fleet-health claim/status/release/reset/tick ports', () => {
  const fx = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  const lifecycle = {
    tickValue: 0,
    resets: [],
    tick() {
      return this.tickValue;
    },
    activeRides() {
      return Object.freeze([]);
    },
    closeRide() {
      throw new Error('unexpected closeRide in dispatcher health test');
    },
    reset(options) {
      this.tickValue = options.tick;
      this.resets.push(options.tick);
      return Object.freeze({ discardedActive: 0 });
    },
  };
  const health = createFleetHealth({
    registry: fx.registry,
    dispatcher: fx.dispatcher,
    lifecycle,
    demand: fx.demand,
  });
  const assignment = fx.dispatcher.step(0).assignments[0];
  assert.equal(fx.dispatcher.status(taxiId(1)), 'ASSIGNED');
  assert.ok(health.report().consistent);

  const blocked = health.applyFact(taxiId(1), 'TRAFFIC_BLOCK', {
    factId: 'health:315:block',
    tick: 0,
  });
  assert.equal(blocked.duplicate, false);
  assert.equal(blocked.state, 'BLOCKED');
  assert.equal(blocked.claimReleased, true);
  assert.equal(blocked.releaseReason, 'TAXI_BLOCKED');
  assert.equal(blocked.releasedAssignmentId, assignment.assignmentId);
  assert.equal(fx.dispatcher.claim(taxiId(1)), null);
  assert.equal(fx.dispatcher.status(taxiId(1)), 'BLOCKED');
  assert.equal(fx.dispatcher.availableTaxis().includes(taxiId(1)), false);
  assert.equal(health.state(taxiId(1)), 'BLOCKED');
  assert.equal(health.report().consistent, true);
  assert.deepEqual([...health.report().violations], []);

  const recovered = health.applyFact(taxiId(1), 'RECOVERY', {
    factId: 'health:315:recovery',
    tick: 1,
  });
  assert.equal(recovered.state, 'AVAILABLE');
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');
  assert.ok(fx.dispatcher.availableTaxis().includes(taxiId(1)));
  assert.ok(health.availableTaxis().includes(taxiId(1)));
  assert.equal(health.report().consistent, true);

  health.applyFact(taxiId(1), 'COLLISION_DAMAGE', {
    factId: 'health:315:damage',
    tick: 2,
  });
  assert.equal(fx.dispatcher.status(taxiId(1)), 'DAMAGED');
  assert.equal(fx.dispatcher.availableTaxis().includes(taxiId(1)), false);

  const resetResult = health.reset({ tick: 3, stats: 'RESET', profiles: 'RESET' });
  assert.equal(resetResult.clearedHealth, 1);
  assert.equal(resetResult.releasedAssignments, 0);
  assert.equal(fx.dispatcher.tick(), 3);
  assert.equal(fx.dispatcher.status(taxiId(1)), 'AVAILABLE');
  assert.ok(fx.dispatcher.availableTaxis().includes(taxiId(1)));
  assert.equal(health.report().consistent, true);
});

/* -------------------------------------------------------------------------- */
/* 12. Owned/injected planner, dispose, frozen data and purity               */
/* -------------------------------------------------------------------------- */

test('owned planner is rebuilt on reset and disposed; injected planner stays caller-owned', () => {
  const zones = makeZones();
  const created = [];
  const trackedZones = {
    graph: zones.graph,
    anchors: () => zones.anchors(),
    createPlanner: () => {
      const real = zones.createPlanner();
      const record = {
        releases: 0,
        findRoute: (request) => real.findRoute(request),
        invalidate() {
          record.releases += 1;
          return real.invalidate();
        },
        get graphVersion() {
          return real.graphVersion;
        },
        get costVersion() {
          return real.costVersion;
        },
      };
      created.push(record);
      return record;
    },
  };
  const registry = createFleetRegistry(registryConfig());
  const demand = makeDemand([windowFor('w:01', PICKUP_A, DROPOFF_B)], zones);
  const dispatcher = createDispatcher({
    registry,
    serviceZones: trackedZones,
    demand,
    positions: (id) => (id === taxiId(1) ? { laneId: 'D0' } : null),
  });
  assert.equal(created.length, 1);
  assert.equal(dispatcher.stats().plannerOwned, true);
  assert.equal(dispatcher.stats().plannerDisposed, false);
  dispatcher.step(0);
  dispatcher.release(taxiId(1), 'COMPLETED', 0);
  const reset = dispatcher.reset({ tick: 1, preserveStats: false });
  assert.equal(reset.plannerDisposed, false);
  assert.equal(created.length, 2);
  assert.equal(created[0].releases, 1);
  dispatcher.dispose();
  assert.equal(created[1].releases, 1);
  assert.equal(dispatcher.stats().plannerDisposed, true);
  dispatcher.dispose();
  assert.equal(created[1].releases, 1);

  // Injected planner is never disposed or rebuilt by dispatcher reset/dispose.
  const injected = {
    disposed: 0,
    findRoute(request) {
      return {
        status: 'READY',
        path: [request.origin, 'A0'],
        laneCount: 2,
        costSeconds: 5,
        distanceM: 40,
        graphVersion: 'g-v1',
        costVersion: 'route-cost-v1',
        blockedSignature: 'blk:none',
        trafficSignature: 'trf:none',
      };
    },
    dispose() {
      this.disposed += 1;
    },
  };
  const zones2 = makeZones();
  const registry2 = createFleetRegistry(registryConfig());
  const demand2 = makeDemand([windowFor('w:01', PICKUP_A, DROPOFF_B)], zones2);
  const injectedDispatcher = createDispatcher({
    registry: registry2,
    serviceZones: zones2,
    planner: injected,
    demand: demand2,
    positions: (id) => (id === taxiId(1) ? { laneId: 'D0' } : null),
  });
  const fakeAssigned = injectedDispatcher.step(0);
  assert.equal(fakeAssigned.assignments[0].pickupCostSeconds, 5);
  assert.equal(fakeAssigned.assignments[0].tripCostSeconds, 5);
  assert.equal(fakeAssigned.assignments[0].totalCostSeconds, 10);
  assert.equal(fakeAssigned.assignments[0].graphVersion, 'g-v1');
  assert.equal(fakeAssigned.assignments[0].costVersion, 'route-cost-v1');
  assert.equal(injectedDispatcher.stats().plannerOwned, false);
  injectedDispatcher.release(taxiId(1), 'COMPLETED', 0);
  injectedDispatcher.reset({ tick: 1, preserveStats: false });
  injectedDispatcher.dispose();
  assert.equal(injected.disposed, 0);
});

test('dispose is idempotent, zeroes owned state and refuses mutations', () => {
  const fx = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  fx.dispatcher.step(0);
  assert.equal(fx.dispatcher.claims().length, 1);
  fx.dispatcher.dispose();
  fx.dispatcher.dispose();
  expectDispatcherError(
    () => fx.dispatcher.step(1),
    DISPATCHER_ERROR_REASONS.DISPOSED,
  );
  expectDispatcherError(
    () => fx.dispatcher.setTaxiStatus(taxiId(1), 'BLOCKED'),
    DISPATCHER_ERROR_REASONS.DISPOSED,
  );
  expectDispatcherError(
    () => fx.dispatcher.release(taxiId(1), 'COMPLETED', 1),
    DISPATCHER_ERROR_REASONS.DISPOSED,
  );
  expectDispatcherError(
    () => fx.dispatcher.reset({ tick: 1, preserveStats: false }),
    DISPATCHER_ERROR_REASONS.DISPOSED,
  );
  expectDispatcherError(
    () => fx.dispatcher.setPlayerVehicleId(null),
    DISPATCHER_ERROR_REASONS.DISPOSED,
  );
  assert.equal(fx.dispatcher.claim(taxiId(1)), null);
  assert.deepEqual([...fx.dispatcher.claims()], []);
  assert.deepEqual([...fx.dispatcher.availableTaxis()], []);
  assert.deepEqual([...fx.dispatcher.releases()], []);
  assert.deepEqual([...fx.dispatcher.rejections()], []);
  assert.equal(fx.dispatcher.status(taxiId(1)), null);
  assert.equal(fx.dispatcher.claimForRequest(rideRequestId('test', 'w:01', 0)), null);
  assert.equal(fx.dispatcher.playerVehicleId(), null);
  const stats = fx.dispatcher.stats();
  assert.equal(stats.disposed, true);
  assert.equal(stats.assignments, 0);
  assert.equal(stats.releases, 0);
  assert.equal(stats.activeClaims, 0);
  assert.equal(stats.tick, 0);
  const snap = fx.dispatcher.snapshot();
  assert.equal(snap.disposed, true);
  assert.deepEqual([...snap.claims], []);
  assert.deepEqual([...snap.availableTaxis], []);
  assert.equal(fx.dispatcher.tick(), 0);
});

test('returned data is deeply frozen and module is pure (no Three.js/DOM/wall clock/randomness)', () => {
  const fx = createFixture({
    positionsMap: new Map([[taxiId(1), { laneId: 'D0' }]]),
  });
  const result = fx.dispatcher.step(0);
  const assignment = result.assignments[0];
  assert.ok(Object.isFrozen(fx.dispatcher));
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.assignments));
  assert.ok(Object.isFrozen(result.attempts));
  assert.ok(Object.isFrozen(result.attempts[0]));
  assert.ok(Object.isFrozen(result.budgets));
  assert.ok(Object.isFrozen(assignment));
  assert.ok(Object.isFrozen(assignment.request));
  assert.ok(Object.isFrozen(assignment.pickupRoute));
  assert.ok(Object.isFrozen(assignment.pickupRoute.path));
  assert.ok(Object.isFrozen(assignment.tripRoute));
  assert.ok(Object.isFrozen(fx.dispatcher.claims()));
  assert.ok(Object.isFrozen(fx.dispatcher.claim(taxiId(1))));
  assert.ok(Object.isFrozen(fx.dispatcher.availableTaxis()));
  assert.ok(Object.isFrozen(fx.dispatcher.stats()));
  assert.ok(Object.isFrozen(fx.dispatcher.stats().outcomes));
  assert.ok(Object.isFrozen(fx.dispatcher.stats().lastStep));
  assert.ok(Object.isFrozen(fx.dispatcher.snapshot()));
  assert.ok(Object.isFrozen(fx.dispatcher.snapshot().claims));
  assert.throws(() => { assignment.taxiId = 'changed'; }, TypeError);
  assert.throws(() => { result.assignments.push({}); }, TypeError);
  assert.throws(() => { fx.dispatcher.availableTaxis().push('x'); }, TypeError);
  assert.throws(() => { fx.dispatcher.stats().assignments = 99; }, TypeError);
  const released = fx.dispatcher.release(taxiId(1), 'COMPLETED', 0);
  assert.ok(Object.isFrozen(released));
  assert.ok(Object.isFrozen(released.pickupRoute));
  assert.ok(Object.isFrozen(fx.dispatcher.releases()));
  assert.ok(Object.isFrozen(fx.dispatcher.releases()[0]));
  assert.ok(Object.isFrozen(fx.dispatcher.snapshot().releases));

  const source = readFileSync(
    fileURLToPath(new URL('../src/sim/dispatcher.js', import.meta.url)),
    'utf8',
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const forbidden of [
    /from\s+['"][^'"]*three/i,
    /\bTHREE\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\bMath\.random\b/,
    /\bDate\b/,
    /performance\.now/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ]) {
    assert.equal(forbidden.test(code), false, `forbidden token ${forbidden}`);
  }
  assert.equal(typeof globalThis.THREE, 'undefined');
  assert.equal(typeof globalThis.window, 'undefined');
});
