/**
 * Route geometry compilation and pure 120 Hz lateral control (PBI 304,
 * AUTOPILOT.md §6.3).
 *
 * Contract: `compileLateralRoute({ map, graph, path, access? })` compiles a
 * directed route path from a validated semantic map and lane graph into frozen
 * trajectory vertices, headings, segments and curvature/corner-speed records.
 * `TURN` connections use the exact validated movement geometry points and every
 * connector must preserve endpoint continuity (`1e-6 m`); missing connectors,
 * movement/endpoint mismatches, grade above `0.08`, heading steps above `20°`
 * and trajectories over `256` vertices are rejected, never truncated.
 *
 * `evaluateLateralControl({ tick, observation, trajectory,
 * requestedSpeedMps, vehicle, ... })` is pure and stateless. It never writes
 * pose, velocity, throttle or brake and does not integrate state; it returns
 * normalized steering in `[-1, 1]`, a closed feasibility result/reason and the
 * advisory physical corner-speed limit computed with `3.5 m/s²` lateral
 * acceleration. Preview length is `3 + 0.45 * actualSpeed` m. Infeasible or
 * unknown input returns steering `0` with a closed reason (unsupported grade
 * and sharp geometry are compile-time; corridor exit, reverse motion,
 * height/heading mismatch, mechanically impossible curvature, requested or
 * actual overspeed and route end are control-time). Stale (more than 6 ticks),
 * future or discontinuous observations fail closed. No brake or throttle
 * command is produced: longitudinal speed remains owned by the longitudinal
 * controller even when a curve advisory limit is exceeded.
 *
 * `createLateralController({ map, graph, ... })` is the bounded stateful
 * wrapper for retained per-actor trajectories and consecutive-tick continuity:
 * at most 110 actors, 256 vertices per trajectory, 28,160 retained vertices and
 * 1024 identities per world epoch. Inputs outside those caps are rejected, not
 * truncated.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen.
 * Exports: `compileLateralRoute()`, `evaluateLateralControl()`,
 * `createLateralController()`, `LATERAL_VERSION`, `LATERAL_DEFAULTS`,
 * `LATERAL_LIMITS`, `LATERAL_STATUS`, `LATERAL_REASON`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import { ACCESS_CLASSES, validateMapData } from './semantic-map.js';

export const LATERAL_VERSION = '304-lateral-v1';

export const LATERAL_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  maxObservationAgeTicks: 6,
  endpointContinuityM: 1e-6,
  maxHeadingStepRad: (20 * Math.PI) / 180,
  gradeLimit: 0.08,
  cornerAccelerationMps2: 3.5,
  previewBaseM: 3,
  previewSpeedGainS: 0.45,
  corridorHalfWidthM: 4,
  maxHeightDifferenceM: 1.5,
  maxHeadingErrorRad: Math.PI / 3,
  routeEndToleranceM: 0.05,
  maxSpeedMps: 100,
  minPhysicalSpeedMps: 0.1,
});

export const LATERAL_LIMITS = Object.freeze({
  maxActors: 110,
  maxVerticesPerTrajectory: 256,
  maxRetainedVertices: 28160,
  maxIdentities: 1024,
  maxIdLength: 256,
  maxCoordinateM: 1_000_000,
  maxSpeedMps: 100,
  maxObservationAgeTicks: 6,
  endpointContinuityM: 1e-6,
  maxHeadingStepRad: (20 * Math.PI) / 180,
  gradeLimit: 0.08,
  cornerAccelerationMps2: 3.5,
});

export const LATERAL_STATUS = Object.freeze({
  OK: 'OK',
  INFEASIBLE: 'INFEASIBLE',
  UNKNOWN: 'UNKNOWN',
});

export const LATERAL_REASON = Object.freeze({
  OK: 'OK',
  UNSUPPORTED_GRADE: 'UNSUPPORTED_GRADE',
  SHARP_GEOMETRY: 'SHARP_GEOMETRY',
  MECHANICALLY_IMPOSSIBLE_CURVATURE: 'MECHANICALLY_IMPOSSIBLE_CURVATURE',
  CORRIDOR_EXIT: 'CORRIDOR_EXIT',
  REVERSE_MOTION: 'REVERSE_MOTION',
  HEIGHT_MISMATCH: 'HEIGHT_MISMATCH',
  HEADING_MISMATCH: 'HEADING_MISMATCH',
  REQUESTED_OVERSPEED: 'REQUESTED_OVERSPEED',
  ACTUAL_OVERSPEED: 'ACTUAL_OVERSPEED',
  ROUTE_END: 'ROUTE_END',
  STALE_OBSERVATION: 'STALE_OBSERVATION',
  FUTURE_OBSERVATION: 'FUTURE_OBSERVATION',
  DISCONTINUOUS_OBSERVATION: 'DISCONTINUOUS_OBSERVATION',
  MISSING_CONNECTOR: 'MISSING_CONNECTOR',
  ENDPOINT_DISCONTINUITY: 'ENDPOINT_DISCONTINUITY',
  ACCESS_MISMATCH: 'ACCESS_MISMATCH',
  INVALID_ROUTE: 'INVALID_ROUTE',
  INVALID_GEOMETRY: 'INVALID_GEOMETRY',
  VERTEX_LIMIT: 'VERTEX_LIMIT',
  RETAINED_VERTEX_LIMIT: 'RETAINED_VERTEX_LIMIT',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  IDENTITY_LIMIT: 'IDENTITY_LIMIT',
  STALE_INCARNATION: 'STALE_INCARNATION',
  MISSING_ROUTE: 'MISSING_ROUTE',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  INVALID_VEHICLE: 'INVALID_VEHICLE',
  INVALID_TRAJECTORY: 'INVALID_TRAJECTORY',
  INVALID_MAP: 'INVALID_MAP',
  INVALID_GRAPH: 'INVALID_GRAPH',
  GRAPH_MAP_MISMATCH: 'GRAPH_MAP_MISMATCH',
  TICK_NOT_CONSECUTIVE: 'TICK_NOT_CONSECUTIVE',
  DISPOSED: 'DISPOSED',
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const COMPILED_ROUTES = new WeakSet();
const EMPTY = Object.freeze([]);
const TWO_PI = Math.PI * 2;
const INPUT_KEYS = Object.freeze([
  'tick', 'observation', 'trajectory', 'requestedSpeedMps', 'vehicle',
  'corridorHalfWidthM', 'maxHeightDifferenceM', 'maxHeadingErrorRad',
  'routeEndToleranceM', 'discontinuity',
]);
const OBSERVATION_KEYS = Object.freeze([
  'tick', 'positionM', 'headingRad', 'speedMps', 'discontinuity', 'actorId', 'incarnation',
]);
const COMPILE_KEYS = Object.freeze(['map', 'graph', 'path', 'access']);
const BIND_KEYS = Object.freeze(['actor', 'path', 'access']);
const STEP_KEYS = Object.freeze([
  'tick', 'actor', 'observation', 'requestedSpeedMps', 'vehicle', 'discontinuity',
]);
const ACTOR_KEYS = Object.freeze(['id', 'incarnation']);
const CONTROLLER_OPTION_KEYS = Object.freeze([
  'map', 'graph', 'sessionId', 'worldEpoch', 'corridorHalfWidthM',
  'maxHeightDifferenceM', 'maxHeadingErrorRad', 'routeEndToleranceM',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownKeysStrict(object) {
  if (!isPlainObject(object)) return null;
  if (Object.getOwnPropertySymbols(object).length) return null;
  const keys = Object.keys(object);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function isBoundedString(value, maxLength = LATERAL_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function wrapAngle(angle) {
  let value = angle % TWO_PI;
  if (value > Math.PI) value -= TWO_PI;
  if (value < -Math.PI) value += TWO_PI;
  return cleanZero(value);
}

function angleDifference(a, b) {
  return Math.abs(wrapAngle(a - b));
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function distance3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function compileFailure(status, reason, extras = {}) {
  return deepFreeze({
    schemaVersion: LATERAL_VERSION,
    ok: false,
    status,
    reason,
    mapId: extras.mapId ?? null,
    graphVersion: extras.graphVersion ?? null,
    access: extras.access ?? null,
    laneIds: EMPTY,
    laneCount: 0,
    vertexCount: 0,
    totalLengthM: 0,
    headingsRad: EMPTY,
    vertices: EMPTY,
    segments: EMPTY,
    curves: EMPTY,
    maxCurvature: 0,
    minRadiusM: null,
    minimumCornerSpeedLimitMps: null,
    diagnostic: {
      code: reason,
      detail: extras.detail ?? null,
    },
  });
}

function validateMapAndGraph(mapInput, graphInput) {
  let map;
  try {
    map = validateMapData(mapInput);
  } catch (error) {
    return {
      ok: false,
      failure: compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_MAP, {
        detail: error instanceof Error ? error.message : 'map validation failed',
      }),
    };
  }
  if (!graphInput || (typeof graphInput !== 'object' && typeof graphInput !== 'function')
    || typeof graphInput.lane !== 'function'
    || typeof graphInput.connection !== 'function') {
    return {
      ok: false,
      failure: compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_GRAPH, {
        mapId: map.mapId,
        detail: 'graph must expose lane() and connection()',
      }),
    };
  }
  if (graphInput.mapId !== map.mapId || graphInput.graphVersion !== map.graphVersion) {
    return {
      ok: false,
      failure: compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.GRAPH_MAP_MISMATCH, {
        mapId: map.mapId,
        graphVersion: graphInput.graphVersion ?? null,
        detail: 'graph mapId/graphVersion does not match map',
      }),
    };
  }
  return { ok: true, map };
}

/**
 * Compile a directed route path into immutable headings, segments and curves.
 */
export function compileLateralRoute(input) {
  const inputKeys = ownKeysStrict(input);
  if (!inputKeys) {
    return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_INPUT, {
      detail: 'compile input must be a plain object',
    });
  }
  for (const key of inputKeys) {
    if (!COMPILE_KEYS.includes(key)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_INPUT, {
        detail: `unknown compile input field "${key}"`,
      });
    }
  }
  if (!hasOwn(input, 'map') || !hasOwn(input, 'graph') || !hasOwn(input, 'path')) {
    return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_INPUT, {
      detail: 'map, graph and path are required',
    });
  }
  const checked = validateMapAndGraph(input.map, input.graph);
  if (!checked.ok) return checked.failure;
  const { map } = checked;
  const { graph } = input;

  let access = null;
  if (input.access !== undefined && input.access !== null) {
    if (typeof input.access !== 'string' || !ACCESS_SET.has(input.access)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_INPUT, {
        mapId: map.mapId,
        detail: 'access must be TAXI or CIVIL',
      });
    }
    access = input.access;
  }

  if (!Array.isArray(input.path) || input.path.length === 0) {
    return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_ROUTE, {
      mapId: map.mapId,
      access,
      detail: 'path must be a non-empty array of lane IDs',
    });
  }
  if (input.path.length > LATERAL_LIMITS.maxVerticesPerTrajectory) {
    return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.VERTEX_LIMIT, {
      mapId: map.mapId,
      access,
      detail: `path length ${input.path.length} exceeds ${LATERAL_LIMITS.maxVerticesPerTrajectory}`,
    });
  }
  const laneIds = [];
  for (let i = 0; i < input.path.length; i++) {
    const laneId = input.path[i];
    if (!isBoundedString(laneId)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_ROUTE, {
        mapId: map.mapId,
        access,
        detail: `path[${i}] must be a bounded lane ID string`,
      });
    }
    laneIds.push(laneId);
  }

  const rawPoints = [];
  function pushPoint(point, laneId) {
    if (rawPoints.length > 0) {
      const last = rawPoints[rawPoints.length - 1];
      if (Math.hypot(point[0] - last.x, point[1] - last.y, point[2] - last.z)
        <= LATERAL_DEFAULTS.endpointContinuityM) {
        return null;
      }
    }
    if (rawPoints.length >= LATERAL_LIMITS.maxVerticesPerTrajectory) {
      return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.VERTEX_LIMIT, {
        mapId: map.mapId,
        access,
        detail: `trajectory exceeds ${LATERAL_LIMITS.maxVerticesPerTrajectory} vertices`,
      });
    }
    rawPoints.push({ x: point[0], y: point[1], z: point[2], laneId });
    return null;
  }

  let previousLaneId = null;
  let previousLane = null;
  for (let laneIndex = 0; laneIndex < laneIds.length; laneIndex++) {
    const laneId = laneIds[laneIndex];
    const lane = graph.lane(laneId);
    if (!lane || !Array.isArray(lane.points) || lane.points.length < 2
      || !Array.isArray(lane.access)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_ROUTE, {
        mapId: map.mapId,
        access,
        detail: `lane "${laneId}" is unknown or has invalid geometry`,
      });
    }
    if (access !== null && !lane.access.includes(access)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.ACCESS_MISMATCH, {
        mapId: map.mapId,
        access,
        detail: `lane "${laneId}" does not permit ${access} access`,
      });
    }
    if (laneIndex > 0) {
      const connection = graph.connection(previousLaneId, laneId);
      if (!connection || typeof connection !== 'object') {
        return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.MISSING_CONNECTOR, {
          mapId: map.mapId,
          access,
          detail: `missing connector ${previousLaneId} -> ${laneId}`,
        });
      }
      if (connection.kind !== 'CONTINUATION' && connection.kind !== 'TURN') {
        return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_ROUTE, {
          mapId: map.mapId,
          access,
          detail: `unknown connection kind "${String(connection.kind)}"`,
        });
      }
      const fromEnd = previousLane.points[previousLane.points.length - 1];
      const toStart = lane.points[0];
      if (connection.kind === 'TURN') {
        const points = connection.movement && connection.movement.points;
        if (!Array.isArray(points) || points.length < 2) {
          return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.MISSING_CONNECTOR, {
            mapId: map.mapId,
            access,
            detail: `TURN connector ${previousLaneId} -> ${laneId} has no movement geometry`,
          });
        }
        if (distance3(points[0], fromEnd) > LATERAL_DEFAULTS.endpointContinuityM) {
          return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.ENDPOINT_DISCONTINUITY, {
            mapId: map.mapId,
            access,
            detail: `TURN movement start does not match lane "${previousLaneId}" end`,
          });
        }
        if (distance3(points[points.length - 1], toStart) > LATERAL_DEFAULTS.endpointContinuityM) {
          return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.ENDPOINT_DISCONTINUITY, {
            mapId: map.mapId,
            access,
            detail: `TURN movement end does not match lane "${laneId}" start`,
          });
        }
        for (let i = 1; i < points.length - 1; i++) {
          const failure = pushPoint(points[i], laneId);
          if (failure) return failure;
        }
      }
    }
    for (let i = 0; i < lane.points.length; i++) {
      const failure = pushPoint(lane.points[i], laneId);
      if (failure) return failure;
    }
    previousLaneId = laneId;
    previousLane = lane;
  }

  if (rawPoints.length < 2) {
    return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_GEOMETRY, {
      mapId: map.mapId,
      access,
      detail: 'trajectory needs at least two distinct vertices',
    });
  }

  const segments = [];
  let totalLengthM = 0;
  let previousHeading = null;
  for (let i = 0; i < rawPoints.length - 1; i++) {
    const start = rawPoints[i];
    const end = rawPoints[i + 1];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = end.z - start.z;
    const horizontalLengthM = Math.hypot(dx, dz);
    const lengthM = Math.hypot(dx, dy, dz);
    if (!(lengthM > 1e-9) || !Number.isFinite(lengthM)) {
      return compileFailure(LATERAL_STATUS.UNKNOWN, LATERAL_REASON.INVALID_GEOMETRY, {
        mapId: map.mapId,
        access,
        detail: `segment ${i} has zero or invalid length`,
      });
    }
    if (!(horizontalLengthM > 1e-12)) {
      return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.UNSUPPORTED_GRADE, {
        mapId: map.mapId,
        access,
        detail: `segment ${i} is vertical`,
      });
    }
    const grade = Math.abs(dy) / horizontalLengthM;
    if (grade > LATERAL_DEFAULTS.gradeLimit + 1e-12) {
      return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.UNSUPPORTED_GRADE, {
        mapId: map.mapId,
        access,
        detail: `segment ${i} grade ${grade} exceeds ${LATERAL_DEFAULTS.gradeLimit}`,
      });
    }
    const headingRad = cleanZero(Math.atan2(dz, dx));
    if (previousHeading !== null
      && angleDifference(headingRad, previousHeading) > LATERAL_DEFAULTS.maxHeadingStepRad + 1e-9) {
      return compileFailure(LATERAL_STATUS.INFEASIBLE, LATERAL_REASON.SHARP_GEOMETRY, {
        mapId: map.mapId,
        access,
        detail: `heading step at vertex ${i} exceeds 20 degrees`,
      });
    }
    const segment = {
      index: i,
      fromVertex: i,
      toVertex: i + 1,
      lengthM,
      horizontalLengthM,
      headingRad,
      grade: cleanZero(grade),
      cumulativeStartM: cleanZero(totalLengthM),
      cumulativeEndM: cleanZero(totalLengthM + lengthM),
    };
    segments.push(segment);
    totalLengthM += lengthM;
    previousHeading = headingRad;
  }

  const vertices = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const raw = rawPoints[i];
    const segment = segments[Math.min(i, segments.length - 1)];
    vertices.push({
      index: i,
      x: raw.x,
      y: raw.y,
      z: raw.z,
      laneId: raw.laneId,
      headingRad: segment.headingRad,
    });
  }

  const curves = [];
  let maxCurvature = 0;
  let minRadiusM = null;
  let minimumCornerSpeedLimitMps = null;
  for (let i = 1; i < segments.length; i++) {
    const turn = wrapAngle(segments[i].headingRad - segments[i - 1].headingRad);
    const absTurn = Math.abs(turn);
    if (absTurn <= 1e-6) continue;
    const averageLengthM = (segments[i - 1].lengthM + segments[i].lengthM) / 2;
    const curvature = absTurn / averageLengthM;
    const radiusM = 1 / curvature;
    const cornerSpeedLimitMps = Math.sqrt(LATERAL_DEFAULTS.cornerAccelerationMps2 * radiusM);
    curves.push({
      vertexIndex: i,
      progressM: segments[i].cumulativeStartM,
      startProgressM: segments[i].cumulativeStartM,
      endProgressM: segments[i].cumulativeEndM,
      signedTurnRad: turn,
      angleRad: absTurn,
      curvature,
      radiusM,
      cornerSpeedLimitMps,
    });
    if (curvature > maxCurvature) maxCurvature = curvature;
    if (minRadiusM === null || radiusM < minRadiusM) minRadiusM = radiusM;
    if (minimumCornerSpeedLimitMps === null || cornerSpeedLimitMps < minimumCornerSpeedLimitMps) {
      minimumCornerSpeedLimitMps = cornerSpeedLimitMps;
    }
  }

  const frozenSegments = Object.freeze(segments.map((segment) => Object.freeze({ ...segment })));
  const frozenVertices = Object.freeze(vertices.map((vertex) => Object.freeze({ ...vertex })));
  const frozenCurves = Object.freeze(curves.map((curve) => Object.freeze({ ...curve })));
  const result = deepFreeze({
    schemaVersion: LATERAL_VERSION,
    ok: true,
    status: LATERAL_STATUS.OK,
    reason: LATERAL_REASON.OK,
    mapId: map.mapId,
    graphVersion: map.graphVersion,
    access,
    laneIds: Object.freeze([...laneIds]),
    laneCount: laneIds.length,
    vertexCount: frozenVertices.length,
    totalLengthM: cleanZero(totalLengthM),
    headingsRad: Object.freeze(frozenVertices.map((vertex) => vertex.headingRad)),
    vertices: frozenVertices,
    segments: frozenSegments,
    curves: frozenCurves,
    maxCurvature,
    minRadiusM,
    minimumCornerSpeedLimitMps,
    diagnostic: {
      code: LATERAL_REASON.OK,
      detail: null,
    },
  });
  COMPILED_ROUTES.add(result);
  return result;
}

function makeLateralResult(fields) {
  const status = fields.status;
  return deepFreeze({
    schemaVersion: LATERAL_VERSION,
    ok: status === LATERAL_STATUS.OK,
    status,
    feasible: status === LATERAL_STATUS.OK,
    reason: fields.reason,
    steering: cleanZero(fields.steering ?? 0),
    cornerSpeedLimitMps: fields.cornerSpeedLimitMps === undefined ? null : fields.cornerSpeedLimitMps,
    requestedSpeedMps: fields.requestedSpeedMps ?? null,
    actualSpeedMps: fields.actualSpeedMps ?? null,
    previewLengthM: fields.previewLengthM === undefined ? null : fields.previewLengthM,
    previewPointM: fields.previewPointM ?? null,
    progressM: fields.progressM === undefined ? null : fields.progressM,
    remainingM: fields.remainingM === undefined ? null : fields.remainingM,
    lateralOffsetM: fields.lateralOffsetM === undefined ? null : fields.lateralOffsetM,
    heightOffsetM: fields.heightOffsetM === undefined ? null : fields.heightOffsetM,
    headingErrorRad: fields.headingErrorRad === undefined ? null : fields.headingErrorRad,
    localHeadingRad: fields.localHeadingRad === undefined ? null : fields.localHeadingRad,
    localRadiusM: fields.localRadiusM === undefined ? null : fields.localRadiusM,
    localCurvature: fields.localCurvature === undefined ? null : fields.localCurvature,
    mechanicalLimitRadiusM: fields.mechanicalLimitRadiusM ?? null,
    corridorHalfWidthM: fields.corridorHalfWidthM ?? LATERAL_DEFAULTS.corridorHalfWidthM,
    cornerAccelerationMps2: LATERAL_DEFAULTS.cornerAccelerationMps2,
    curvatureCommand: fields.curvatureCommand === undefined ? null : fields.curvatureCommand,
    maxCurvature: fields.maxCurvature === undefined ? null : fields.maxCurvature,
    writesPose: false,
    tick: fields.tick ?? null,
    sourceTick: fields.sourceTick ?? null,
    actor: fields.actor ?? null,
    trajectory: fields.trajectory ?? null,
    diagnostic: {
      code: fields.reason,
      detail: fields.detail ?? null,
    },
  });
}

function controlDiagnostic(reason, extras = {}) {
  return makeLateralResult({
    status: extras.status ?? LATERAL_STATUS.UNKNOWN,
    reason,
    steering: 0,
    requestedSpeedMps: extras.requestedSpeedMps ?? null,
    actualSpeedMps: extras.actualSpeedMps ?? null,
    cornerSpeedLimitMps: extras.cornerSpeedLimitMps ?? null,
    previewLengthM: extras.previewLengthM ?? null,
    previewPointM: extras.previewPointM ?? null,
    progressM: extras.progressM ?? null,
    remainingM: extras.remainingM ?? null,
    lateralOffsetM: extras.lateralOffsetM ?? null,
    heightOffsetM: extras.heightOffsetM ?? null,
    headingErrorRad: extras.headingErrorRad ?? null,
    localHeadingRad: extras.localHeadingRad ?? null,
    localRadiusM: extras.localRadiusM ?? null,
    localCurvature: extras.localCurvature ?? null,
    mechanicalLimitRadiusM: extras.mechanicalLimitRadiusM ?? null,
    corridorHalfWidthM: extras.corridorHalfWidthM ?? LATERAL_DEFAULTS.corridorHalfWidthM,
    curvatureCommand: null,
    maxCurvature: extras.maxCurvature ?? null,
    tick: extras.tick ?? null,
    sourceTick: extras.sourceTick ?? null,
    actor: extras.actor ?? null,
    trajectory: extras.trajectory ?? null,
    detail: extras.detail ?? null,
  });
}

function readVehicleGeometry(vehicle) {
  if (!isPlainObject(vehicle) || !ownKeysStrict(vehicle)) {
    return { ok: false, detail: 'vehicle must be a plain object' };
  }
  if (hasOwn(vehicle, 'fullLockRadiusM')
    && vehicle.fullLockRadiusM !== undefined && vehicle.fullLockRadiusM !== null) {
    if (!isFiniteNumber(vehicle.fullLockRadiusM)
      || vehicle.fullLockRadiusM <= 0
      || vehicle.fullLockRadiusM > LATERAL_LIMITS.maxCoordinateM) {
      return { ok: false, detail: 'vehicle.fullLockRadiusM invalid' };
    }
    return { ok: true, fullLockRadiusM: vehicle.fullLockRadiusM };
  }
  if (hasOwn(vehicle, 'wheelbaseM') && hasOwn(vehicle, 'maxSteerAngleRad')
    && vehicle.wheelbaseM !== undefined && vehicle.maxSteerAngleRad !== undefined) {
    if (!isFiniteNumber(vehicle.wheelbaseM) || vehicle.wheelbaseM <= 0
      || !isFiniteNumber(vehicle.maxSteerAngleRad)
      || vehicle.maxSteerAngleRad <= 0
      || vehicle.maxSteerAngleRad >= Math.PI / 2) {
      return { ok: false, detail: 'vehicle wheelbaseM/maxSteerAngleRad invalid' };
    }
    const tan = Math.tan(vehicle.maxSteerAngleRad);
    if (!(tan > 0) || !Number.isFinite(tan)) {
      return { ok: false, detail: 'vehicle maxSteerAngleRad produces invalid full-lock radius' };
    }
    return { ok: true, fullLockRadiusM: vehicle.wheelbaseM / tan };
  }
  return { ok: false, detail: 'vehicle needs fullLockRadiusM or wheelbaseM + maxSteerAngleRad' };
}

function readObservation(observation) {
  const keys = ownKeysStrict(observation);
  if (!keys) return { ok: false, detail: 'observation must be a plain object' };
  for (const key of keys) {
    if (!OBSERVATION_KEYS.includes(key)) {
      return { ok: false, detail: `unknown observation field "${key}"` };
    }
  }
  for (const field of ['tick', 'positionM', 'headingRad', 'speedMps']) {
    if (!hasOwn(observation, field)) {
      return { ok: false, detail: `observation.${field} missing` };
    }
  }
  if (!isInteger(observation.tick)) return { ok: false, detail: 'observation.tick invalid' };
  if (!Array.isArray(observation.positionM) || observation.positionM.length !== 3) {
    return { ok: false, detail: 'observation.positionM must be [x, y, z]' };
  }
  const limit = LATERAL_LIMITS.maxCoordinateM;
  for (let i = 0; i < 3; i++) {
    if (!isFiniteNumber(observation.positionM[i])
      || Math.abs(observation.positionM[i]) > limit) {
      return { ok: false, detail: `observation.positionM[${i}] invalid` };
    }
  }
  if (!isFiniteNumber(observation.headingRad) || Math.abs(observation.headingRad) > 1_000_000) {
    return { ok: false, detail: 'observation.headingRad invalid' };
  }
  if (!isFiniteNumber(observation.speedMps)
    || observation.speedMps < -LATERAL_LIMITS.maxSpeedMps
    || observation.speedMps > LATERAL_LIMITS.maxSpeedMps) {
    return { ok: false, detail: 'observation.speedMps invalid' };
  }
  if (hasOwn(observation, 'discontinuity') && typeof observation.discontinuity !== 'boolean') {
    return { ok: false, detail: 'observation.discontinuity must be boolean' };
  }
  let actor = null;
  if (hasOwn(observation, 'actorId') || hasOwn(observation, 'incarnation')) {
    if (!isBoundedString(observation.actorId) || !isInteger(observation.incarnation)) {
      return { ok: false, detail: 'observation actor identity invalid' };
    }
    actor = { id: observation.actorId, incarnation: observation.incarnation };
  }
  return {
    ok: true,
    tick: observation.tick,
    positionM: [observation.positionM[0], observation.positionM[1], observation.positionM[2]],
    headingRad: observation.headingRad,
    speedMps: observation.speedMps,
    discontinuity: observation.discontinuity === true,
    actor,
  };
}

function projectOnTrajectory(trajectory, positionM) {
  const x = positionM[0];
  const y = positionM[1];
  const z = positionM[2];
  let best = null;
  for (let i = 0; i < trajectory.segments.length; i++) {
    const segment = trajectory.segments[i];
    const a = trajectory.vertices[segment.fromVertex];
    const b = trajectory.vertices[segment.toVertex];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const horizSq = dx * dx + dz * dz;
    let t = ((x - a.x) * dx + (z - a.z) * dz) / horizSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    const pz = a.z + t * dz;
    const horizontalDistanceSq = (x - px) * (x - px) + (z - pz) * (z - pz);
    const horizontalLength = Math.sqrt(horizSq);
    const fx = dx / horizontalLength;
    const fz = dz / horizontalLength;
    const lateralOffsetM = (x - px) * fz - (z - pz) * fx;
    const heightOffsetM = y - py;
    if (best === null || horizontalDistanceSq < best.horizontalDistanceSq) {
      best = {
        segment,
        segmentIndex: i,
        t,
        point: [px, py, pz],
        progressM: segment.cumulativeStartM + t * segment.lengthM,
        lateralOffsetM,
        heightOffsetM,
        horizontalDistanceSq,
      };
    }
  }
  return best;
}

function pointAtProgress(trajectory, progressM) {
  if (progressM <= 0) {
    const first = trajectory.vertices[0];
    return [first.x, first.y, first.z];
  }
  if (progressM >= trajectory.totalLengthM) {
    const last = trajectory.vertices[trajectory.vertices.length - 1];
    return [last.x, last.y, last.z];
  }
  for (let i = 0; i < trajectory.segments.length; i++) {
    const segment = trajectory.segments[i];
    if (progressM <= segment.cumulativeEndM + 1e-12) {
      const a = trajectory.vertices[segment.fromVertex];
      const b = trajectory.vertices[segment.toVertex];
      const t = clamp((progressM - segment.cumulativeStartM) / segment.lengthM, 0, 1);
      return [a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), a.z + t * (b.z - a.z)];
    }
  }
  const last = trajectory.vertices[trajectory.vertices.length - 1];
  return [last.x, last.y, last.z];
}

/**
 * Evaluate lateral steering for one body observation and requested speed.
 */
export function evaluateLateralControl(input) {
  const inputKeys = ownKeysStrict(input);
  if (!inputKeys) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      detail: 'control input must be a plain object',
    });
  }
  for (const key of inputKeys) {
    if (!INPUT_KEYS.includes(key)) {
      return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
        detail: `unknown control input field "${key}"`,
      });
    }
  }
  const tick = input.tick;
  if (!isInteger(tick)) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      detail: 'tick missing or invalid',
    });
  }
  if (input.discontinuity !== undefined && typeof input.discontinuity !== 'boolean') {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      tick,
      detail: 'discontinuity must be boolean',
    });
  }
  const corridorHalfWidthM = input.corridorHalfWidthM === undefined
    ? LATERAL_DEFAULTS.corridorHalfWidthM
    : input.corridorHalfWidthM;
  const maxHeightDifferenceM = input.maxHeightDifferenceM === undefined
    ? LATERAL_DEFAULTS.maxHeightDifferenceM
    : input.maxHeightDifferenceM;
  const maxHeadingErrorRad = input.maxHeadingErrorRad === undefined
    ? LATERAL_DEFAULTS.maxHeadingErrorRad
    : input.maxHeadingErrorRad;
  const routeEndToleranceM = input.routeEndToleranceM === undefined
    ? LATERAL_DEFAULTS.routeEndToleranceM
    : input.routeEndToleranceM;
  if (!isFiniteNumber(corridorHalfWidthM) || corridorHalfWidthM <= 0
    || corridorHalfWidthM > LATERAL_LIMITS.maxCoordinateM) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      tick,
      detail: 'corridorHalfWidthM invalid',
    });
  }
  if (!isFiniteNumber(maxHeightDifferenceM) || maxHeightDifferenceM < 0
    || maxHeightDifferenceM > LATERAL_LIMITS.maxCoordinateM) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      tick,
      corridorHalfWidthM,
      detail: 'maxHeightDifferenceM invalid',
    });
  }
  if (!isFiniteNumber(maxHeadingErrorRad) || maxHeadingErrorRad < 0
    || maxHeadingErrorRad > Math.PI / 2) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      tick,
      corridorHalfWidthM,
      detail: 'maxHeadingErrorRad invalid',
    });
  }
  if (!isFiniteNumber(routeEndToleranceM) || routeEndToleranceM < 0
    || routeEndToleranceM > LATERAL_LIMITS.maxCoordinateM) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      tick,
      corridorHalfWidthM,
      detail: 'routeEndToleranceM invalid',
    });
  }

  const trajectory = input.trajectory;
  if (trajectory === undefined || trajectory === null) {
    return controlDiagnostic(LATERAL_REASON.MISSING_ROUTE, {
      tick,
      corridorHalfWidthM,
      detail: 'trajectory is required',
    });
  }
  if (!isPlainObject(trajectory) || !COMPILED_ROUTES.has(trajectory)) {
    return controlDiagnostic(LATERAL_REASON.INVALID_TRAJECTORY, {
      tick,
      corridorHalfWidthM,
      detail: 'trajectory was not produced by compileLateralRoute',
    });
  }
  const trajectoryInfo = deepFreeze({
    mapId: trajectory.mapId,
    graphVersion: trajectory.graphVersion,
    vertexCount: trajectory.vertexCount,
    totalLengthM: trajectory.totalLengthM,
  });

  const observation = readObservation(input.observation);
  if (!observation.ok) {
    return controlDiagnostic(LATERAL_REASON.INVALID_OBSERVATION, {
      tick,
      corridorHalfWidthM,
      trajectory: trajectoryInfo,
      detail: observation.detail,
    });
  }
  const baseExtras = {
    tick,
    sourceTick: observation.tick,
    actualSpeedMps: cleanZero(observation.speedMps),
    corridorHalfWidthM,
    actor: observation.actor,
    trajectory: trajectoryInfo,
  };
  if (observation.tick > tick) {
    return controlDiagnostic(LATERAL_REASON.FUTURE_OBSERVATION, {
      ...baseExtras,
      detail: `observation tick ${observation.tick} is ahead of control tick ${tick}`,
    });
  }
  if (tick - observation.tick > LATERAL_DEFAULTS.maxObservationAgeTicks) {
    return controlDiagnostic(LATERAL_REASON.STALE_OBSERVATION, {
      ...baseExtras,
      detail: `observation age ${tick - observation.tick} exceeds ${LATERAL_DEFAULTS.maxObservationAgeTicks}`,
    });
  }
  if (input.discontinuity === true || observation.discontinuity) {
    return controlDiagnostic(LATERAL_REASON.DISCONTINUOUS_OBSERVATION, {
      ...baseExtras,
      detail: 'observation continuity broken',
    });
  }

  const requestedSpeedMps = input.requestedSpeedMps;
  if (!isFiniteNumber(requestedSpeedMps)
    || requestedSpeedMps < 0
    || requestedSpeedMps > LATERAL_LIMITS.maxSpeedMps) {
    return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
      ...baseExtras,
      detail: 'requestedSpeedMps invalid',
    });
  }
  const vehicle = readVehicleGeometry(input.vehicle);
  if (!vehicle.ok) {
    return controlDiagnostic(LATERAL_REASON.INVALID_VEHICLE, {
      ...baseExtras,
      requestedSpeedMps: cleanZero(requestedSpeedMps),
      detail: vehicle.detail,
    });
  }
  const fullLockRadiusM = vehicle.fullLockRadiusM;
  const withSpeeds = {
    ...baseExtras,
    requestedSpeedMps: cleanZero(requestedSpeedMps),
    mechanicalLimitRadiusM: fullLockRadiusM,
  };

  if (observation.speedMps < 0) {
    return controlDiagnostic(LATERAL_REASON.REVERSE_MOTION, {
      ...withSpeeds,
      status: LATERAL_STATUS.INFEASIBLE,
      detail: `actual speed ${observation.speedMps} is negative`,
    });
  }

  const projection = projectOnTrajectory(trajectory, observation.positionM);
  if (projection === null) {
    return controlDiagnostic(LATERAL_REASON.INVALID_TRAJECTORY, {
      ...withSpeeds,
      detail: 'could not project observation on trajectory',
    });
  }
  const remainingM = Math.max(0, trajectory.totalLengthM - projection.progressM);
  const headingErrorRad = wrapAngle(observation.headingRad - projection.segment.headingRad);
  const geometryExtras = {
    ...withSpeeds,
    progressM: cleanZero(projection.progressM),
    remainingM: cleanZero(remainingM),
    lateralOffsetM: cleanZero(projection.lateralOffsetM),
    heightOffsetM: cleanZero(projection.heightOffsetM),
    headingErrorRad,
    localHeadingRad: projection.segment.headingRad,
  };

  if (remainingM <= routeEndToleranceM) {
    return controlDiagnostic(LATERAL_REASON.ROUTE_END, {
      ...geometryExtras,
      status: LATERAL_STATUS.INFEASIBLE,
      detail: `remaining route ${remainingM} m <= ${routeEndToleranceM} m`,
    });
  }
  if (Math.abs(projection.lateralOffsetM) > corridorHalfWidthM + 1e-9) {
    return controlDiagnostic(LATERAL_REASON.CORRIDOR_EXIT, {
      ...geometryExtras,
      status: LATERAL_STATUS.INFEASIBLE,
      detail: `lateral offset ${projection.lateralOffsetM} m exceeds corridor ${corridorHalfWidthM} m`,
    });
  }
  if (Math.abs(projection.heightOffsetM) > maxHeightDifferenceM + 1e-9) {
    return controlDiagnostic(LATERAL_REASON.HEIGHT_MISMATCH, {
      ...geometryExtras,
      status: LATERAL_STATUS.INFEASIBLE,
      detail: `height offset ${projection.heightOffsetM} m exceeds ${maxHeightDifferenceM} m`,
    });
  }
  if (Math.abs(headingErrorRad) > maxHeadingErrorRad + 1e-9) {
    return controlDiagnostic(LATERAL_REASON.HEADING_MISMATCH, {
      ...geometryExtras,
      status: LATERAL_STATUS.INFEASIBLE,
      detail: `heading error ${headingErrorRad} rad exceeds ${maxHeadingErrorRad} rad`,
    });
  }

  const previewLengthM = LATERAL_DEFAULTS.previewBaseM
    + LATERAL_DEFAULTS.previewSpeedGainS * observation.speedMps;
  const previewProgressM = Math.min(trajectory.totalLengthM, projection.progressM + previewLengthM);
  const previewPointM = Object.freeze(pointAtProgress(trajectory, previewProgressM));

  let selectedCurves = EMPTY;
  let cornerSpeedLimitMps = null;
  let nearestRadiusM = null;
  let nearestCurvature = null;
  let maxCurvature = 0;
  const selected = [];
  for (let i = 0; i < trajectory.curves.length; i++) {
    const curve = trajectory.curves[i];
    if (curve.endProgressM >= projection.progressM - 1e-9
      && curve.startProgressM <= projection.progressM + previewLengthM + 1e-9) {
      selected.push(curve);
      if (cornerSpeedLimitMps === null || curve.cornerSpeedLimitMps < cornerSpeedLimitMps) {
        cornerSpeedLimitMps = curve.cornerSpeedLimitMps;
      }
      if (nearestRadiusM === null || curve.radiusM < nearestRadiusM) nearestRadiusM = curve.radiusM;
      if (curve.curvature > maxCurvature) maxCurvature = curve.curvature;
    }
  }
  if (selected.length) selectedCurves = Object.freeze(selected);
  if (nearestRadiusM !== null) nearestCurvature = 1 / nearestRadiusM;
  const previewExtras = {
    ...geometryExtras,
    previewLengthM: cleanZero(previewLengthM),
    previewPointM,
    cornerSpeedLimitMps: cornerSpeedLimitMps === null ? null : cleanZero(cornerSpeedLimitMps),
    localRadiusM: nearestRadiusM === null ? null : cleanZero(nearestRadiusM),
    localCurvature: nearestCurvature === null ? null : cleanZero(nearestCurvature),
    maxCurvature: cleanZero(maxCurvature),
  };

  if (selectedCurves.length > 0) {
    for (const curve of selectedCurves) {
      if (curve.radiusM + 1e-9 < fullLockRadiusM) {
        return controlDiagnostic(LATERAL_REASON.MECHANICALLY_IMPOSSIBLE_CURVATURE, {
          ...previewExtras,
          status: LATERAL_STATUS.INFEASIBLE,
          detail: `curve radius ${curve.radiusM} m is below full-lock radius ${fullLockRadiusM} m`,
        });
      }
    }
    if (requestedSpeedMps > cornerSpeedLimitMps + 1e-9) {
      return controlDiagnostic(LATERAL_REASON.REQUESTED_OVERSPEED, {
        ...previewExtras,
        status: LATERAL_STATUS.INFEASIBLE,
        detail: `requested ${requestedSpeedMps} m/s exceeds corner limit ${cornerSpeedLimitMps} m/s`,
      });
    }
    if (observation.speedMps > cornerSpeedLimitMps + 1e-9) {
      return controlDiagnostic(LATERAL_REASON.ACTUAL_OVERSPEED, {
        ...previewExtras,
        status: LATERAL_STATUS.INFEASIBLE,
        detail: `actual ${observation.speedMps} m/s exceeds corner limit ${cornerSpeedLimitMps} m/s`,
      });
    }
  }

  const dxp = previewPointM[0] - observation.positionM[0];
  const dzp = previewPointM[2] - observation.positionM[2];
  const lookaheadM = Math.hypot(dxp, dzp);
  let curvatureCommand = 0;
  if (lookaheadM > 1e-9) {
    const alpha = wrapAngle(Math.atan2(dzp, dxp) - observation.headingRad);
    curvatureCommand = (2 * Math.sin(alpha)) / Math.max(lookaheadM, 1e-3);
  }
  const maxCurvatureMechanical = 1 / fullLockRadiusM;
  let limitCurvature = maxCurvatureMechanical;
  if (observation.speedMps > LATERAL_DEFAULTS.minPhysicalSpeedMps) {
    const accelerationLimit = LATERAL_DEFAULTS.cornerAccelerationMps2
      / (observation.speedMps * observation.speedMps);
    if (accelerationLimit < limitCurvature) limitCurvature = accelerationLimit;
  }
  const appliedCurvature = clamp(curvatureCommand, -limitCurvature, limitCurvature);
  const steering = cleanZero(clamp(appliedCurvature / maxCurvatureMechanical, -1, 1));

  return makeLateralResult({
    status: LATERAL_STATUS.OK,
    reason: LATERAL_REASON.OK,
    steering,
    ...previewExtras,
    curvatureCommand: cleanZero(appliedCurvature),
    mechanicalLimitRadiusM: fullLockRadiusM,
  });
}

function controllerFailure(reason, extras = {}) {
  return compileFailure(extras.status ?? LATERAL_STATUS.UNKNOWN, reason, extras);
}

/**
 * Bounded per-actor lateral controller retaining routes and tick continuity.
 */
export function createLateralController(options = {}) {
  const optionKeys = ownKeysStrict(options);
  if (!optionKeys) throw new TypeError('createLateralController options: expected a plain object');
  for (const key of optionKeys) {
    if (!CONTROLLER_OPTION_KEYS.includes(key)) {
      throw new TypeError(`createLateralController options: unknown field "${key}"`);
    }
  }
  if (!hasOwn(options, 'map') || !hasOwn(options, 'graph')) {
    throw new TypeError('createLateralController options: map and graph are required');
  }
  const checked = validateMapAndGraph(options.map, options.graph);
  if (!checked.ok) throw new Error(`createLateralController: ${checked.failure.reason}`);
  const canonicalMap = checked.map;
  const { graph } = options;
  let sessionId = null;
  if (options.sessionId !== undefined && options.sessionId !== null) {
    if (!isBoundedString(options.sessionId)) {
      throw new RangeError('createLateralController options.sessionId: invalid');
    }
    sessionId = options.sessionId;
  }
  let worldEpoch = 0;
  if (options.worldEpoch !== undefined) {
    if (!isInteger(options.worldEpoch)) {
      throw new RangeError('createLateralController options.worldEpoch: invalid');
    }
    worldEpoch = options.worldEpoch;
  }
  const corridorHalfWidthM = options.corridorHalfWidthM ?? LATERAL_DEFAULTS.corridorHalfWidthM;
  const maxHeightDifferenceM = options.maxHeightDifferenceM ?? LATERAL_DEFAULTS.maxHeightDifferenceM;
  const maxHeadingErrorRad = options.maxHeadingErrorRad ?? LATERAL_DEFAULTS.maxHeadingErrorRad;
  const routeEndToleranceM = options.routeEndToleranceM ?? LATERAL_DEFAULTS.routeEndToleranceM;
  if (!isFiniteNumber(corridorHalfWidthM) || corridorHalfWidthM <= 0
    || corridorHalfWidthM > LATERAL_LIMITS.maxCoordinateM) {
    throw new RangeError('createLateralController options.corridorHalfWidthM: invalid');
  }
  if (!isFiniteNumber(maxHeightDifferenceM) || maxHeightDifferenceM < 0
    || maxHeightDifferenceM > LATERAL_LIMITS.maxCoordinateM) {
    throw new RangeError('createLateralController options.maxHeightDifferenceM: invalid');
  }
  if (!isFiniteNumber(maxHeadingErrorRad) || maxHeadingErrorRad < 0
    || maxHeadingErrorRad > Math.PI / 2) {
    throw new RangeError('createLateralController options.maxHeadingErrorRad: invalid');
  }
  if (!isFiniteNumber(routeEndToleranceM) || routeEndToleranceM < 0
    || routeEndToleranceM > LATERAL_LIMITS.maxCoordinateM) {
    throw new RangeError('createLateralController options.routeEndToleranceM: invalid');
  }

  const actors = new Map();
  const identities = new Set();
  let retainedVertices = 0;
  let disposed = false;
  const counters = {
    routesBound: 0,
    routesReplaced: 0,
    routesRejected: 0,
    steps: 0,
    blocked: 0,
    infeasible: 0,
    unknown: 0,
    released: 0,
  };

  function identityKey(actorId, incarnation) {
    return `${actorId}\u0000${incarnation}`;
  }

  function readActor(actor) {
    const keys = ownKeysStrict(actor);
    if (!keys) return null;
    for (const key of keys) {
      if (!ACTOR_KEYS.includes(key)) return null;
    }
    if (!hasOwn(actor, 'id') || !hasOwn(actor, 'incarnation')) return null;
    if (!isBoundedString(actor.id) || !isInteger(actor.incarnation)) return null;
    return { id: actor.id, incarnation: actor.incarnation };
  }

  const controller = {
    sessionId,
    get worldEpoch() {
      return worldEpoch;
    },
    get disposed() {
      return disposed;
    },
    bindRoute(input) {
      if (disposed) {
        return controllerFailure(LATERAL_REASON.DISPOSED, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion, detail: 'controller disposed',
        });
      }
      const keys = ownKeysStrict(input);
      if (!keys) {
        return controllerFailure(LATERAL_REASON.INVALID_INPUT, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion, detail: 'bindRoute input must be a plain object',
        });
      }
      for (const key of keys) {
        if (!BIND_KEYS.includes(key)) {
          return controllerFailure(LATERAL_REASON.INVALID_INPUT, {
            mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion, detail: `unknown bindRoute field "${key}"`,
          });
        }
      }
      const actor = readActor(input.actor);
      if (!actor) {
        return controllerFailure(LATERAL_REASON.INVALID_INPUT, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion, detail: 'actor identity invalid',
        });
      }
      if (!hasOwn(input, 'path')) {
        return controllerFailure(LATERAL_REASON.INVALID_ROUTE, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion, detail: 'path missing',
        });
      }
      const existing = actors.get(actor.id) || null;
      if (existing && actor.incarnation < existing.actor.incarnation) {
        return controllerFailure(LATERAL_REASON.STALE_INCARNATION, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion,
          detail: `incarnation ${actor.incarnation} < ${existing.actor.incarnation}`,
        });
      }
      if (!existing && actors.size >= LATERAL_LIMITS.maxActors) {
        return controllerFailure(LATERAL_REASON.ACTOR_LIMIT, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion,
          detail: `actor cap ${LATERAL_LIMITS.maxActors} reached`,
        });
      }
      const compileInput = { map: canonicalMap, graph, path: input.path };
      if (input.access !== undefined) compileInput.access = input.access;
      const compiled = compileLateralRoute(compileInput);
      if (!compiled.ok) {
        counters.routesRejected++;
        return compiled;
      }
      const idKey = identityKey(actor.id, actor.incarnation);
      if (!identities.has(idKey) && identities.size >= LATERAL_LIMITS.maxIdentities) {
        return controllerFailure(LATERAL_REASON.IDENTITY_LIMIT, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion,
          detail: `identity cap ${LATERAL_LIMITS.maxIdentities} reached`,
        });
      }
      const previousVertices = existing ? existing.trajectory.vertexCount : 0;
      const nextRetained = retainedVertices - previousVertices + compiled.vertexCount;
      if (nextRetained > LATERAL_LIMITS.maxRetainedVertices) {
        return controllerFailure(LATERAL_REASON.RETAINED_VERTEX_LIMIT, {
          mapId: canonicalMap.mapId, graphVersion: canonicalMap.graphVersion,
          detail: `retained vertices ${nextRetained} exceed ${LATERAL_LIMITS.maxRetainedVertices}`,
        });
      }
      retainedVertices = nextRetained;
      identities.add(idKey);
      if (existing) counters.routesReplaced++;
      else counters.routesBound++;
      actors.set(actor.id, {
        actor,
        trajectory: compiled,
        lastTick: null,
      });
      return compiled;
    },
    step(input) {
      const keys = ownKeysStrict(input);
      if (!keys) {
        return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
          detail: 'controller step input must be a plain object',
        });
      }
      for (const key of keys) {
        if (!STEP_KEYS.includes(key)) {
          return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
            detail: `unknown controller step field "${key}"`,
          });
        }
      }
      const tick = input.tick;
      if (!isInteger(tick)) {
        return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, { detail: 'tick missing or invalid' });
      }
      if (disposed) {
        counters.blocked++;
        return controlDiagnostic(LATERAL_REASON.DISPOSED, { tick, detail: 'controller disposed' });
      }
      const actor = readActor(input.actor);
      if (!actor) {
        return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, { tick, detail: 'actor identity invalid' });
      }
      const entry = actors.get(actor.id) || null;
      if (!entry || entry.actor.incarnation !== actor.incarnation) {
        counters.blocked++;
        return controlDiagnostic(LATERAL_REASON.MISSING_ROUTE, {
          tick,
          actor: { id: actor.id, incarnation: actor.incarnation },
          detail: 'no retained route for actor/incarnation',
        });
      }
      if (input.discontinuity !== undefined && typeof input.discontinuity !== 'boolean') {
        return controlDiagnostic(LATERAL_REASON.INVALID_INPUT, {
          tick,
          actor: { id: actor.id, incarnation: actor.incarnation },
          detail: 'discontinuity must be boolean',
        });
      }
      let discontinuity = input.discontinuity === true;
      if (entry.lastTick === null) {
        entry.lastTick = tick;
      } else if (tick <= entry.lastTick) {
        discontinuity = true;
      } else if (tick !== entry.lastTick + 1) {
        discontinuity = true;
        entry.lastTick = tick;
      } else {
        entry.lastTick = tick;
      }
      const result = evaluateLateralControl({
        tick,
        observation: input.observation,
        trajectory: entry.trajectory,
        requestedSpeedMps: input.requestedSpeedMps,
        vehicle: input.vehicle,
        discontinuity,
        corridorHalfWidthM,
        maxHeightDifferenceM,
        maxHeadingErrorRad,
        routeEndToleranceM,
      });
      counters.steps++;
      if (result.status === LATERAL_STATUS.INFEASIBLE) counters.infeasible++;
      else if (result.status === LATERAL_STATUS.UNKNOWN) counters.unknown++;
      return result;
    },
    release(actorId, incarnation) {
      if (disposed) return false;
      if (!isBoundedString(actorId) || !isInteger(incarnation)) return false;
      const entry = actors.get(actorId) || null;
      if (!entry || entry.actor.incarnation !== incarnation) return false;
      retainedVertices -= entry.trajectory.vertexCount;
      actors.delete(actorId);
      counters.released++;
      return true;
    },
    advanceWorldEpoch(next) {
      if (disposed) throw new Error('lateral controller has been disposed');
      if (!isInteger(next) || next <= worldEpoch) {
        throw new RangeError('advanceWorldEpoch: expected a strictly increasing integer epoch');
      }
      worldEpoch = next;
      actors.clear();
      identities.clear();
      retainedVertices = 0;
      return true;
    },
    stats() {
      return Object.freeze({
        sessionId,
        worldEpoch,
        disposed,
        actorCount: actors.size,
        identityCount: identities.size,
        retainedVertices,
        counters: Object.freeze({ ...counters }),
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      actors.clear();
      identities.clear();
      retainedVertices = 0;
    },
  };
  return Object.freeze(controller);
}
