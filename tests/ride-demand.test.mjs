/**
 * Deterministic tests for PBI 314: ride demand schedule/plan, stable semantic
 * request IDs, pre-allocation validation over service zones and route planner,
 * bounded FIFO queue with REJECT_NEWEST overflow, closed rejection reasons,
 * monotonic tick advance, reset/dispose and pure frozen data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RIDE_DEMAND_PLAN,
  RIDE_DEMAND_DEFAULTS,
  RIDE_DEMAND_DEFAULT_LEVELS,
  RIDE_DEMAND_LEVELS,
  RIDE_DEMAND_LIMITS,
  RIDE_DEMAND_OVERFLOW_POLICY,
  RIDE_DEMAND_REJECTION_REASONS,
  RIDE_DEMAND_REQUEST_STATES,
  RIDE_DEMAND_SCHEMA_VERSION,
  RIDE_DEMAND_UNITS,
  RIDE_DEMAND_VALIDATION_STATUSES,
  RIDE_DEMAND_VERSION,
  createDefaultRideDemandPlan,
  createRideDemand,
  rideRequestId,
  rideRequestSpawnTick,
} from '../src/sim/ride-demand.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const CUSTOM_BOUNDS = Object.freeze({ minX: -10, maxX: 60, minZ: -10, maxZ: 80 });

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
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
    mapId: 'ride-demand-fixture',
    units: 'SI',
    lanes: [
      lane('A0', [0, 0, 0], [20, 0, 0]),
      lane('A1', [20, 0, 0], [40, 0, 0]),
      lane('B0', [40, 0, 0], [40, 0, 40]),
      lane('C0', [40, 0, 40], [20, 0, 40]),
      lane('D0', [20, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 0]),
      lane('ISO', [0, 0, 60], [20, 0, 60], { access: ['TAXI'] }),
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

function customZones() {
  return [
    authoredZone(
      'zone:test:pickup-a',
      'PICKUP',
      'A0',
      [10, 0, 0],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
    ),
    authoredZone(
      'zone:test:dropoff-b',
      'DROPOFF',
      'A1',
      [30, 0, 0],
      [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]],
    ),
    authoredZone(
      'zone:test:both-c',
      'BOTH',
      'C0',
      [30, 0, 40],
      [[27, 38.5], [33, 38.5], [33, 41.5], [27, 41.5]],
    ),
    authoredZone(
      'zone:test:pickup-d',
      'PICKUP',
      'D0',
      [10, 0, 40],
      [[7, 38.5], [13, 38.5], [13, 41.5], [7, 41.5]],
    ),
    authoredZone(
      'zone:test:dropoff-e',
      'DROPOFF',
      'E0',
      [0, 0, 20],
      [[-1.5, 17], [1.5, 17], [1.5, 23], [-1.5, 23]],
    ),
  ];
}

function customZoneDomain(options = {}) {
  return createServiceZones({
    map: customMap(),
    zones: customZones(),
    worldBounds: CUSTOM_BOUNDS,
    ...options,
  });
}

function makePlan(windows, overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    scenarioId: 'scenario-314',
    domainId: 'domain-314',
    seed: 20261217,
    namespace: 'test',
    windows,
    ...overrides,
  };
}

function makeWindow(overrides = {}) {
  return {
    windowId: 'w:test',
    startTick: 0,
    endTick: 120,
    demandLevel: 'NORMAL',
    requestCount: 1,
    originZoneId: null,
    destinationZoneId: null,
    ...overrides,
  };
}

function makeFakeZones(zones) {
  const byId = new Map(zones.map((zone) => [zone.zoneId, zone]));
  return {
    zones: () => zones,
    zone: (zoneId) => byId.get(zoneId) ?? null,
  };
}

function readyPlanner() {
  const calls = [];
  return {
    calls,
    findRoute(request) {
      calls.push(request);
      return {
        status: 'READY',
        path: ['A0', 'A1'],
        laneCount: 2,
        costSeconds: 12.5,
        distanceM: 40,
        graphVersion: 'map-test',
        costVersion: 'route-cost-v1',
      };
    },
  };
}

test('ride demand constants, defaults and default plan expose the documented live schedule', () => {
  assert.equal(RIDE_DEMAND_VERSION, '314-ride-demand-v1');
  assert.equal(RIDE_DEMAND_SCHEMA_VERSION, 1);
  assert.equal(RIDE_DEMAND_UNITS, 'SI');
  assert.deepEqual(RIDE_DEMAND_LEVELS, ['LOW', 'NORMAL', 'HIGH']);
  assert.deepEqual(RIDE_DEMAND_DEFAULT_LEVELS, ['LOW', 'NORMAL', 'HIGH', 'NORMAL']);
  assert.equal(RIDE_DEMAND_OVERFLOW_POLICY, 'REJECT_NEWEST');
  assert.equal(RIDE_DEMAND_DEFAULTS.firstSpawnTick, 120);
  assert.equal(RIDE_DEMAND_DEFAULTS.windowCount, 8);
  assert.equal(RIDE_DEMAND_DEFAULTS.requestsPerWindow, 8);
  assert.equal(RIDE_DEMAND_DEFAULTS.windowSpanTicks, 120);
  assert.equal(RIDE_DEMAND_DEFAULTS.queueLimit, 64);
  assert.equal(RIDE_DEMAND_DEFAULTS.dispatchCadenceTicks, 12);
  assert.equal(RIDE_DEMAND_DEFAULTS.assignmentsPerStep, 2);
  assert.equal(RIDE_DEMAND_DEFAULTS.routeSearchesPerStep, 128);
  assert.equal(RIDE_DEMAND_LIMITS.maxWindows, 256);
  assert.equal(RIDE_DEMAND_LIMITS.maxRequestsPerPlan, 1024);
  assert.equal(RIDE_DEMAND_LIMITS.maxRequestsPerWindow, 256);
  assert.equal(RIDE_DEMAND_LIMITS.maxQueued, 64);
  assert.equal(RIDE_DEMAND_LIMITS.maxRequestIdCodeUnits, 256);
  assert.equal(RIDE_DEMAND_LIMITS.maxWindowIdCodeUnits, 64);
  assert.deepEqual(
    Object.values(RIDE_DEMAND_REJECTION_REASONS),
    ['INVALID_REQUEST', 'QUEUE_OVERFLOW'],
  );
  assert.deepEqual(
    Object.values(RIDE_DEMAND_VALIDATION_STATUSES),
    [
      'READY',
      'UNKNOWN_ORIGIN',
      'UNKNOWN_DESTINATION',
      'NOT_PICKUP_ZONE',
      'NOT_DROPOFF_ZONE',
      'ACCESS_MISMATCH',
      'SAME_ZONE',
      'NO_ROUTE',
    ],
  );
  assert.deepEqual(
    Object.values(RIDE_DEMAND_REQUEST_STATES),
    [
      'SCHEDULED',
      'PENDING',
      'ASSIGNED',
      'RELEASED',
      'REJECTED_INVALID',
      'REJECTED_QUEUE',
      'REJECTED_NO_ROUTE',
    ],
  );
  assert.ok(Object.isFrozen(RIDE_DEMAND_DEFAULTS));
  assert.ok(Object.isFrozen(RIDE_DEMAND_LEVELS));
  assert.ok(Object.isFrozen(RIDE_DEMAND_DEFAULT_LEVELS));

  const plan = createDefaultRideDemandPlan();
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.windows));
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.units, 'SI');
  assert.equal(plan.windows.length, 8);
  assert.equal(plan.windows.reduce((sum, window) => sum + window.requestCount, 0), 64);
  assert.deepEqual(
    plan.windows.map((window) => window.startTick),
    [120, 240, 360, 480, 600, 720, 840, 960],
  );
  assert.ok(plan.windows.every((window) => window.endTick - window.startTick === 120));
  assert.ok(plan.windows.every((window) => window.originZoneId === null));
  assert.ok(plan.windows.every((window) => window.destinationZoneId === null));
  assert.deepEqual(
    plan.windows.map((window) => window.demandLevel),
    ['LOW', 'NORMAL', 'HIGH', 'NORMAL', 'LOW', 'NORMAL', 'HIGH', 'NORMAL'],
  );
  const levelsSeen = new Set(plan.windows.map((window) => window.demandLevel));
  assert.deepEqual([...levelsSeen].sort(), ['HIGH', 'LOW', 'NORMAL']);
  const windowIds = plan.windows.map((window) => window.windowId);
  assert.equal(new Set(windowIds).size, windowIds.length);
  assert.ok(windowIds.every((id) => id.length <= 64 && id.startsWith('live:demand:')));
  assertCanonicalEqual(DEFAULT_RIDE_DEMAND_PLAN, plan);

  const custom = createDefaultRideDemandPlan({
    scenarioId: 'custom-scenario',
    domainId: 'custom-domain',
    seed: 42,
    namespace: 'custom',
    windowCount: 2,
    requestsPerWindow: 3,
    firstSpawnTick: 10,
    windowSpanTicks: 20,
    demandLevels: ['HIGH', 'LOW'],
  });
  assert.equal(custom.windows.length, 2);
  assert.equal(custom.windows[0].startTick, 10);
  assert.equal(custom.windows[1].startTick, 30);
  assert.equal(custom.windows[0].demandLevel, 'HIGH');
  assert.equal(custom.windows[1].demandLevel, 'LOW');
  assert.equal(custom.windows[0].requestCount, 3);
});

test('request IDs and spawn tick formula are stable, bounded and deterministic', () => {
  assert.equal(
    rideRequestId('test', 'window:alpha', 0),
    'ride-request:test:window:alpha:r0000',
  );
  assert.equal(
    rideRequestId('test', 'window:alpha', 7),
    'ride-request:test:window:alpha:r0007',
  );
  assert.equal(
    rideRequestId('test', 'window:alpha', 255),
    'ride-request:test:window:alpha:r0255',
  );
  assert.throws(() => rideRequestId('', 'w', 0), /empty/);
  assert.throws(() => rideRequestId('test', 'x'.repeat(65), 0), /exceeds 64/);
  assert.throws(() => rideRequestId('test', 'w', -1), /within 0/);
  assert.throws(() => rideRequestId('test', 'w', 1.5), /integer/);
  assert.throws(() => rideRequestId('test', 'w\n', 0), /control characters/);
  assert.throws(
    () => rideRequestId('n'.repeat(240), 'w'.repeat(20), 0),
    /exceeds 256/,
  );

  // q = 15, r = 0 for span 120 / count 8.
  assert.deepEqual(
    Array.from({ length: 8 }, (_, ordinal) => rideRequestSpawnTick(120, 240, 8, ordinal)),
    [120, 135, 150, 165, 180, 195, 210, 225],
  );
  // q = 6, r = 2 for span 20 / count 3 -> 0, 7, 14.
  assert.deepEqual(
    Array.from({ length: 3 }, (_, ordinal) => rideRequestSpawnTick(0, 20, 3, ordinal)),
    [0, 7, 14],
  );
  // Object-form schedule helper uses the same formula.
  assert.equal(
    rideRequestSpawnTick({ startTick: 120, endTick: 240, requestCount: 8 }, 3),
    165,
  );
  // span < count clamps to span - 1.
  assert.deepEqual(
    Array.from({ length: 4 }, (_, ordinal) => rideRequestSpawnTick(10, 12, 4, ordinal)),
    [10, 11, 11, 11],
  );
  assert.throws(() => rideRequestSpawnTick(10, 10, 1, 0), /greater than startTick/);
  assert.throws(() => rideRequestSpawnTick(10, 20, 0, 0), /within 1/);
  assert.throws(() => rideRequestSpawnTick(10, 20, 2, 2), /within 0/);
});

test('default demand plan validates against real zones, spawns at tick 120 and preserves FIFO order', () => {
  const plan = createDefaultRideDemandPlan({ seed: 3142026 });
  const demand = createRideDemand(plan, { tick: 0 });
  assert.equal(demand.requests().length, 64);
  assert.equal(demand.pending().length, 0);
  assert.equal(demand.stats().scheduled, 64);
  assert.equal(demand.stats().planned, 64);
  assert.equal(demand.stats().requests, 64);
  assert.equal(demand.stats().valid, 64);
  assert.equal(demand.stats().invalid, 0);
  assert.equal(demand.stats().invalidRejected, 0);
  assert.equal(demand.stats().routeSearches, 64);
  assert.equal(demand.rejections().length, 0);
  const firstWindowIds = [];
  for (const request of demand.requests()) {
    assert.equal(Object.hasOwn(request, 'taxiId'), false);
    assert.equal(Object.hasOwn(request, 'rideId'), false);
    assert.equal(Object.hasOwn(request, 'assignmentId'), false);
    assert.equal(request.access, 'TAXI');
    assert.equal(demand.validation(request.requestId).status, 'READY');
    assert.equal(demand.validation(request.requestId).routeStatus, 'READY');
    assert.ok(demand.validation(request.requestId).costSeconds > 0);
    assert.ok(demand.validation(request.requestId).laneCount >= 1);
    assert.notEqual(request.originZoneId, request.destinationZoneId);
    assert.equal(request.demandLevel, request.priority);
  }
  demand.advance(119);
  assert.equal(demand.pending().length, 0);
  assert.equal(demand.stats().scheduled, 64);
  const firstStep = demand.advance(120);
  assert.equal(firstStep.tick, 120);
  assert.equal(firstStep.admitted.length, 1);
  assert.equal(firstStep.pending.length, 1);
  assert.equal(firstStep.overflowed.length, 0);
  assert.equal(demand.pending().length, 1);
  assert.equal(demand.pending()[0].spawnTick, 120);
  assert.equal(demand.pending()[0].requestId, 'ride-request:shuto:live:demand:120:LOW:r0000');
  assert.equal(demand.pending()[0].state, 'PENDING');
  assert.equal(demand.pending()[0].demandLevel, 'LOW');
  demand.advance(225);
  assert.equal(demand.pending().length, 8);
  for (const request of demand.pending()) {
    firstWindowIds.push(request.requestId);
  }
  assert.deepEqual(firstWindowIds, [...firstWindowIds].sort());
  // Idempotent same-tick advance.
  demand.advance(225);
  assert.equal(demand.pending().length, 8);
  assert.deepEqual(demand.pending().map((r) => r.requestId), firstWindowIds);
  // Last plan request spawns before tick 1080; all 64 fit the default queue.
  demand.advance(1080);
  assert.equal(demand.pending().length, 64);
  assert.equal(demand.pending()[64 - 1].spawnTick <= 1080, true);
  const pendingIds = demand.pending().map((request) => request.requestId);
  assert.equal(new Set(pendingIds).size, 64);
  for (let index = 1; index < demand.pending().length; index += 1) {
    const previous = demand.pending()[index - 1];
    const current = demand.pending()[index];
    assert.ok(
      previous.spawnTick < current.spawnTick
      || (previous.spawnTick === current.spawnTick && previous.requestId <= current.requestId),
      'queue must be FIFO ordered by (spawnTick, requestId)',
    );
  }
  assert.equal(demand.stats().pending, 64);
  assert.equal(demand.stats().maxPending, 64);
  assert.equal(demand.stats().overflow, 0);
  assert.equal(demand.stats().consumed, 0);
  assert.equal(demand.snapshot().pending.length, 64);
});

test('same seed/map/windows data produces identical requests and order; window input order does not matter', () => {
  const zones = customZoneDomain();
  const windows = [
    makeWindow({
      windowId: 'w:b', startTick: 0, endTick: 60, requestCount: 3, demandLevel: 'HIGH',
    }),
    makeWindow({
      windowId: 'w:a', startTick: 0, endTick: 60, requestCount: 3, demandLevel: 'LOW',
    }),
    makeWindow({
      windowId: 'w:c', startTick: 60, endTick: 120, requestCount: 2, demandLevel: 'NORMAL',
    }),
  ];
  const planA = makePlan(windows, { seed: 12345 });
  const planB = makePlan([windows[2], windows[0], windows[1]], { seed: 12345 });
  const run = () => {
    const demand = createRideDemand(planA, { serviceZones: zones });
    demand.advance(60);
    demand.dequeue();
    demand.advance(120);
    return demand.snapshot();
  };
  const snapshot = assertDeterministic(run, 'ride demand snapshot');
  assert.equal(snapshot.requests.length, 8);
  assert.equal(snapshot.pending.length, 7);
  const ordered = createRideDemand(planB, { serviceZones: zones });
  ordered.advance(60);
  ordered.dequeue();
  ordered.advance(120);
  assertCanonicalEqual(ordered.snapshot(), snapshot);
  // Request IDs are stable and independent of seed; seed only changes zone choices.
  const otherSeed = createRideDemand(makePlan(windows, { seed: 999 }), { serviceZones: zones });
  otherSeed.advance(120);
  assert.deepEqual(
    otherSeed.requests().map((request) => request.requestId),
    snapshot.requests.map((request) => request.requestId),
  );
  assert.deepEqual(
    otherSeed.requests().map((request) => request.spawnTick),
    snapshot.requests.map((request) => request.spawnTick),
  );
  // Canonical planned order is (spawnTick, requestId), independent of windows order.
  const reqs = ordered.requests();
  assert.ok(reqs[0].windowId === 'w:a' && reqs[0].ordinal === 0);
  assert.ok(reqs.findIndex((request) => request.windowId === 'w:c') > 3);
  // Auto-selected zones are real pickup/dropoff eligible zones and distinct whenever possible.
  const zoneMap = new Map(zones.zones().map((zone) => [zone.zoneId, zone]));
  for (const request of reqs) {
    const origin = zoneMap.get(request.originZoneId);
    const destination = zoneMap.get(request.destinationZoneId);
    assert.ok(origin);
    assert.ok(destination);
    assert.ok(origin.access.includes('TAXI'));
    assert.ok(destination.access.includes('TAXI'));
    assert.notEqual(origin.kind, 'DROPOFF');
    assert.notEqual(destination.kind, 'PICKUP');
    assert.notEqual(request.originZoneId, request.destinationZoneId);
  }
});

test('deterministic auto zone selection uses seed and handles a forced single zone as SAME_ZONE', () => {
  const single = createServiceZones({
    seed: 7,
    generation: { targetCount: 1 },
  });
  assert.equal(single.zones().length, 1);
  assert.equal(single.zones()[0].kind, 'BOTH');
  const demand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:only',
      startTick: 0,
      endTick: 10,
      requestCount: 2,
      originZoneId: null,
      destinationZoneId: null,
    }),
  ]), { serviceZones: single });
  assert.equal(demand.requests().length, 2);
  for (const request of demand.requests()) {
    assert.equal(request.originZoneId, single.zones()[0].zoneId);
    assert.equal(request.destinationZoneId, single.zones()[0].zoneId);
    const validation = demand.validation(request.requestId);
    assert.equal(validation.status, 'SAME_ZONE');
    assert.equal(validation.routeStatus, null);
    assert.equal(validation.costSeconds, null);
    assert.equal(validation.laneCount, null);
    assert.equal(demand.requests().find((item) => item.requestId === request.requestId).state,
      'REJECTED_INVALID');
  }
  assert.equal(demand.rejections().length, 2);
  assert.ok(demand.rejections().every((entry) => entry.reason === 'INVALID_REQUEST'));
  assert.ok(demand.rejections().every((entry) => entry.status === 'SAME_ZONE'));
  demand.advance(100);
  assert.equal(demand.pending().length, 0);
  assert.equal(demand.stats().invalidRejected, 2);

  // Two distinct seeds choose auto zones deterministically from real zones.
  const customZonesDomain = customZoneDomain();
  const windows = [makeWindow({
    windowId: 'w:many',
    startTick: 0,
    endTick: 160,
    requestCount: 8,
    originZoneId: null,
    destinationZoneId: null,
  })];
  const first = createRideDemand(makePlan(windows, { seed: 1 }), { serviceZones: customZonesDomain });
  const second = createRideDemand(makePlan(windows, { seed: 2 }), { serviceZones: customZonesDomain });
  const firstRepeat = createRideDemand(
    makePlan(windows, { seed: 1 }),
    { serviceZones: customZonesDomain },
  );
  assertCanonicalEqual(first.snapshot(), firstRepeat.snapshot());
  assert.notEqual(
    canonicalJSON(first.requests().map((request) => request.originZoneId)),
    canonicalJSON(second.requests().map((request) => request.originZoneId)),
  );
});

test('validation statuses are closed and invalid requests never enter pending', () => {
  const zones = customZoneDomain();
  const windows = [
    makeWindow({
      windowId: 'w:ready',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
    makeWindow({
      windowId: 'w:unknown-origin',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:missing',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
    makeWindow({
      windowId: 'w:unknown-destination',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:missing',
    }),
    makeWindow({
      windowId: 'w:not-pickup',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:test:dropoff-b',
      destinationZoneId: 'zone:test:pickup-d',
    }),
    makeWindow({
      windowId: 'w:not-dropoff',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:pickup-d',
    }),
    makeWindow({
      windowId: 'w:same-zone',
      startTick: 0,
      endTick: 120,
      originZoneId: 'zone:test:both-c',
      destinationZoneId: 'zone:test:both-c',
    }),
  ];
  const demand = createRideDemand(makePlan(windows), { serviceZones: zones });
  const statusOf = (windowId) => demand.validation(
    rideRequestId('test', windowId, 0),
  ).status;
  assert.equal(statusOf('w:ready'), 'READY');
  assert.equal(statusOf('w:unknown-origin'), 'UNKNOWN_ORIGIN');
  assert.equal(statusOf('w:unknown-destination'), 'UNKNOWN_DESTINATION');
  assert.equal(statusOf('w:not-pickup'), 'NOT_PICKUP_ZONE');
  assert.equal(statusOf('w:not-dropoff'), 'NOT_DROPOFF_ZONE');
  assert.equal(statusOf('w:same-zone'), 'SAME_ZONE');
  const readyValidation = demand.validation(rideRequestId('test', 'w:ready', 0));
  assert.equal(readyValidation.routeStatus, 'READY');
  assert.equal(typeof readyValidation.costSeconds, 'number');
  assert.ok(Number.isFinite(readyValidation.costSeconds) && readyValidation.costSeconds >= 0);
  assert.ok(readyValidation.laneCount >= 2);
  const storedRoute = zones.routeBetween('zone:test:pickup-a', 'zone:test:dropoff-b');
  assert.equal(readyValidation.costSeconds, storedRoute.costSeconds);
  assert.equal(readyValidation.laneCount, storedRoute.laneCount);
  assert.equal(readyValidation.demandLevel, 'NORMAL');
  assert.equal(readyValidation.windowId, 'w:ready');
  assert.equal(readyValidation.originZoneId, 'zone:test:pickup-a');
  assert.equal(readyValidation.destinationZoneId, 'zone:test:dropoff-b');
  assert.equal(demand.validation('ride-request:missing:r0000'), null);
  assert.throws(() => demand.validation(''), /non-empty string/);

  assert.equal(demand.rejections().length, 5);
  for (const rejection of demand.rejections()) {
    assert.equal(rejection.reason, 'INVALID_REQUEST');
    assert.ok(Object.values(RIDE_DEMAND_VALIDATION_STATUSES).includes(rejection.status));
    assert.notEqual(rejection.status, 'READY');
  }
  const rejectedIds = new Set(demand.rejections().map((entry) => entry.requestId));
  demand.advance(120);
  assert.equal(demand.pending().length, 1);
  assert.equal(demand.pending()[0].requestId, rideRequestId('test', 'w:ready', 0));
  for (const request of demand.requests()) {
    if (rejectedIds.has(request.requestId)) {
      assert.ok(
        request.state === 'REJECTED_INVALID' || request.state === 'REJECTED_NO_ROUTE',
        `invalid request state ${request.state}`,
      );
      assert.equal(demand.pending().some((queued) => queued.requestId === request.requestId), false);
    }
  }
  assert.equal(demand.stats().invalidRejected, 5);
  assert.equal(demand.stats().admitted, 1);
});

test('ACCESS_MISMATCH and NO_ROUTE are explicit invalid rejections with raw route status', () => {
  const fakeZones = makeFakeZones([
    {
      zoneId: 'zone:fake:civil-origin',
      kind: 'PICKUP',
      access: ['CIVIL'],
      anchor: { laneId: 'A0' },
      laneIds: ['A0'],
    },
    {
      zoneId: 'zone:fake:dropoff',
      kind: 'DROPOFF',
      access: ['TAXI'],
      anchor: { laneId: 'A1' },
      laneIds: ['A1'],
    },
  ]);
  const planner = readyPlanner();
  const accessDemand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:access',
      originZoneId: 'zone:fake:civil-origin',
      destinationZoneId: 'zone:fake:dropoff',
    }),
  ]), { serviceZones: fakeZones, planner });
  const accessId = rideRequestId('test', 'w:access', 0);
  const accessValidation = accessDemand.validation(accessId);
  assert.equal(accessValidation.status, 'ACCESS_MISMATCH');
  assert.equal(accessValidation.routeStatus, null);
  assert.equal(accessValidation.costSeconds, null);
  assert.equal(accessValidation.laneCount, null);
  assert.equal(planner.calls.length, 0);
  assert.equal(accessDemand.rejections()[0].reason, 'INVALID_REQUEST');
  assert.equal(accessDemand.rejections()[0].status, 'ACCESS_MISMATCH');
  accessDemand.advance(1000);
  assert.equal(accessDemand.pending().length, 0);

  const zones = customZoneDomain();
  const blockedPlanner = zones.createPlanner();
  blockedPlanner.setBlocked(['A1']);
  const blockedDemand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:blocked',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones, planner: blockedPlanner });
  const blockedId = rideRequestId('test', 'w:blocked', 0);
  const blockedValidation = blockedDemand.validation(blockedId);
  assert.equal(blockedValidation.status, 'NO_ROUTE');
  assert.equal(blockedValidation.routeStatus, 'BLOCKED');
  assert.equal(blockedValidation.costSeconds, null);
  assert.equal(blockedValidation.laneCount, null);
  assert.equal(blockedDemand.requests()[0].state, 'REJECTED_NO_ROUTE');
  assert.equal(blockedDemand.rejections()[0].reason, 'INVALID_REQUEST');
  assert.equal(blockedDemand.rejections()[0].status, 'NO_ROUTE');
  assert.equal(blockedDemand.rejections()[0].routeStatus, 'BLOCKED');
  blockedDemand.advance(120);
  assert.equal(blockedDemand.pending().length, 0);

  // Validation is a creation-time snapshot: changing the injected planner later
  // does not retroactively alter stored validation.
  const snapshotPlanner = zones.createPlanner();
  const snapshotDemand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:snapshot',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones, planner: snapshotPlanner });
  const snapshotId = rideRequestId('test', 'w:snapshot', 0);
  const before = snapshotDemand.validation(snapshotId);
  assert.equal(before.status, 'READY');
  snapshotPlanner.setBlocked(['A1']);
  assert.equal(snapshotDemand.validation(snapshotId).status, 'READY');
  assert.equal(snapshotDemand.validation(snapshotId).costSeconds, before.costSeconds);
  snapshotDemand.advance(120);
  assert.equal(snapshotDemand.pending().length, 1);
  // A fresh demand with the now-blocked planner rejects at creation.
  const fresh = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:snapshot',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones, planner: snapshotPlanner });
  assert.equal(fresh.validation(snapshotId).status, 'NO_ROUTE');
});

test('bounded FIFO queue rejects newest overflow with counted QUEUE_OVERFLOW and never resurrects', () => {
  const zones = customZoneDomain();
  const windows = [
    makeWindow({
      windowId: 'w:a',
      startTick: 0,
      endTick: 40,
      requestCount: 40,
      demandLevel: 'LOW',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
    makeWindow({
      windowId: 'w:b',
      startTick: 40,
      endTick: 80,
      requestCount: 40,
      demandLevel: 'HIGH',
      originZoneId: 'zone:test:both-c',
      destinationZoneId: 'zone:test:dropoff-e',
    }),
    makeWindow({
      windowId: 'w:c',
      startTick: 100,
      endTick: 120,
      requestCount: 1,
      demandLevel: 'NORMAL',
      originZoneId: 'zone:test:pickup-d',
      destinationZoneId: 'zone:test:dropoff-e',
    }),
  ];
  const demand = createRideDemand(makePlan(windows), { serviceZones: zones });
  assert.equal(demand.requests().length, 81);
  demand.advance(90);
  assert.equal(demand.pending().length, 64);
  assert.equal(demand.pending()[0].requestId, rideRequestId('test', 'w:a', 0));
  assert.equal(demand.pending()[39].requestId, rideRequestId('test', 'w:a', 39));
  assert.equal(demand.pending()[40].requestId, rideRequestId('test', 'w:b', 0));
  assert.equal(demand.pending()[63].requestId, rideRequestId('test', 'w:b', 23));
  assert.equal(demand.pending()[64], undefined);
  assert.equal(demand.stats().overflow, 16);
  assert.equal(demand.stats().overflowRejected, 16);
  assert.equal(demand.stats().maxPending, 64);
  assert.equal(demand.stats().pending, 64);
  assert.equal(demand.stats().consumed, 0);
  assert.equal(demand.stats().admitted, 64);
  const overflowRejections = demand.rejections().filter(
    (entry) => entry.reason === 'QUEUE_OVERFLOW',
  );
  assert.equal(overflowRejections.length, 16);
  assert.ok(overflowRejections.every((entry) => entry.status === 'QUEUE_OVERFLOW'));
  assert.ok(overflowRejections.every((entry) => entry.validationStatus === 'READY'));
  assert.ok(overflowRejections.every((entry) => entry.windowId === 'w:b'));
  assert.deepEqual(
    overflowRejections.map((entry) => entry.requestId),
    Array.from({ length: 16 }, (_, index) => rideRequestId('test', 'w:b', index + 24)),
  );
  // Overflow states are terminal for queue admission.
  const overflowIds = new Set(overflowRejections.map((entry) => entry.requestId));
  for (const request of demand.requests()) {
    if (overflowIds.has(request.requestId)) {
      assert.equal(request.state, 'REJECTED_QUEUE');
    }
  }
  // Dequeue head -> freed slot, but previously rejected requests never come back.
  const first = demand.dequeue();
  assert.equal(first.requestId, rideRequestId('test', 'w:a', 0));
  assert.equal(first.state, 'ASSIGNED');
  assert.equal(demand.stats().dequeued, 1);
  assert.equal(demand.pending().length, 63);
  demand.advance(90);
  assert.equal(demand.pending().length, 63);
  assert.equal(demand.stats().overflow, 16);
  assert.equal(demand.stats().admitted, 64);
  for (const requestId of overflowIds) {
    assert.equal(demand.pending().some((request) => request.requestId === requestId), false);
  }
  // A later real new request may use the freed slot.
  demand.advance(100);
  assert.equal(demand.pending().length, 64);
  assert.equal(demand.pending()[63].requestId, rideRequestId('test', 'w:c', 0));
  assert.equal(demand.pending()[63].state, 'PENDING');
  assert.equal(demand.stats().admitted, 65);
  assert.equal(demand.stats().overflow, 16);

  // queueLimit is configurable in 1..64.
  const tiny = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:tiny',
      startTick: 0,
      endTick: 10,
      requestCount: 3,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones, queueLimit: 1 });
  assert.equal(tiny.queueLimit, 1);
  assert.equal(tiny.peek(), null);
  assert.equal(tiny.dequeue(), null);
  tiny.advance(10);
  assert.equal(tiny.pending().length, 1);
  assert.equal(tiny.peek().requestId, rideRequestId('test', 'w:tiny', 0));
  assert.equal(tiny.stats().overflow, 2);
  assert.equal(tiny.rejections().length, 2);
  assert.ok(tiny.rejections().every((entry) => entry.reason === 'QUEUE_OVERFLOW'));
  const popped = tiny.dequeue();
  assert.equal(popped.requestId, rideRequestId('test', 'w:tiny', 0));
  assert.equal(tiny.pending().length, 0);
  assert.equal(tiny.dequeue(), null);
  tiny.advance(10);
  assert.equal(tiny.pending().length, 0);
  assert.equal(tiny.stats().overflow, 2);
});

test('advance accepts monotonic non-negative integer ticks and rejects stale ones', () => {
  const zones = customZoneDomain();
  const demand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:tick',
      startTick: 10,
      endTick: 20,
      requestCount: 2,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones });
  assert.equal(demand.tick(), 0);
  assert.throws(() => demand.advance(-1), /Invalid ride demand tick/);
  assert.throws(() => demand.advance(1.5), /Invalid ride demand tick/);
  assert.throws(() => demand.advance(Number.NaN), /Invalid ride demand tick/);
  assert.throws(() => demand.advance('10'), /Invalid ride demand tick/);
  demand.advance(0);
  assert.equal(demand.tick(), 0);
  demand.advance(15);
  assert.equal(demand.tick(), 15);
  assert.equal(demand.pending().length, 2);
  assert.throws(() => demand.advance(14), /Stale ride demand tick/);
  assert.equal(demand.tick(), 15);
  assert.equal(demand.pending().length, 2);
  demand.advance(15);
  assert.equal(demand.pending().length, 2);
  demand.advance(16);
  assert.equal(demand.tick(), 16);
  assert.equal(demand.pending().length, 2);
});

test('reset rewinds queue/cursor while keeping tick monotonic; preserveStats keeps counters', () => {
  const zones = customZoneDomain();
  const plan = makePlan([
    makeWindow({
      windowId: 'w:reset',
      startTick: 10,
      endTick: 30,
      requestCount: 4,
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]);
  const demand = createRideDemand(plan, { serviceZones: zones });
  demand.advance(30);
  assert.equal(demand.pending().length, 4);
  const firstId = demand.dequeue().requestId;
  assert.equal(demand.pending().length, 3);
  assert.equal(demand.stats().admitted, 4);
  assert.equal(demand.stats().dequeued, 1);
  assert.equal(demand.stats().maxPending, 4);

  const resetStats = demand.reset({ preserveStats: false });
  assert.ok(Object.isFrozen(resetStats));
  assert.equal(resetStats.admitted, 0);
  assert.equal(resetStats.dequeued, 0);
  assert.equal(resetStats.pending, 0);
  assert.equal(resetStats.maxPending, 0);
  assert.equal(resetStats.tick, 30);
  assert.equal(demand.pending().length, 0);
  assert.equal(demand.tick(), 30);
  assert.equal(demand.requests().length, 4);
  assert.ok(demand.requests().every((request) => request.state === 'SCHEDULED'));
  assert.throws(() => demand.advance(29), /Stale ride demand tick/);
  demand.advance(30);
  assert.equal(demand.pending().length, 4);
  assert.equal(demand.dequeue().requestId, firstId);
  assert.equal(demand.stats().admitted, 4);
  assert.equal(demand.stats().dequeued, 1);

  demand.reset({ preserveStats: true });
  assert.equal(demand.pending().length, 0);
  assert.equal(demand.stats().admitted, 4);
  assert.equal(demand.stats().dequeued, 1);
  assert.equal(demand.stats().maxPending, 4);
  assert.equal(demand.stats().tick, 30);
  demand.advance(30);
  assert.equal(demand.pending().length, 4);
  assert.equal(demand.stats().admitted, 8);
  assert.equal(demand.stats().dequeued, 1);

  assert.throws(() => demand.reset({ unknown: true }), /unknown field/);
  assert.throws(() => demand.reset({ preserveStats: 'yes' }), /boolean/);
  assert.equal(demand.pending().length, 4);
});

test('dispose is idempotent, clears reads and releases only internally owned planners', () => {
  const ownedPlanners = [];
  const ownedZones = {
    zones: () => customZones(),
    createPlanner() {
      const planner = {
        ...readyPlanner(),
        disposed: 0,
        dispose() {
          this.disposed += 1;
        },
      };
      ownedPlanners.push(planner);
      return planner;
    },
  };
  const plan = makePlan([
    makeWindow({
      windowId: 'w:dispose',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]);
  const demand = createRideDemand(plan, { serviceZones: ownedZones });
  assert.equal(ownedPlanners.length, 1);
  assert.equal(ownedPlanners[0].disposed, 0);
  demand.advance(120);
  demand.reset({ preserveStats: false });
  assert.equal(ownedPlanners[0].disposed, 1);
  assert.equal(ownedPlanners.length, 2);
  demand.dispose();
  assert.equal(ownedPlanners[1].disposed, 1);
  demand.dispose();
  assert.equal(ownedPlanners[1].disposed, 1);
  assert.equal(demand.stats().disposed, true);
  assert.equal(demand.stats().pending, 0);
  assert.deepEqual(demand.requests(), []);
  assert.deepEqual(demand.pending(), []);
  assert.deepEqual(demand.rejections(), []);
  assert.deepEqual(demand.validations(), []);
  assert.equal(demand.validation('ride-request:test:w:dispose:r0000'), null);
  assert.equal(demand.peek(), null);
  assert.equal(demand.snapshot().disposed, true);
  assert.throws(() => demand.advance(120), /disposed/);
  assert.throws(() => demand.dequeue(), /disposed/);
  assert.throws(() => demand.reset({ preserveStats: true }), /disposed/);

  const injectedPlanner = {
    disposed: 0,
    invalidated: 0,
    findRoute: readyPlanner().findRoute.bind(null),
    dispose() {
      this.disposed += 1;
    },
    invalidate() {
      this.invalidated += 1;
    },
  };
  const injectedZones = makeFakeZones(customZones());
  const third = createRideDemand(plan, {
    serviceZones: injectedZones,
    planner: injectedPlanner,
  });
  third.dispose();
  third.dispose();
  assert.equal(injectedPlanner.disposed, 0);
  assert.equal(injectedPlanner.invalidated, 0);
});

test('plan, helper and options validation fail closed with clear errors', () => {
  const zones = customZoneDomain();
  const validWindow = makeWindow();
  assert.throws(() => createRideDemand(null, { serviceZones: zones }), /plain object/);
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { schemaVersion: 2 }), { serviceZones: zones }),
    /schemaVersion/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { units: 'METRIC' }), { serviceZones: zones }),
    /units/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { seed: -1 }), { serviceZones: zones }),
    /uint32/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { seed: 1.5 }), { serviceZones: zones }),
    /uint32/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { seed: 0x1_0000_0000 }), { serviceZones: zones }),
    /uint32/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { extra: 1 }), { serviceZones: zones }),
    /unknown field/,
  );
  assert.throws(
    () => createRideDemand(makePlan('not-array'), { serviceZones: zones }),
    /expected an array/,
  );
  assert.throws(
    () => createRideDemand(makePlan([{ ...validWindow, extra: 1 }]), { serviceZones: zones }),
    /unknown field/,
  );
  assert.throws(
    () => createRideDemand(makePlan([{ ...validWindow, windowId: '' }]), { serviceZones: zones }),
    /empty/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, windowId: 'x'.repeat(65) }]),
      { serviceZones: zones },
    ),
    /exceeds 64/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow, validWindow]), { serviceZones: zones }),
    /Duplicate windowId/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, endTick: 0 }]),
      { serviceZones: zones },
    ),
    /greater than startTick/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, startTick: -1 }]),
      { serviceZones: zones },
    ),
    /within 0/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, demandLevel: 'URGENT' }]),
      { serviceZones: zones },
    ),
    /LOW, NORMAL or HIGH/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, requestCount: 0 }]),
      { serviceZones: zones },
    ),
    /within 1/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, requestCount: 257 }]),
      { serviceZones: zones },
    ),
    /within 1/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([{ ...validWindow, originZoneId: 5 }]),
      { serviceZones: zones },
    ),
    /expected a string/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan(Array.from({ length: 257 }, (_, index) => ({
        ...validWindow,
        windowId: `w:${index}`,
      }))),
      { serviceZones: zones },
    ),
    /exceeds 256/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan(Array.from({ length: 5 }, (_, index) => ({
        ...validWindow,
        windowId: `w:${index}`,
        requestCount: 256,
      }))),
      { serviceZones: zones },
    ),
    /total requests exceeds 1024/,
  );
  assert.throws(
    () => createRideDemand(
      makePlan([validWindow], { namespace: 'n'.repeat(231) }),
      { serviceZones: zones },
    ),
    /requestId: exceeds 256/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      queueLimit: 0,
    }),
    /within 1..64/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      queueLimit: 65,
    }),
    /within 1..64/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      queueLimit: 1.5,
    }),
    /integer/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      unknownOption: true,
    }),
    /unknown field/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      planner: {},
    }),
    /findRoute/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: {},
    }),
    /service zones domain/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { tick: -1 }), { serviceZones: zones }),
    /unknown field/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow], { tick: 5 }), {
      serviceZones: zones,
    }),
    /unknown field/,
  );
  assert.throws(
    () => createRideDemand(makePlan([validWindow]), {
      serviceZones: zones,
      tick: -1,
    }),
    /within 0/,
  );

  assert.throws(() => createDefaultRideDemandPlan({ windowCount: 0 }), /within 1/);
  assert.throws(() => createDefaultRideDemandPlan({ requestsPerWindow: 0 }), /within 1/);
  assert.throws(
    () => createDefaultRideDemandPlan({ windowCount: 5, requestsPerWindow: 256 }),
    /total requests exceeds 1024/,
  );
  assert.throws(
    () => createDefaultRideDemandPlan({ demandLevels: [] }),
    /non-empty array/,
  );
  assert.throws(
    () => createDefaultRideDemandPlan({ demandLevels: ['LOW', 'PEAK'] }),
    /LOW, NORMAL or HIGH/,
  );
  assert.throws(() => createDefaultRideDemandPlan({ extra: true }), /unknown field/);

  // Wrapper-object form and default-plan form both work.
  const wrapped = createRideDemand({
    plan: makePlan([
      makeWindow({
        windowId: 'w:wrap',
        originZoneId: 'zone:test:pickup-a',
        destinationZoneId: 'zone:test:dropoff-b',
      }),
    ]),
    serviceZones: zones,
    queueLimit: 8,
  });
  assert.equal(wrapped.queueLimit, 8);
  wrapped.advance(120);
  assert.equal(wrapped.pending().length, 1);
});

test('fake-zone access mismatch is checked before planner and validation snapshot stays frozen', () => {
  const fakeZones = makeFakeZones([
    {
      zoneId: 'zone:fake:pickup-civil',
      kind: 'PICKUP',
      access: ['CIVIL'],
      anchor: { laneId: 'A0' },
    },
    {
      zoneId: 'zone:fake:dropoff-civil',
      kind: 'DROPOFF',
      access: ['CIVIL'],
      anchor: { laneId: 'A1' },
    },
    {
      zoneId: 'zone:fake:pickup',
      kind: 'PICKUP',
      access: ['TAXI'],
      anchor: { laneId: 'A0' },
    },
    {
      zoneId: 'zone:fake:dropoff',
      kind: 'DROPOFF',
      access: ['TAXI'],
      anchor: { laneId: 'A1' },
    },
  ]);
  const planner = readyPlanner();
  const demand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:civil-origin',
      originZoneId: 'zone:fake:pickup-civil',
      destinationZoneId: 'zone:fake:dropoff',
    }),
    makeWindow({
      windowId: 'w:civil-destination',
      startTick: 1,
      originZoneId: 'zone:fake:pickup',
      destinationZoneId: 'zone:fake:dropoff-civil',
    }),
    makeWindow({
      windowId: 'w:ready-fake',
      startTick: 2,
      originZoneId: 'zone:fake:pickup',
      destinationZoneId: 'zone:fake:dropoff',
    }),
  ]), { serviceZones: fakeZones, planner });
  assert.equal(
    demand.validation(rideRequestId('test', 'w:civil-origin', 0)).status,
    'ACCESS_MISMATCH',
  );
  assert.equal(
    demand.validation(rideRequestId('test', 'w:civil-destination', 0)).status,
    'ACCESS_MISMATCH',
  );
  const ready = demand.validation(rideRequestId('test', 'w:ready-fake', 0));
  assert.equal(ready.status, 'READY');
  assert.equal(ready.routeStatus, 'READY');
  assert.equal(ready.costSeconds, 12.5);
  assert.equal(ready.laneCount, 2);
  assert.equal(planner.calls.length, 1);
  assert.equal(planner.calls[0].origin, 'A0');
  assert.deepEqual(planner.calls[0].destination, { zoneId: 'zone:fake:dropoff' });
  assert.equal(planner.calls[0].access, 'TAXI');
  demand.advance(120);
  assert.deepEqual(demand.pending().map((request) => request.windowId), ['w:ready-fake']);
  assert.equal(demand.rejections().length, 2);
  assert.ok(demand.rejections().every((entry) => entry.status === 'ACCESS_MISMATCH'));
});

test('returned data is deeply frozen and module is pure (no Three.js/DOM/wall clock/randomness)', () => {
  const zones = customZoneDomain();
  const demand = createRideDemand(makePlan([
    makeWindow({
      windowId: 'w:frozen',
      originZoneId: 'zone:test:pickup-a',
      destinationZoneId: 'zone:test:dropoff-b',
    }),
  ]), { serviceZones: zones });
  demand.advance(120);
  assert.ok(Object.isFrozen(demand));
  assert.ok(Object.isFrozen(demand.plan));
  assert.ok(Object.isFrozen(demand.plan.windows));
  assert.ok(Object.isFrozen(demand.requests()));
  assert.ok(Object.isFrozen(demand.requests()[0]));
  assert.ok(Object.isFrozen(demand.validations()));
  assert.ok(Object.isFrozen(demand.validation(rideRequestId('test', 'w:frozen', 0))));
  assert.ok(Object.isFrozen(demand.pending()));
  assert.ok(Object.isFrozen(demand.pending()[0]));
  assert.ok(Object.isFrozen(demand.rejections()));
  assert.ok(Object.isFrozen(demand.stats()));
  const snap = demand.snapshot();
  assert.ok(Object.isFrozen(snap));
  assert.ok(Object.isFrozen(snap.requests));
  assert.ok(Object.isFrozen(snap.validations));
  assert.ok(Object.isFrozen(snap.pending));
  assert.ok(Object.isFrozen(snap.rejections));
  assert.ok(Object.isFrozen(snap.stats));
  assert.throws(() => { demand.plan.windows[0].startTick = 999; }, TypeError);
  assert.throws(() => { demand.requests()[0].requestId = 'changed'; }, TypeError);
  assert.throws(() => { demand.pending().push({}); }, TypeError);
  assert.throws(() => { demand.stats().overflow = 10; }, TypeError);
  // No taxi selection / ride creation fields exist on requests/validations.
  for (const request of demand.requests()) {
    for (const forbidden of ['taxiId', 'rideId', 'assignmentId', 'driverKind']) {
      assert.equal(Object.hasOwn(request, forbidden), false);
    }
  }

  const source = readFileSync(
    fileURLToPath(new URL('../src/sim/ride-demand.js', import.meta.url)),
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
