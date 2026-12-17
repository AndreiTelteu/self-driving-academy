/**
 * Deterministic tests for PBI 300: semantic map validation, directed lane
 * graph and A* route planner (120 m grid, projection limits, spatial-index
 * caps, deterministic costs/tie-breaks, versioned cache invalidation,
 * expansion limits, cooperative tasks and purity).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ACCESS_CLASSES,
  MAP_LIMITS,
  MAP_SCHEMA_VERSION,
  createGridMap,
  deterministicHash,
  validateMapData,
} from '../src/sim/autonomy/semantic-map.js';
import {
  LANE_INDEX_LIMITS,
  LANE_QUERY_DEFAULTS,
  createLaneGraph,
} from '../src/sim/autonomy/lane-graph.js';
import {
  ROUTE_COST_MODEL,
  ROUTE_PLANNER_LIMITS,
  ROUTE_STATUS,
  TASK_STATUS,
  createRoutePlanner,
  createRouteTask,
  resolveDestination,
} from '../src/sim/autonomy/route-planner.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const near = (a, b, tolerance = 1e-9) => assertClose(a, b, tolerance);

function lane(id, start, end, options = {}) {
  const record = {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: options.points ?? [start, end],
    leftNeighborId: options.leftNeighborId ?? null,
    rightNeighborId: options.rightNeighborId ?? null,
  };
  return record;
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function turn(from, to, intersectionId, movementId, points) {
  return {
    from,
    to,
    kind: 'TURN',
    intersectionId,
    movement: { id: movementId, points },
  };
}

function makeMap(lanes, connections = [], extra = {}) {
  return {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: extra.mapId ?? 'test-map',
    units: 'SI',
    graphVersion: extra.graphVersion,
    grid: extra.grid,
    lanes,
    intersections: extra.intersections ?? [],
    connections,
    serviceZones: extra.serviceZones ?? [],
  };
}

/**
 * Fixture graph used by exhaustive reachability, costs, cache and task tests:
 * A0 -> A1 -> A2 (dead end), A0 -> V0 -> B1 -> B2 (default cheapest),
 * A0 -> A1 -> V1 -> B2 (alternative via slower V1), B0 -> B1, unreachable H0.
 */
function fixtureMap(extra = {}) {
  const lanes = [
    lane('A0', [0, 0, 0], [10, 0, 0], { speedLimitMps: 10 }),
    lane('A1', [10, 0, 0], [20, 0, 0], { speedLimitMps: 10 }),
    lane('A2', [20, 0, 0], [30, 0, 0], { speedLimitMps: 5 }),
    lane('V0', [10, 0, 0], [10, 0, 10], { speedLimitMps: 10 }),
    lane('V1', [20, 0, 0], [20, 0, 10], { speedLimitMps: 5 }),
    lane('B0', [0, 0, 10], [10, 0, 10], { speedLimitMps: 10 }),
    lane('B1', [10, 0, 10], [20, 0, 10], { speedLimitMps: 10 }),
    lane('B2', [20, 0, 10], [30, 0, 10], { speedLimitMps: 10 }),
    lane('H0', [0, 0, 100], [10, 0, 100], { speedLimitMps: 10 }),
  ];
  const connections = [
    continuation('A0', 'A1'),
    continuation('A1', 'A2'),
    turn('A0', 'V0', 'i1', 'm-a0-v0', [[10, 0, 0], [10, 0, 5], [10, 0, 10]]),
    turn('A1', 'V1', 'i2', 'm-a1-v1', [[20, 0, 0], [20, 0, 5], [20, 0, 10]]),
    continuation('V0', 'B1'),
    continuation('V1', 'B2'),
    continuation('B0', 'B1'),
    continuation('B1', 'B2'),
  ];
  const intersections = [
    { id: 'i1', center: [10, 0, 0] },
    { id: 'i2', center: [20, 0, 0] },
  ];
  return makeMap(lanes, connections, { intersections, ...extra });
}

function fixtureGraph(extra) {
  return createLaneGraph(validateMapData(fixtureMap(extra)));
}

function fixturePlanner(options = {}, extra) {
  return createRoutePlanner(fixtureGraph(extra), options);
}

function recomputeExpectedCost(graph, path, plannerOptions = {}) {
  if (path.length === 1) return 0;
  const minSpeed = plannerOptions.minSpeedMps ?? ROUTE_COST_MODEL.minSpeedMps;
  const turnPenalty = plannerOptions.turnPenaltyS ?? ROUTE_COST_MODEL.turnPenaltyS;
  const continuationPenalty = plannerOptions.continuationPenaltyS ?? ROUTE_COST_MODEL.continuationPenaltyS;
  const traffic = plannerOptions.traffic ?? {};
  let cost = 0;
  for (let i = 0; i < path.length; i++) {
    const current = graph.lane(path[i]);
    cost += current.lengthM / Math.max(current.speedLimitMps, minSpeed);
    cost += traffic[path[i]] ?? 0;
    if (i > 0) {
      const connection = graph.connection(path[i - 1], path[i]);
      assert.ok(connection, `missing connection ${path[i - 1]} -> ${path[i]}`);
      cost += connection.kind === 'TURN' ? turnPenalty : continuationPenalty;
    }
  }
  return cost;
}

function bfsReachable(graph, origin, destination, access, blocked = new Set()) {
  if (blocked.has(origin) || blocked.has(destination)) return false;
  if (!graph.lane(origin).access.includes(access)) return false;
  if (!graph.lane(destination).access.includes(access)) return false;
  const visited = new Set([origin]);
  const queue = [origin];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (current === destination) return true;
    for (const next of graph.successors(current, access)) {
      if (blocked.has(next) || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return false;
}

function routeScenario() {
  const map = fixtureMap();
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph, { turnPenaltyS: 1.5, continuationPenaltyS: 0.25 });
  planner.setBlocked(['H0']);
  planner.setTrafficSeconds({ V0: 0.5 });
  const requests = [
    ['A0', 'B2'],
    ['A0', 'A2'],
    ['B0', 'B2'],
    ['A0', 'H0'],
    ['A0', 'A0'],
  ].map(([origin, destination]) => planner.findRoute({ origin, destination, access: 'CIVIL' }));
  return {
    map,
    stats: graph.stats(),
    plannerStats: planner.stats(),
    routes: requests.map((route) => ({
      ...route,
      costSeconds: Number.isFinite(route.costSeconds) ? route.costSeconds : null,
    })),
  };
}

test('semantic map validation is strict, canonical, immutable and deterministic', () => {
  const base = fixtureMap();
  const validated = validateMapData(base);
  assert.equal(validated.schemaVersion, 'autonomy-map-v1');
  assert.equal(validated.units, 'SI');
  assert.equal(validated.mapId, 'test-map');
  assert.ok(validated.graphVersion.startsWith('map-'));
  assert.equal(validated.lanes.length, 9);
  assert.equal(validated.connections.length, 8);
  assert.ok(Object.isFrozen(validated));
  assert.ok(Object.isFrozen(validated.lanes));
  assert.ok(Object.isFrozen(validated.lanes[0]));
  assert.ok(Object.isFrozen(validated.lanes[0].points));
  assert.ok(Object.isFrozen(validated.lanes[0].points[0]));
  assert.ok(Object.isFrozen(validated.connections));
  assert.ok(Object.isFrozen(validated.connections.find((c) => c.kind === 'TURN').movement));

  // Revalidation is idempotent and mutating the caller input cannot affect the map.
  assert.equal(validateMapData(validated), validated);
  base.lanes[0].id = 'MUTATED';
  base.lanes[0].points[0][0] = 999;
  assert.equal(validated.lanes.find((l) => l.id === 'A0').points[0][0], 0);
  assert.equal(validated.lanes[0].id, 'A0');

  // Canonical ordering makes shuffled input produce the same map and fingerprint.
  const shuffled = fixtureMap();
  shuffled.lanes = [...shuffled.lanes].reverse();
  shuffled.connections = [...shuffled.connections].reverse();
  shuffled.intersections = [...shuffled.intersections].reverse();
  const reordered = validateMapData(shuffled);
  assertCanonicalEqual(reordered, validated);

  // Explicit graphVersion is preserved and reflected by the graph/planner.
  const versioned = validateMapData(fixtureMap({ graphVersion: 'fixture-v1' }));
  assert.equal(versioned.graphVersion, 'fixture-v1');
  assert.equal(createLaneGraph(versioned).graphVersion, 'fixture-v1');
  assert.equal(createRoutePlanner(createLaneGraph(versioned)).graphVersion, 'fixture-v1');
  assert.equal(deterministicHash('abc'), deterministicHash('abc'));
  assert.notEqual(deterministicHash('abc'), deterministicHash('abd'));

  assert.deepEqual(ACCESS_CLASSES, ['CIVIL', 'TAXI']);
  assert.equal(MAP_LIMITS.maxIdLength, 256);
});

test('semantic map validation rejects malformed data and invalid adjacency', () => {
  const assertRejects = (mutator, pattern) => {
    const map = fixtureMap();
    mutator(map);
    assert.throws(() => validateMapData(map), pattern);
  };

  assertRejects((m) => { m.schemaVersion = 'wrong'; }, /schemaVersion/);
  assertRejects((m) => { m.units = 'imperial'; }, /units/);
  assertRejects((m) => { m.unknown = true; }, /unknown field/);
  assertRejects((m) => { m.lanes[1].id = 'A0'; }, /duplicate lane/);
  assertRejects((m) => { m.lanes[0].speedLimitMps = 0; }, /speedLimitMps/);
  assertRejects((m) => { m.lanes[0].speedLimitMps = Number.NaN; }, /speedLimitMps/);
  assertRejects((m) => { m.lanes[0].category = 'highway'; }, /category/);
  assertRejects((m) => { m.lanes[0].access = ['BUS']; }, /TAXI or CIVIL/);
  assertRejects((m) => { m.lanes[0].access = []; }, /non-empty/);
  assertRejects((m) => { m.lanes[0].points = [[0, 0, 0]]; }, /at least 2 points/);
  assertRejects((m) => { m.lanes[0].points = [[0, 0, 0], [0, 0, 0]]; }, /duplicate point/);
  assertRejects((m) => { m.lanes[0].points = [[0, 0, 0], [0, Number.POSITIVE_INFINITY, 0]]; }, /finite/);
  assertRejects((m) => { m.lanes[0].leftNeighborId = 'A1'; }, /reciprocal/);
  assertRejects((m) => { m.lanes[0].leftNeighborId = 'missing'; }, /unknown lane/);
  assertRejects((m) => { m.lanes[1].leftNeighborId = 'A1'; m.lanes[1].rightNeighborId = 'A1'; }, /must differ/);
  assertRejects((m) => { m.connections[0].to = 'missing'; }, /unknown lane/);
  assertRejects((m) => { m.connections[0].from = 'A0'; m.connections[0].to = 'A0'; }, /itself/);
  assertRejects((m) => { m.connections.push(continuation('A0', 'A1')); }, /duplicate connection/);
  assertRejects((m) => { m.connections[0].intersectionId = 'i1'; }, /CONTINUATION must not name/);
  assertRejects((m) => { m.connections[0].movement = { id: 'x', points: [[0, 0, 0], [1, 0, 0]] }; }, /CONTINUATION must have movement = null/);
  assertRejects((m) => {
    const c = m.connections.find((item) => item.kind === 'TURN');
    c.movement = null;
  }, /TURN must carry/);
  assertRejects((m) => {
    const c = m.connections.find((item) => item.kind === 'TURN');
    c.intersectionId = 'missing';
  }, /unknown intersection/);
  assertRejects((m) => {
    const c = m.connections.find((item) => item.from === 'A1' && item.kind === 'TURN');
    c.intersectionId = 'i1';
    c.movement.id = 'm-a0-v0';
  }, /duplicate movement/);
  assertRejects((m) => {
    const c = m.connections.find((item) => item.kind === 'TURN');
    c.movement.points = [[1, 0, 0]];
  }, /at least 2 points/);
  assertRejects((m) => { m.intersections.push({ id: 'i1', center: [0, 0, 0] }); }, /duplicate intersection/);
  assertRejects((m) => { m.intersections[0].id = 'i2'; }, /duplicate intersection/);
  assertRejects((m) => { Object.defineProperty(m, Symbol('s'), { value: 1, enumerable: false }); }, /symbol keys/);
  assertRejects((m) => { m.lanes[0].extra = 1; }, /unknown field/);

  // Grid validation.
  const gridMap = fixtureMap({ grid: { blockM: 120, minX: -600, maxX: 600, minZ: -600, maxZ: 600 } });
  assert.deepEqual(validateMapData(gridMap).grid, { blockM: 120, minX: -600, maxX: 600, minZ: -600, maxZ: 600 });
  const badGrid = fixtureMap({ grid: { blockM: 120, minX: -600, maxX: 600, minZ: -600, maxZ: 650 } });
  assert.throws(() => validateMapData(badGrid), /multiple of blockM/);
});

test('service zone validation enforces polygons, TAXI access, anchors and serving lanes', () => {
  const zone = {
    zoneId: 'zone:pickup',
    kind: 'PICKUP',
    access: ['TAXI'],
    polygon: [[22, 8], [28, 8], [28, 12], [22, 12]],
    laneIds: ['B2'],
    anchor: { point: [25, 0, 10], laneId: 'B2' },
  };
  const map = validateMapData(fixtureMap({ serviceZones: [zone] }));
  assert.equal(map.serviceZones.length, 1);
  assert.equal(map.serviceZones[0].zoneId, 'zone:pickup');
  assert.deepEqual(map.serviceZones[0].access, ['TAXI']);
  assert.equal(map.serviceZones[0].minHeightM, null);
  assert.ok(Object.isFrozen(map.serviceZones[0].polygon));
  assert.ok(Object.isFrozen(map.serviceZones[0].anchor));

  // Closed ring polygons are accepted and normalized to an open vertex list.
  const closed = validateMapData(fixtureMap({
    serviceZones: [{ ...zone, polygon: [...zone.polygon, [22, 8]] }],
  }));
  assert.equal(closed.serviceZones[0].polygon.length, 4);

  const rejected = [
    [{ ...zone, access: ['CIVIL'] }, /must include TAXI/],
    [{ ...zone, kind: 'SERVICE' }, /PICKUP, DROPOFF or BOTH/],
    [{ ...zone, polygon: [[0, 0], [10, 0], [5, 0]] }, /non-zero area/],
    [{ ...zone, polygon: [[0, 0], [10, 10], [10, 0], [0, 10]] }, /self-intersects/],
    [{ ...zone, polygon: [[0, 0], [1, 1]] }, /at least 3/],
    [{ ...zone, laneIds: ['missing'] }, /unknown lane/],
    [{ ...zone, laneIds: [] }, /non-empty/],
    [{ ...zone, anchor: { point: [0, 0, 0], laneId: 'B2' } }, /inside the zone polygon/],
    [{ ...zone, anchor: { point: [25, 0, 10], laneId: 'B1' } }, /zone laneIds/],
    [{ ...zone, minHeightM: 4, maxHeightM: 1 }, /maxHeightM/],
    [{ ...zone, extra: true }, /unknown field/],
  ];
  for (const [candidate, pattern] of rejected) {
    assert.throws(() => validateMapData(fixtureMap({ serviceZones: [candidate] })), pattern);
  }
  assert.throws(
    () => validateMapData(fixtureMap({ serviceZones: [zone, zone] })),
    /duplicate zone/,
  );
});

test('procedural 120 m grid map is deterministic, connected and validated', () => {
  const first = createGridMap();
  const second = createGridMap();
  assertCanonicalEqual(first, second);
  assert.equal(first.schemaVersion, 'autonomy-map-v1');
  assert.equal(first.mapId, 'shuto-grid-120');
  assert.equal(first.units, 'SI');
  assert.deepEqual(first.grid, { blockM: 120, minX: -600, maxX: 600, minZ: -600, maxZ: 600 });
  assert.equal(first.lanes.length, 440);
  assert.equal(first.intersections.length, 121);
  assert.ok(first.connections.length > 1000);
  assert.equal(first.graphVersion, second.graphVersion);

  // Grid derived coordinates: junctions at multiples of 120, lane offset 7.5 m.
  const eastLane = first.lanes.find((item) => item.id === 'grid:h:E:0:-120');
  assert.ok(eastLane);
  assert.deepEqual(eastLane.points, [[-105, 0, 7.5], [-15, 0, 7.5]]);
  assert.equal(eastLane.category, 'urban');
  assert.equal(eastLane.speedLimitMps, 13.89);
  assert.deepEqual(eastLane.access, ['CIVIL', 'TAXI']);

  const graph = createLaneGraph(first);
  assert.equal(graph.laneCount, 440);
  assert.equal(graph.lane('grid:h:E:0:-120').lengthM, 90);
  assert.ok(Object.isFrozen(graph));
  assert.ok(Object.isFrozen(graph.lanes()));
  assert.ok(Object.isFrozen(graph.laneIds()));

  // Every TURN carries movement geometry whose endpoints match the real lanes.
  let turnCount = 0;
  let continuationCount = 0;
  for (const connection of first.connections) {
    assert.notEqual(connection.from, connection.to);
    assert.ok(graph.lane(connection.from));
    assert.ok(graph.lane(connection.to));
    if (connection.kind === 'TURN') {
      turnCount++;
      assert.ok(connection.intersectionId);
      assert.ok(first.intersections.some((i) => i.id === connection.intersectionId));
      assert.ok(connection.movement && connection.movement.points.length >= 2);
      const fromEnd = graph.lane(connection.from).points.at(-1);
      const toStart = graph.lane(connection.to).points[0];
      near(connection.movement.points[0][0], fromEnd[0], 1e-9);
      near(connection.movement.points[0][2], fromEnd[2], 1e-9);
      near(connection.movement.points.at(-1)[0], toStart[0], 1e-9);
      near(connection.movement.points.at(-1)[2], toStart[2], 1e-9);
      const movement = graph.connections(connection.from, 'CIVIL')
        .find((item) => item.to === connection.to).movement;
      assert.ok(Object.isFrozen(movement));
      assert.ok(Object.isFrozen(movement.points));
    } else {
      continuationCount++;
      assert.equal(connection.intersectionId, null);
      assert.equal(connection.movement, null);
    }
  }
  assert.ok(turnCount > 0 && continuationCount > 0);

  // Deterministic routing on the real grid.
  const planner = createRoutePlanner(graph);
  const origin = 'grid:h:E:-600:-600';
  const destination = 'grid:h:E:600:480';
  assert.ok(graph.lane(origin));
  assert.ok(graph.lane(destination));
  const route = planner.findRoute({ origin, destination, access: 'CIVIL' });
  assert.equal(route.status, ROUTE_STATUS.READY);
  assert.ok(route.path.length > 1);
  assert.equal(route.path[0], origin);
  assert.equal(route.path.at(-1), destination);
  for (let i = 1; i < route.path.length; i++) {
    assert.ok(graph.connection(route.path[i - 1], route.path[i]));
  }
  assert.ok(route.costSeconds > 0 && Number.isFinite(route.costSeconds));
  near(route.costSeconds, recomputeExpectedCost(graph, route.path));
  const repeated = planner.findRoute({ origin, destination, access: 'CIVIL' });
  assert.equal(repeated, route, 'cache hit should return the same frozen result');

  // A custom grid extent stays aligned and deterministic; explicit version is honored.
  const small = createGridMap({
    mapId: 'small-grid',
    graphVersion: 'small-v1',
    minX: -120,
    maxX: 120,
    minZ: -120,
    maxZ: 120,
  });
  assert.equal(small.graphVersion, 'small-v1');
  assert.equal(small.intersections.length, 9);
  assert.equal(small.lanes.length, 24);
  assertCanonicalEqual(small, createGridMap({
    mapId: 'small-grid',
    graphVersion: 'small-v1',
    minX: -120,
    maxX: 120,
    minZ: -120,
    maxZ: 120,
  }));
  assert.notEqual(createGridMap({ graphVersion: 'other-v1' }).graphVersion, 'small-v1');

  // Invalid grid configuration rejects before producing a map.
  assert.throws(() => createGridMap({ minX: -50, maxX: 600 }), /multiple of blockM/);
  assert.throws(() => createGridMap({ laneOffsetM: 20, junctionInsetM: 15 }), /greater than laneOffsetM/);
  assert.throws(() => createGridMap({ unknown: 1 }), /unknown field/);
});

test('graph geometry projection handles 3D lanes, vertical lanes and locate tolerances', () => {
  const map = validateMapData(makeMap([
    lane('slope', [0, 0, 0], [3, 4, 0], { points: [[0, 0, 0], [3, 4, 0]] }),
    lane('bend', [0, 0, 0], [10, 0, 0], { points: [[0, 0, 0], [10, 0, 0], [10, 0, 10]] }),
    lane('vertical', [5, 0, 5], [5, 10, 5], { points: [[5, 0, 5], [5, 10, 5]] }),
    lane('flat-a', [0, 0, 50], [10, 0, 50], { access: ['CIVIL'] }),
    lane('flat-b', [0, 0, 50], [10, 0, 50], { access: ['TAXI'] }),
    lane('head-a', [0, 0, 70], [10, 0, 70], { points: [[0, 0, 70], [10, 0, 70]] }),
    lane('head-b', [0, 0, 70], [10, 0, 70], { points: [[0, 0, 70], [10, 0, 70]] }),
  ]));
  const graph = createLaneGraph(map);

  const slope = graph.lane('slope');
  near(slope.lengthM, 5, 1e-12);
  const projection = graph.projectOnLane('slope', { x: 1.5, y: 2, z: 10 });
  assert.equal(projection.laneId, 'slope');
  assert.equal(projection.segment, 0);
  near(projection.segmentFraction, 0.5);
  near(projection.fraction, 0.5);
  near(projection.longitudeM, 2.5);
  near(projection.center[0], 1.5);
  near(projection.center[1], 2);
  near(projection.center[2], 0);
  near(projection.lateralOffset, -10);
  near(projection.heightOffset, 0);
  near(projection.distance3D, 10);
  near(projection.headingRad, 0);
  assert.ok(Object.isFrozen(projection));
  assert.ok(Object.isFrozen(projection.center));
  const leftOfSlope = graph.projectOnLane('slope', { x: 1.5, y: 2, z: -10 });
  near(leftOfSlope.lateralOffset, 10);

  // Multi-segment 3D longitude accumulation and segment tie-breaking at a corner.
  const bendCorner = graph.projectOnLane('bend', { x: 10, y: 0, z: 0 });
  assert.equal(bendCorner.segment, 0);
  near(bendCorner.longitudeM, 10);
  near(bendCorner.fraction, 0.5);
  const bendMid = graph.projectOnLane('bend', { x: 10, y: 0, z: 5 });
  assert.equal(bendMid.segment, 1);
  near(bendMid.longitudeM, 15);
  near(bendMid.fraction, 0.75);
  near(bendMid.lateralOffset, 0);

  // Vertical lanes project Y only, with null heading/lateral and reject heading queries.
  const vertical = graph.lane('vertical');
  near(vertical.lengthM, 10);
  assert.equal(vertical.startHeadingRad, null);
  const verticalProjection = graph.projectOnLane('vertical', { x: 5, y: 4, z: 5 });
  assert.equal(verticalProjection.segment, 0);
  near(verticalProjection.fraction, 0.4);
  near(verticalProjection.longitudeM, 4);
  near(verticalProjection.heightOffset, 0);
  assert.equal(verticalProjection.lateralOffset, null);
  assert.equal(verticalProjection.headingRad, null);
  assert.equal(graph.projectOnLane('missing', { x: 0, y: 0, z: 0 }), null);
  assert.equal(graph.projectOnLane('vertical', { x: 5, y: 4, z: 5, heading: 0 }), null);

  // locateLane: height tolerance, heading tolerance, access and deterministic tie order.
  const flat = graph.locateLane({ x: 5, y: 1.4, z: 50 }, { maxDistanceM: 10 });
  assert.equal(flat.laneId, 'flat-a', 'equal distance/heading ties break by lexicographic lane ID');
  assert.equal(graph.locateLane({ x: 5, y: 1.6, z: 50 }, { maxDistanceM: 10 }), null);
  const relaxedHeight = graph.locateLane(
    { x: 5, y: 1.6, z: 50 },
    { maxDistanceM: 10, maxHeightDifferenceM: 2 },
  );
  assert.equal(relaxedHeight.laneId, 'flat-a');
  assert.equal(graph.locateLane({ x: 5, y: 0, z: 50 }, { access: 'CIVIL', maxDistanceM: 10 }).laneId, 'flat-a');
  assert.equal(graph.locateLane({ x: 5, y: 0, z: 50 }, { access: 'TAXI', maxDistanceM: 10 }).laneId, 'flat-b');
  assert.equal(graph.locateLane({ x: 0, y: 0, z: 0, heading: 0 }, { maxDistanceM: 20 }).laneId, 'bend');
  assert.equal(graph.locateLane({ x: 0, y: 0, z: 0, heading: Math.PI }, { maxDistanceM: 20 }), null);
  const withinHeading = graph.locateLane(
    { x: 0, y: 0, z: 0, heading: Math.PI / 4 },
    { maxDistanceM: 20, headingToleranceRad: Math.PI / 3 },
  );
  assert.equal(withinHeading.laneId, 'bend');
  assertClose(withinHeading.headingErrorRad, Math.PI / 4, 1e-12);
  assert.equal(graph.locateLane({ x: 5, y: 4, z: 5, heading: 0 }, { maxDistanceM: 1 }), null);
  assert.equal(graph.locateLane({ x: 5, y: 4, z: 5 }, { maxDistanceM: 1 }).laneId, 'vertical');

  // maxDistanceM boundary and query validation.
  assert.equal(graph.locateLane({ x: 5, y: 0, z: 50 }, { maxDistanceM: 0 }).laneId, 'flat-a');
  assert.equal(graph.locateLane({ x: 5, y: 0, z: 60 }, { maxDistanceM: 9 }), null);
  assert.throws(() => graph.locateLane({ x: 0, y: 0, z: 0 }, { maxHeightDifferenceM: 101 }), /within 0..100/);
  assert.throws(() => graph.locateLane({ x: 0, y: 0, z: 0 }, { headingToleranceRad: Math.PI }), /within 0/);
  assert.throws(() => graph.locateLane({ x: 0, y: 0, z: 0 }, { access: 'BUS' }), /TAXI or CIVIL/);
  assert.throws(() => graph.locateLane({ x: Number.NaN, y: 0, z: 0 }), /finite/);
  assert.equal(LANE_QUERY_DEFAULTS.maxHeightDifferenceM, 1.5);
  near(LANE_QUERY_DEFAULTS.headingToleranceRad, Math.PI / 3);
});

test('access filtering applies at both ends for successors, connections, turns and neighbors', () => {
  const map = validateMapData(makeMap([
    lane('origin', [0, 0, 0], [10, 0, 0]),
    lane('civil-target', [10, 0, 0], [20, 0, 0], { access: ['CIVIL'] }),
    lane('taxi-target', [10, 0, 0], [20, 10, 0], { access: ['TAXI'] }),
    lane('center', [0, 0, 30], [10, 0, 30], {
      access: ['CIVIL', 'TAXI'], leftNeighborId: 'left', rightNeighborId: 'right',
    }),
    lane('left', [0, 0, 27.5], [10, 0, 27.5], { access: ['CIVIL'], rightNeighborId: 'center' }),
    lane('right', [0, 0, 32.5], [10, 0, 32.5], { access: ['TAXI'], leftNeighborId: 'center' }),
  ], [
    continuation('origin', 'civil-target'),
    turn('origin', 'taxi-target', 'i1', 'm-o-t', [[10, 0, 0], [10, 0, 10]]),
  ], { intersections: [{ id: 'i1', center: [10, 0, 0] }] }));
  const graph = createLaneGraph(map);

  assert.deepEqual(graph.successors('origin', 'CIVIL'), ['civil-target']);
  assert.deepEqual(graph.successors('origin', 'TAXI'), ['taxi-target']);
  assert.deepEqual(graph.successors('origin'), ['civil-target', 'taxi-target']);
  assert.deepEqual(graph.connections('origin', 'CIVIL').map((c) => c.to), ['civil-target']);
  assert.equal(graph.connections('origin', 'TAXI')[0].kind, 'TURN');
  assert.equal(graph.turnConnections('origin', 'CIVIL').length, 0);
  assert.equal(graph.turnConnections('origin', 'TAXI').length, 1);
  assert.equal(graph.turnConnections('origin', 'TAXI')[0].movement.id, 'm-o-t');
  assert.deepEqual(graph.predecessors('civil-target', 'CIVIL'), ['origin']);
  assert.deepEqual(graph.predecessors('taxi-target', 'CIVIL'), []);
  assert.deepEqual(graph.incomingConnections('civil-target', 'CIVIL').map((c) => c.from), ['origin']);
  assert.deepEqual(graph.successors('missing'), []);
  assert.throws(() => graph.successors('origin', 'BUS'), /TAXI or CIVIL/);
  assert.throws(() => graph.successors(42), /non-empty lane ID/);

  assert.deepEqual(graph.neighbors('center'), { left: 'left', right: 'right' });
  assert.deepEqual(graph.neighbors('center', 'CIVIL'), { left: 'left', right: null });
  assert.deepEqual(graph.neighbors('center', 'TAXI'), { left: null, right: 'right' });
  assert.equal(graph.leftNeighbor('center', 'CIVIL'), 'left');
  assert.equal(graph.rightNeighbor('center', 'CIVIL'), null);
  assert.deepEqual(graph.neighbors('missing'), { left: null, right: null });
  assert.deepEqual(graph.neighbors('center', 'CIVIL'), graph.neighbors('center', 'CIVIL'));
});

test('lane spatial index respects cell/reference caps and falls back without truncating', () => {
  assert.equal(LANE_INDEX_LIMITS.cellSizeM, 32);
  assert.equal(LANE_INDEX_LIMITS.maxCellsPerLane, 256);
  assert.equal(LANE_INDEX_LIMITS.maxReferences, 32768);

  // One long lane spans more than 256 cells and must fall back to scanning.
  const longMap = validateMapData(makeMap([
    lane('long', [0, 0, 0], [8500, 0, 0]),
    lane('short', [0, 0, 20], [10, 0, 20]),
  ]));
  const longGraph = createLaneGraph(longMap);
  let stats = longGraph.stats();
  assert.equal(stats.index.cellSizeM, 32);
  assert.ok(stats.index.overflowingLaneCount >= 1);
  assert.ok(stats.index.fallbackLaneCount >= 1);
  assert.ok(stats.index.cellReferenceCount <= LANE_INDEX_LIMITS.maxReferences);
  const longHit = longGraph.locateLane({ x: 4000, y: 0, z: 1 }, { maxDistanceM: 50 });
  assert.equal(longHit.laneId, 'long');
  near(longHit.longitudeM, 4000);
  stats = longGraph.stats();
  assert.equal(stats.queries.locateCalls, 1);
  assert.equal(stats.queries.indexQueries, 1);
  assert.equal(stats.queries.fullScans, 0);
  assert.ok(stats.queries.indexCandidates >= 1);

  // Reference cap: 220 lanes * 157 cells = 34540 references > 32768.
  const lanes = [];
  for (let i = 0; i < 220; i++) {
    const z = i * 40;
    lanes.push(lane(`lane-${String(i).padStart(3, '0')}`, [0, 0, z], [5000, 0, z]));
  }
  const overflowGraph = createLaneGraph(validateMapData(makeMap(lanes)));
  stats = overflowGraph.stats();
  assert.equal(stats.index.cellReferenceCount <= LANE_INDEX_LIMITS.maxReferences, true);
  assert.ok(stats.index.referenceCapFallbackCount > 0);
  assert.ok(stats.index.fallbackLaneCount > 0);
  assert.ok(stats.index.indexedLaneCount > 0);
  const fallbackLaneId = `lane-${String(219).padStart(3, '0')}`;
  const fallbackHit = overflowGraph.locateLane(
    { x: 2500, y: 0, z: 219 * 40 + 2 },
    { maxDistanceM: 30 },
  );
  assert.equal(fallbackHit.laneId, fallbackLaneId);
  assert.equal(fallbackHit.lateralOffset, -2);
  stats = overflowGraph.stats();
  assert.equal(stats.queries.indexQueries, 1);
  assert.equal(stats.queries.fullScans, 0);

  // A huge query radius exceeds the query-cell cap and falls back to a full scan.
  const fullScanHit = overflowGraph.locateLane(
    { x: 2500, y: 0, z: 219 * 40 },
    { maxDistanceM: 1_000_000 },
  );
  assert.equal(fullScanHit.laneId, fallbackLaneId);
  assert.equal(overflowGraph.stats().queries.fullScans, 1);
});

test('planner exhaustively covers every reachable and unreachable pair deterministically', () => {
  const graph = fixtureGraph();
  const planner = createRoutePlanner(graph);
  const ids = graph.laneIds();
  const blockedSets = [new Set(), new Set(['V0', 'A1']), new Set(['V0', 'V1', 'B1', 'B2'])];

  for (const blocked of blockedSets) {
    if (blocked.size > 0) planner.setBlocked([...blocked]);
    else planner.setBlocked([]);
    for (const origin of ids) {
      for (const destination of ids) {
        const result = planner.findRoute({ origin, destination, access: 'CIVIL' });
        const reachable = bfsReachable(graph, origin, destination, 'CIVIL', blocked);
        if (origin === destination && !blocked.has(origin)) {
          assert.equal(result.status, ROUTE_STATUS.READY);
          assert.deepEqual(result.path, [origin]);
          assert.equal(result.costSeconds, 0);
          assert.equal(result.distanceM, 0);
          assert.equal(result.expansions, 0);
          continue;
        }
        if (reachable) {
          assert.equal(result.status, ROUTE_STATUS.READY, `${origin} -> ${destination}`);
          assert.ok(result.path.length >= 2);
          assert.equal(result.path[0], origin);
          assert.equal(result.path.at(-1), destination);
          for (const laneId of result.path) {
            assert.ok(graph.lane(laneId).access.includes('CIVIL'));
            assert.equal(blocked.has(laneId), false);
          }
          for (let i = 1; i < result.path.length; i++) {
            assert.ok(graph.connection(result.path[i - 1], result.path[i]));
          }
          assert.ok(Number.isFinite(result.costSeconds) && result.costSeconds > 0);
          near(result.costSeconds, recomputeExpectedCost(graph, result.path));
          assert.ok(result.expansions > 0 && result.expansions <= ROUTE_PLANNER_LIMITS.maxExpansions);
          assert.equal(result.detail, null);
        } else {
          const expected = blocked.has(origin) || blocked.has(destination)
            || bfsReachable(graph, origin, destination, 'CIVIL', new Set())
            ? ROUTE_STATUS.BLOCKED
            : ROUTE_STATUS.UNREACHABLE;
          assert.equal(result.status, expected, `${origin} -> ${destination} with block ${[...blocked]}`);
          assert.equal(result.path, null);
          assert.equal(result.costSeconds, Number.POSITIVE_INFINITY);
          assert.equal(result.distanceM, null);
          assert.equal(result.laneCount, 0);
        }
      }
    }
  }
});

test('costs, penalties, traffic weights and deterministic tie-breaking match the model', () => {
  const graph = fixtureGraph();
  const defaultPlanner = createRoutePlanner(graph);
  assert.equal(ROUTE_COST_MODEL.version, 'route-cost-v1');

  const baseline = defaultPlanner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.equal(baseline.status, ROUTE_STATUS.READY);
  assert.deepEqual(baseline.path, ['A0', 'V0', 'B1', 'B2']);
  near(baseline.costSeconds, 4);
  near(baseline.distanceM, 40);

  const deadEnd = defaultPlanner.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  assert.deepEqual(deadEnd.path, ['A0', 'A1', 'A2']);
  near(deadEnd.costSeconds, 4);

  // minSpeedMps clamps the positive lower bound.
  const slowClamp = createRoutePlanner(graph, { minSpeedMps: 20 });
  const clamped = slowClamp.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  near(clamped.costSeconds, 1.5); // A0 + A1 + A2 = 30 m / 20 m/s
  near(recomputeExpectedCost(graph, clamped.path, { minSpeedMps: 20 }), clamped.costSeconds);

  // Continuation and turn penalties are applied per connection.
  const penalized = createRoutePlanner(graph, { turnPenaltyS: 2, continuationPenaltyS: 3 });
  const penalizedStraight = penalized.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  near(penalizedStraight.costSeconds, 10); // lane 1+1+2 + 2 continuations * 3
  const penalizedTurn = penalized.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.deepEqual(penalizedTurn.path, ['A0', 'V0', 'B1', 'B2']);
  near(penalizedTurn.costSeconds, 12); // lane 1+1+1+1 + turn 2 + 2 continuations * 3
  near(recomputeExpectedCost(graph, penalizedTurn.path, { turnPenaltyS: 2, continuationPenaltyS: 3 }),
    penalizedTurn.costSeconds);

  // Traffic weights are explicit; updating them clears the cache and reroutes.
  const trafficPlanner = createRoutePlanner(graph);
  const before = trafficPlanner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.deepEqual(before.path, ['A0', 'V0', 'B1', 'B2']);
  assert.equal(trafficPlanner.setTrafficSeconds({ V0: 5 }), true);
  const after = trafficPlanner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.deepEqual(after.path, ['A0', 'A1', 'V1', 'B2']);
  near(after.costSeconds, 5);
  assert.equal(trafficPlanner.setTrafficSeconds({ V0: 5 }), false);
  assert.equal(trafficPlanner.stats().invalidations.traffic, 1);
  assert.equal(trafficPlanner.setTrafficSeconds({}), true);
  const reset = trafficPlanner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.deepEqual(reset.path, ['A0', 'V0', 'B1', 'B2']);
  near(reset.costSeconds, 4);
  assert.throws(() => trafficPlanner.setTrafficSeconds({ missing: 1 }), /unknown lane/);
  assert.throws(() => trafficPlanner.setTrafficSeconds({ V0: -1 }), />= 0/);
  assert.throws(() => trafficPlanner.setTrafficSeconds({ V0: Number.POSITIVE_INFINITY }), /finite/);
  assert.throws(() => trafficPlanner.setTrafficSeconds('V0'), /plain object or Map/);

  // Equal-cost alternatives pick the lexicographically smaller successor first.
  const tieMap = validateMapData(makeMap([
    lane('o', [0, 0, 0], [10, 0, 0]),
    lane('a', [10, 0, 0], [20, 0, 0]),
    lane('b', [10, 0, 0], [20, 5, 0]),
    lane('d', [20, 0, 0], [30, 0, 0], { speedLimitMps: 100 }),
  ], [
    continuation('o', 'b'),
    continuation('o', 'a'),
    continuation('a', 'd'),
    continuation('b', 'd'),
  ]));
  const tieGraph = createLaneGraph(tieMap);
  const tiePlanner = createRoutePlanner(tieGraph);
  const tie = tiePlanner.findRoute({ origin: 'o', destination: 'd', access: 'CIVIL' });
  assert.equal(tie.status, ROUTE_STATUS.READY);
  assert.deepEqual(tie.path, ['o', 'a', 'd']);
  const tieRepeat = tiePlanner.findRoute({ origin: 'o', destination: 'd', access: 'CIVIL' });
  assert.equal(tieRepeat, tie);
  assertCanonicalEqual(tieRepeat, tie);
  tiePlanner.invalidate();
  assertCanonicalEqual(tiePlanner.findRoute({ origin: 'o', destination: 'd', access: 'CIVIL' }), tie);

  // Replaying the scenario twice yields byte-identical canonical results.
  const replay = assertDeterministic(routeScenario);
  assertCanonicalEqual(routeScenario(), replay);
  assert.ok(replay.routes.every((route) => route.status === ROUTE_STATUS.READY || route.status === ROUTE_STATUS.BLOCKED));
});

test('planner returns closed reasons for unknown, blocked, access and budget failures', () => {
  const graph = fixtureGraph();
  const planner = createRoutePlanner(graph);

  const unknownOrigin = planner.findRoute({ origin: 'nope', destination: 'B2', access: 'CIVIL' });
  assert.equal(unknownOrigin.status, ROUTE_STATUS.ORIGIN_UNKNOWN);
  assert.equal(unknownOrigin.path, null);
  assert.equal(unknownOrigin.costSeconds, Number.POSITIVE_INFINITY);

  const unknownDestination = planner.findRoute({ origin: 'A0', destination: 'nope', access: 'CIVIL' });
  assert.equal(unknownDestination.status, ROUTE_STATUS.DESTINATION_UNKNOWN);
  assert.equal(unknownDestination.path, null);
  assert.equal(unknownDestination.costSeconds, Number.POSITIVE_INFINITY);

  const unreachable = planner.findRoute({ origin: 'A0', destination: 'H0', access: 'CIVIL' });
  assert.equal(unreachable.status, ROUTE_STATUS.UNREACHABLE);
  assert.equal(unreachable.path, null);
  assert.equal(unreachable.costSeconds, Number.POSITIVE_INFINITY);

  // Blocking V0 reroutes; blocking both branches classifies as BLOCKED not UNREACHABLE.
  assert.equal(planner.setBlocked(['V0']), true);
  const rerouted = planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.equal(rerouted.status, ROUTE_STATUS.READY);
  assert.deepEqual(rerouted.path, ['A0', 'A1', 'V1', 'B2']);
  assert.equal(planner.setBlocked(['V0']), false);
  assert.equal(planner.setBlocked(['V0', 'V1']), true);
  const blocked = planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.equal(blocked.status, ROUTE_STATUS.BLOCKED);
  assert.equal(blocked.path, null);
  assert.equal(blocked.costSeconds, Number.POSITIVE_INFINITY);
  const blockedOrigin = planner.findRoute({ origin: 'V0', destination: 'B2', access: 'CIVIL' });
  assert.equal(blockedOrigin.status, ROUTE_STATUS.BLOCKED);
  const firstBlockedResult = planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.equal(firstBlockedResult, blocked, 'stable negative result is cached');
  assert.equal(planner.setBlocked([]), true);

  // Lane access mismatch is not routable; transitions are access-filtered at both ends.
  const accessMap = validateMapData(makeMap([
    lane('o', [0, 0, 0], [10, 0, 0]),
    lane('c', [10, 0, 0], [20, 0, 0], { access: ['CIVIL'] }),
    lane('t', [10, 0, 0], [20, 0, 10], { access: ['TAXI'] }),
  ], [continuation('o', 'c'), turn('o', 't', 'i1', 'm', [[10, 0, 0], [10, 0, 10]])],
  { intersections: [{ id: 'i1', center: [10, 0, 0] }] }));
  const accessPlanner = createRoutePlanner(createLaneGraph(accessMap));
  assert.equal(accessPlanner.findRoute({ origin: 'o', destination: 'c', access: 'CIVIL' }).status, ROUTE_STATUS.READY);
  assert.equal(accessPlanner.findRoute({ origin: 'o', destination: 'c', access: 'TAXI' }).status, ROUTE_STATUS.UNREACHABLE);
  assert.equal(accessPlanner.findRoute({ origin: 'o', destination: 't', access: 'TAXI' }).status, ROUTE_STATUS.READY);
  assert.equal(accessPlanner.findRoute({ origin: 'o', destination: 't', access: 'CIVIL' }).status, ROUTE_STATUS.UNREACHABLE);

  // Expansion budget: capped, reported, not cached; zero-length route needs none.
  const budgetPlanner = createRoutePlanner(graph);
  const exhausted = budgetPlanner.findRoute({
    origin: 'A0', destination: 'B2', access: 'CIVIL', maxExpansions: 1,
  });
  assert.equal(exhausted.status, ROUTE_STATUS.BUDGET_EXHAUSTED);
  assert.equal(exhausted.detail, 'MAX_EXPANSIONS');
  assert.equal(exhausted.path, null);
  assert.equal(exhausted.costSeconds, Number.POSITIVE_INFINITY);
  assert.equal(exhausted.expansions, 1);
  const statsAfterBudget = budgetPlanner.stats();
  assert.equal(statsAfterBudget.cacheEntries, 0);
  const exhaustedAgain = budgetPlanner.findRoute({
    origin: 'A0', destination: 'B2', access: 'CIVIL', maxExpansions: 1,
  });
  assert.equal(exhaustedAgain.status, ROUTE_STATUS.BUDGET_EXHAUSTED);
  assert.equal(budgetPlanner.stats().cacheMisses, 2);
  assert.equal(budgetPlanner.stats().cacheEntries, 0);
  const zeroRoute = budgetPlanner.findRoute({
    origin: 'A0', destination: 'A0', access: 'CIVIL', maxExpansions: 1,
  });
  assert.equal(zeroRoute.status, ROUTE_STATUS.READY);
  assert.equal(zeroRoute.costSeconds, 0);
  assert.equal(budgetPlanner.findRoute({
    origin: 'A0', destination: 'B2', access: 'CIVIL', maxExpansions: 100,
  }).status, ROUTE_STATUS.READY);

  const tinyPathPlanner = createRoutePlanner(graph, { maxPathLanes: 1 });
  const tooLong = tinyPathPlanner.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  assert.equal(tooLong.status, ROUTE_STATUS.BUDGET_EXHAUSTED);
  assert.equal(tooLong.detail, 'MAX_PATH_LANES');

  assert.throws(() => planner.findRoute({ origin: 'A0', destination: 'B2', access: 'BUS' }), /TAXI or CIVIL/);
  assert.throws(() => planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL', extra: 1 }), /unknown field/);
  assert.throws(() => planner.findRoute({ origin: 'A0', destination: {}, access: 'CIVIL' }), /exactly one/);
  assert.throws(() => planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL', maxExpansions: 0 }), /within 1/);
  assert.throws(() => createRoutePlanner(graph, { maxCacheEntries: 1000 }), /within 1\.\.256/);
  assert.throws(() => createRoutePlanner(graph, { maxExpansions: 20000 }), /within 1\.\.16384/);
  assert.throws(() => createRoutePlanner({}), /expected a lane graph/);
});

test('version and blockage changes invalidate the versioned LRU cache', () => {
  const graph = fixtureGraph();
  const planner = createRoutePlanner(graph);
  const request = { origin: 'A0', destination: 'B2', access: 'CIVIL' };
  const first = planner.findRoute(request);
  const hit = planner.findRoute(request);
  assert.equal(hit, first);
  let stats = planner.stats();
  assert.equal(stats.cacheHits, 1);
  assert.equal(stats.cacheMisses, 1);
  assert.equal(stats.cacheEntries, 1);

  // graphVersion / costVersion changes clear the cache; same value is a no-op.
  assert.equal(planner.setVersions({ graphVersion: 'graph-v2' }), true);
  stats = planner.stats();
  assert.equal(stats.cacheEntries, 0);
  assert.equal(stats.invalidations.versions, 1);
  assert.equal(stats.invalidations.total, 1);
  const afterVersion = planner.findRoute(request);
  assert.notEqual(afterVersion, first);
  assert.equal(afterVersion.graphVersion, 'graph-v2');
  assert.equal(afterVersion.costVersion, 'route-cost-v1');
  assert.equal(planner.findRoute(request), afterVersion);
  assert.equal(planner.setVersions({ graphVersion: 'graph-v2' }), false);
  assert.equal(planner.setVersions({ costVersion: 'route-cost-v2' }), true);
  const afterCost = planner.findRoute(request);
  assert.equal(afterCost.costVersion, 'route-cost-v2');
  assert.equal(planner.stats().invalidations.versions, 2);

  // Blocked-set changes clear the cache and never return stale routes.
  assert.equal(planner.setBlocked(['V0']), true);
  stats = planner.stats();
  assert.equal(stats.cacheEntries, 0);
  assert.equal(stats.invalidations.blocked, 1);
  const rerouted = planner.findRoute(request);
  assert.deepEqual(rerouted.path, ['A0', 'A1', 'V1', 'B2']);
  assert.notEqual(rerouted, afterCost);
  assert.equal(planner.setBlocked(['V0']), false);
  assert.equal(planner.stats().invalidations.blocked, 1);
  assert.equal(planner.setBlocked([]), true);
  assert.deepEqual(planner.findRoute(request).path, ['A0', 'V0', 'B1', 'B2']);

  // Traffic changes invalidate; signatures are exposed for ETA staleness checks.
  const oldTrafficSignature = planner.trafficSignature;
  assert.equal(planner.setTrafficSeconds({ V0: 2 }), true);
  assert.notEqual(planner.trafficSignature, oldTrafficSignature);
  assert.equal(planner.stats().cacheEntries, 0);
  assert.deepEqual(planner.findRoute(request).path, ['A0', 'A1', 'V1', 'B2']);
  const signatures = planner.signatures();
  assert.equal(signatures.graphVersion, 'graph-v2');
  assert.equal(signatures.costVersion, 'route-cost-v2');
  assert.equal(signatures.blockedSignature, planner.blockedSignature);
  assert.equal(signatures.trafficSignature, planner.trafficSignature);

  // Manual invalidation and negative caching semantics.
  const entriesBefore = planner.stats().cacheEntries;
  assert.equal(planner.invalidate(), entriesBefore);
  assert.equal(planner.stats().cacheEntries, 0);
  assert.equal(planner.stats().invalidations.manual, 1);
  const unknownRequest = { origin: 'missing', destination: 'B2', access: 'CIVIL' };
  const negative = planner.findRoute(unknownRequest);
  assert.equal(negative.status, ROUTE_STATUS.ORIGIN_UNKNOWN);
  assert.equal(planner.findRoute(unknownRequest), negative);
  const negativeStats = planner.stats();
  assert.equal(negativeStats.cacheEntries, 1);
  assert.equal(negativeStats.cacheHits, 3); // first + version hit + negative hit

  // BUDGET_EXHAUSTED is never cached, including in a fresh planner.
  const fresh = createRoutePlanner(graph);
  const budgetRequest = { ...request, maxExpansions: 1 };
  fresh.findRoute(budgetRequest);
  fresh.findRoute(budgetRequest);
  assert.equal(fresh.stats().cacheEntries, 0);
  assert.equal(fresh.stats().cacheMisses, 2);

  // LRU capacity and deterministic eviction (oldest lastUsed).
  const lru = createRoutePlanner(graph, { maxCacheEntries: 2 });
  const a = lru.findRoute({ origin: 'A0', destination: 'A1', access: 'CIVIL' });
  const b = lru.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  assert.equal(lru.stats().cacheEntries, 2);
  assert.equal(lru.findRoute({ origin: 'A0', destination: 'A1', access: 'CIVIL' }), a);
  const c = lru.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  let lruStats = lru.stats();
  assert.equal(lruStats.cacheEntries, 2);
  assert.equal(lruStats.cacheEvictions, 1);
  // A was refreshed, B was oldest and is evicted; C is present.
  assert.equal(lru.findRoute({ origin: 'A0', destination: 'A1', access: 'CIVIL' }), a);
  const bAgain = lru.findRoute({ origin: 'A0', destination: 'A2', access: 'CIVIL' });
  assert.notEqual(bAgain, b);
  lruStats = lru.stats();
  assert.equal(lruStats.cacheEntries, 2);
  assert.equal(lruStats.cacheEvictions, 2);
  assert.ok(c.path);

  // Default cache cap is 64 entries.
  const grid = createLaneGraph(createGridMap());
  const defaultCapPlanner = createRoutePlanner(grid);
  assert.equal(defaultCapPlanner.stats().maxCacheEntries, 64);
  const ids = grid.laneIds();
  for (let i = 0; i < 70; i++) {
    const result = defaultCapPlanner.findRoute({
      origin: ids[i % ids.length],
      destination: ids[(100 + i) % ids.length],
      access: 'CIVIL',
    });
    assert.ok(result.status === ROUTE_STATUS.READY || result.status === ROUTE_STATUS.UNREACHABLE);
  }
  const cappedStats = defaultCapPlanner.stats();
  assert.equal(cappedStats.cacheEntries, 64);
  assert.ok(cappedStats.cacheEvictions >= 6);
});

test('service zone destinations resolve deterministically and reject access mismatches', () => {
  const pickupZone = {
    zoneId: 'zone:pickup',
    kind: 'PICKUP',
    access: ['TAXI'],
    polygon: [[22, 8], [28, 8], [28, 12], [22, 12]],
    laneIds: ['B2'],
    anchor: { point: [25, 0, 10], laneId: 'B2' },
  };
  const bothZone = {
    zoneId: 'zone:both',
    kind: 'BOTH',
    access: ['TAXI', 'CIVIL'],
    polygon: [[12, 8], [28, 8], [28, 12], [12, 12]],
    laneIds: ['B2', 'B1'],
    anchor: { point: [15, 0, 10], laneId: 'B1' },
  };
  const map = validateMapData(fixtureMap({ serviceZones: [pickupZone, bothZone] }));
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph);

  const taxiRoute = planner.findRoute({
    origin: 'A0',
    destination: { zoneId: 'zone:pickup' },
    access: 'TAXI',
  });
  assert.equal(taxiRoute.status, ROUTE_STATUS.READY);
  assert.equal(taxiRoute.path.at(-1), 'B2');
  assert.equal(taxiRoute.destinationKind, 'ZONE');
  assert.equal(taxiRoute.destinationId, 'zone:pickup');
  assert.equal(taxiRoute.destinationLaneId, 'B2');

  const civilDenied = planner.findRoute({
    origin: 'A0',
    destination: { zoneId: 'zone:pickup' },
    access: 'CIVIL',
  });
  assert.equal(civilDenied.status, ROUTE_STATUS.SERVICE_ACCESS_MISMATCH);
  assert.equal(civilDenied.path, null);
  assert.equal(civilDenied.costSeconds, Number.POSITIVE_INFINITY);
  // A bare string destination is always a lane ID, never implicit zone lookup.
  assert.equal(planner.findRoute({
    origin: 'A0', destination: 'zone:pickup', access: 'TAXI',
  }).status, ROUTE_STATUS.DESTINATION_UNKNOWN);

  const unknownZone = planner.findRoute({
    origin: 'A0',
    destination: { zoneId: 'zone:missing' },
    access: 'TAXI',
  });
  assert.equal(unknownZone.status, ROUTE_STATUS.DESTINATION_UNKNOWN);

  // Multiple serving lanes resolve lexicographically; blocked lanes shift the choice.
  const resolved = planner.resolveDestination({ zoneId: 'zone:both' }, 'CIVIL');
  assert.equal(resolved.status, ROUTE_STATUS.READY);
  assert.equal(resolved.kind, 'ZONE');
  assert.equal(resolved.laneId, 'B1');
  assert.deepEqual(resolved.candidateLaneIds, ['B1', 'B2']);
  assert.ok(Object.isFrozen(resolved));
  assert.ok(Object.isFrozen(resolved.candidateLaneIds));
  assert.equal(resolveDestination(planner, { serviceZoneId: 'zone:both' }, 'CIVIL').laneId, 'B1');
  assert.equal(planner.resolveDestination({ zoneId: 'zone:both' }, 'TAXI').laneId, 'B1');
  assert.equal(planner.resolveDestination('B1', 'CIVIL').kind, 'LANE');
  assert.equal(planner.resolveDestination('missing', 'CIVIL').status, ROUTE_STATUS.DESTINATION_UNKNOWN);

  planner.setBlocked(['B1']);
  assert.equal(planner.resolveDestination({ zoneId: 'zone:both' }, 'CIVIL').laneId, 'B2');
  const zoneRoute = planner.findRoute({
    origin: 'A0', destination: { zoneId: 'zone:both' }, access: 'CIVIL',
  });
  assert.equal(zoneRoute.status, ROUTE_STATUS.READY);
  assert.equal(zoneRoute.path.at(-1), 'B2');
  planner.setBlocked(['B1', 'B2']);
  const allBlocked = planner.resolveDestination({ zoneId: 'zone:both' }, 'CIVIL');
  assert.equal(allBlocked.status, ROUTE_STATUS.BLOCKED);
  assert.deepEqual(allBlocked.candidateLaneIds, ['B1', 'B2']);
  assert.equal(planner.findRoute({
    origin: 'A0', destination: { zoneId: 'zone:both' }, access: 'CIVIL',
  }).status, ROUTE_STATUS.BLOCKED);
  planner.setBlocked([]);

  // A zone whose serving lanes lack the requested access class is a mismatch.
  const restricted = validateMapData(makeMap([
    lane('c0', [0, 0, 0], [10, 0, 0], { access: ['CIVIL'] }),
    lane('c1', [10, 0, 0], [20, 0, 0], { access: ['CIVIL'] }),
  ], [], {
    serviceZones: [{
      zoneId: 'zone:civil-only',
      kind: 'DROPOFF',
      access: ['TAXI'],
      polygon: [[12, -2], [18, -2], [18, 2], [12, 2]],
      laneIds: ['c1'],
      anchor: { point: [15, 0, 0], laneId: 'c1' },
    }],
  }));
  const restrictedPlanner = createRoutePlanner(createLaneGraph(restricted));
  assert.equal(restrictedPlanner.resolveDestination({ zoneId: 'zone:civil-only' }, 'TAXI').status,
    ROUTE_STATUS.SERVICE_ACCESS_MISMATCH);
});

test('cooperative route tasks slice expansions, match findRoute and reject stale state', () => {
  const graph = fixtureGraph();
  const planner = createRoutePlanner(graph);
  const request = { origin: 'A0', destination: 'B2', access: 'CIVIL' };
  const expected = planner.findRoute(request);

  const task = planner.createRouteTask(request, { sliceExpansions: 1 });
  const firstStep = task.step();
  assert.equal(firstStep.done, false);
  assert.equal(firstStep.rejected, false);
  assert.equal(firstStep.result, null);
  assert.equal(firstStep.reason, null);
  let outcome = firstStep;
  let steps = 0;
  while (!outcome.done) {
    outcome = task.step(1);
    steps++;
    assert.ok(steps < 100, 'task must terminate within the bounded fixture graph');
  }
  assert.equal(outcome.rejected, false);
  assert.equal(outcome.reason, null);
  assertCanonicalEqual(outcome.result, expected);
  assert.equal(task.step(), outcome, 'completed task replays its terminal outcome');

  // Standalone factory and disposal.
  const standalone = createRouteTask(planner, request, { sliceExpansions: 2 });
  let standaloneOutcome = standalone.step();
  while (!standaloneOutcome.done) standaloneOutcome = standalone.step(2);
  assertCanonicalEqual(standaloneOutcome.result, expected);
  const disposable = createRouteTask(planner, request, { sliceExpansions: 1 });
  assert.equal(disposable.step().done, false);
  disposable.dispose();
  disposable.dispose();
  const disposed = disposable.step();
  assert.equal(disposed.done, true);
  assert.equal(disposed.rejected, true);
  assert.equal(disposed.reason, TASK_STATUS.DISPOSED);
  assert.equal(disposed.result, null);

  // Immediate negative results are delivered on the first step and still check staleness.
  const unknownTask = createRouteTask(planner, {
    origin: 'missing', destination: 'B2', access: 'CIVIL',
  });
  const unknownOutcome = unknownTask.step();
  assert.equal(unknownOutcome.done, true);
  assert.equal(unknownOutcome.rejected, false);
  assert.equal(unknownOutcome.result.status, ROUTE_STATUS.ORIGIN_UNKNOWN);

  const staleUnknown = createRouteTask(planner, {
    origin: 'missing', destination: 'B2', access: 'CIVIL',
  });
  planner.setVersions({ graphVersion: 'stale-graph' });
  const staleUnknownOutcome = staleUnknown.step();
  assert.equal(staleUnknownOutcome.done, true);
  assert.equal(staleUnknownOutcome.rejected, true);
  assert.equal(staleUnknownOutcome.reason, TASK_STATUS.STALE_PLANNER_STATE);

  // A running task is rejected after version, blockage or traffic change, never replanned.
  for (const mutate of [
    (p) => p.setVersions({ costVersion: 'stale-cost' }),
    (p) => p.setBlocked(['V0']),
    (p) => p.setTrafficSeconds({ V1: 4 }),
  ]) {
    const freshPlanner = createRoutePlanner(graph);
    const running = freshPlanner.createRouteTask(request, { sliceExpansions: 1 });
    const stepOne = running.step();
    assert.equal(stepOne.done, false);
    mutate(freshPlanner);
    const rejected = running.step();
    assert.equal(rejected.done, true);
    assert.equal(rejected.rejected, true);
    assert.equal(rejected.reason, TASK_STATUS.STALE_PLANNER_STATE);
    assert.equal(rejected.result, null);
    assert.equal(freshPlanner.stats().tasksRejected, 1);
    assert.equal(rejected, running.step(), 'rejected outcome is stable');
  }
  const stats = planner.stats();
  assert.ok(stats.tasksCreated >= 5);
  assert.ok(stats.tasksCompleted >= 3);
  assert.ok(stats.tasksRejected >= 1);

  assert.throws(() => planner.createRouteTask(request, { sliceExpansions: 0 }), /within 1/);
  assert.throws(() => planner.createRouteTask(request, { extra: 1 }), /unknown field/);
  assert.throws(() => createRouteTask({}, request), /expected a route planner/);
});

test('graph and planner modules stay pure ES modules without renderer, DOM or wall clock', () => {
  const files = ['semantic-map.js', 'lane-graph.js', 'route-planner.js'];
  const forbidden = [
    /\bfrom\s+['"][^'"]*three[^'"]*['"]/,
    /\bimport\s*\(/,
    /\bdocument\b/,
    /\bwindow\b/,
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
    const url = new URL(`../src/sim/autonomy/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }
  }
  const graph = fixtureGraph();
  const planner = createRoutePlanner(graph);
  assert.ok(Object.isFrozen(graph));
  assert.ok(Object.isFrozen(graph.map));
  assert.ok(Object.isFrozen(planner));
  assert.throws(() => {
    graph.lane('A0').points[0][0] = 123;
  }, TypeError);
  const result = planner.findRoute({ origin: 'A0', destination: 'B2', access: 'CIVIL' });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.path));
  assert.throws(() => {
    result.path.push('X');
  }, TypeError);
  assert.equal(ROUTE_STATUS.READY, 'READY');
  assert.equal(ROUTE_STATUS.BLOCKED, 'BLOCKED');
  assert.equal(ROUTE_STATUS.UNREACHABLE, 'UNREACHABLE');
  assert.equal(ROUTE_STATUS.ORIGIN_UNKNOWN, 'ORIGIN_UNKNOWN');
  assert.equal(ROUTE_STATUS.DESTINATION_UNKNOWN, 'DESTINATION_UNKNOWN');
  assert.equal(ROUTE_STATUS.SERVICE_ACCESS_MISMATCH, 'SERVICE_ACCESS_MISMATCH');
  assert.equal(ROUTE_STATUS.BUDGET_EXHAUSTED, 'BUDGET_EXHAUSTED');
});
