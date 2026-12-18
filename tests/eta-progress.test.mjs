/**
 * Deterministic tests for PBI 318: ETA interval and forward-only certified
 * route progress over the real ride lifecycle, lane graph, route planner and
 * service zones. Covers planned lane-time distribution, junction gaps, service
 * factor intervals, observed-speed independence, zero-cost routes, direct and
 * reprojected map progress, tolerance/window/direction guards, monotonic
 * progress and earlier-segment refusal, closed availability reasons, stale
 * route freshness after replanning, ARRIVED/terminal handling, reference
 * durations, bounded estimates/last estimates, reset/dispose, real planner and
 * ride-FSM stage transitions, and deterministic replay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ETA_PROGRESS_ERROR_REASONS,
  ETA_PROGRESS_LIMITS,
  ETA_PROGRESS_REASONS,
  ETA_PROGRESS_RULES,
  ETA_PROGRESS_SCHEMA_VERSION,
  ETA_PROGRESS_STATUSES,
  ETA_PROGRESS_TICK_HZ,
  ETA_PROGRESS_UNITS,
  ETA_PROGRESS_VERSION,
  ETA_SERVICE_FACTORS,
  ETA_SERVICE_STATES,
  EtaProgressError,
  createEtaProgress,
} from '../src/sim/eta-progress.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createRoutePlanner } from '../src/sim/autonomy/route-planner.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import { RIDE_STATES, createRideFsm } from '../src/sim/ride-fsm.js';
import {
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const NS = 'eta-test';
const PICKUP_ZONE = 'zone:fixture:pickup';
const DROPOFF_ZONE = 'zone:fixture:dropoff';

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function makeMap(lanes, connections = [], serviceZones = []) {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'eta-progress-fixture',
    units: 'SI',
    lanes,
    intersections: [],
    connections,
    serviceZones,
  };
}

function makeGraph(lanes, connections = []) {
  return createLaneGraph(makeMap(lanes, connections));
}

const BASIC_LANES = [
  lane('L0', [0, 0, 0], [20, 0, 0]),
  lane('L1', [20, 0, 0], [40, 0, 0]),
  lane('CIV', [0, 0, 20], [20, 0, 20], { access: ['CIVIL'] }),
];
const BASIC_GRAPH = makeGraph(BASIC_LANES, [continuation('L0', 'L1')]);

function makeRoute(path, costSeconds, extra = {}) {
  return {
    status: extra.status ?? 'READY',
    originLaneId: path[0] ?? null,
    destinationKind: 'ZONE',
    destinationId: extra.destinationId ?? 'zone:dest',
    destinationLaneId: extra.destinationLaneId ?? null,
    path: [...path],
    laneCount: path.length,
    costSeconds,
    distanceM: extra.distanceM ?? null,
    expansions: 0,
    detail: null,
    graphVersion: extra.graphVersion ?? 'graph-v1',
    costVersion: extra.costVersion ?? 'route-cost-v1',
    blockedSignature: extra.blockedSignature ?? 'blk:none',
    trafficSignature: extra.trafficSignature ?? 'trf:none',
  };
}

function makeStubPlanner(routeOrHandler, initialSignatures = {}) {
  const signatures = {
    graphVersion: 'graph-v1',
    costVersion: 'route-cost-v1',
    blockedSignature: 'blk:none',
    trafficSignature: 'trf:none',
    ...initialSignatures,
  };
  const calls = [];
  const planner = {
    signatures() {
      return { ...signatures };
    },
    findRoute(request) {
      calls.push(request);
      if (typeof routeOrHandler === 'function') return routeOrHandler(request, signatures);
      if (routeOrHandler === null) {
        return { status: 'UNREACHABLE', path: null, costSeconds: Infinity };
      }
      return {
        status: routeOrHandler.status ?? 'READY',
        path: routeOrHandler.path ? [...routeOrHandler.path] : null,
        costSeconds: routeOrHandler.costSeconds ?? Infinity,
      };
    },
    setSignature(key, value) {
      signatures[key] = value;
    },
    calls,
  };
  return planner;
}

function makeFakeLifecycle(rides = {}, initialTick = 0) {
  const map = new Map(Object.entries(rides));
  let lifecycleTick = initialTick;
  return {
    port: {
      getRide(rideId) {
        const ride = map.get(rideId);
        return ride === undefined ? null : ride;
      },
      tick() {
        return lifecycleTick;
      },
    },
    setRide(rideId, ride) {
      map.set(rideId, ride);
    },
    removeRide(rideId) {
      map.delete(rideId);
    },
    setTick(tick) {
      lifecycleTick = tick;
    },
  };
}

function fakeRide(fields = {}) {
  const pickupZoneId = fields.pickupZoneId ?? PICKUP_ZONE;
  const dropoffZoneId = fields.dropoffZoneId ?? DROPOFF_ZONE;
  const pickupRoute = Object.prototype.hasOwnProperty.call(fields, 'pickupRoute')
    ? fields.pickupRoute
    : makeRoute(['L0', 'L1'], 8);
  const tripRoute = Object.prototype.hasOwnProperty.call(fields, 'tripRoute')
    ? fields.tripRoute
    : makeRoute(['L0', 'L1'], 8);
  const pickupCostSeconds = Object.prototype.hasOwnProperty.call(fields, 'pickupCostSeconds')
    ? fields.pickupCostSeconds
    : (pickupRoute !== null ? pickupRoute.costSeconds : 0);
  const tripCostSeconds = Object.prototype.hasOwnProperty.call(fields, 'tripCostSeconds')
    ? fields.tripCostSeconds
    : (tripRoute !== null ? tripRoute.costSeconds : 0);
  return {
    rideId: fields.rideId ?? 'ride-1',
    requestId: fields.requestId ?? 'req-1',
    taxiId: fields.taxiId ?? 'taxi-1',
    state: fields.state ?? RIDE_STATES.TO_PICKUP,
    terminal: fields.terminal ?? false,
    updatedTick: fields.updatedTick ?? 0,
    pickupZoneId,
    dropoffZoneId,
    pickupRoute,
    tripRoute,
    pickupCostSeconds,
    tripCostSeconds,
    totalCostSeconds: fields.totalCostSeconds ?? (pickupCostSeconds + tripCostSeconds),
    ...(fields.extra ?? {}),
  };
}

function observation(fields = {}) {
  return {
    rideId: fields.rideId ?? 'ride-1',
    taxiId: fields.taxiId ?? 'taxi-1',
    tick: fields.tick ?? 0,
    x: fields.x ?? 5,
    z: fields.z ?? 0,
    ...(fields.y !== undefined ? { y: fields.y } : {}),
    ...(fields.heading !== undefined ? { heading: fields.heading } : {}),
    ...(fields.headingRad !== undefined ? { headingRad: fields.headingRad } : {}),
    ...(fields.speedMps !== undefined ? { speedMps: fields.speedMps } : {}),
    ...(fields.serviceState !== undefined ? { serviceState: fields.serviceState } : {}),
  };
}

function expectEtaError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof EtaProgressError, `expected EtaProgressError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(ETA_PROGRESS_ERROR_REASONS).includes(caught.reason));
  return caught;
}

function createSimpleEta(options = {}) {
  const graph = options.graph ?? BASIC_GRAPH;
  const route = options.route ?? makeRoute(['L0', 'L1'], 8);
  const ride = options.ride ?? fakeRide({
    pickupRoute: route,
    tripRoute: route,
    ...(options.rideFields ?? {}),
  });
  const lifecycle = options.lifecycle ?? makeFakeLifecycle(
    { [ride.rideId]: ride },
    options.lifecycleTick ?? 0,
  );
  const planner = options.planner ?? makeStubPlanner(route);
  const eta = createEtaProgress({
    lifecycle: lifecycle.port,
    graph,
    planner,
    ...(options.etaOptions ?? {}),
  });
  return {
    eta, graph, planner, lifecycle, ride, route,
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

function createFakeDispatcher() {
  const claims = new Map();
  const port = {
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    release(taxiId, reason, tick) {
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
    addClaim(assignment) {
      claims.set(assignment.taxiId, Object.freeze({ ...assignment }));
    },
    removeClaim(taxiId) {
      claims.delete(taxiId);
    },
  };
}

function createRealFixture() {
  const map = makeMap(
    [
      lane('A0', [0, 0, 0], [40, 0, 0]),
      lane('A1', [40, 0, 0], [80, 0, 0]),
      lane('B0', [80, 0, 0], [80, 0, 40]),
      lane('C0', [80, 0, 40], [40, 0, 40]),
      lane('D0', [40, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 20]),
      lane('F0', [0, 0, 20], [0, 0, 0]),
    ],
    [
      continuation('A0', 'A1'),
      continuation('A1', 'B0'),
      continuation('B0', 'C0'),
      continuation('C0', 'D0'),
      continuation('D0', 'E0'),
      continuation('E0', 'F0'),
      continuation('F0', 'A0'),
    ],
  );
  const zones = createServiceZones({
    map,
    zones: [
      authoredZone(
        PICKUP_ZONE,
        'PICKUP',
        'A0',
        [20, 0, 0],
        [[17, -1.5], [23, -1.5], [23, 1.5], [17, 1.5]],
      ),
      authoredZone(
        DROPOFF_ZONE,
        'DROPOFF',
        'C0',
        [60, 0, 40],
        [[57, 38.5], [63, 38.5], [63, 41.5], [57, 41.5]],
      ),
    ],
  });
  const graph = zones.graph;
  const planner = zones.createPlanner();
  const pickupRoute = planner.findRoute({
    origin: 'E0',
    destination: { zoneId: PICKUP_ZONE },
    access: 'TAXI',
  });
  const tripRoute = planner.findRoute({
    origin: 'A0',
    destination: { zoneId: DROPOFF_ZONE },
    access: 'TAXI',
  });
  assert.equal(pickupRoute.status, 'READY');
  assert.equal(tripRoute.status, 'READY');

  const requestId = 'req-real';
  const taxiId = 'taxi-real';
  const pickupCostSeconds = pickupRoute.costSeconds;
  const tripCostSeconds = tripRoute.costSeconds;
  const assignment = {
    assignmentId: `assign:${taxiId}:${requestId}`,
    requestId,
    taxiId,
    namespace: NS,
    status: 'ASSIGNED',
    assignedTick: 0,
    originZoneId: PICKUP_ZONE,
    destinationZoneId: DROPOFF_ZONE,
    pickupZoneId: PICKUP_ZONE,
    dropoffZoneId: DROPOFF_ZONE,
    pickupRoute,
    tripRoute,
    pickupCostSeconds,
    tripCostSeconds,
    totalCostSeconds: pickupCostSeconds + tripCostSeconds,
    graphVersion: pickupRoute.graphVersion,
    costVersion: pickupRoute.costVersion,
  };
  const dispatcher = createFakeDispatcher();
  dispatcher.addClaim(assignment);
  const lifecycle = createRideFsm({ dispatcher: dispatcher.port, namespace: NS, tick: 0 });
  const begin = lifecycle.begin({
    assignment,
    eventId: `begin:${requestId}`,
    tick: 0,
  });
  return {
    map,
    zones,
    graph,
    planner,
    pickupRoute,
    tripRoute,
    pickupCostSeconds,
    tripCostSeconds,
    assignment,
    dispatcher,
    lifecycle,
    rideId: begin.rideId,
    requestId,
    taxiId,
  };
}

/* -------------------------------------------------------------------------- */
/* Contract constants and validation                                          */
/* -------------------------------------------------------------------------- */

test('exports exact version, statuses, service factors, reasons, rules and limits', () => {
  assert.equal(ETA_PROGRESS_VERSION, '318-eta-progress-v1');
  assert.equal(ETA_PROGRESS_SCHEMA_VERSION, 1);
  assert.equal(ETA_PROGRESS_UNITS, 'SI');
  assert.equal(ETA_PROGRESS_TICK_HZ, 120);
  assert.deepEqual(Object.values(ETA_PROGRESS_STATUSES), ['AVAILABLE', 'ARRIVED', 'UNAVAILABLE']);
  assert.deepEqual(Object.values(ETA_SERVICE_STATES), ['FREE_FLOW', 'CONGESTED', 'BLOCKED']);
  assert.deepEqual({ ...ETA_SERVICE_FACTORS.FREE_FLOW }, {
    nominalFactor: 1,
    minFactor: 0.9,
    maxFactor: 1.1,
  });
  assert.deepEqual({ ...ETA_SERVICE_FACTORS.CONGESTED }, {
    nominalFactor: 0.5,
    minFactor: 0.35,
    maxFactor: 0.65,
  });
  assert.ok(Object.isFrozen(ETA_SERVICE_FACTORS));
  assert.ok(Object.isFrozen(ETA_SERVICE_FACTORS.FREE_FLOW));
  assert.deepEqual(Object.values(ETA_PROGRESS_REASONS), [
    'ROUTE_MISSING',
    'ROUTE_STALE',
    'ROUTE_INVALID',
    'POSITION_INVALID',
    'OFF_ROUTE',
    'SERVICE_BLOCKED',
    'STALE_TICK',
    'WRONG_RIDE',
    'FOREIGN_VEHICLE',
    'RIDE_TERMINAL',
  ]);
  assert.deepEqual({ ...ETA_PROGRESS_RULES }, {
    tickRateHz: 120,
    reprojectionWindowLanes: 8,
    lateralToleranceM: 4,
    progressEpsilonM: 1e-6,
  });
  assert.equal(ETA_PROGRESS_LIMITS.tickRateHz, 120);
  assert.equal(ETA_PROGRESS_LIMITS.maxActiveEstimates, 64);
  assert.equal(ETA_PROGRESS_LIMITS.maxRetainedLastEstimates, 128);
  assert.equal(ETA_PROGRESS_LIMITS.maxRouteLanes, 256);
  assert.equal(ETA_PROGRESS_LIMITS.reprojectionWindowLanes, 8);
  assert.equal(ETA_PROGRESS_LIMITS.maxReprojectionWindowLanes, 64);
  assert.equal(ETA_PROGRESS_LIMITS.lateralToleranceM, 4);
  assert.ok(Object.isFrozen(ETA_PROGRESS_LIMITS));
  assert.ok(Object.isFrozen(ETA_PROGRESS_REASONS));
  assert.ok(Object.isFrozen(ETA_PROGRESS_ERROR_REASONS));
});

test('validates factory options, ports and observation schema', () => {
  const route = makeRoute(['L0', 'L1'], 8);
  const ride = fakeRide({ pickupRoute: route, tripRoute: route });
  const lifecycle = makeFakeLifecycle({ [ride.rideId]: ride }).port;
  const planner = makeStubPlanner(route);
  expectEtaError(() => createEtaProgress(), ETA_PROGRESS_ERROR_REASONS.INVALID_INPUT);
  expectEtaError(
    () => createEtaProgress({ lifecycle, graph: BASIC_GRAPH, planner, unknown: true }),
    ETA_PROGRESS_ERROR_REASONS.UNKNOWN_OPTION,
  );
  expectEtaError(
    () => createEtaProgress({ graph: BASIC_GRAPH, planner }),
    ETA_PROGRESS_ERROR_REASONS.PORT_INVALID,
  );
  expectEtaError(
    () => createEtaProgress({ lifecycle, planner, graph: {} }),
    ETA_PROGRESS_ERROR_REASONS.PORT_INVALID,
  );
  expectEtaError(
    () => createEtaProgress({ lifecycle, graph: BASIC_GRAPH, planner: {} }),
    ETA_PROGRESS_ERROR_REASONS.PORT_INVALID,
  );
  expectEtaError(
    () => createEtaProgress({ lifecycle, graph: BASIC_GRAPH, planner, serviceZones: {} }),
    ETA_PROGRESS_ERROR_REASONS.PORT_INVALID,
  );
  expectEtaError(
    () => createEtaProgress({ lifecycle, graph: BASIC_GRAPH, planner, tick: -1 }),
    ETA_PROGRESS_ERROR_REASONS.INVALID_TICK,
  );
  expectEtaError(
    () => createEtaProgress({
      lifecycle, graph: BASIC_GRAPH, planner, serviceState: 'TURBO',
    }),
    ETA_PROGRESS_ERROR_REASONS.INVALID_SERVICE_STATE,
  );
  expectEtaError(
    () => createEtaProgress({
      lifecycle, graph: BASIC_GRAPH, planner, reprojectionWindowLanes: 0,
    }),
    ETA_PROGRESS_ERROR_REASONS.INVALID_INPUT,
  );
  expectEtaError(
    () => createEtaProgress({
      lifecycle, graph: BASIC_GRAPH, planner, reprojectionWindowLanes: 65,
    }),
    ETA_PROGRESS_ERROR_REASONS.INVALID_INPUT,
  );
  expectEtaError(
    () => createEtaProgress({
      lifecycle, graph: BASIC_GRAPH, planner: { findRoute() {} },
    }),
    ETA_PROGRESS_ERROR_REASONS.PORT_INVALID,
  );

  const { eta } = createSimpleEta();
  expectEtaError(() => eta.evaluate(null), ETA_PROGRESS_ERROR_REASONS.INVALID_INPUT);
  expectEtaError(() => eta.evaluate({}), ETA_PROGRESS_ERROR_REASONS.MISSING_FIELD);
  expectEtaError(
    () => eta.evaluate({ ...observation(), extra: 1 }),
    ETA_PROGRESS_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectEtaError(
    () => eta.evaluate(observation({ tick: 1.5 })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_TICK,
  );
  expectEtaError(
    () => eta.evaluate(observation({ rideId: '' })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_ID,
  );
  expectEtaError(
    () => eta.evaluate(observation({ x: Number.NaN })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_COORDINATE,
  );
  expectEtaError(
    () => eta.evaluate(observation({ heading: 0, headingRad: 0 })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_HEADING,
  );
  expectEtaError(
    () => eta.evaluate(observation({ speedMps: Infinity })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_SPEED,
  );
  expectEtaError(
    () => eta.evaluate(observation({ serviceState: 'TURBO' })),
    ETA_PROGRESS_ERROR_REASONS.INVALID_SERVICE_STATE,
  );
  expectEtaError(() => eta.setServiceState('TURBO'), ETA_PROGRESS_ERROR_REASONS.INVALID_SERVICE_STATE);
  expectEtaError(() => eta.reset({ unknown: true }), ETA_PROGRESS_ERROR_REASONS.UNKNOWN_FIELD);
  expectEtaError(() => eta.reset({ preserveStats: 'yes' }), ETA_PROGRESS_ERROR_REASONS.INVALID_INPUT);
});

/* -------------------------------------------------------------------------- */
/* Planned route timing, interval and service factors                        */
/* -------------------------------------------------------------------------- */

test('ETA uses planned route lane times with interval and never instant speed', () => {
  const { eta, ride } = createSimpleEta();
  const first = eta.evaluate(observation({
    tick: 0,
    x: 5,
    z: 0,
    speedMps: 0,
  }));
  assert.equal(first.status, 'AVAILABLE');
  assert.equal(first.reason, null);
  assert.equal(first.rideId, ride.rideId);
  assert.equal(first.requestId, ride.requestId);
  assert.equal(first.taxiId, ride.taxiId);
  assert.equal(first.state, RIDE_STATES.TO_PICKUP);
  assert.equal(first.stage, 'PICKUP');
  assert.equal(first.serviceState, 'FREE_FLOW');
  // L0/L1 are 20 m at 10 m/s => free-flow 2 s each; cost 8 s => 4 s each.
  // Position x=5 is 25% of L0 => remaining = 0.75 * 4 + 4 = 7 s.
  assertClose(first.plannedRemainingSeconds, 7, 1e-9);
  assertClose(first.etaSeconds, 7, 1e-9);
  assertClose(first.etaMin, 7 / 1.1, 1e-9);
  assertClose(first.etaMax, 7 / 0.9, 1e-9);
  assert.ok(first.etaMin <= first.etaSeconds && first.etaSeconds <= first.etaMax);
  assert.equal(first.observedSpeedMps, 0);
  assert.equal(first.routeCostSeconds, 8);
  assert.equal(first.laneDistanceM, 40);
  assert.equal(first.junctionDistanceM, 0);
  assert.equal(first.totalDistanceM, 40);
  assert.equal(first.traveledDistanceM, 5);
  assert.equal(first.remainingDistanceM, 35);
  assertClose(first.progressFraction, 5 / 40, 1e-12);
  assert.equal(first.segmentIndex, 0);
  assert.equal(first.laneId, 'L0');
  assert.equal(first.segmentKind, 'LANE');
  assertClose(first.segmentProgress, 0.25, 1e-12);
  assert.equal(first.reprojected, false);
  assert.equal(first.offRouteDistanceM, 0);
  assert.equal(first.plannedSpeedMps, 5);
  assert.equal(first.speedBasisMps, 5);

  // Same route/tick/position with a high observed speed has identical ETA.
  const other = createSimpleEta();
  const fast = other.eta.evaluate(observation({
    tick: 0,
    x: 5,
    z: 0,
    speedMps: 35,
  }));
  assert.equal(fast.observedSpeedMps, 35);
  assert.equal(fast.etaSeconds, first.etaSeconds);
  assert.equal(fast.etaMin, first.etaMin);
  assert.equal(fast.etaMax, first.etaMax);
  assert.equal(fast.speedBasisMps, first.speedBasisMps);
  assert.equal(fast.progressFraction, first.progressFraction);
});

test('service state factors widen interval and blocked service is explicitly unavailable', () => {
  const { eta } = createSimpleEta();
  const free = eta.evaluate(observation({ tick: 0, x: 10, z: 0 }));
  assertClose(free.etaSeconds, 6, 1e-9);
  assertClose(free.etaMin, 6 / 1.1, 1e-9);
  assertClose(free.etaMax, 6 / 0.9, 1e-9);

  const congested = eta.evaluate(observation({
    tick: 1,
    x: 10,
    z: 0,
    serviceState: ETA_SERVICE_STATES.CONGESTED,
  }));
  assert.equal(congested.status, 'AVAILABLE');
  assert.equal(congested.serviceState, 'CONGESTED');
  assertClose(congested.plannedRemainingSeconds, 6, 1e-9);
  assertClose(congested.etaSeconds, 12, 1e-9);
  assertClose(congested.etaMin, 6 / 0.65, 1e-9);
  assertClose(congested.etaMax, 6 / 0.35, 1e-9);
  assert.equal(congested.plannedSpeedMps, 5);
  assert.equal(congested.speedBasisMps, 2.5);
  assert.ok(congested.etaMin <= congested.etaSeconds && congested.etaSeconds <= congested.etaMax);

  assert.equal(eta.setServiceState(ETA_SERVICE_STATES.CONGESTED), 'CONGESTED');
  assert.equal(eta.serviceState(), 'CONGESTED');
  const blocked = eta.evaluate(observation({
    tick: 2, x: 30, z: 0, serviceState: ETA_SERVICE_STATES.BLOCKED,
  }));
  assert.equal(blocked.status, 'UNAVAILABLE');
  assert.equal(blocked.reason, 'SERVICE_BLOCKED');
  assert.equal(blocked.serviceState, 'BLOCKED');
  assert.equal(blocked.etaSeconds, null);
  assert.equal(blocked.etaMin, null);
  assert.equal(blocked.etaMax, null);
  assert.equal(blocked.plannedRemainingSeconds, null);
  assert.equal(blocked.totalDistanceM, 40);
  // Progress stayed at x=10 (6 s remaining) and did not advance to x=30.
  assert.equal(blocked.traveledDistanceM, 10);
  assert.equal(blocked.remainingDistanceM, 30);
  assertClose(blocked.progressFraction, 0.25, 1e-12);
  assert.equal(blocked.segmentIndex, 0);
  assert.equal(blocked.laneId, 'L0');
  assertClose(blocked.segmentProgress, 0.5, 1e-12);
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 10);

  // Observation-level override back to FREE_FLOW advances normally.
  const resumed = eta.evaluate(observation({
    tick: 3,
    x: 30,
    z: 0,
    serviceState: ETA_SERVICE_STATES.FREE_FLOW,
  }));
  assert.equal(resumed.status, 'AVAILABLE');
  assert.equal(resumed.serviceState, 'FREE_FLOW');
  assert.equal(resumed.traveledDistanceM, 30);
  assertClose(resumed.etaSeconds, 2, 1e-9);

  // Observation override BLOCKED on a fresh estimate keeps initial progress readable.
  const fresh = createSimpleEta();
  const blockedFresh = fresh.eta.evaluate(observation({
    tick: 0, x: 5, z: 0, serviceState: 'BLOCKED',
  }));
  assert.equal(blockedFresh.reason, 'SERVICE_BLOCKED');
  assert.equal(blockedFresh.etaSeconds, null);
  assert.equal(blockedFresh.totalDistanceM, 40);
  assert.equal(blockedFresh.traveledDistanceM, 0);
  assert.equal(blockedFresh.remainingDistanceM, 40);
  assert.equal(blockedFresh.progressFraction, 0);
  assert.equal(blockedFresh.segmentIndex, 0);
  assert.equal(blockedFresh.laneId, 'L0');
});

test('single-lane zero-cost route is a real 0 s estimate while missing route is null', () => {
  const zeroRoute = makeRoute(['L0'], 0);
  const { eta } = createSimpleEta({ route: zeroRoute });
  const result = eta.evaluate(observation({ tick: 0, x: 10, z: 0 }));
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.reason, null);
  assert.equal(result.routeCostSeconds, 0);
  assert.equal(result.etaSeconds, 0);
  assert.equal(result.etaMin, 0);
  assert.equal(result.etaMax, 0);
  assert.equal(result.plannedRemainingSeconds, 0);
  assert.equal(result.plannedSpeedMps, null);
  assert.equal(result.speedBasisMps, null);
  assert.equal(result.totalDistanceM, 20);
  assert.equal(result.traveledDistanceM, 10);
  assert.equal(result.remainingDistanceM, 10);
  assertClose(result.progressFraction, 0.5, 1e-12);

  const missing = createSimpleEta({
    ride: fakeRide({ pickupRoute: null, tripRoute: null, pickupCostSeconds: 0, tripCostSeconds: 0, totalCostSeconds: 0 }),
  });
  const absent = missing.eta.evaluate(observation({ tick: 0, x: 10, z: 0 }));
  assert.equal(absent.status, 'UNAVAILABLE');
  assert.equal(absent.reason, 'ROUTE_MISSING');
  assert.equal(absent.etaSeconds, null);
  assert.equal(absent.etaMin, null);
  assert.equal(absent.etaMax, null);
  assert.equal(absent.remainingDistanceM, null);
});

test('junction gaps add distance but no planned time and stay on route', () => {
  const graph = makeGraph(
    [
      lane('R0', [0, 0, 0], [20, 0, 0]),
      lane('R1', [30, 0, 0], [50, 0, 0]),
    ],
    [continuation('R0', 'R1')],
  );
  const route = makeRoute(['R0', 'R1'], 4);
  const { eta } = createSimpleEta({ graph, route });
  // R0/R1: 20 m at 10 m/s => 2 s each, no scaling; gap 10 m takes 0 planned time.
  const inGap = eta.evaluate(observation({ tick: 0, x: 25, z: 0 }));
  assert.equal(inGap.status, 'AVAILABLE');
  assert.equal(inGap.reason, null);
  assert.equal(inGap.reprojected, true);
  assert.equal(inGap.offRouteDistanceM, 0);
  assert.equal(inGap.segmentIndex, 1);
  assert.equal(inGap.laneId, null);
  assert.equal(inGap.segmentKind, 'CONNECTION');
  assertClose(inGap.segmentProgress, 0.5, 1e-12);
  assert.equal(inGap.totalDistanceM, 50);
  assert.equal(inGap.traveledDistanceM, 25);
  assert.equal(inGap.remainingDistanceM, 25);
  assertClose(inGap.progressFraction, 0.5, 1e-12);
  assert.equal(inGap.junctionDistanceM, 10);
  assert.equal(inGap.laneDistanceM, 40);
  assertClose(inGap.plannedRemainingSeconds, 2, 1e-9);
  assertClose(inGap.etaSeconds, 2, 1e-9);
  assert.equal(inGap.detail, 'JUNCTION_GAP');

  // Lateral offset inside tolerance on the junction gap is still accepted.
  const offsetGap = createSimpleEta({ graph, route });
  const gapLateral = offsetGap.eta.evaluate(observation({ tick: 0, x: 25, z: 3 }));
  assert.equal(gapLateral.status, 'AVAILABLE');
  assert.equal(gapLateral.reprojected, true);
  assertClose(gapLateral.offRouteDistanceM, 3, 1e-9);
  assert.equal(gapLateral.segmentKind, 'CONNECTION');
  assert.equal(gapLateral.segmentIndex, 1);
});

/* -------------------------------------------------------------------------- */
/* Map projection, tolerance, window and direction guards                    */
/* -------------------------------------------------------------------------- */

test('reprojects onto a parallel neighbouring lane within 4 m tolerance', () => {
  const graph = makeGraph(
    [
      lane('L0', [0, 0, 0], [20, 0, 0]),
      lane('L1', [20, 0, 0], [40, 0, 0]),
      lane('P1', [20, 0, 3], [40, 0, 3]),
    ],
    [continuation('L0', 'L1')],
  );
  const { eta } = createSimpleEta({ graph });
  const result = eta.evaluate(observation({ tick: 0, x: 30, z: 3 }));
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.reprojected, true);
  assertClose(result.offRouteDistanceM, 3, 1e-9);
  assert.equal(result.segmentKind, 'LANE');
  assert.equal(result.laneId, 'L1');
  assert.equal(result.segmentIndex, 2);
  assertClose(result.segmentProgress, 0.5, 1e-12);
  assert.equal(result.traveledDistanceM, 30);
  assertClose(result.progressFraction, 0.75, 1e-12);
  assertClose(result.etaSeconds, 2, 1e-9);
});

test('rejects opposite direction, outside tolerance and outside window but allows direct later lane', () => {
  // Opposite lane at z=-3 and off-route lane outside 4 m tolerance at z=4.5.
  const graph = makeGraph(
    [
      lane('L0', [0, 0, 0], [20, 0, 0]),
      lane('L1', [20, 0, 0], [40, 0, 0]),
      lane('O1', [40, 0, -3], [20, 0, -3]),
      lane('OFF1', [20, 0, 4.5], [40, 0, 4.5]),
    ],
    [continuation('L0', 'L1')],
  );
  const opposite = createSimpleEta({ graph });
  const refused = opposite.eta.evaluate(observation({ tick: 0, x: 30, z: -3 }));
  assert.equal(refused.status, 'UNAVAILABLE');
  assert.equal(refused.reason, 'OFF_ROUTE');
  assert.equal(refused.etaSeconds, null);
  assert.equal(refused.etaMin, null);
  assert.equal(refused.etaMax, null);
  assert.equal(refused.totalDistanceM, 40);
  assert.equal(refused.traveledDistanceM, 0);
  assert.equal(refused.progressFraction, 0);

  const outside = createSimpleEta({ graph });
  const tooFar = outside.eta.evaluate(observation({ tick: 0, x: 30, z: 4.5 }));
  assert.equal(tooFar.status, 'UNAVAILABLE');
  assert.equal(tooFar.reason, 'OFF_ROUTE');
  assert.equal(tooFar.etaSeconds, null);
  assert.equal(tooFar.traveledDistanceM, 0);

  // Window: 10 route lanes, parallel lane over L9 (index 9, outside 0..8).
  const windowLanes = [];
  const windowConnections = [];
  for (let index = 0; index < 10; index += 1) {
    windowLanes.push(lane(`W${index}`, [index * 20, 0, 0], [(index + 1) * 20, 0, 0]));
    if (index < 9) windowConnections.push(continuation(`W${index}`, `W${index + 1}`));
  }
  windowLanes.push(lane('Q9', [180, 0, 3], [200, 0, 3]));
  const windowGraph = makeGraph(windowLanes, windowConnections);
  const windowRoute = makeRoute(
    Array.from({ length: 10 }, (_, index) => `W${index}`),
    20,
  );
  const windowEta = createSimpleEta({ graph: windowGraph, route: windowRoute });
  const outsideWindow = windowEta.eta.evaluate(observation({ tick: 0, x: 190, z: 3 }));
  assert.equal(outsideWindow.status, 'UNAVAILABLE');
  assert.equal(outsideWindow.reason, 'OFF_ROUTE');
  assert.equal(outsideWindow.etaSeconds, null);
  assert.equal(outsideWindow.traveledDistanceM, 0);

  // Direct projection onto a real route lane later than the window is direct.
  const directLater = createSimpleEta({ graph: windowGraph, route: windowRoute });
  const direct = directLater.eta.evaluate(observation({ tick: 0, x: 190, z: 0 }));
  assert.equal(direct.status, 'AVAILABLE');
  assert.equal(direct.reprojected, false);
  assert.equal(direct.laneId, 'W9');
  assert.equal(direct.segmentIndex, 18);
  assert.equal(direct.traveledDistanceM, 190);
  assertClose(direct.progressFraction, 190 / 200, 1e-12);
  assertClose(direct.remainingDistanceM, 10, 1e-12);

  // Configurable window is applied to reprojection.
  const shortWindowEta = createSimpleEta({
    graph: windowGraph,
    route: windowRoute,
    etaOptions: { reprojectionWindowLanes: 12 },
  });
  const widened = shortWindowEta.eta.evaluate(observation({ tick: 0, x: 190, z: 3 }));
  assert.equal(widened.status, 'AVAILABLE');
  assert.equal(widened.reprojected, true);
  assert.equal(widened.laneId, 'W9');
  assert.equal(widened.traveledDistanceM, 190);
});

test('progress is forward-only, refuses backward observations and keeps certified progress', () => {
  const { eta } = createSimpleEta();
  const first = eta.evaluate(observation({ tick: 0, x: 30, z: 0 }));
  assert.equal(first.status, 'AVAILABLE');
  assert.equal(first.traveledDistanceM, 30);
  assertClose(first.progressFraction, 0.75, 1e-12);
  assert.equal(first.segmentIndex, 2);
  assert.equal(first.laneId, 'L1');

  // Backward along same lane is refused, not just clamped while still giving ETA.
  const backwardSameLane = eta.evaluate(observation({ tick: 1, x: 25, z: 0 }));
  assert.equal(backwardSameLane.status, 'UNAVAILABLE');
  assert.equal(backwardSameLane.reason, 'OFF_ROUTE');
  assert.equal(backwardSameLane.etaSeconds, null);
  assert.equal(backwardSameLane.etaMin, null);
  assert.equal(backwardSameLane.etaMax, null);
  assert.equal(backwardSameLane.totalDistanceM, 40);
  assert.equal(backwardSameLane.traveledDistanceM, 30);
  assert.equal(backwardSameLane.remainingDistanceM, 10);
  assertClose(backwardSameLane.progressFraction, 0.75, 1e-12);
  assert.equal(backwardSameLane.segmentIndex, 2);
  assert.equal(backwardSameLane.laneId, 'L1');
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 30);

  // Position on an earlier lane (index < current) is refused and never reprojected backward.
  const earlierLane = eta.evaluate(observation({ tick: 2, x: 10, z: 0 }));
  assert.equal(earlierLane.status, 'UNAVAILABLE');
  assert.equal(earlierLane.reason, 'OFF_ROUTE');
  assert.equal(earlierLane.etaSeconds, null);
  assert.equal(earlierLane.traveledDistanceM, 30);
  assert.equal(earlierLane.segmentIndex, 2);
  assert.equal(earlierLane.laneId, 'L1');
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 30);

  // Forward observation continues from certified progress.
  const forward = eta.evaluate(observation({ tick: 3, x: 35, z: 0 }));
  assert.equal(forward.status, 'AVAILABLE');
  assert.equal(forward.traveledDistanceM, 35);
  assert.equal(forward.remainingDistanceM, 5);
  assertClose(forward.progressFraction, 0.875, 1e-12);
  assert.equal(eta.getEstimate('ride-1').currentLaneIndex, 1);
});

test('duplicate route lane occurrence never jumps to an ambiguous later occurrence', () => {
  const graph = makeGraph(
    [
      lane('L0', [0, 0, 0], [20, 0, 0]),
      lane('L1', [20, 0, 0], [40, 0, 0]),
      lane('L2', [40, 0, 0], [60, 0, 0]),
    ],
    [
      continuation('L0', 'L1'),
      continuation('L1', 'L2'),
      continuation('L2', 'L0'),
    ],
  );
  const route = makeRoute(['L0', 'L1', 'L2', 'L0'], 24);
  const { eta } = createSimpleEta({ graph, route });
  const result = eta.evaluate(observation({ tick: 0, x: 10, z: 0 }));
  assert.equal(result.status, 'AVAILABLE');
  // First occurrence (index 0) is used, not the repeated final L0.
  assert.equal(result.segmentIndex, 0);
  assert.equal(result.laneId, 'L0');
  assert.equal(result.traveledDistanceM, 10);
  assertClose(result.progressFraction, 10 / 140, 1e-12);

  // After advancing to L1, returning to L0 geometry is ambiguous between the
  // earlier occurrence and the later loop occurrence: refused, no jump.
  const advanced = eta.evaluate(observation({
    tick: 1,
    x: 30,
    z: 0,
  }));
  assert.equal(advanced.status, 'AVAILABLE');
  assert.equal(advanced.segmentIndex, 2);
  assert.equal(advanced.laneId, 'L1');
  assert.equal(advanced.traveledDistanceM, 30);
  const ambiguous = eta.evaluate(observation({ tick: 2, x: 10, z: 0 }));
  assert.equal(ambiguous.status, 'UNAVAILABLE');
  assert.equal(ambiguous.reason, 'OFF_ROUTE');
  assert.equal(ambiguous.detail, 'AMBIGUOUS_ROUTE_LANE');
  assert.equal(ambiguous.etaSeconds, null);
  assert.equal(ambiguous.traveledDistanceM, 30);
  assert.equal(ambiguous.segmentIndex, 2);
  assert.equal(ambiguous.laneId, 'L1');
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 30);
});

test('POSITION_INVALID keeps last certified progress readable and reports observed speed', () => {
  const { eta } = createSimpleEta();
  const first = eta.evaluate(observation({ tick: 0, x: 10, z: 0, speedMps: 12 }));
  assert.equal(first.status, 'AVAILABLE');
  const invalid = eta.evaluate(observation({ tick: 1, x: 1000, z: 1000, speedMps: 7 }));
  assert.equal(invalid.status, 'UNAVAILABLE');
  assert.equal(invalid.reason, 'POSITION_INVALID');
  assert.equal(invalid.etaSeconds, null);
  assert.equal(invalid.etaMin, null);
  assert.equal(invalid.etaMax, null);
  assert.equal(invalid.observedSpeedMps, 7);
  assert.equal(invalid.totalDistanceM, 40);
  assert.equal(invalid.traveledDistanceM, 10);
  assert.equal(invalid.remainingDistanceM, 30);
  assertClose(invalid.progressFraction, 0.25, 1e-12);
  assert.equal(invalid.segmentIndex, 0);
  assert.equal(invalid.laneId, 'L0');
  assertClose(invalid.segmentProgress, 0.5, 1e-12);
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 10);
  const forward = eta.evaluate(observation({ tick: 2, x: 20, z: 0 }));
  assert.equal(forward.status, 'AVAILABLE');
  assert.equal(forward.traveledDistanceM, 20);
});

/* -------------------------------------------------------------------------- */
/* Closed reasons, freshness and stale routes                                */
/* -------------------------------------------------------------------------- */

test('closed ride/vehicle/tick reasons and progress isolation', () => {
  const { eta, lifecycle, ride } = createSimpleEta();
  const staleTickRide = fakeRide({ updatedTick: 100 });
  const rideTickEnv = createSimpleEta({ ride: staleTickRide });
  const rideTickStale = rideTickEnv.eta.evaluate(observation({ tick: 50, x: 5, z: 0 }));
  assert.equal(rideTickStale.status, 'UNAVAILABLE');
  assert.equal(rideTickStale.reason, 'STALE_TICK');
  assert.equal(rideTickStale.detail, 'RIDE_TICK');
  assert.equal(rideTickStale.etaSeconds, null);

  // Lifecycle tick ahead of observation is stale.
  const lifecycleEnv = createSimpleEta({ lifecycleTick: 20 });
  const lifecycleInitial = lifecycleEnv.eta.evaluate(observation({ tick: 20, x: 5, z: 0 }));
  assert.equal(lifecycleInitial.status, 'AVAILABLE');
  lifecycleEnv.lifecycle.setTick(30);
  const lifecycleStale = lifecycleEnv.eta.evaluate(observation({ tick: 25, x: 6, z: 0 }));
  assert.equal(lifecycleStale.reason, 'STALE_TICK');
  assert.equal(lifecycleStale.detail, 'LIFECYCLE_TICK');
  assert.equal(lifecycleEnv.eta.tick(), 20);

  // Module last observed tick never goes backwards.
  const first = eta.evaluate(observation({ tick: 10, x: 10, z: 0 }));
  assert.equal(first.status, 'AVAILABLE');
  const stale = eta.evaluate(observation({ tick: 9, x: 15, z: 0 }));
  assert.equal(stale.status, 'UNAVAILABLE');
  assert.equal(stale.reason, 'STALE_TICK');
  assert.equal(stale.detail, 'MODULE_TICK');
  assert.equal(stale.etaSeconds, null);
  assert.equal(eta.tick(), 10);
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 10);

  // Wrong ride.
  const wrongRide = eta.evaluate(observation({ tick: 11, rideId: 'ride-missing', x: 15, z: 0 }));
  assert.equal(wrongRide.status, 'UNAVAILABLE');
  assert.equal(wrongRide.reason, 'WRONG_RIDE');
  assert.equal(wrongRide.requestId, null);
  assert.equal(wrongRide.etaSeconds, null);
  assert.equal(wrongRide.remainingDistanceM, null);
  assert.equal(eta.stats().counters.wrongRides, 1);

  // Foreign vehicle is refused without mutating another ride's progress.
  const foreign = eta.evaluate(observation({
    tick: 12,
    taxiId: 'taxi-foreign',
    x: 20,
    z: 0,
  }));
  assert.equal(foreign.status, 'UNAVAILABLE');
  assert.equal(foreign.reason, 'FOREIGN_VEHICLE');
  assert.equal(foreign.state, RIDE_STATES.TO_PICKUP);
  assert.equal(foreign.etaSeconds, null);
  assert.equal(foreign.totalDistanceM, null);
  assert.equal(eta.getEstimate('ride-1').traveledDistanceM, 10);

  // Claimed vehicle still continues from its certified progress.
  const resumed = eta.evaluate(observation({ tick: 13, x: 15, z: 0 }));
  assert.equal(resumed.status, 'AVAILABLE');
  assert.equal(resumed.traveledDistanceM, 15);

  // Terminal ride releases active estimate but retains bounded last estimate.
  lifecycle.setRide(ride.rideId, {
    ...ride,
    state: RIDE_STATES.CANCELLED,
    terminal: true,
    updatedTick: 13,
    terminalReason: 'PLAYER_CANCELLED',
  });
  const terminal = eta.evaluate(observation({ tick: 14, x: 25, z: 0 }));
  assert.equal(terminal.status, 'UNAVAILABLE');
  assert.equal(terminal.reason, 'RIDE_TERMINAL');
  assert.equal(terminal.etaSeconds, null);
  assert.equal(terminal.totalDistanceM, null);
  assert.equal(terminal.progressFraction, null);
  assert.equal(eta.getEstimate('ride-1'), null);
  assert.equal(eta.lastEstimate('ride-1').reason, 'RIDE_TERMINAL');
  assert.equal(eta.stats().activeEstimates, 0);
  assert.ok(eta.stats().counters.terminalRides >= 1);
});

test('missing, invalid and disconnected routes produce closed reasons with null route fields', () => {
  const missingRoutes = [
    ['absent', null],
    ['bad-status', makeRoute(['L0', 'L1'], 8, { status: 'BLOCKED' })],
    ['empty-path', makeRoute([], 0)],
    ['unknown-lane', makeRoute(['L0', 'GHOST'], 8)],
    ['non-taxi-lane', makeRoute(['L0', 'CIV'], 8)],
  ];
  for (const [label, pickupRoute] of missingRoutes) {
    const env = createSimpleEta({
      ride: fakeRide({ pickupRoute, tripRoute: pickupRoute }),
    });
    const result = env.eta.evaluate(observation({ tick: 0, x: 5, z: 0 }));
    assert.equal(result.status, 'UNAVAILABLE', label);
    assert.equal(result.reason, 'ROUTE_MISSING', label);
    assert.equal(result.etaSeconds, null, label);
    assert.equal(result.etaMin, null, label);
    assert.equal(result.etaMax, null, label);
    assert.equal(result.remainingDistanceM, null, label);
    assert.equal(result.totalDistanceM, null, label);
    assert.equal(result.traveledDistanceM, null, label);
    assert.equal(result.progressFraction, null, label);
    assert.equal(result.segmentIndex, null, label);
    assert.equal(result.laneId, null, label);
    assert.equal(result.plannedRemainingSeconds, null, label);
    assert.equal(env.eta.stats().activeEstimates, 0, label);
    assert.equal(env.eta.stats().counters.routeMissing, 1, label);
  }

  const invalidRoutes = [
    ['negative-cost', makeRoute(['L0', 'L1'], -1)],
    ['nan-cost', makeRoute(['L0', 'L1'], Number.NaN)],
    ['infinite-cost', makeRoute(['L0', 'L1'], Number.POSITIVE_INFINITY)],
    ['zero-cost-multi-lane', makeRoute(['L0', 'L1'], 0)],
  ];
  for (const [label, pickupRoute] of invalidRoutes) {
    const env = createSimpleEta({
      ride: fakeRide({ pickupRoute, tripRoute: pickupRoute }),
    });
    const result = env.eta.evaluate(observation({ tick: 0, x: 5, z: 0 }));
    assert.equal(result.status, 'UNAVAILABLE', label);
    assert.equal(result.reason, 'ROUTE_INVALID', label);
    assert.equal(result.etaSeconds, null, label);
    assert.equal(result.remainingDistanceM, null, label);
    assert.equal(env.eta.stats().counters.routeInvalid, 1, label);
  }

  // Geometry without planned time: wrapper lane with zero lengthM.
  const zeroGeometryGraph = {
    lane(laneId) {
      const base = BASIC_GRAPH.lane(laneId);
      if (base !== null && laneId === 'L1') {
        return { ...base, lengthM: 0 };
      }
      return base;
    },
    locateLane: BASIC_GRAPH.locateLane,
    projectOnLane: BASIC_GRAPH.projectOnLane,
    connection: BASIC_GRAPH.connection,
  };
  const geometryEnv = createSimpleEta({ graph: zeroGeometryGraph });
  const geometryInvalid = geometryEnv.eta.evaluate(observation({ tick: 0, x: 5, z: 0 }));
  assert.equal(geometryInvalid.reason, 'ROUTE_INVALID');
  assert.equal(geometryInvalid.detail, 'LANE_GEOMETRY');
  assert.equal(geometryInvalid.etaSeconds, null);

  // Disconnected lane sequence is stale.
  const disconnectedGraph = makeGraph(
    [
      lane('L0', [0, 0, 0], [20, 0, 0]),
      lane('L1', [20, 0, 0], [40, 0, 0]),
    ],
    [],
  );
  const disconnectedEnv = createSimpleEta({ graph: disconnectedGraph });
  const disconnected = disconnectedEnv.eta.evaluate(observation({ tick: 0, x: 5, z: 0 }));
  assert.equal(disconnected.status, 'UNAVAILABLE');
  assert.equal(disconnected.reason, 'ROUTE_STALE');
  assert.equal(disconnected.detail, 'LANE_SEQUENCE_DISCONNECTED');
  assert.equal(disconnected.etaSeconds, null);
  assert.equal(disconnected.remainingDistanceM, null);
});

test('real planner route goes ROUTE_STALE after replanning signature changes', () => {
  const fixture = createRealFixture();
  const eta = createEtaProgress({
    lifecycle: fixture.lifecycle,
    graph: fixture.graph,
    planner: fixture.planner,
    serviceZones: fixture.zones,
  });
  // E0 runs from [0,0,40] to [0,0,20]: midpoint is [0,0,30].
  const first = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 0,
    x: 0,
    z: 30,
  }));
  assert.equal(first.status, 'AVAILABLE');
  assert.equal(first.stage, 'PICKUP');
  assert.ok(first.etaSeconds > 0);
  assert.ok(first.totalDistanceM > 0);

  // Any later planner input change yields explicit ROUTE_STALE with null route fields.
  fixture.planner.setTrafficSeconds({ A0: 3 });
  const stale = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 1,
    x: 0,
    z: 28,
  }));
  assert.equal(stale.status, 'UNAVAILABLE');
  assert.equal(stale.reason, 'ROUTE_STALE');
  assert.equal(stale.detail, 'PLANNER_SIGNATURE_CHANGED');
  assert.equal(stale.etaSeconds, null);
  assert.equal(stale.etaMin, null);
  assert.equal(stale.etaMax, null);
  assert.equal(stale.remainingDistanceM, null);
  assert.equal(stale.totalDistanceM, null);
  assert.equal(stale.progressFraction, null);
  assert.equal(stale.routeCostSeconds, null);
  assert.ok(eta.stats().counters.replansDetected >= 1);

  // Version change is also detected.
  const versionFixture = createRealFixture();
  const versionEta = createEtaProgress({
    lifecycle: versionFixture.lifecycle,
    graph: versionFixture.graph,
    planner: versionFixture.planner,
    serviceZones: versionFixture.zones,
  });
  const before = versionEta.evaluate(observation({
    rideId: versionFixture.rideId,
    taxiId: versionFixture.taxiId,
    tick: 0,
    x: 0,
    z: 30,
  }));
  assert.equal(before.status, 'AVAILABLE');
  versionFixture.planner.setVersions({ graphVersion: 'graph-v2' });
  const afterVersion = versionEta.evaluate(observation({
    rideId: versionFixture.rideId,
    taxiId: versionFixture.taxiId,
    tick: 1,
    x: 0,
    z: 28,
  }));
  assert.equal(afterVersion.reason, 'ROUTE_STALE');
  assert.equal(afterVersion.detail, 'PLANNER_SIGNATURE_CHANGED');
});

test('stage load requery detects blocked, changed-cost and stale-route planner states', () => {
  // Version/signature change between assignment and stage load is stale.
  const signatureFixture = createRealFixture();
  signatureFixture.planner.setVersions({ graphVersion: 'graph-v2' });
  const signatureEta = createEtaProgress({
    lifecycle: signatureFixture.lifecycle,
    graph: signatureFixture.graph,
    planner: signatureFixture.planner,
    serviceZones: signatureFixture.zones,
  });
  const signatureResult = signatureEta.evaluate(observation({
    rideId: signatureFixture.rideId,
    taxiId: signatureFixture.taxiId,
    tick: 0,
    x: 0,
    z: 30,
  }));
  assert.equal(signatureResult.status, 'UNAVAILABLE');
  assert.equal(signatureResult.reason, 'ROUTE_STALE');
  assert.equal(signatureResult.detail, 'ROUTE_SIGNATURE_CHANGED');
  assert.equal(signatureResult.etaSeconds, null);
  assert.equal(signatureResult.remainingDistanceM, null);
  assert.equal(signatureEta.stats().activeEstimates, 0);

  // Blocked pickup route at fresh stage load => ROUTE_STALE.
  const blockedFixture = createRealFixture();
  blockedFixture.planner.setBlocked(['A0']);
  const blockedEta = createEtaProgress({
    lifecycle: blockedFixture.lifecycle,
    graph: blockedFixture.graph,
    planner: blockedFixture.planner,
    serviceZones: blockedFixture.zones,
  });
  const blockedResult = blockedEta.evaluate(observation({
    rideId: blockedFixture.rideId,
    taxiId: blockedFixture.taxiId,
    tick: 0,
    x: 0,
    z: 30,
  }));
  assert.equal(blockedResult.status, 'UNAVAILABLE');
  assert.equal(blockedResult.reason, 'ROUTE_STALE');
  assert.equal(blockedResult.detail, 'PLAN_BLOCKED');
  assert.equal(blockedResult.etaSeconds, null);
  assert.equal(blockedResult.remainingDistanceM, null);
  assert.equal(blockedEta.stats().activeEstimates, 0);

  // Changed route cost on load => ROUTE_STALE / PLAN_COST_CHANGED.
  const costFixture = createRealFixture();
  const pathLane = costFixture.pickupRoute.path[0];
  costFixture.planner.setTrafficSeconds({ [pathLane]: 4 });
  const costEta = createEtaProgress({
    lifecycle: costFixture.lifecycle,
    graph: costFixture.graph,
    planner: costFixture.planner,
    serviceZones: costFixture.zones,
  });
  const costResult = costEta.evaluate(observation({
    rideId: costFixture.rideId,
    taxiId: costFixture.taxiId,
    tick: 0,
    x: costFixture.graph.lane(pathLane).points[0][0],
    z: costFixture.graph.lane(pathLane).points[0][2] + 1,
  }));
  assert.equal(costResult.status, 'UNAVAILABLE');
  assert.equal(costResult.reason, 'ROUTE_STALE');
  assert.equal(costResult.detail, 'PLAN_COST_CHANGED');
  assert.equal(costResult.etaSeconds, null);

  // Non-READY planner result for exact stage is stale even if route object looks valid.
  const route = makeRoute(['L0', 'L1'], 8);
  const stub = makeStubPlanner({ status: 'UNREACHABLE', path: null, costSeconds: Infinity });
  const env = createSimpleEta({ route, planner: stub });
  const unresolved = env.eta.evaluate(observation({ tick: 0, x: 5, z: 0 }));
  assert.equal(unresolved.reason, 'ROUTE_STALE');
  assert.equal(unresolved.detail, 'PLAN_UNREACHABLE');
  assert.equal(stub.calls.length, 1);
  assert.deepEqual(stub.calls[0], {
    origin: 'L0',
    destination: { zoneId: PICKUP_ZONE },
    access: 'TAXI',
  });
});

/* -------------------------------------------------------------------------- */
/* Arrival, real lifecycle stages, reference duration, reset and bounds       */
/* -------------------------------------------------------------------------- */

test('PICKUP/DROPOFF arrival reports ARRIVED without inventing a route', () => {
  for (const [state, expectedStage, detail] of [
    [RIDE_STATES.PICKUP, 'PICKUP', 'AT_PICKUP'],
    [RIDE_STATES.DROPOFF, 'DROPOFF', 'AT_DROPOFF'],
  ]) {
    const ride = fakeRide({
      state,
      pickupRoute: state === RIDE_STATES.PICKUP ? null : makeRoute(['L0', 'L1'], 8),
      tripRoute: state === RIDE_STATES.DROPOFF ? null : makeRoute(['L0', 'L1'], 8),
    });
    const env = createSimpleEta({ ride });
    const result = env.eta.evaluate(observation({ tick: 0, x: 999, z: 999, speedMps: 3 }));
    assert.equal(result.status, 'ARRIVED');
    assert.equal(result.reason, null);
    assert.equal(result.state, state);
    assert.equal(result.stage, expectedStage);
    assert.equal(result.detail, detail);
    assert.equal(result.etaSeconds, 0);
    assert.equal(result.etaMin, 0);
    assert.equal(result.etaMax, 0);
    assert.equal(result.plannedRemainingSeconds, 0);
    assert.equal(result.remainingDistanceM, 0);
    assert.equal(result.progressFraction, 1);
    assert.equal(result.totalDistanceM, null);
    assert.equal(result.traveledDistanceM, null);
    assert.equal(result.segmentIndex, null);
    assert.equal(result.laneId, null);
    assert.equal(result.segmentKind, null);
    assert.equal(result.observedSpeedMps, 3);
    assert.equal(env.eta.stats().activeEstimates, 0);
    assert.equal(env.eta.lastEstimate('ride-1').status, 'ARRIVED');
  }
});

test('real FSM stage progression resets progress, reports ARRIVED and releases on terminal', () => {
  const fixture = createRealFixture();
  const eta = createEtaProgress({
    lifecycle: fixture.lifecycle,
    graph: fixture.graph,
    planner: fixture.planner,
    serviceZones: fixture.zones,
  });
  const pickup = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 0,
    x: 0,
    z: 30,
  }));
  assert.equal(pickup.status, 'AVAILABLE');
  assert.equal(pickup.stage, 'PICKUP');
  const pickupProgress = pickup.progressFraction;
  assert.ok(pickupProgress > 0);

  const referencePickup = eta.referenceDuration(fixture.rideId);
  assert.equal(referencePickup.stage, 'PICKUP');
  assert.equal(referencePickup.pickupCostSeconds, fixture.pickupCostSeconds);
  assert.equal(referencePickup.tripCostSeconds, fixture.tripCostSeconds);
  assert.equal(referencePickup.totalCostSeconds, fixture.pickupCostSeconds + fixture.tripCostSeconds);
  assert.equal(referencePickup.stageCostSeconds, fixture.pickupCostSeconds);

  // Arrive at pickup: state PICKUP reports ARRIVED and releases active pickup estimate.
  fixture.lifecycle.applyEvent({
    rideId: fixture.rideId,
    event: 'ARRIVED_PICKUP',
    eventId: 'arrived-pickup',
    tick: 10,
  });
  const arrivedPickup = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 10,
    x: 0,
    z: 30,
  }));
  assert.equal(arrivedPickup.status, 'ARRIVED');
  assert.equal(arrivedPickup.state, RIDE_STATES.PICKUP);
  assert.equal(arrivedPickup.etaSeconds, 0);
  assert.equal(arrivedPickup.progressFraction, 1);
  assert.equal(eta.getEstimate(fixture.rideId), null);

  // Complete pickup -> TO_DROPOFF loads the real trip route from pickup zone anchor.
  fixture.lifecycle.applyEvent({
    rideId: fixture.rideId,
    event: 'PICKUP_COMPLETE',
    eventId: 'pickup-complete',
    tick: 20,
  });
  const tripStart = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 20,
    x: 20,
    z: 0,
  }));
  assert.equal(tripStart.status, 'AVAILABLE');
  assert.equal(tripStart.stage, 'DROPOFF');
  assert.equal(tripStart.routeCostSeconds, fixture.tripRoute.costSeconds);
  const expectedTripDistance = fixture.tripRoute.path
    .reduce((total, laneId) => total + fixture.graph.lane(laneId).lengthM, 0);
  assert.equal(tripStart.totalDistanceM, expectedTripDistance);
  // A0 is 40 m at 10 m/s; x=20 is halfway along A0.
  const expectedTraveled = 20;
  assert.equal(tripStart.traveledDistanceM, expectedTraveled);
  assert.equal(tripStart.remainingDistanceM, expectedTripDistance - expectedTraveled);
  assert.equal(tripStart.laneId, 'A0');
  assertClose(tripStart.segmentProgress, 0.5, 1e-12);

  const referenceTrip = eta.referenceDuration(fixture.rideId);
  assert.equal(referenceTrip.stage, 'DROPOFF');
  assert.equal(referenceTrip.stageCostSeconds, fixture.tripCostSeconds);

  // Arrive at dropoff -> DROPOFF ARRIVED; complete -> terminal releases route/progress.
  fixture.lifecycle.applyEvent({
    rideId: fixture.rideId,
    event: 'ARRIVED_DROPOFF',
    eventId: 'arrived-dropoff',
    tick: 30,
  });
  const arrivedDropoff = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 30,
    x: 40,
    z: 0,
  }));
  assert.equal(arrivedDropoff.status, 'ARRIVED');
  assert.equal(arrivedDropoff.state, RIDE_STATES.DROPOFF);
  assert.equal(arrivedDropoff.stage, 'DROPOFF');
  assert.equal(arrivedDropoff.etaSeconds, 0);
  assert.equal(arrivedDropoff.progressFraction, 1);

  fixture.lifecycle.applyEvent({
    rideId: fixture.rideId,
    event: 'DROPOFF_COMPLETE',
    eventId: 'dropoff-complete',
    tick: 40,
  });
  const terminal = eta.evaluate(observation({
    rideId: fixture.rideId,
    taxiId: fixture.taxiId,
    tick: 40,
    x: 40,
    z: 0,
  }));
  assert.equal(terminal.status, 'UNAVAILABLE');
  assert.equal(terminal.reason, 'RIDE_TERMINAL');
  assert.equal(terminal.etaSeconds, null);
  assert.equal(terminal.remainingDistanceM, null);
  assert.equal(terminal.progressFraction, null);
  assert.equal(eta.getEstimate(fixture.rideId), null);
  assert.equal(eta.lastEstimate(fixture.rideId).reason, 'RIDE_TERMINAL');
  assert.equal(eta.referenceDuration(fixture.rideId).stage, null);
  assert.equal(eta.referenceDuration(fixture.rideId).stageCostSeconds, null);
  assert.equal(eta.referenceDuration('ride-missing'), null);
});

test('active estimate cap, bounded last estimates, reset and dispose', () => {
  // 65 independent rides exceed the 64 active estimate cap.
  const rides = {};
  const laneRoute = makeRoute(['L0'], 2);
  for (let index = 0; index < 65; index += 1) {
    const rideId = `ride-${String(index).padStart(3, '0')}`;
    rides[rideId] = fakeRide({
      rideId,
      requestId: `req-${index}`,
      pickupRoute: laneRoute,
      tripRoute: laneRoute,
    });
  }
  const lifecycle = makeFakeLifecycle(rides);
  const planner = makeStubPlanner(laneRoute);
  const eta = createEtaProgress({
    lifecycle: lifecycle.port,
    graph: BASIC_GRAPH,
    planner,
    tick: 0,
  });
  for (let index = 0; index < 64; index += 1) {
    const rideId = `ride-${String(index).padStart(3, '0')}`;
    const result = eta.evaluate(observation({ rideId, taxiId: 'taxi-1', tick: 0, x: 5, z: 0 }));
    assert.equal(result.status, 'AVAILABLE');
  }
  assert.equal(eta.stats().activeEstimates, 64);
  expectEtaError(
    () => eta.evaluate(observation({ rideId: 'ride-064', taxiId: 'taxi-1', tick: 0, x: 5, z: 0 })),
    ETA_PROGRESS_ERROR_REASONS.ACTIVE_LIMIT,
  );
  // Terminal state releases a slot so the next ride can load.
  const firstRide = rides['ride-000'];
  lifecycle.setRide(firstRide.rideId, { ...firstRide, state: RIDE_STATES.FAILED, terminal: true });
  const terminal = eta.evaluate(observation({
    rideId: firstRide.rideId, taxiId: 'taxi-1', tick: 0, x: 5, z: 0,
  }));
  assert.equal(terminal.reason, 'RIDE_TERMINAL');
  assert.equal(eta.stats().activeEstimates, 63);
  const nowFits = eta.evaluate(observation({
    rideId: 'ride-064', taxiId: 'taxi-1', tick: 0, x: 5, z: 0,
  }));
  assert.equal(nowFits.status, 'AVAILABLE');
  assert.equal(eta.stats().activeEstimates, 64);

  // 129 route-missing rides produce bounded last-estimate retention (128).
  const boundedRides = {};
  for (let index = 0; index < 129; index += 1) {
    const rideId = `stored-${String(index).padStart(3, '0')}`;
    boundedRides[rideId] = fakeRide({
      rideId,
      requestId: `req-stored-${index}`,
      pickupRoute: null,
      tripRoute: null,
      pickupCostSeconds: 0,
      tripCostSeconds: 0,
      totalCostSeconds: 0,
    });
  }
  const boundedLifecycle = makeFakeLifecycle(boundedRides);
  const boundedEta = createEtaProgress({
    lifecycle: boundedLifecycle.port,
    graph: BASIC_GRAPH,
    planner: makeStubPlanner(null),
  });
  for (let index = 0; index < 129; index += 1) {
    const rideId = `stored-${String(index).padStart(3, '0')}`;
    const result = boundedEta.evaluate(observation({
      rideId, taxiId: 'taxi-1', tick: 0, x: 5, z: 0,
    }));
    assert.equal(result.reason, 'ROUTE_MISSING');
  }
  assert.equal(boundedEta.stats().lastEstimates, 128);
  assert.equal(boundedEta.stats().counters.droppedLastEstimates, 1);
  assert.equal(boundedEta.lastEstimate('stored-000'), null);
  assert.equal(boundedEta.lastEstimate('stored-128').reason, 'ROUTE_MISSING');
  assert.equal(boundedEta.lastEstimates().length, 128);
  assert.equal(boundedEta.lastEstimates()[0].rideId, 'stored-001');

  // Reset clears estimates/last/tick, restores initial service state and rebases signatures.
  const resetEnv = createSimpleEta({
    etaOptions: { serviceState: ETA_SERVICE_STATES.CONGESTED, tick: 12 },
  });
  resetEnv.eta.setServiceState(ETA_SERVICE_STATES.BLOCKED);
  resetEnv.eta.evaluate(observation({
    tick: 12, x: 10, z: 0, serviceState: 'FREE_FLOW',
  }));
  resetEnv.planner.setSignature('trafficSignature', 'trf:changed');
  const reset = resetEnv.eta.reset({ tick: 5, preserveStats: true });
  assert.equal(reset.tick, 5);
  assert.equal(reset.clearedEstimates, 1);
  assert.equal(reset.clearedLastEstimates, 1);
  assert.equal(reset.serviceState, ETA_SERVICE_STATES.CONGESTED);
  assert.equal(reset.signatures.trafficSignature, 'trf:changed');
  assert.equal(resetEnv.eta.tick(), 5);
  assert.equal(resetEnv.eta.serviceState(), ETA_SERVICE_STATES.CONGESTED);
  assert.equal(resetEnv.eta.baselineSignatures().trafficSignature, 'trf:changed');
  assert.equal(resetEnv.eta.getEstimate('ride-1'), null);
  assert.equal(resetEnv.eta.lastEstimate('ride-1'), null);
  assert.ok(resetEnv.eta.stats().counters.evaluations >= 1);
  assert.equal(resetEnv.eta.stats().counters.resets, 1);
  // A route assigned under the rebased planner signatures loads normally.
  const replannedRoute = { ...resetEnv.route, trafficSignature: 'trf:changed' };
  resetEnv.lifecycle.setRide('ride-1', {
    ...resetEnv.ride,
    pickupRoute: replannedRoute,
    tripRoute: replannedRoute,
  });
  const afterReset = resetEnv.eta.evaluate(observation({ tick: 5, x: 5, z: 0 }));
  assert.equal(afterReset.status, 'AVAILABLE');
  assert.equal(afterReset.serviceState, 'CONGESTED');
  assert.equal(afterReset.traveledDistanceM, 5);

  const fullReset = resetEnv.eta.reset();
  assert.equal(fullReset.tick, 0);
  assert.equal(fullReset.preserveStats, false);
  assert.equal(resetEnv.eta.stats().counters.evaluations, 0);
  assert.equal(resetEnv.eta.stats().counters.resets, 1);

  // Dispose is idempotent, clears state and refuses further calls with closed reason.
  resetEnv.eta.dispose();
  resetEnv.eta.dispose();
  assert.equal(resetEnv.eta.tick(), 0);
  assert.equal(resetEnv.eta.stats().disposed, true);
  assert.equal(resetEnv.eta.getEstimate('ride-1'), null);
  assert.equal(resetEnv.eta.lastEstimate('ride-1'), null);
  assert.deepEqual(resetEnv.eta.lastEstimates(), []);
  assert.equal(resetEnv.eta.referenceDuration('ride-1'), null);
  assert.equal(resetEnv.eta.serviceState(), null);
  expectEtaError(
    () => resetEnv.eta.evaluate(observation({ tick: 6, x: 5, z: 0 })),
    ETA_PROGRESS_ERROR_REASONS.DISPOSED,
  );
  expectEtaError(
    () => resetEnv.eta.reset(),
    ETA_PROGRESS_ERROR_REASONS.DISPOSED,
  );
});

test('same routes, ticks and facts produce deterministic byte-identical results', () => {
  function runScenario() {
    const fixture = createRealFixture();
    const eta = createEtaProgress({
      lifecycle: fixture.lifecycle,
      graph: fixture.graph,
      planner: fixture.planner,
      serviceZones: fixture.zones,
    });
    const results = [];
    results.push(eta.evaluate(observation({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      tick: 0,
      x: 0,
      z: 30,
      speedMps: 4,
    })));
    results.push(eta.evaluate(observation({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      tick: 6,
      x: 0,
      z: 26,
      speedMps: 6,
      serviceState: ETA_SERVICE_STATES.CONGESTED,
    })));
    results.push(eta.evaluate(observation({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      tick: 12,
      x: 1000,
      z: 1000,
    })));
    results.push(eta.evaluate(observation({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      tick: 18,
      x: 0,
      z: 30,
      serviceState: ETA_SERVICE_STATES.BLOCKED,
    })));
    eta.setServiceState(ETA_SERVICE_STATES.FREE_FLOW);
    fixture.planner.setTrafficSeconds({ A0: 2 });
    results.push(eta.evaluate(observation({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      tick: 24,
      x: 0,
      z: 24,
    })));
    return {
      results,
      estimate: eta.getEstimate(fixture.rideId),
      last: eta.lastEstimate(fixture.rideId),
      lastAll: eta.lastEstimates(),
      stats: eta.stats(),
      reference: eta.referenceDuration(fixture.rideId),
      signatures: eta.signatures(),
      baseline: eta.baselineSignatures(),
      routePickup: fixture.pickupRoute,
      routeTrip: fixture.tripRoute,
    };
  }
  const first = assertDeterministic(runScenario, 'eta-progress scenario');
  assert.equal(first.results[0].status, 'AVAILABLE');
  assert.equal(first.results[1].status, 'AVAILABLE');
  assert.equal(first.results[2].reason, 'POSITION_INVALID');
  assert.equal(first.results[3].reason, 'SERVICE_BLOCKED');
  assert.equal(first.results[4].reason, 'ROUTE_STALE');
  assert.equal(canonicalJSON(runScenario()), canonicalJSON(first));
});
