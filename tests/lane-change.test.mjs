/**
 * Deterministic tests for PBI 304: route geometry compilation, 120 Hz lateral
 * control with physical limits, and optional lane-change policy with committed
 * continuity and cooldown.
 *
 * Covers map/graph route compilation (exact TURN movement geometry, endpoint
 * continuity, heading step, grade, vertex caps), lateral steering/preview and
 * feasibility reasons (corridor, reverse, height/heading, mechanical curvature,
 * requested/actual overspeed, route end, stale/future/discontinuous), absence
 * of hidden longitudinal braking, bounded controller caps, lane-change gate
 * order/thresholds/cooldown inclusive boundary, committed latch continuity,
 * explicit release with preserved cooldown, fail-closed UNKNOWN cases,
 * determinism and frozen immutable outputs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import {
  ACCESS_CLASSES,
  createGridMap,
  validateMapData,
} from '../src/sim/autonomy/semantic-map.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createRoutePlanner, ROUTE_STATUS } from '../src/sim/autonomy/route-planner.js';
import {
  LATERAL_DEFAULTS,
  LATERAL_LIMITS,
  LATERAL_REASON,
  LATERAL_STATUS,
  LATERAL_VERSION,
  compileLateralRoute,
  createLateralController,
  evaluateLateralControl,
} from '../src/sim/autonomy/lateral.js';
import {
  LANE_CHANGE_ACTION,
  LANE_CHANGE_COVERAGE,
  LANE_CHANGE_DEFAULTS,
  LANE_CHANGE_FACT,
  LANE_CHANGE_INTENT,
  LANE_CHANGE_LIMITS,
  LANE_CHANGE_PARAMETER_KEYS,
  LANE_CHANGE_REASON,
  LANE_CHANGE_STATUS,
  LANE_CHANGE_VERSION,
  evaluateLaneChange,
  readLaneChangeParameters,
} from '../src/sim/autonomy/lane-change.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
  createFixture,
  createRng,
} from './helpers/index.mjs';

const SESSION = 'session-304';
const PROFILE_ID = 'profile-304';
const PROFILE_VERSION = 'v1';

/* -------------------------------------------------------------------------- */
/* Shared fixtures                                                            */
/* -------------------------------------------------------------------------- */

function makeProfile(overrides = {}, options = {}) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId: options.profileId ?? PROFILE_ID,
    versionId: options.versionId ?? PROFILE_VERSION,
    schemaVersion: options.schemaVersion ?? 1,
    catalogVersion: options.catalogVersion ?? 1,
    units: options.units ?? 'SI',
    parameters,
  };
}

function makeLane(id, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 13.89,
    points: options.points ?? [[0, 0, 0], [100, 0, 0]],
    ...(options.leftNeighborId ? { leftNeighborId: options.leftNeighborId } : {}),
    ...(options.rightNeighborId ? { rightNeighborId: options.rightNeighborId } : {}),
  };
}

function makeMap(lanes, connections = [], extra = {}) {
  return validateMapData({
    schemaVersion: 'autonomy-map-v1',
    mapId: extra.mapId ?? 'map-304',
    units: 'SI',
    lanes,
    connections,
    ...(extra.intersections ? { intersections: extra.intersections } : {}),
    ...(extra.graphVersion ? { graphVersion: extra.graphVersion } : {}),
  });
}

function straightMap(lengthM = 200, options = {}) {
  return makeMap([
    makeLane('S', {
      points: [[0, 0, 0], [lengthM, 0, 0]],
      access: options.access ?? ['CIVIL', 'TAXI'],
    }),
  ]);
}

function straightTrajectory(lengthM = 200) {
  const map = straightMap(lengthM);
  const graph = createLaneGraph(map);
  return compileLateralRoute({ map, graph, path: ['S'] });
}

function makeCurveMap(options = {}) {
  const radius = options.radius ?? 10;
  const steps = options.steps ?? 8;
  const centerZ = radius;
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const angle = (Math.PI / 2) * (i / steps);
    points.push([
      radius * Math.sin(angle),
      0,
      centerZ - radius * Math.cos(angle),
    ]);
  }
  points[0] = [0, 0, 0];
  points[points.length - 1] = [radius, 0, centerZ];
  return makeMap(
    [
      makeLane('A', { points: [[-10, 0, 0], [0, 0, 0]] }),
      makeLane('B', { points: [[10, 0, 10], [10, 0, 30]] }),
    ],
    [{
      from: 'A',
      to: 'B',
      kind: 'TURN',
      intersectionId: 'i1',
      movement: { id: 'm-a-b', points },
    }],
    { intersections: [{ id: 'i1', center: [0, 0, centerZ] }] },
  );
}

function gridRoute(n = 0) {
  const map = createGridMap();
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph);
  const origin = 'grid:h:E:-600:-600';
  const destination = 'grid:h:E:600:480';
  const routes = [
    planner.findRoute({ origin, destination, access: 'CIVIL' }),
    planner.findRoute({ origin: 'grid:h:E:600:-600', destination: 'grid:v:S:600:480', access: 'CIVIL' }),
  ];
  const route = routes[n % routes.length];
  return { map, graph, planner, route };
}

const STRAIGHT_VEHICLE = Object.freeze({ fullLockRadiusM: 5.5 });
const STRAIGHT_OBSERVATION_BASE = Object.freeze({
  tick: 100,
  positionM: [20, 0, 0],
  headingRad: 0,
  speedMps: 10,
});

function lateralInput(trajectory, overrides = {}) {
  const tick = overrides.tick ?? 100;
  const observation = overrides.observation ?? {
    ...STRAIGHT_OBSERVATION_BASE,
    tick,
  };
  const input = {
    tick,
    observation,
    trajectory,
    requestedSpeedMps: overrides.requestedSpeedMps ?? 10,
    vehicle: overrides.vehicle ?? STRAIGHT_VEHICLE,
  };
  if (overrides.discontinuity !== undefined) input.discontinuity = overrides.discontinuity;
  if (overrides.corridorHalfWidthM !== undefined) input.corridorHalfWidthM = overrides.corridorHalfWidthM;
  if (overrides.maxHeadingErrorRad !== undefined) input.maxHeadingErrorRad = overrides.maxHeadingErrorRad;
  if (overrides.routeEndToleranceM !== undefined) input.routeEndToleranceM = overrides.routeEndToleranceM;
  return input;
}

function makeContext(overrides = {}) {
  const tick = overrides.tick ?? 1000;
  return {
    sessionId: overrides.sessionId ?? SESSION,
    worldEpoch: overrides.worldEpoch ?? 1,
    tick,
    actor: {
      id: overrides.actorId ?? 'veh-1',
      incarnation: overrides.incarnation ?? 1,
      pos: overrides.pos ?? [0, 0, 0],
      heading: overrides.heading ?? 0,
      access: overrides.access ?? 'CIVIL',
      speed: overrides.speed ?? 10,
      radius: 2,
    },
    lane: {
      status: overrides.laneStatus ?? 'ON_LANE',
      laneId: overrides.laneId ?? 'L-current',
      category: 'urban',
      speedLimitMps: 13.89,
    },
    neighbors: {
      coverage: overrides.neighborsCoverage ?? 'COMPLETE',
      left: overrides.leftNeighborId === undefined
        ? { status: 'PRESENT', laneId: 'L-left' }
        : overrides.leftNeighborId === null
          ? { status: 'MISSING', laneId: null }
          : { status: 'PRESENT', laneId: overrides.leftNeighborId },
      right: overrides.rightNeighborId === undefined
        ? { status: 'PRESENT', laneId: 'L-right' }
        : overrides.rightNeighborId === null
          ? { status: 'MISSING', laneId: null }
          : { status: 'PRESENT', laneId: overrides.rightNeighborId },
    },
    completeness: {
      vehicles: true,
      intent: true,
      distances: true,
      obstacles: true,
      zones: true,
      signals: true,
      priority: true,
    },
    mapId: 'map-304',
    graphVersion: 'graph-v1',
  };
}

function makeNeighbor(laneId, overrides = {}) {
  return {
    laneId,
    access: overrides.access ?? ['CIVIL', 'TAXI'],
    frontGapM: overrides.frontGapM === undefined ? 20 : overrides.frontGapM,
    backGapM: overrides.backGapM === undefined ? 15 : overrides.backGapM,
    speedMps: overrides.speedMps === undefined ? 14 : overrides.speedMps,
  };
}

function makeLateral(overrides = {}) {
  return {
    coverage: overrides.coverage ?? LANE_CHANGE_COVERAGE.COMPLETE,
    currentLaneId: overrides.currentLaneId ?? 'L-current',
    ownLaneLeaderSpeedMps: overrides.ownLaneLeaderSpeedMps === undefined
      ? 9
      : overrides.ownLaneLeaderSpeedMps,
    left: Object.prototype.hasOwnProperty.call(overrides, 'left')
      ? overrides.left
      : makeNeighbor('L-left', overrides.leftOptions),
    right: Object.prototype.hasOwnProperty.call(overrides, 'right')
      ? overrides.right
      : makeNeighbor('L-right', overrides.rightOptions),
  };
}

function laneChangeInput(overrides = {}) {
  const explicitContextTick = overrides.contextOptions && overrides.contextOptions.tick !== undefined
    ? overrides.contextOptions.tick
    : undefined;
  const decisionTick = overrides.decisionTick ?? explicitContextTick ?? 1000;
  const context = overrides.context ?? makeContext({
    ...(overrides.contextOptions ?? {}),
    tick: explicitContextTick ?? decisionTick,
  });
  const input = {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    intent: overrides.intent === undefined ? LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE : overrides.intent,
    targetLaneId: overrides.targetLaneId === undefined ? 'L-left' : overrides.targetLaneId,
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: overrides.profile === undefined ? makeProfile(overrides.profileOverrides ?? {}) : overrides.profile,
    lateral: overrides.lateral ?? makeLateral(overrides.lateralOptions ?? {}),
  };
  if (overrides.state !== undefined) input.state = overrides.state;
  if (overrides.binding !== undefined) input.binding = overrides.binding;
  if (overrides.discontinuity !== undefined) input.discontinuity = overrides.discontinuity;
  return input;
}

/* -------------------------------------------------------------------------- */
/* Route compilation                                                          */
/* -------------------------------------------------------------------------- */

test('route compilation builds headings, exact TURN movement geometry and curves', () => {
  const { map, graph, route } = gridRoute(0);
  assert.equal(route.status, ROUTE_STATUS.READY);
  assert.ok(route.path.length > 2);

  const compiled = compileLateralRoute({ map, graph, path: route.path, access: 'CIVIL' });
  assert.equal(compiled.schemaVersion, LATERAL_VERSION);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.status, LATERAL_STATUS.OK);
  assert.equal(compiled.reason, LATERAL_REASON.OK);
  assert.equal(compiled.mapId, map.mapId);
  assert.equal(compiled.graphVersion, map.graphVersion);
  assert.equal(compiled.access, 'CIVIL');
  assert.deepEqual(compiled.laneIds, route.path);
  assert.equal(compiled.vertexCount, compiled.vertices.length);
  assert.equal(compiled.vertices.length, compiled.headingsRad.length);
  assert.equal(compiled.segments.length, compiled.vertices.length - 1);
  assert.ok(compiled.vertexCount <= LATERAL_LIMITS.maxVerticesPerTrajectory);
  assert.ok(compiled.totalLengthM > 0);
  assert.ok(Object.isFrozen(compiled));
  assert.ok(Object.isFrozen(compiled.vertices));
  assert.ok(Object.isFrozen(compiled.vertices[0]));
  assert.ok(Object.isFrozen(compiled.segments));
  assert.ok(Object.isFrozen(compiled.curves));

  // Every vertex heading and segment heading agrees with atan2(dz, dx).
  for (let i = 0; i < compiled.segments.length; i++) {
    const segment = compiled.segments[i];
    const a = compiled.vertices[segment.fromVertex];
    const b = compiled.vertices[segment.toVertex];
    const expectedHeading = Math.atan2(b.z - a.z, b.x - a.x);
    assertClose(segment.headingRad, expectedHeading, 1e-12);
    assertClose(compiled.vertices[i].headingRad, segment.headingRad, 1e-12);
    assert.equal(compiled.headingsRad[i], segment.headingRad);
    assertClose(segment.grade, Math.abs(b.y - a.y) / Math.hypot(b.x - a.x, b.z - a.z), 1e-12);
  }
  assertClose(compiled.vertices.at(-1).headingRad, compiled.segments.at(-1).headingRad, 1e-12);

  // TURN movement intermediate points are the exact authored geometry points.
  let turnConnections = 0;
  for (let i = 1; i < route.path.length; i++) {
    const connection = graph.connection(route.path[i - 1], route.path[i]);
    if (connection.kind !== 'TURN') continue;
    turnConnections++;
    const points = connection.movement.points;
    for (let p = 1; p < points.length - 1; p++) {
      const found = compiled.vertices.some((vertex) => (
        vertex.x === points[p][0] && vertex.y === points[p][1] && vertex.z === points[p][2]
      ));
      assert.ok(found, `movement point ${p} of TURN ${connection.from}->${connection.to} must be compiled`);
    }
  }
  assert.ok(turnConnections > 0, 'grid route must exercise TURN movement geometry');

  // Curvature records convert geometry to physical corner-speed advisories.
  assert.ok(compiled.curves.length > 0);
  for (const curve of compiled.curves) {
    assert.ok(curve.radiusM > 0);
    assert.ok(curve.curvature > 0);
    assertClose(curve.curvature, 1 / curve.radiusM, 1e-12);
    assertClose(
      curve.cornerSpeedLimitMps,
      Math.sqrt(LATERAL_DEFAULTS.cornerAccelerationMps2 * curve.radiusM),
      1e-12,
    );
    assertClose(curve.angleRad, Math.abs(curve.signedTurnRad), 1e-12);
  }
  assert.equal(LATERAL_DEFAULTS.cornerAccelerationMps2, 3.5);
  assert.ok(compiled.minRadiusM > 0);
  assertClose(
    compiled.minimumCornerSpeedLimitMps,
    Math.sqrt(3.5 * compiled.minRadiusM),
    1e-12,
  );

  // Single-lane route works and determinism is byte-identical on replay.
  const single = compileLateralRoute({ map, graph, path: [route.path[0]] });
  assert.equal(single.ok, true);
  assert.equal(single.vertexCount, 2);
  assert.equal(single.curves.length, 0);
  assert.doesNotThrow(() => assertCanonicalEqual(
    compileLateralRoute({ map, graph, path: route.path, access: 'CIVIL' }),
    compiled,
  ));
});

test('route compilation rejects missing connectors, access mismatch and malformed input', () => {
  const laneA = makeLane('A', { points: [[0, 0, 0], [10, 0, 0]] });
  const laneB = makeLane('B', { points: [[50, 0, 0], [60, 0, 0]] });
  const disconnected = makeMap([laneA, laneB]);
  const graph = createLaneGraph(disconnected);
  const missing = compileLateralRoute({ map: disconnected, graph, path: ['A', 'B'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(missing.reason, LATERAL_REASON.MISSING_CONNECTOR);

  // Graph from another map version is refused.
  const otherMap = makeMap([laneA, laneB], [], { graphVersion: 'other-v1' });
  const mismatch = compileLateralRoute({ map: otherMap, graph, path: ['A'] });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, LATERAL_STATUS.UNKNOWN);
  assert.equal(mismatch.reason, LATERAL_REASON.GRAPH_MAP_MISMATCH);

  // Access filtering on the compiled path.
  const civilOnly = makeMap([makeLane('C', { access: ['CIVIL'] })]);
  const civilGraph = createLaneGraph(civilOnly);
  const denied = compileLateralRoute({ map: civilOnly, graph: civilGraph, path: ['C'], access: 'TAXI' });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, LATERAL_STATUS.UNKNOWN);
  assert.equal(denied.reason, LATERAL_REASON.ACCESS_MISMATCH);

  // Invalid map/graph/route input fail closed.
  assert.equal(compileLateralRoute({ map: {}, graph, path: ['A'] }).reason, LATERAL_REASON.INVALID_MAP);
  assert.equal(
    compileLateralRoute({ map: disconnected, graph: {}, path: ['A'] }).reason,
    LATERAL_REASON.INVALID_GRAPH,
  );
  assert.equal(
    compileLateralRoute({ map: disconnected, graph, path: [] }).reason,
    LATERAL_REASON.INVALID_ROUTE,
  );
  assert.equal(
    compileLateralRoute({ map: disconnected, graph, path: ['A', 'missing'] }).reason,
    LATERAL_REASON.INVALID_ROUTE,
  );
  assert.equal(
    compileLateralRoute({ map: disconnected, graph, path: ['A'], access: 'BUS' }).reason,
    LATERAL_REASON.INVALID_INPUT,
  );
  assert.equal(
    compileLateralRoute({ map: disconnected, graph, path: ['A'], extra: 1 }).reason,
    LATERAL_REASON.INVALID_INPUT,
  );
  assert.equal(ACCESS_CLASSES.length, 2);
});

test('route compilation enforces endpoint continuity, heading step, grade and vertex caps', () => {
  // Endpoint continuity tolerance is 1e-6 m; a perturbed TURN endpoint rejects.
  const arcPoints = [];
  for (let i = 0; i <= 8; i++) {
    const t = (Math.PI / 2) * (i / 8);
    arcPoints.push([10 * Math.sin(t), 0, 10 - 10 * Math.cos(t)]);
  }
  arcPoints[0] = [0.002, 0, 0];
  const discontinuousMap = makeMap(
    [
      makeLane('A', { points: [[-10, 0, 0], [0, 0, 0]] }),
      makeLane('B', { points: [[10, 0, 10], [10, 0, 30]] }),
    ],
    [{
      from: 'A', to: 'B', kind: 'TURN', intersectionId: 'i1',
      movement: { id: 'm-a-b', points: arcPoints },
    }],
    { intersections: [{ id: 'i1', center: [0, 0, 10] }] },
  );
  const discontinuousGraph = createLaneGraph(discontinuousMap);
  const discontinuity = compileLateralRoute({
    map: discontinuousMap, graph: discontinuousGraph, path: ['A', 'B'],
  });
  assert.equal(discontinuity.ok, false);
  assert.equal(discontinuity.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(discontinuity.reason, LATERAL_REASON.ENDPOINT_DISCONTINUITY);

  // Heading step limit 20 degrees: a 90-degree lane kink is rejected, an
  // 18-degree step is accepted.
  const sharpMap = makeMap([makeLane('K', { points: [[0, 0, 0], [10, 0, 0], [10, 0, 10]] })]);
  const sharp = compileLateralRoute({ map: sharpMap, graph: createLaneGraph(sharpMap), path: ['K'] });
  assert.equal(sharp.ok, false);
  assert.equal(sharp.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(sharp.reason, LATERAL_REASON.SHARP_GEOMETRY);

  const gentleAngle = (18 * Math.PI) / 180;
  const gentleMap = makeMap([makeLane('G', {
    points: [[0, 0, 0], [10, 0, 0], [10 + 10 * Math.cos(gentleAngle), 0, 10 * Math.sin(gentleAngle)]],
  })]);
  const gentle = compileLateralRoute({
    map: gentleMap, graph: createLaneGraph(gentleMap), path: ['G'],
  });
  assert.equal(gentle.ok, true);
  assert.equal(LATERAL_DEFAULTS.maxHeadingStepRad, (20 * Math.PI) / 180);

  // Grade limit 0.08: 0.08 exactly is accepted, 0.081 is rejected.
  const steepMap = makeMap([makeLane('H', { points: [[0, 0, 0], [10, 0.81, 0]] })]);
  const steep = compileLateralRoute({ map: steepMap, graph: createLaneGraph(steepMap), path: ['H'] });
  assert.equal(steep.ok, false);
  assert.equal(steep.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(steep.reason, LATERAL_REASON.UNSUPPORTED_GRADE);

  const okGradeMap = makeMap([makeLane('H2', { points: [[0, 0, 0], [10, 0.8, 0]] })]);
  const okGrade = compileLateralRoute({
    map: okGradeMap, graph: createLaneGraph(okGradeMap), path: ['H2'],
  });
  assert.equal(okGrade.ok, true);
  assertClose(okGrade.segments[0].grade, 0.08, 1e-12);
  assert.equal(LATERAL_DEFAULTS.gradeLimit, 0.08);

  // Vertical lane is rejected as unsupported grade, never given a fake heading.
  const verticalMap = makeMap([makeLane('V', { points: [[5, 0, 5], [5, 10, 5]] })]);
  const vertical = compileLateralRoute({
    map: verticalMap, graph: createLaneGraph(verticalMap), path: ['V'],
  });
  assert.equal(vertical.ok, false);
  assert.equal(vertical.reason, LATERAL_REASON.UNSUPPORTED_GRADE);

  // Vertex caps are 256 per trajectory: 256 accepted, 257 rejected (no truncation).
  const points256 = Array.from({ length: 256 }, (_, i) => [i, 0, 0]);
  const map256 = makeMap([makeLane('L256', { points: points256 })]);
  const graph256 = createLaneGraph(map256);
  const ok256 = compileLateralRoute({ map: map256, graph: graph256, path: ['L256'] });
  assert.equal(ok256.ok, true);
  assert.equal(ok256.vertexCount, 256);
  assert.equal(LATERAL_LIMITS.maxVerticesPerTrajectory, 256);

  const points257 = Array.from({ length: 257 }, (_, i) => [i, 0, 0]);
  const map257 = makeMap([makeLane('L257', { points: points257 })]);
  const tooLong = compileLateralRoute({
    map: map257, graph: createLaneGraph(map257), path: ['L257'],
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(tooLong.reason, LATERAL_REASON.VERTEX_LIMIT);
  assert.equal(tooLong.vertexCount, 0);
});

/* -------------------------------------------------------------------------- */
/* Lateral control                                                            */
/* -------------------------------------------------------------------------- */

test('lateral control steers toward preview, reports advisory limits and emits no braking', () => {
  const trajectory = straightTrajectory();
  assert.equal(trajectory.ok, true);

  const observation = { ...STRAIGHT_OBSERVATION_BASE };
  const before = canonicalClone(observation);
  const input = lateralInput(trajectory, { observation });
  const inputBefore = canonicalClone({ ...input, trajectory: undefined });
  const result = evaluateLateralControl(input);

  assert.equal(result.schemaVersion, LATERAL_VERSION);
  assert.equal(result.ok, true);
  assert.equal(result.status, LATERAL_STATUS.OK);
  assert.equal(result.feasible, true);
  assert.equal(result.reason, LATERAL_REASON.OK);
  assert.ok(result.steering >= -1 && result.steering <= 1);
  assert.ok(Object.isFrozen(result));
  assert.equal(result.writesPose, false);
  assert.equal(result.tick, 100);
  assert.equal(result.sourceTick, 100);
  assert.equal(result.requestedSpeedMps, 10);
  assert.equal(result.actualSpeedMps, 10);
  assert.equal(result.previewLengthM, 3 + 0.45 * 10);
  assert.equal(result.cornerSpeedLimitMps, null);
  assert.equal(result.cornerAccelerationMps2, 3.5);
  assert.equal(result.mechanicalLimitRadiusM, 5.5);
  assertClose(result.progressM, 20, 1e-9);
  assertClose(result.remainingM, 180, 1e-9);
  assertClose(result.headingErrorRad, 0, 1e-12);
  assert.ok(Array.isArray(result.previewPointM) && result.previewPointM.length === 3);
  assertClose(result.previewPointM[0], 20 + 3 + 0.45 * 10, 1e-9);
  assertClose(result.previewPointM[2], 0, 1e-9);

  // No pose/speed write and no hidden longitudinal braking surface.
  for (const forbidden of ['brake', 'throttle', 'gas', 'accelerationMps2', 'decelerationMps2', 'speedMps', 'positionM']) {
    assert.equal(forbidden in result, false, `lateral result must not expose ${forbidden}`);
  }
  assertCanonicalEqual(observation, before, 'observation must not be mutated');
  assertCanonicalEqual({ ...input, trajectory: undefined }, inputBefore);
  assertCanonicalEqual(evaluateLateralControl(input), result);

  // Steering sign: off to the right (+Z) steers negative (left) back to lane;
  // off to the left (-Z) steers positive (right) back to lane.
  const rightOfLane = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, 3], headingRad: 0, speedMps: 10 },
  }));
  assert.equal(rightOfLane.status, LATERAL_STATUS.OK);
  assert.ok(rightOfLane.lateralOffsetM < 0);
  assert.ok(rightOfLane.steering < 0);
  const leftOfLane = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, -3], headingRad: 0, speedMps: 10 },
  }));
  assert.equal(leftOfLane.status, LATERAL_STATUS.OK);
  assert.ok(leftOfLane.lateralOffsetM > 0);
  assert.ok(leftOfLane.steering > 0);

  // Normalized steering saturates within [-1, 1] at physical limits.
  const saturated = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, 3.9], headingRad: 0, speedMps: 0 },
    requestedSpeedMps: 0,
  }));
  assert.equal(saturated.status, LATERAL_STATUS.OK);
  assert.equal(saturated.steering, -1);
  assert.equal(saturated.cornerSpeedLimitMps, null);

  // Preview length uses actual speed: 3 + 0.45 * speed.
  const fast = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: 20 },
    requestedSpeedMps: 20,
  }));
  assert.equal(fast.previewLengthM, 3 + 0.45 * 20);
  assertClose(fast.previewPointM[0], 20 + 3 + 0.45 * 20, 1e-9);

  // Preview is clamped at route end while still traversable.
  const nearEnd = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [196, 0, 0], headingRad: 0, speedMps: 10 },
  }));
  assert.equal(nearEnd.status, LATERAL_STATUS.OK);
  assert.equal(nearEnd.reason, LATERAL_REASON.OK);
  assertClose(nearEnd.previewPointM[0], 200, 1e-9);
});

test('lateral control reports advisory curve limits and overspeed without braking', () => {
  const curveMap = makeCurveMap({ radius: 10, steps: 8 });
  const graph = createLaneGraph(curveMap);
  const compiled = compileLateralRoute({ map: curveMap, graph, path: ['A', 'B'] });
  assert.equal(compiled.ok, true);
  assert.ok(compiled.curves.length > 0);
  const expectedRadius = 10;
  assertClose(compiled.minRadiusM, expectedRadius, 0.05);
  const cornerLimit = Math.sqrt(3.5 * compiled.minRadiusM);
  assertClose(compiled.minimumCornerSpeedLimitMps, cornerLimit, 1e-6);

  // Observation on approach close enough that the preview sees the curve.
  const approach = {
    tick: 300,
    positionM: [-1, 0, 0],
    headingRad: 0,
    speedMps: 4,
  };
  const feasible = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: approach,
    requestedSpeedMps: 5,
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(feasible.status, LATERAL_STATUS.OK);
  assertClose(feasible.cornerSpeedLimitMps, cornerLimit, 1e-4);
  assert.ok(feasible.steering > 0, 'right-hand turn positive steering toward +Z');
  assert.equal(feasible.reason, LATERAL_REASON.OK);

  // Requested speed over the advisory limit is infeasible, steering zero, no brake.
  const requestedOver = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: approach,
    requestedSpeedMps: cornerLimit + 0.5,
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(requestedOver.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(requestedOver.ok, false);
  assert.equal(requestedOver.feasible, false);
  assert.equal(requestedOver.reason, LATERAL_REASON.REQUESTED_OVERSPEED);
  assert.equal(requestedOver.steering, 0);
  assertClose(requestedOver.cornerSpeedLimitMps, cornerLimit, 1e-4);
  for (const forbidden of ['brake', 'throttle', 'gas', 'decelerationMps2', 'accelerationMps2']) {
    assert.equal(forbidden in requestedOver, false);
  }

  // Boundary equality at the advisory limit remains feasible.
  const atLimit = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: { ...approach, speedMps: cornerLimit },
    requestedSpeedMps: cornerLimit,
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(atLimit.status, LATERAL_STATUS.OK);

  // Actual speed over the limit is reported separately as ACTUAL_OVERSPEED.
  const actualOver = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: { ...approach, speedMps: cornerLimit + 0.25 },
    requestedSpeedMps: 4,
    vehicle: { fullLockRadiusM: 5.5 },
  }));
  assert.equal(actualOver.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(actualOver.reason, LATERAL_REASON.ACTUAL_OVERSPEED);
  assert.equal(actualOver.steering, 0);

  // Geometry tighter than the vehicle full-lock radius is mechanically impossible.
  const impossible = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: approach,
    requestedSpeedMps: 4,
    vehicle: { fullLockRadiusM: 12 },
  }));
  assert.equal(impossible.status, LATERAL_STATUS.INFEASIBLE);
  assert.equal(impossible.reason, LATERAL_REASON.MECHANICALLY_IMPOSSIBLE_CURVATURE);
  assert.equal(impossible.steering, 0);

  // Wheelbase + max steer angle is an accepted vehicle geometry declaration.
  const fromAngles = evaluateLateralControl(lateralInput(compiled, {
    tick: 300,
    observation: { ...approach, speedMps: 3 },
    requestedSpeedMps: 4,
    vehicle: { wheelbaseM: 2.64, maxSteerAngleRad: 0.45 },
  }));
  assert.equal(fromAngles.status, LATERAL_STATUS.OK);
  assert.ok(fromAngles.mechanicalLimitRadiusM > 0);
});

test('lateral control fails closed for feasibility and observation violations', () => {
  const trajectory = straightTrajectory();

  const cases = [
    {
      name: 'corridor exit',
      input: lateralInput(trajectory, {
        observation: { tick: 100, positionM: [20, 0, 4.5], headingRad: 0, speedMps: 10 },
      }),
      status: LATERAL_STATUS.INFEASIBLE,
      reason: LATERAL_REASON.CORRIDOR_EXIT,
    },
    {
      name: 'height mismatch',
      input: lateralInput(trajectory, {
        observation: { tick: 100, positionM: [20, 2, 0], headingRad: 0, speedMps: 10 },
      }),
      status: LATERAL_STATUS.INFEASIBLE,
      reason: LATERAL_REASON.HEIGHT_MISMATCH,
    },
    {
      name: 'heading mismatch',
      input: lateralInput(trajectory, {
        observation: { tick: 100, positionM: [20, 0, 0], headingRad: 1.5, speedMps: 10 },
      }),
      status: LATERAL_STATUS.INFEASIBLE,
      reason: LATERAL_REASON.HEADING_MISMATCH,
    },
    {
      name: 'reverse motion',
      input: lateralInput(trajectory, {
        observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: -0.5 },
        requestedSpeedMps: 0,
      }),
      status: LATERAL_STATUS.INFEASIBLE,
      reason: LATERAL_REASON.REVERSE_MOTION,
    },
    {
      name: 'route end',
      input: lateralInput(trajectory, {
        observation: { tick: 100, positionM: [199.99, 0, 0], headingRad: 0, speedMps: 5 },
      }),
      status: LATERAL_STATUS.INFEASIBLE,
      reason: LATERAL_REASON.ROUTE_END,
    },
    {
      name: 'stale observation',
      input: lateralInput(trajectory, {
        tick: 100,
        observation: { tick: 93, positionM: [20, 0, 0], headingRad: 0, speedMps: 10 },
      }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.STALE_OBSERVATION,
    },
    {
      name: 'future observation',
      input: lateralInput(trajectory, {
        tick: 100,
        observation: { tick: 101, positionM: [20, 0, 0], headingRad: 0, speedMps: 10 },
      }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.FUTURE_OBSERVATION,
    },
    {
      name: 'discontinuous observation flag',
      input: lateralInput(trajectory, {
        tick: 100,
        observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: 10, discontinuity: true },
      }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.DISCONTINUOUS_OBSERVATION,
    },
    {
      name: 'discontinuous control input',
      input: lateralInput(trajectory, {
        tick: 100,
        observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: 10 },
        discontinuity: true,
      }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.DISCONTINUOUS_OBSERVATION,
    },
    {
      name: 'invalid vehicle',
      input: lateralInput(trajectory, { vehicle: {} }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.INVALID_VEHICLE,
    },
    {
      name: 'invalid requested speed',
      input: lateralInput(trajectory, { requestedSpeedMps: 101 }),
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.INVALID_INPUT,
    },
    {
      name: 'missing trajectory',
      input: { ...lateralInput(trajectory), trajectory: null },
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.MISSING_ROUTE,
    },
    {
      name: 'uncompiled trajectory',
      input: { ...lateralInput(trajectory), trajectory: { segments: [] } },
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.INVALID_TRAJECTORY,
    },
    {
      name: 'unknown input field',
      input: { ...lateralInput(trajectory), extra: true },
      status: LATERAL_STATUS.UNKNOWN,
      reason: LATERAL_REASON.INVALID_INPUT,
    },
  ];

  for (const entry of cases) {
    const result = evaluateLateralControl(entry.input);
    assert.equal(result.status, entry.status, `${entry.name}: status`);
    assert.equal(result.reason, entry.reason, `${entry.name}: reason`);
    assert.equal(result.steering, 0, `${entry.name}: infeasible/unknown steering must be 0`);
    assert.equal(result.ok, entry.status === LATERAL_STATUS.OK, `${entry.name}: ok flag`);
    assert.equal(result.writesPose, false);
    for (const forbidden of ['brake', 'throttle', 'gas']) {
      assert.equal(forbidden in result, false, `${entry.name}: no ${forbidden}`);
    }
  }

  // Freshness boundary: age exactly 6 ticks is accepted, age 7 is stale.
  const boundary = evaluateLateralControl(lateralInput(trajectory, {
    tick: 106,
    observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: 10 },
  }));
  assert.equal(boundary.status, LATERAL_STATUS.OK);
  assert.equal(LATERAL_DEFAULTS.maxObservationAgeTicks, 6);
  assert.equal(
    evaluateLateralControl(lateralInput(trajectory, {
      tick: 107,
      observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps: 10 },
    })).reason,
    LATERAL_REASON.STALE_OBSERVATION,
  );

  // Corridor boundary: exactly 4 m is inside, beyond 4 m exits.
  const corridorEdge = evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, 4], headingRad: 0, speedMps: 10 },
  }));
  assert.equal(corridorEdge.status, LATERAL_STATUS.OK);
  assert.equal(LATERAL_DEFAULTS.corridorHalfWidthM, 4);

  // Invalid/mutated result checks are deterministic.
  const replay = assertDeterministic(() => evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, -3], headingRad: 0, speedMps: 10 },
  })));
  assertCanonicalEqual(replay, evaluateLateralControl(lateralInput(trajectory, {
    observation: { tick: 100, positionM: [20, 0, -3], headingRad: 0, speedMps: 10 },
  })));
});

/* -------------------------------------------------------------------------- */
/* Bounded lateral controller                                                 */
/* -------------------------------------------------------------------------- */

test('bounded lateral controller enforces consecutive ticks, release, epoch and caps', () => {
  const map = straightMap(200);
  const graph = createLaneGraph(map);
  const controller = createLateralController({ map, graph, sessionId: SESSION });

  const bound = controller.bindRoute({ actor: { id: 'veh-1', incarnation: 1 }, path: ['S'], access: 'CIVIL' });
  assert.equal(bound.ok, true);
  assert.equal(bound.vertexCount, 2);
  let stats = controller.stats();
  assert.equal(stats.actorCount, 1);
  assert.equal(stats.identityCount, 1);
  assert.equal(stats.retainedVertices, 2);

  const stepInput = (tick, overrides = {}) => ({
    tick,
    actor: { id: overrides.actorId ?? 'veh-1', incarnation: overrides.incarnation ?? 1 },
    observation: {
      tick,
      positionM: overrides.positionM ?? [20, 0, 0],
      headingRad: 0,
      speedMps: 10,
    },
    requestedSpeedMps: 10,
    vehicle: STRAIGHT_VEHICLE,
  });

  assert.equal(controller.step(stepInput(10)).status, LATERAL_STATUS.OK);
  assert.equal(controller.step(stepInput(11)).status, LATERAL_STATUS.OK);
  // Skipping a 120 Hz tick fails closed as discontinuous; next consecutive tick recovers.
  const skipped = controller.step(stepInput(13));
  assert.equal(skipped.status, LATERAL_STATUS.UNKNOWN);
  assert.equal(skipped.reason, LATERAL_REASON.DISCONTINUOUS_OBSERVATION);
  assert.equal(skipped.steering, 0);
  assert.equal(controller.step(stepInput(14)).status, LATERAL_STATUS.OK);
  // Repeating the same tick is rejected without advancing continuity.
  const repeated = controller.step(stepInput(14));
  assert.equal(repeated.reason, LATERAL_REASON.DISCONTINUOUS_OBSERVATION);
  assert.equal(controller.step(stepInput(15)).status, LATERAL_STATUS.OK);
  // Unknown actor/incarnation fails closed.
  assert.equal(
    controller.step(stepInput(16, { actorId: 'other' })).reason,
    LATERAL_REASON.MISSING_ROUTE,
  );
  assert.equal(controller.step(stepInput(16, { incarnation: 2 })).reason, LATERAL_REASON.MISSING_ROUTE);

  // Stale incarnation cannot replace a newer one; newer incarnation replaces route.
  const stale = controller.bindRoute({ actor: { id: 'veh-1', incarnation: 0 }, path: ['S'] });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, LATERAL_REASON.STALE_INCARNATION);
  const replaced = controller.bindRoute({ actor: { id: 'veh-1', incarnation: 2 }, path: ['S'] });
  assert.equal(replaced.ok, true);
  stats = controller.stats();
  assert.equal(stats.actorCount, 1);
  assert.equal(stats.identityCount, 2);
  assert.equal(stats.retainedVertices, 2);

  assert.equal(controller.release('veh-1', 1), false);
  assert.equal(controller.release('veh-1', 2), true);
  assert.equal(controller.release('veh-1', 2), false);
  stats = controller.stats();
  assert.equal(stats.actorCount, 0);
  assert.equal(stats.retainedVertices, 0);
  assert.equal(
    controller.step(stepInput(17, { incarnation: 2 })).reason,
    LATERAL_REASON.MISSING_ROUTE,
  );

  // World epoch advances strictly and clears retained routes/identities.
  assert.equal(controller.bindRoute({ actor: { id: 'veh-1', incarnation: 1 }, path: ['S'] }).ok, true);
  assert.throws(() => controller.advanceWorldEpoch(0), /strictly increasing/);
  assert.equal(controller.advanceWorldEpoch(1), true);
  stats = controller.stats();
  assert.equal(stats.worldEpoch, 1);
  assert.equal(stats.actorCount, 0);
  assert.equal(stats.identityCount, 0);
  assert.equal(stats.retainedVertices, 0);

  // Actor cap: 110 actors accepted, 111th rejected.
  assert.equal(LATERAL_LIMITS.maxActors, 110);
  for (let i = 0; i < 110; i++) {
    const result = controller.bindRoute({
      actor: { id: `actor-${String(i).padStart(3, '0')}`, incarnation: 1 },
      path: ['S'],
    });
    assert.equal(result.ok, true, `actor ${i}`);
  }
  const overflow = controller.bindRoute({ actor: { id: 'actor-overflow', incarnation: 1 }, path: ['S'] });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, LATERAL_REASON.ACTOR_LIMIT);
  assert.equal(controller.stats().actorCount, 110);

  // Dispose is idempotent and later work fails closed.
  controller.dispose();
  controller.dispose();
  assert.equal(controller.disposed, true);
  assert.equal(controller.stats().actorCount, 0);
  assert.equal(
    controller.step(stepInput(20, { actorId: 'actor-000' })).reason,
    LATERAL_REASON.DISPOSED,
  );
  assert.equal(
    controller.bindRoute({ actor: { id: 'post', incarnation: 1 }, path: ['S'] }).reason,
    LATERAL_REASON.DISPOSED,
  );
  assert.equal(controller.release('actor-000', 1), false);
});

test('bounded lateral controller enforces identity and retained-vertex caps', () => {
  // 110 actors * 256 vertices reaches the retained vertex cap exactly.
  const points256 = Array.from({ length: 256 }, (_, i) => [i, 0, 0]);
  const longMap = makeMap([makeLane('L256', { points: points256 })]);
  const longGraph = createLaneGraph(longMap);
  assert.equal(LATERAL_LIMITS.maxVerticesPerTrajectory, 256);
  assert.equal(LATERAL_LIMITS.maxRetainedVertices, 28160);
  const controller = createLateralController({ map: longMap, graph: longGraph });
  for (let i = 0; i < 110; i++) {
    const result = controller.bindRoute({
      actor: { id: `long-${String(i).padStart(3, '0')}`, incarnation: 1 },
      path: ['L256'],
    });
    assert.equal(result.ok, true);
    assert.equal(result.vertexCount, 256);
  }
  assert.equal(controller.stats().retainedVertices, 28160);
  const overActors = controller.bindRoute({
    actor: { id: 'long-overflow', incarnation: 1 }, path: ['L256'],
  });
  assert.equal(overActors.reason, LATERAL_REASON.ACTOR_LIMIT);

  // Identity cap is 1024 per epoch; replacements of one actor count as identities.
  const smallMap = straightMap(20);
  const smallGraph = createLaneGraph(smallMap);
  const identities = createLateralController({ map: smallMap, graph: smallGraph });
  assert.equal(LATERAL_LIMITS.maxIdentities, 1024);
  for (let incarnation = 1; incarnation <= 1024; incarnation++) {
    const result = identities.bindRoute({
      actor: { id: 'inc', incarnation }, path: ['S'],
    });
    assert.equal(result.ok, true, `incarnation ${incarnation}`);
  }
  assert.equal(identities.stats().identityCount, 1024);
  const overflow = identities.bindRoute({ actor: { id: 'inc', incarnation: 1025 }, path: ['S'] });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, LATERAL_REASON.IDENTITY_LIMIT);
  assert.equal(identities.stats().identityCount, 1024);
});

/* -------------------------------------------------------------------------- */
/* Lane-change policy: parameters and gates                                   */
/* -------------------------------------------------------------------------- */

test('lane-change profile keys and 120 Hz cooldown boundary convert deterministically', () => {
  assert.deepEqual([...LANE_CHANGE_PARAMETER_KEYS], [
    'lane_change_front_gap',
    'lane_change_back_gap',
    'lane_change_speed_gain',
    'lane_change_cooldown',
  ]);
  assert.equal(LANE_CHANGE_DEFAULTS.cooldownTickHz, 120);
  assert.equal(LANE_CHANGE_DEFAULTS.legacyCooldownTickHz, 60);
  assert.equal(LANE_CHANGE_LIMITS.maxActors, 110);
  assert.equal(LANE_CHANGE_LIMITS.maxLateralNeighbors, 2);
  assert.equal(LANE_CHANGE_LIMITS.maxCooldownTicks, 1800);
  assert.equal(LANE_CHANGE_LIMITS.maxGapM, 10000);
  assert.equal(LANE_CHANGE_LIMITS.maxSpeedMps, 100);
  assert.equal(LANE_CHANGE_VERSION, '304-lane-change-v1');

  const read = readLaneChangeParameters(makeProfile({
    lane_change_front_gap: 15,
    lane_change_back_gap: 11,
    lane_change_speed_gain: 3,
    lane_change_cooldown: 1.1,
  }), { profileVersionId: PROFILE_VERSION });
  assert.equal(read.ok, true);
  assert.equal(read.parameters.lane_change_front_gap, 15);
  assert.equal(read.parameters.lane_change_back_gap, 11);
  assert.equal(read.parameters.lane_change_speed_gain, 3);
  assert.equal(read.parameters.lane_change_cooldown, 1.1);

  const incompleteProfile = makeProfile();
  delete incompleteProfile.parameters.lane_change_back_gap;
  assert.equal(readLaneChangeParameters(incompleteProfile).ok, false);

  // ceil(1.1 s * 120 - 1e-9) = 132 ticks; inclusive boundary blocks through 132.
  const profile = makeProfile({ lane_change_cooldown: 1.1 });
  const releasedLatch = { targetLaneId: null, startTick: null, lastChangeTick: 1000 };
  const atBoundary = evaluateLaneChange(laneChangeInput({
    decisionTick: 1000 + 132,
    state: releasedLatch,
    profileOverrides: { lane_change_cooldown: 1.1 },
  }));
  assert.equal(atBoundary.status, LANE_CHANGE_STATUS.OK);
  assert.equal(atBoundary.action, LANE_CHANGE_ACTION.NONE);
  assert.equal(atBoundary.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(atBoundary.reason, LANE_CHANGE_REASON.COOLDOWN_ACTIVE);
  assert.equal(atBoundary.cooldownTicks, 132);
  assert.equal(atBoundary.cooldown.active, true);
  assert.equal(atBoundary.cooldown.elapsedTicks, 132);
  assert.equal(atBoundary.cooldown.remainingTicks, 1);
  assert.equal(atBoundary.cooldown.eligibleAtTick, 1000 + 133);

  const afterBoundary = evaluateLaneChange(laneChangeInput({
    decisionTick: 1000 + 133,
    state: releasedLatch,
    profileOverrides: { lane_change_cooldown: 1.1 },
  }));
  assert.equal(afterBoundary.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(afterBoundary.action, LANE_CHANGE_ACTION.CHANGE);
  assert.equal(afterBoundary.fact, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(afterBoundary.state.lastChangeTick, 1000 + 133);
  assert.equal(afterBoundary.state.startTick, 1000 + 133);
  assert.equal(read.parameters.lane_change_cooldown, 1.1);
  assert.equal(profile.profileId, PROFILE_ID);

  // Cooldowns beyond the documented 1800-tick cap are rejected, not truncated.
  const tooLong = evaluateLaneChange(laneChangeInput({
    profileOverrides: { lane_change_cooldown: 16 },
  }));
  assert.equal(tooLong.status, LANE_CHANGE_STATUS.UNKNOWN);
  assert.equal(tooLong.fact, LANE_CHANGE_FACT.UNKNOWN);
  assert.equal(tooLong.reason, LANE_CHANGE_REASON.COOLDOWN_LIMIT);

  const maxAllowed = evaluateLaneChange(laneChangeInput({
    profileOverrides: { lane_change_cooldown: 15 },
    intent: LANE_CHANGE_INTENT.NONE,
  }));
  assert.equal(maxAllowed.status, LANE_CHANGE_STATUS.OK);
  assert.equal(maxAllowed.cooldownTicks, 1800);
});

test('lane-change gates follow normative order and thresholds change the decision', () => {
  // 1. Explicit intent is required; intent gate precedes coverage.
  const noIntent = evaluateLaneChange(laneChangeInput({
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: { coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY },
  }));
  assert.equal(noIntent.status, LANE_CHANGE_STATUS.OK);
  assert.equal(noIntent.action, LANE_CHANGE_ACTION.NONE);
  assert.equal(noIntent.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(noIntent.reason, LANE_CHANGE_REASON.NO_OPTIONAL_INTENT);
  assert.equal(noIntent.checks.intent, false);
  const noIntentNoLateral = laneChangeInput({ intent: LANE_CHANGE_INTENT.NONE });
  delete noIntentNoLateral.lateral;
  const noIntentWithoutAdjacency = evaluateLaneChange(noIntentNoLateral);
  assert.equal(noIntentWithoutAdjacency.reason, LANE_CHANGE_REASON.NO_OPTIONAL_INTENT);
  assert.equal(noIntentWithoutAdjacency.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(noIntentWithoutAdjacency.status, LANE_CHANGE_STATUS.OK);

  // 2. LOCAL_ONLY coverage is refused as UNKNOWN, never VALIDATED.
  for (const coverage of [LANE_CHANGE_COVERAGE.LOCAL_ONLY, LANE_CHANGE_COVERAGE.UNKNOWN]) {
    const incomplete = evaluateLaneChange(laneChangeInput({
      lateralOptions: { coverage },
    }));
    assert.equal(incomplete.status, LANE_CHANGE_STATUS.UNKNOWN);
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.fact, LANE_CHANGE_FACT.UNKNOWN);
    assert.equal(incomplete.action, LANE_CHANGE_ACTION.UNKNOWN);
    assert.equal(incomplete.reason, LANE_CHANGE_REASON.INCOMPLETE_LANE_COVERAGE);
    assert.notEqual(incomplete.fact, LANE_CHANGE_FACT.VALIDATED);
  }

  // 6. All gates accepted exactly at inclusive thresholds.
  const exactProfile = {
    lane_change_front_gap: 12,
    lane_change_back_gap: 10,
    lane_change_speed_gain: 2,
    lane_change_cooldown: 6,
  };
  const validated = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 2000, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 12, backGapM: 10, speedMps: 12 },
      right: null,
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(validated.schemaVersion, LANE_CHANGE_VERSION);
  assert.equal(validated.status, LANE_CHANGE_STATUS.OK);
  assert.equal(validated.action, LANE_CHANGE_ACTION.CHANGE);
  assert.equal(validated.fact, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(validated.laneChange, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(validated.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(validated.committed, true);
  assert.equal(validated.continuity, false);
  assert.equal(validated.released, false);
  assert.equal(validated.targetLaneId, 'L-left');
  assert.equal(validated.side, 'LEFT');
  assert.deepEqual(validated.state, {
    targetLaneId: 'L-left',
    startTick: 2000,
    lastChangeTick: 2000,
  });
  assert.equal(validated.previousState, null);
  assert.equal(validated.frontGapM, 12);
  assert.equal(validated.backGapM, 10);
  assert.equal(validated.targetLaneSpeedMps, 12);
  assert.equal(validated.ownLaneLeaderSpeedMps, 10);
  assert.equal(validated.ownSpeedMps, 10);
  assert.equal(validated.speedAdvantageMps, 2);
  assert.equal(validated.parameters.lane_change_front_gap, 12);
  assert.deepEqual(validated.checks, {
    intent: true,
    coverageComplete: true,
    cooldownActive: false,
    cooldownElapsedTicks: null,
    targetExposed: true,
    targetAccessPermitted: true,
    observationPresent: true,
    frontGapOk: true,
    backGapOk: true,
    speedAdvantageOk: true,
  });
  assert.ok(Object.isFrozen(validated));
  assert.ok(Object.isFrozen(validated.state));
  assert.ok(Object.isFrozen(validated.parameters));

  // 4. Front gap changes decision around threshold.
  const frontBelow = evaluateLaneChange(laneChangeInput({
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 11.99, backGapM: 10, speedMps: 12 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(frontBelow.status, LANE_CHANGE_STATUS.OK);
  assert.equal(frontBelow.action, LANE_CHANGE_ACTION.NONE);
  assert.equal(frontBelow.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(frontBelow.reason, LANE_CHANGE_REASON.FRONT_GAP_TOO_SMALL);

  // 5. Back gap changes decision around threshold.
  const backBelow = evaluateLaneChange(laneChangeInput({
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 9.99, speedMps: 12 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(backBelow.reason, LANE_CHANGE_REASON.BACK_GAP_TOO_SMALL);
  assert.equal(backBelow.fact, LANE_CHANGE_FACT.NONE);

  // Gap gates precede speed advantage gate in the reported reason.
  const bothFail = evaluateLaneChange(laneChangeInput({
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 1, backGapM: 1, speedMps: 0 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(bothFail.reason, LANE_CHANGE_REASON.FRONT_GAP_TOO_SMALL);

  // 6. Speed advantage formula: targetLaneSpeed - min(ownSpeed, ownLeaderSpeed).
  const leaderCaps = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 2001, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 8,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 10.5 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(leaderCaps.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(leaderCaps.speedAdvantageMps, 2.5);

  const leaderEqual = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 2002, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 10.5 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(leaderEqual.reason, LANE_CHANGE_REASON.INSUFFICIENT_SPEED_ADVANTAGE);
  assert.equal(leaderEqual.action, LANE_CHANGE_ACTION.NONE);
  assert.equal(leaderEqual.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(leaderEqual.speedAdvantageMps, 0.5);

  const advantageBelow = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 2003, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 11.99 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(advantageBelow.reason, LANE_CHANGE_REASON.INSUFFICIENT_SPEED_ADVANTAGE);

  // Target side can be the right neighbor; side information follows adjacency.
  const rightTarget = evaluateLaneChange(laneChangeInput({
    targetLaneId: 'L-right',
    contextOptions: { tick: 2004 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      left: null,
      rightOptions: { frontGapM: 20, backGapM: 15, speedMps: 13 },
    },
    profileOverrides: exactProfile,
  }));
  assert.equal(rightTarget.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(rightTarget.side, 'RIGHT');
  assert.equal(rightTarget.targetLaneId, 'L-right');
  assert.equal(rightTarget.state.targetLaneId, 'L-right');
});

test('lane-change missing profile, adjacency, access and observations fail closed as UNKNOWN', () => {
  const cases = [
    {
      name: 'missing profile object',
      input: (() => {
        const input = laneChangeInput();
        delete input.profile;
        return input;
      })(),
      reason: LANE_CHANGE_REASON.PROFILE_INVALID,
    },
    {
      name: 'profile version mismatch',
      input: laneChangeInput({
        profile: makeProfile({}, { versionId: 'v2' }),
      }),
      reason: LANE_CHANGE_REASON.PROFILE_VERSION_MISMATCH,
    },
    {
      name: 'missing lateral adjacency',
      input: (() => {
        const input = laneChangeInput();
        delete input.lateral;
        return input;
      })(),
      reason: LANE_CHANGE_REASON.MISSING_ADJACENCY,
    },
    {
      name: 'lateral current lane mismatch',
      input: laneChangeInput({
        lateralOptions: { currentLaneId: 'L-other' },
      }),
      reason: LANE_CHANGE_REASON.MISSING_ADJACENCY,
    },
    {
      name: 'missing target lane in adjacency',
      input: laneChangeInput({ targetLaneId: 'L-absent' }),
      reason: LANE_CHANGE_REASON.TARGET_LANE_NOT_EXPOSED,
    },
    {
      name: 'no target lane requested',
      input: laneChangeInput({ targetLaneId: null }),
      reason: LANE_CHANGE_REASON.TARGET_LANE_NOT_EXPOSED,
    },
    {
      name: 'target lane denies actor access',
      input: laneChangeInput({
        lateralOptions: { leftOptions: { access: ['TAXI'] } },
        contextOptions: { access: 'CIVIL' },
      }),
      reason: LANE_CHANGE_REASON.TARGET_ACCESS_DENIED,
    },
    {
      name: 'missing target gaps',
      input: laneChangeInput({
        lateralOptions: { leftOptions: { frontGapM: null } },
      }),
      reason: LANE_CHANGE_REASON.MISSING_LANE_OBSERVATION,
    },
    {
      name: 'missing target speed',
      input: laneChangeInput({
        lateralOptions: { leftOptions: { speedMps: null } },
      }),
      reason: LANE_CHANGE_REASON.MISSING_LANE_OBSERVATION,
    },
    {
      name: 'stale context beyond 6 ticks',
      input: laneChangeInput({
        contextOptions: { tick: 900 },
        decisionTick: 907,
      }),
      reason: LANE_CHANGE_REASON.STALE_CONTEXT,
    },
    {
      name: 'future context tick',
      input: laneChangeInput({
        contextOptions: { tick: 901 },
        decisionTick: 900,
      }),
      reason: LANE_CHANGE_REASON.FUTURE_CONTEXT,
    },
    {
      name: 'discontinuous context flag',
      input: laneChangeInput({ discontinuity: true }),
      reason: LANE_CHANGE_REASON.DISCONTINUOUS_CONTEXT,
    },
    {
      name: 'foreign binding',
      input: laneChangeInput({
        binding: { sessionId: SESSION, actorId: 'foreign' },
      }),
      reason: LANE_CHANGE_REASON.FOREIGN_CONTEXT,
    },
    {
      name: 'non-AUTO authority',
      input: laneChangeInput({ authority: 'MANUAL' }),
      reason: LANE_CHANGE_REASON.AUTHORITY_NOT_AUTO,
    },
    {
      name: 'context lane not ON_LANE',
      input: laneChangeInput({ contextOptions: { laneStatus: 'UNKNOWN' } }),
      reason: LANE_CHANGE_REASON.MISSING_LANE,
    },
    {
      name: 'gap out of documented bounds',
      input: laneChangeInput({
        lateralOptions: { leftOptions: { frontGapM: 10001 } },
      }),
      reason: LANE_CHANGE_REASON.INVALID_OBSERVATION,
    },
    {
      name: 'negative speed observation',
      input: laneChangeInput({
        lateralOptions: { leftOptions: { speedMps: -1 } },
      }),
      reason: LANE_CHANGE_REASON.INVALID_OBSERVATION,
    },
    {
      name: 'speed out of documented bounds',
      input: laneChangeInput({
        contextOptions: { speed: 100.5 },
      }),
      reason: LANE_CHANGE_REASON.INVALID_CONTEXT,
    },
    {
      name: 'malformed latch state',
      input: laneChangeInput({
        state: { targetLaneId: 'L-left', startTick: 100, lastChangeTick: 90 },
      }),
      reason: LANE_CHANGE_REASON.INVALID_STATE,
    },
    {
      name: 'future latch state',
      input: laneChangeInput({
        decisionTick: 1000,
        state: { targetLaneId: null, startTick: null, lastChangeTick: 1001 },
      }),
      reason: LANE_CHANGE_REASON.INVALID_STATE,
    },
    {
      name: 'invalid intent token',
      input: laneChangeInput({ intent: 'ALWAYS' }),
      reason: LANE_CHANGE_REASON.INVALID_INPUT,
    },
  ];

  for (const entry of cases) {
    const decision = evaluateLaneChange(entry.input);
    assert.equal(decision.status, LANE_CHANGE_STATUS.UNKNOWN, `${entry.name}: status`);
    assert.equal(decision.ok, false, `${entry.name}: ok`);
    assert.equal(decision.action, LANE_CHANGE_ACTION.UNKNOWN, `${entry.name}: action`);
    assert.equal(decision.fact, LANE_CHANGE_FACT.UNKNOWN, `${entry.name}: fact`);
    assert.notEqual(decision.fact, LANE_CHANGE_FACT.VALIDATED, `${entry.name}: never validated`);
    assert.equal(decision.reason, entry.reason, `${entry.name}: reason`);
    assert.ok(Object.isFrozen(decision), `${entry.name}: frozen`);
  }

  // Context freshness boundary: age 6 ticks is accepted.
  const freshBoundary = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 900 },
    decisionTick: 906,
  }));
  assert.equal(freshBoundary.fact, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(freshBoundary.state.startTick, 906);
  assert.equal(LANE_CHANGE_DEFAULTS.maxContextAgeTicks, 6);
});

/* -------------------------------------------------------------------------- */
/* Lane-change continuity, latch and cooldown                                 */
/* -------------------------------------------------------------------------- */

test('committed lane-change latch keeps continuity without revalidating start gates', () => {
  const profileOverrides = {
    lane_change_front_gap: 12,
    lane_change_back_gap: 10,
    lane_change_speed_gain: 2,
    lane_change_cooldown: 0.5,
  };
  const committed = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 3000, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 12, backGapM: 10, speedMps: 12 },
    },
    profileOverrides,
  }));
  assert.equal(committed.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(committed.state.targetLaneId, 'L-left');
  assert.equal(committed.state.startTick, 3000);
  assert.equal(committed.state.lastChangeTick, 3000);

  // Later tick inside the cooldown with all start gates failing: still committed.
  const nextInput = laneChangeInput({
    decisionTick: 3010,
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    targetLaneId: null,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
      ownLaneLeaderSpeedMps: 10,
      left: makeNeighbor('L-left', { frontGapM: 0, backGapM: 0, speedMps: 0 }),
      right: null,
    },
    profileOverrides,
  });
  const continuity = evaluateLaneChange(nextInput);
  assert.equal(continuity.status, LANE_CHANGE_STATUS.OK);
  assert.equal(continuity.action, LANE_CHANGE_ACTION.CHANGE);
  assert.equal(continuity.fact, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(continuity.reason, LANE_CHANGE_REASON.COMMITTED_CONTINUITY);
  assert.equal(continuity.continuity, true);
  assert.equal(continuity.committed, true);
  assert.equal(continuity.released, false);
  assert.equal(continuity.targetLaneId, 'L-left');
  assert.equal(continuity.side, 'LEFT');
  assert.deepEqual(continuity.state, committed.state, 'latch unchanged while committed');
  assert.deepEqual(continuity.previousState, committed.state);
  assert.equal(continuity.checks.continuity, true);
  assert.equal(continuity.checks.intent, undefined, 'start gates are not re-read');
  assert.equal(continuity.cooldown.active, true);

  // Replaying every tick of the maneuver repeats continuity identically.
  let state = continuity.state;
  const tickResults = [];
  for (let tick = 3011; tick <= 3020; tick++) {
    const result = evaluateLaneChange(laneChangeInput({
      decisionTick: tick,
      state,
      intent: LANE_CHANGE_INTENT.NONE,
      lateralOptions: {
        coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
        left: makeNeighbor('L-left', { frontGapM: 0, backGapM: 0, speedMps: 0 }),
      },
      profileOverrides,
    }));
    assert.equal(result.reason, LANE_CHANGE_REASON.COMMITTED_CONTINUITY);
    assert.equal(result.action, LANE_CHANGE_ACTION.CHANGE);
    assert.equal(result.fact, LANE_CHANGE_FACT.VALIDATED);
    assert.deepEqual(result.state, committed.state);
    state = result.state;
    tickResults.push(result);
  }
  assert.equal(tickResults.length, 10);
  assertDeterministic(() => evaluateLaneChange(nextInput));
  assertCanonicalEqual(evaluateLaneChange(nextInput), continuity);

  // Authority change is fail-closed UNKNOWN and preserves a supplied latch.
  const manual = evaluateLaneChange(laneChangeInput({
    decisionTick: 3010,
    authority: 'MANUAL',
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    profileOverrides,
  }));
  assert.equal(manual.status, LANE_CHANGE_STATUS.UNKNOWN);
  assert.equal(manual.reason, LANE_CHANGE_REASON.AUTHORITY_NOT_AUTO);
  assert.equal(manual.fact, LANE_CHANGE_FACT.UNKNOWN);
  assert.deepEqual(manual.state, committed.state);

  // A stale tick fails closed but preserves the latch in decision.state.
  const stale = evaluateLaneChange(laneChangeInput({
    decisionTick: 3020,
    context: makeContext({ tick: 3000 }),
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: { left: makeNeighbor('L-left') },
    profileOverrides,
  }));
  assert.equal(stale.status, LANE_CHANGE_STATUS.UNKNOWN);
  assert.equal(stale.fact, LANE_CHANGE_FACT.UNKNOWN);
  assert.equal(stale.reason, LANE_CHANGE_REASON.STALE_CONTEXT);
  assert.deepEqual(stale.state, committed.state);

  // An exposed committed lane under incomplete coverage cannot be confirmed and
  // remains committed without re-reading start gates; a missing lane under
  // incomplete coverage is UNKNOWN and preserves the latch.
  const coverageLostExposed = evaluateLaneChange(laneChangeInput({
    decisionTick: 3021,
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
      left: makeNeighbor('L-left'),
    },
    profileOverrides,
  }));
  assert.equal(coverageLostExposed.reason, LANE_CHANGE_REASON.COMMITTED_CONTINUITY);
  assert.equal(coverageLostExposed.fact, LANE_CHANGE_FACT.VALIDATED);

  const coverageLostMissing = evaluateLaneChange(laneChangeInput({
    decisionTick: 3021,
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
      left: null,
      right: makeNeighbor('L-right'),
    },
    profileOverrides,
  }));
  assert.equal(coverageLostMissing.status, LANE_CHANGE_STATUS.UNKNOWN);
  assert.equal(coverageLostMissing.reason, LANE_CHANGE_REASON.INCOMPLETE_LANE_COVERAGE);
  assert.equal(coverageLostMissing.fact, LANE_CHANGE_FACT.UNKNOWN);
  assert.deepEqual(coverageLostMissing.state, committed.state);
});

test('lane-change latch releases explicitly preserving cooldown', () => {
  const profileOverrides = {
    lane_change_front_gap: 12,
    lane_change_back_gap: 10,
    lane_change_speed_gain: 2,
    lane_change_cooldown: 0.5,
  };
  const committed = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 4000, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 12, backGapM: 10, speedMps: 12 },
    },
    profileOverrides,
  }));
  assert.equal(committed.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  const commitState = committed.state;

  // Target lane is no longer an authored lateral neighbor under COMPLETE coverage.
  const released = evaluateLaneChange(laneChangeInput({
    decisionTick: 4010,
    state: commitState,
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.COMPLETE,
      left: makeNeighbor('L-other-left'),
      right: makeNeighbor('L-right'),
    },
    profileOverrides,
  }));
  assert.equal(released.status, LANE_CHANGE_STATUS.OK);
  assert.equal(released.action, LANE_CHANGE_ACTION.NONE);
  assert.equal(released.fact, LANE_CHANGE_FACT.NONE);
  assert.equal(released.reason, LANE_CHANGE_REASON.COMMITTED_RELEASED);
  assert.equal(released.released, true);
  assert.equal(released.continuity, false);
  assert.equal(released.committed, false);
  assert.equal(released.releasedTargetLaneId, 'L-left');
  assert.equal(released.targetLaneId, null);
  assert.deepEqual(released.state, {
    targetLaneId: null,
    startTick: null,
    lastChangeTick: 4000,
  });
  assert.equal(released.cooldown.lastChangeTick, 4000);
  assert.equal(released.cooldown.active, true, '4010 is inside the 60-tick cooldown from 4000');
  assert.equal(released.cooldown.remainingTicks, 51);

  // Preserved lastChangeTick still blocks a new change at the inclusive boundary.
  const blocked = evaluateLaneChange(laneChangeInput({
    decisionTick: 4045,
    state: { targetLaneId: null, startTick: null, lastChangeTick: 3995 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 13 },
    },
    profileOverrides,
  }));
  assert.equal(blocked.reason, LANE_CHANGE_REASON.COOLDOWN_ACTIVE);
  assert.equal(blocked.cooldown.active, true);

  // Release on entering the target lane (completion): actor lane == target lane.
  const completed = evaluateLaneChange(laneChangeInput({
    decisionTick: 4020,
    contextOptions: { tick: 4020, laneId: 'L-left', leftNeighborId: null, rightNeighborId: 'L-current' },
    lateralOptions: {
      currentLaneId: 'L-left',
      coverage: LANE_CHANGE_COVERAGE.COMPLETE,
      left: null,
      right: makeNeighbor('L-current', { access: ['CIVIL', 'TAXI'] }),
    },
    state: commitState,
    intent: LANE_CHANGE_INTENT.NONE,
    profileOverrides,
  }));
  assert.equal(completed.reason, LANE_CHANGE_REASON.COMMITTED_RELEASED);
  assert.equal(completed.released, true);
  assert.equal(completed.releasedTargetLaneId, 'L-left');
  assert.equal(completed.state.targetLaneId, null);
  assert.equal(completed.state.lastChangeTick, 4000);
  assert.equal(completed.fact, LANE_CHANGE_FACT.NONE);

  // A fresh change after the cooldown commits normally and updates lastChangeTick.
  const nextCommit = evaluateLaneChange(laneChangeInput({
    decisionTick: 4061,
    state: released.state,
    contextOptions: { tick: 4061, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 13 },
    },
    profileOverrides,
  }));
  assert.equal(nextCommit.reason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(nextCommit.action, LANE_CHANGE_ACTION.CHANGE);
  assert.equal(nextCommit.fact, LANE_CHANGE_FACT.VALIDATED);
  assert.equal(nextCommit.state.lastChangeTick, 4061);
  assert.equal(nextCommit.state.startTick, 4061);
  assert.equal(nextCommit.previousState.lastChangeTick, 4000);
});

/* -------------------------------------------------------------------------- */
/* Determinism and purity                                                     */
/* -------------------------------------------------------------------------- */

test('lane-change and lateral decisions are deterministic, frozen and side-effect free', () => {
  const trajectory = straightTrajectory();
  const fixture = createFixture({ seed: 'pbi-304-proof', tick: 5000, data: { records: [] } });
  const profileOverrides = {
    lane_change_front_gap: 12,
    lane_change_back_gap: 10,
    lane_change_speed_gain: 2,
    lane_change_cooldown: 0.5,
  };

  function runScenario() {
    fixture.data.records = [];
    const rng = createRng(fixture.seed);
    const outputs = [];
    let state = undefined;
    for (let i = 0; i < 90; i++) {
      const tick = 5000 + i;
      const frontGap = 8 + rng.float(0, 10);
      const backGap = 7 + rng.float(0, 10);
      const targetSpeed = 11 + rng.float(0, 4);
      const decision = evaluateLaneChange(laneChangeInput({
        decisionTick: tick,
        contextOptions: { tick, speed: 10 },
        lateralOptions: {
          ownLaneLeaderSpeedMps: 10,
          leftOptions: { frontGapM: frontGap, backGapM: backGap, speedMps: targetSpeed },
        },
        profileOverrides,
        ...(state === undefined ? {} : { state }),
      }));
      state = decision.state;
      outputs.push(decision);
      const lateral = evaluateLateralControl(lateralInput(trajectory, {
        tick,
        observation: {
          tick,
          positionM: [5 + (i % 60) * 0.5, 0, rng.float(-2, 2)],
          headingRad: rng.float(-0.3, 0.3),
          speedMps: 10,
        },
        requestedSpeedMps: 10,
      }));
      outputs.push(lateral);
      fixture.data.records.push({ tick, decision, lateral });
    }
    assert.equal(fixture.data.records.length, 90);
    return outputs;
  }

  const snapshot = canonicalClone(runScenario());
  const replay = assertDeterministic(runScenario, 'seeded lane-change/lateral replay');
  assertCanonicalEqual(replay, snapshot, 'seeded lane-change/lateral replay');
  assert.equal(snapshot.length, 180);
  for (const item of replay) {
    assert.ok(Object.isFrozen(item));
    assert.equal(item.schemaVersion.includes('304-'), true);
    assert.equal(item.fact === LANE_CHANGE_FACT.VALIDATED, item.action === LANE_CHANGE_ACTION.CHANGE);
    if (item.status === LANE_CHANGE_STATUS.UNKNOWN && 'fact' in item) {
      assert.equal(item.fact, LANE_CHANGE_FACT.UNKNOWN);
    }
    assert.equal(item.writesPose === true, false);
  }

  // Inputs are not mutated by lane-change evaluation.
  const input = laneChangeInput({
    decisionTick: 6000,
    contextOptions: { tick: 6000 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 14 },
    },
    profileOverrides,
  });
  const before = canonicalClone(input);
  const decision = evaluateLaneChange(input);
  assertCanonicalEqual(input, before, 'lane-change input must not be mutated');
  assert.ok(Object.isFrozen(decision));
  assert.ok(Object.isFrozen(decision.state));
  assert.equal(evaluateLaneChange(input).state.targetLaneId, decision.state.targetLaneId);

  // Sources stay deterministic-pure (no wall clock, DOM, renderer or Math.random).
  for (const file of [
    '../src/sim/autonomy/lateral.js',
    '../src/sim/autonomy/lane-change.js',
  ]) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const token of ['Math.random', 'Date.', 'performance.now', 'window.', 'document.', 'setTimeout', 'setInterval']) {
      assert.equal(text.includes(token), false, `${file} must not contain ${token}`);
    }
  }
});
