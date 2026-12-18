/**
 * Deterministic ETA interval and forward-only certified route progress.
 *
 * Contract: `createEtaProgress({ lifecycle, graph, planner, serviceZones?,
 * tick?, serviceState?, reprojectionWindowLanes? })` is a pure `createX`
 * factory. `lifecycle` is the PBI 316 ride FSM port (`getRide(rideId)`, optional
 * `tick()`), `graph` is the PBI 300 lane graph (`lane()`, `locateLane()`,
 * `projectOnLane()`, `connection()`), `planner` is the PBI 300 route planner
 * (`findRoute()`, `signatures()` or version/signature getters) and optional
 * `serviceZones` is the PBI 313 port (`anchor(zoneId)`) used to re-plan the
 * trip stage from the real pickup zone anchor.
 *
 * `evaluate({ rideId, taxiId, tick, x, z, y?, heading?, headingRad?,
 * speedMps?, serviceState? })` turns the stored assignment stage route and
 * ride state into a frozen estimate snapshot. Route timing is derived from the
 * real planned lane path: `freeFlowTime = lengthM / max(speedLimitMps, 1)`,
 * `plannedLaneTime = freeFlowTime * (costSeconds / sumFreeFlowTime)`, junction
 * gaps add distance but no planned time. Remaining planned time is converted to
 * `etaSeconds` (nominal), `etaMin` and `etaMax` through the closed service-state
 * factors (`FREE_FLOW` 1 / 0.9 / 1.1, `CONGESTED` 0.5 / 0.35 / 0.65,
 * `BLOCKED` unavailable with reason `SERVICE_BLOCKED`). Instantaneous observed
 * speed is validated and reported but never replaces the planned basis.
 *
 * Progress projects the real position onto the stage route through the lane
 * graph. A real lane at the current route index or later projects directly
 * (`reprojected: false`); otherwise only forward route segments in
 * `[currentIndex, currentIndex + 8]` (configurable up to 64 lanes) within the
 * 4 m lateral tolerance and not oriented opposite to the real lane direction
 * are considered (`reprojected: true`, `offRouteDistanceM`). Certified progress
 * `traveledDistanceM` is monotonic (`max(previous, new)`); backward positions
 * are refused as `OFF_ROUTE` while keeping the last certified progress, and a
 * position with no real lane and no route candidate is `POSITION_INVALID`.
 *
 * Closed availability reasons: `ROUTE_MISSING`, `ROUTE_STALE`, `ROUTE_INVALID`,
 * `POSITION_INVALID`, `OFF_ROUTE`, `SERVICE_BLOCKED`, `STALE_TICK`,
 * `WRONG_RIDE`, `FOREIGN_VEHICLE`, `RIDE_TERMINAL`. A missing, stale or invalid
 * route reports null route fields including `remainingDistanceM` (never a
 * fabricated `0 s`); route timing is also 0 for a real valid single-lane
 * `costSeconds = 0` route. `PICKUP`/`DROPOFF` ride states report `ARRIVED` with
 * progress 1, remaining distance 0 and ETA 0 without inventing a route.
 * Freshness captures the planner input signatures (`graphVersion`,
 * `costVersion`, `blockedSignature`, `trafficSignature`) on stage load, queries
 * the planner again for the exact stage on load (not READY, different path or
 * different cost => `ROUTE_STALE`) and reports `ROUTE_STALE` after any later
 * signature change. Terminal rides release route/progress immediately while a
 * bounded last estimate remains available for panels.
 *
 * API: `evaluate()`, `getEstimate(rideId)`, `lastEstimate(rideId)`,
 * `lastEstimates()`, `referenceDuration(rideId)`, `setServiceState(state)`,
 * `serviceState()`, `signatures()`, `baselineSignatures()`, `tick()`, `stats()`,
 * `reset({ tick?, preserveStats? })`, `dispose()`.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers or unseeded randomness; all returned data is deeply frozen; identical
 * routes, ticks and facts produce identical results.
 *
 * Exports: `createEtaProgress()`, `ETA_PROGRESS_VERSION`,
 * `ETA_PROGRESS_SCHEMA_VERSION`, `ETA_PROGRESS_UNITS`, `ETA_PROGRESS_TICK_HZ`,
 * `ETA_PROGRESS_STATUSES`, `ETA_SERVICE_STATES`, `ETA_SERVICE_FACTORS`,
 * `ETA_PROGRESS_REASONS`, `ETA_PROGRESS_RULES`, `ETA_PROGRESS_LIMITS`,
 * `ETA_PROGRESS_ERROR_REASONS`, `EtaProgressError`.
 */
import { RIDE_STATES } from './ride-fsm.js';

export const ETA_PROGRESS_VERSION = '318-eta-progress-v1';
export const ETA_PROGRESS_SCHEMA_VERSION = 1;
export const ETA_PROGRESS_UNITS = 'SI';
export const ETA_PROGRESS_TICK_HZ = 120;

/** Closed estimate statuses. */
export const ETA_PROGRESS_STATUSES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  ARRIVED: 'ARRIVED',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Closed service states used by ETA factors. */
export const ETA_SERVICE_STATES = Object.freeze({
  FREE_FLOW: 'FREE_FLOW',
  CONGESTED: 'CONGESTED',
  BLOCKED: 'BLOCKED',
});

/** Declared service-state speed factors (TAXI.md section 8.1). */
export const ETA_SERVICE_FACTORS = Object.freeze({
  FREE_FLOW: Object.freeze({ nominalFactor: 1, minFactor: 0.9, maxFactor: 1.1 }),
  CONGESTED: Object.freeze({ nominalFactor: 0.5, minFactor: 0.35, maxFactor: 0.65 }),
});

/** Closed ETA/progress availability reasons. */
export const ETA_PROGRESS_REASONS = Object.freeze({
  ROUTE_MISSING: 'ROUTE_MISSING',
  ROUTE_STALE: 'ROUTE_STALE',
  ROUTE_INVALID: 'ROUTE_INVALID',
  POSITION_INVALID: 'POSITION_INVALID',
  OFF_ROUTE: 'OFF_ROUTE',
  SERVICE_BLOCKED: 'SERVICE_BLOCKED',
  STALE_TICK: 'STALE_TICK',
  WRONG_RIDE: 'WRONG_RIDE',
  FOREIGN_VEHICLE: 'FOREIGN_VEHICLE',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
});

/** Documented projection rules (120 Hz base). */
export const ETA_PROGRESS_RULES = Object.freeze({
  tickRateHz: ETA_PROGRESS_TICK_HZ,
  reprojectionWindowLanes: 8,
  lateralToleranceM: 4,
  progressEpsilonM: 1e-6,
});

/** Documented bounds and limits (TAXI.md section 8). */
export const ETA_PROGRESS_LIMITS = Object.freeze({
  tickRateHz: ETA_PROGRESS_TICK_HZ,
  maxActiveEstimates: 64,
  maxRetainedLastEstimates: 128,
  maxRouteLanes: 256,
  reprojectionWindowLanes: ETA_PROGRESS_RULES.reprojectionWindowLanes,
  maxReprojectionWindowLanes: 64,
  lateralToleranceM: ETA_PROGRESS_RULES.lateralToleranceM,
  maxIdentityCodeUnits: 512,
  maxRequestIdCodeUnits: 256,
  maxSignatureCodeUnits: 512,
  maxCoordinateM: 1_000_000,
});

/** Closed domain error reasons carried by `EtaProgressError`. */
export const ETA_PROGRESS_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_COORDINATE: 'INVALID_COORDINATE',
  INVALID_HEADING: 'INVALID_HEADING',
  INVALID_SPEED: 'INVALID_SPEED',
  INVALID_SERVICE_STATE: 'INVALID_SERVICE_STATE',
  PORT_INVALID: 'PORT_INVALID',
  ACTIVE_LIMIT: 'ACTIVE_LIMIT',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class EtaProgressError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'EtaProgressError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = ETA_PROGRESS_ERROR_REASONS;
const STATUS = ETA_PROGRESS_STATUSES;
const SERVICE_STATE = ETA_SERVICE_STATES;
const REASON = ETA_PROGRESS_REASONS;
const RULES = ETA_PROGRESS_RULES;
const LIMITS = ETA_PROGRESS_LIMITS;
const SERVICE_STATE_LIST = Object.freeze(Object.values(SERVICE_STATE));
const SERVICE_STATE_SET = new Set(SERVICE_STATE_LIST);
const REASON_SET = new Set(Object.values(REASON));
const STATUS_SET = new Set(Object.values(STATUS));
const RIDE_STATE_VALUES = new Set(Object.values(RIDE_STATES));
const TERMINAL_RIDE_STATES = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.FAILED,
  RIDE_STATES.CANCELLED,
]);
const EMPTY = Object.freeze([]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EPSILON = 1e-9;
const RESET_KEYS = Object.freeze(['tick', 'preserveStats']);
const OBSERVATION_REQUIRED_KEYS = Object.freeze(['rideId', 'taxiId', 'tick', 'x', 'z']);
const OBSERVATION_KEYS = Object.freeze([
  'rideId', 'taxiId', 'tick', 'x', 'z', 'y', 'heading', 'headingRad', 'speedMps', 'serviceState',
]);
const OPTION_KEYS = Object.freeze([
  'lifecycle', 'graph', 'planner', 'serviceZones', 'tick', 'serviceState', 'reprojectionWindowLanes',
]);
const STAGE_BY_RIDE_STATE = Object.freeze({
  TO_PICKUP: 'PICKUP',
  PICKUP: 'PICKUP',
  TO_DROPOFF: 'DROPOFF',
  DROPOFF: 'DROPOFF',
});
const ARRIVED_STATES = new Set([RIDE_STATES.PICKUP, RIDE_STATES.DROPOFF]);

function fail(reason, message, details) {
  throw new EtaProgressError(message, reason, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function inspectPlainRecord(value, path, shapeReason) {
  if (!isPlainObject(value)) {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length) {
    fail(shapeReason, `${path}: symbol keys are not allowed`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      fail(shapeReason, `${path}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(shapeReason, `${path}: non-enumerable properties are not allowed`);
    }
  }
  return value;
}

function checkKeys(object, allowed, path, {
  unknownReason = ERROR_REASON.UNKNOWN_FIELD,
  shapeReason = ERROR_REASON.INVALID_INPUT,
} = {}) {
  inspectPlainRecord(object, path, shapeReason);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail(unknownReason, `${path}: unknown field "${key}"`, { field: key });
    }
  }
  return object;
}

function requireId(value, path, max = LIMITS.maxIdentityCodeUnits) {
  if (typeof value !== 'string') {
    fail(ERROR_REASON.INVALID_ID, `${path}: expected a string`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    fail(ERROR_REASON.INVALID_ID, `${path}: must not be empty`);
  }
  if (value.length > max) {
    fail(ERROR_REASON.INVALID_ID, `${path}: exceeds ${max} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(ERROR_REASON.INVALID_ID, `${path}: control characters are not allowed`);
  }
  return value;
}

function isValidIdText(value, max = LIMITS.maxIdentityCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.trim().length > 0
    && value.length <= max
    && !CONTROL_CHARS.test(value);
}

function requireTick(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected an integer`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected a non-negative safe integer`);
  }
  return normalizeZero(value);
}

function requireCoordinate(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(ERROR_REASON.INVALID_COORDINATE, `${path}: expected a finite number`);
  }
  if (Math.abs(value) > LIMITS.maxCoordinateM) {
    fail(ERROR_REASON.INVALID_COORDINATE, `${path}: exceeds ${LIMITS.maxCoordinateM} m`);
  }
  return normalizeZero(value);
}

function requireFiniteNumber(value, path, reason) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(reason, `${path}: expected a finite number`);
  }
  return normalizeZero(value);
}

function requireServiceState(value, path) {
  if (typeof value !== 'string' || !SERVICE_STATE_SET.has(value)) {
    fail(ERROR_REASON.INVALID_SERVICE_STATE, `${path}: expected FREE_FLOW, CONGESTED or BLOCKED`);
  }
  return value;
}

function readLifecycleTickFactory(lifecycle, failReason) {
  if (typeof lifecycle.tick !== 'function') return null;
  const value = lifecycle.tick();
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(failReason, 'lifecycle.tick() must return a non-negative safe integer');
  }
  return value;
}

function readPlannerSignatures(planner) {
  let raw;
  try {
    if (typeof planner.signatures === 'function') {
      raw = planner.signatures();
    } else {
      raw = {
        graphVersion: planner.graphVersion,
        costVersion: planner.costVersion,
        blockedSignature: planner.blockedSignature,
        trafficSignature: planner.trafficSignature,
      };
    }
  } catch (error) {
    fail(ERROR_REASON.PORT_INVALID, `planner signatures failed: ${error && error.message ? error.message : error}`);
  }
  if (!isPlainObject(raw)) {
    fail(ERROR_REASON.PORT_INVALID, 'planner signatures must be a plain object');
  }
  const fields = ['graphVersion', 'costVersion', 'blockedSignature', 'trafficSignature'];
  const out = {};
  for (const field of fields) {
    const value = raw[field];
    if (typeof value !== 'string' || value.length === 0
      || value.length > LIMITS.maxSignatureCodeUnits) {
      fail(ERROR_REASON.PORT_INVALID, `planner signature ${field} must be a bounded non-empty string`);
    }
    out[field] = value;
  }
  return Object.freeze(out);
}

function signaturesEqual(left, right) {
  return left.graphVersion === right.graphVersion
    && left.costVersion === right.costVersion
    && left.blockedSignature === right.blockedSignature
    && left.trafficSignature === right.trafficSignature;
}

function routeSignaturesMatch(route, signatures) {
  if (typeof route.graphVersion === 'string' && route.graphVersion !== signatures.graphVersion) {
    return false;
  }
  if (typeof route.costVersion === 'string' && route.costVersion !== signatures.costVersion) {
    return false;
  }
  if (typeof route.blockedSignature === 'string'
    && route.blockedSignature !== signatures.blockedSignature) {
    return false;
  }
  if (typeof route.trafficSignature === 'string'
    && route.trafficSignature !== signatures.trafficSignature) {
    return false;
  }
  return true;
}

function angularDifference(a, b) {
  const tau = Math.PI * 2;
  let delta = Math.abs(a - b) % tau;
  if (delta > Math.PI) delta = tau - delta;
  return delta;
}

function isOppositeDirection(candidateHeadingRad, referenceHeadingRad) {
  if (candidateHeadingRad === null || referenceHeadingRad === null) return false;
  if (!Number.isFinite(candidateHeadingRad) || !Number.isFinite(referenceHeadingRad)) return false;
  return angularDifference(candidateHeadingRad, referenceHeadingRad) > (Math.PI / 2) + 1e-9;
}

function projectOnSegment3D(px, py, pz, start, end) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const dz = end[2] - start[2];
  const lengthSq = dx * dx + dy * dy + dz * dz;
  if (lengthSq <= 1e-18) {
    return {
      t: 0,
      distanceM: Math.hypot(px - start[0], py - start[1], pz - start[2]),
    };
  }
  let t = ((px - start[0]) * dx + (py - start[1]) * dy + (pz - start[2]) * dz) / lengthSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = start[0] + t * dx;
  const cy = start[1] + t * dy;
  const cz = start[2] + t * dz;
  return {
    t,
    distanceM: Math.hypot(px - cx, py - cy, pz - cz),
  };
}

/**
 * Exact closest point on a lane polyline using true 3D point-to-segment
 * distance (including longitudinal overshoot at lane endpoints).
 */
function projectOnLanePolyline(lane, position) {
  const points = lane.points;
  if (!Array.isArray(points) || points.length < 2) return null;
  let cumulative = 0;
  let best = null;
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const dz = end[2] - start[2];
    const lengthSq = dx * dx + dy * dy + dz * dz;
    const segmentLength = Math.sqrt(lengthSq);
    if (segmentLength <= 1e-18) continue;
    let t = ((position.x - start[0]) * dx
      + (position.y - start[1]) * dy
      + (position.z - start[2]) * dz) / lengthSq;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const cx = start[0] + t * dx;
    const cy = start[1] + t * dy;
    const cz = start[2] + t * dz;
    const distanceM = Math.hypot(position.x - cx, position.y - cy, position.z - cz);
    const xzLengthSq = dx * dx + dz * dz;
    const headingRad = xzLengthSq > 1e-18 ? Math.atan2(dz, dx) : null;
    const longitudeM = cumulative + t * segmentLength;
    const candidate = {
      distanceM,
      fraction: lane.lengthM > 0 ? longitudeM / lane.lengthM : 0,
      longitudeM,
      headingRad,
      segment: index,
    };
    if (best === null
      || candidate.distanceM < best.distanceM
      || (candidate.distanceM === best.distanceM && candidate.segment < best.segment)) {
      best = candidate;
    }
    cumulative += segmentLength;
  }
  if (best === null) return null;
  if (best.fraction < 0) best.fraction = 0;
  if (best.fraction > 1) best.fraction = 1;
  return best;
}

function locateRealLane(graph, position) {
  let best = null;
  const consider = (lane) => {
    if (!lane || !Array.isArray(lane.access) || !lane.access.includes('TAXI')) return;
    const projection = projectOnLanePolyline(lane, position);
    if (projection === null) return;
    if (projection.distanceM > RULES.lateralToleranceM + EPSILON) return;
    if (best === null
      || projection.distanceM < best.distanceM
      || (projection.distanceM === best.distanceM && compareIds(lane.id, best.laneId) < 0)) {
      best = {
        laneId: lane.id,
        fraction: projection.fraction,
        longitudeM: projection.longitudeM,
        headingRad: projection.headingRad,
        distanceM: projection.distanceM,
      };
    }
  };
  if (typeof graph.lanes === 'function') {
    const lanes = graph.lanes();
    if (Array.isArray(lanes)) {
      for (const lane of lanes) consider(lane);
      return best;
    }
  }
  let located = null;
  try {
    located = graph.locateLane(position, {
      access: 'TAXI',
      maxDistanceM: RULES.lateralToleranceM,
    });
  } catch {
    located = null;
  }
  if (located === null || typeof located.laneId !== 'string') return null;
  const lane = graph.lane(located.laneId);
  if (!lane) return null;
  const projection = projectOnLanePolyline(lane, position);
  if (projection === null || projection.distanceM > RULES.lateralToleranceM + EPSILON) {
    return null;
  }
  return {
    laneId: located.laneId,
    fraction: projection.fraction,
    longitudeM: projection.longitudeM,
    headingRad: projection.headingRad,
    distanceM: projection.distanceM,
  };
}

function lanePointsValid(lane) {
  if (!Array.isArray(lane.points) || lane.points.length < 2) return false;
  const first = lane.points[0];
  const last = lane.points[lane.points.length - 1];
  for (const point of [first, last]) {
    if (!Array.isArray(point) || point.length !== 3) return false;
    for (const value of point) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    }
  }
  return true;
}

/**
 * Validate a stored stage route against the lane graph and build its immutable
 * timing/geometry model. Returns `{ ok: false, reason, detail }` or
 * `{ ok: true, model }`.
 */
function resolveRouteModel(ride, stage, graph) {
  const zoneKey = stage === 'PICKUP' ? 'pickupZoneId' : 'dropoffZoneId';
  const routeKey = stage === 'PICKUP' ? 'pickupRoute' : 'tripRoute';
  const zoneId = ride[zoneKey];
  if (!isValidIdText(zoneId)) {
    return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'ZONE_MISSING' };
  }
  const route = ride[routeKey];
  if (!isPlainObject(route)) {
    return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'ROUTE_ABSENT' };
  }
  if (route.status !== 'READY') {
    return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'ROUTE_NOT_READY' };
  }
  const path = route.path;
  if (!Array.isArray(path) || path.length === 0) {
    return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'PATH_EMPTY' };
  }
  if (path.length > LIMITS.maxRouteLanes) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'PATH_TOO_LONG' };
  }
  const lanes = [];
  for (let index = 0; index < path.length; index += 1) {
    const laneId = path[index];
    if (!isValidIdText(laneId)) {
      return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'LANE_MISSING' };
    }
    const lane = graph.lane(laneId);
    if (!lane) {
      return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'LANE_UNKNOWN' };
    }
    if (!Array.isArray(lane.access) || !lane.access.includes('TAXI')) {
      return { ok: false, reason: REASON.ROUTE_MISSING, detail: 'LANE_NOT_TAXI' };
    }
    lanes.push(lane);
  }
  const costSeconds = route.costSeconds;
  if (typeof costSeconds !== 'number' || !Number.isFinite(costSeconds) || costSeconds < 0) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'COST_INVALID' };
  }
  if (costSeconds === 0 && path.length > 1) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'ZERO_COST_MULTI_LANE' };
  }
  let totalFreeFlow = 0;
  let laneDistanceM = 0;
  const laneInfos = [];
  for (let index = 0; index < lanes.length; index += 1) {
    const lane = lanes[index];
    const lengthM = lane.lengthM;
    const speedLimitMps = lane.speedLimitMps;
    if (typeof lengthM !== 'number' || !Number.isFinite(lengthM) || lengthM <= 0) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
    }
    if (typeof speedLimitMps !== 'number' || !Number.isFinite(speedLimitMps)) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
    }
    if (!lanePointsValid(lane)) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
    }
    const freeFlowTime = lengthM / Math.max(speedLimitMps, 1);
    if (!Number.isFinite(freeFlowTime) || freeFlowTime <= 0) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
    }
    totalFreeFlow += freeFlowTime;
    laneDistanceM += lengthM;
    laneInfos.push({
      laneId: lane.id,
      lane,
      lengthM,
      freeFlowTime,
      startPoint: lane.points[0],
      endPoint: lane.points[lane.points.length - 1],
    });
  }
  if (!Number.isFinite(totalFreeFlow) || totalFreeFlow <= 0) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
  }
  for (let index = 0; index < path.length - 1; index += 1) {
    const connection = graph.connection(path[index], path[index + 1]);
    if (!connection) {
      return { ok: false, reason: REASON.ROUTE_STALE, detail: 'LANE_SEQUENCE_DISCONNECTED' };
    }
  }
  const scale = costSeconds === 0 ? 0 : costSeconds / totalFreeFlow;
  let cursor = 0;
  let junctionDistanceM = 0;
  const connections = [];
  for (let index = 0; index < laneInfos.length; index += 1) {
    const info = laneInfos[index];
    info.plannedLaneTime = info.freeFlowTime * scale;
    info.startDistanceM = cursor;
    info.endDistanceM = cursor + info.lengthM;
    cursor = info.endDistanceM;
    if (index < laneInfos.length - 1) {
      const next = laneInfos[index + 1];
      const start = info.endPoint;
      const end = next.startPoint;
      const dx = end[0] - start[0];
      const dy = end[1] - start[1];
      const dz = end[2] - start[2];
      const gapLengthM = Math.hypot(dx, dy, dz);
      const gapHeadingRad = Math.abs(dx) > EPSILON || Math.abs(dz) > EPSILON
        ? Math.atan2(dz, dx)
        : null;
      const connection = {
        laneIndex: index,
        lengthM: gapLengthM,
        startPoint: start,
        endPoint: end,
        startDistanceM: cursor,
        endDistanceM: cursor + gapLengthM,
        headingRad: gapHeadingRad,
      };
      connections.push(connection);
      junctionDistanceM += gapLengthM;
      cursor = connection.endDistanceM;
    }
  }
  const afterPlanned = new Array(laneInfos.length);
  let plannedAccumulator = 0;
  for (let index = laneInfos.length - 1; index >= 0; index -= 1) {
    afterPlanned[index] = plannedAccumulator;
    plannedAccumulator += laneInfos[index].plannedLaneTime;
  }
  const totalDistanceM = cursor;
  if (!Number.isFinite(totalDistanceM) || totalDistanceM <= 0) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_GEOMETRY' };
  }
  return {
    ok: true,
    model: {
      stage,
      routeKey,
      path: Object.freeze([...path]),
      routeCostSeconds: costSeconds,
      laneDistanceM,
      junctionDistanceM,
      totalDistanceM,
      laneInfos,
      connections,
      afterPlanned,
    },
  };
}

function remainingForLane(model, laneIndex, fraction) {
  const value = (1 - fraction) * model.laneInfos[laneIndex].plannedLaneTime
    + model.afterPlanned[laneIndex];
  return value > 0 ? normalizeZero(value) : 0;
}

function remainingForConnection(model, laneIndex) {
  const value = model.afterPlanned[laneIndex];
  return value > 0 ? normalizeZero(value) : 0;
}

function createEstimateState(model, tick, capturedSignatures, reprojectionWindowLanes) {
  const firstLane = model.laneInfos[0];
  return {
    rideId: null,
    stage: model.stage,
    model,
    capturedSignatures,
    reprojectionWindowLanes,
    traveledDistanceM: 0,
    currentLaneIndex: 0,
    segmentIndex: 0,
    laneId: firstLane.laneId,
    segmentKind: 'LANE',
    segmentProgress: 0,
    lastTick: tick,
    totalDistanceM: model.totalDistanceM,
    laneDistanceM: model.laneDistanceM,
    junctionDistanceM: model.junctionDistanceM,
    routeCostSeconds: model.routeCostSeconds,
  };
}

function findDirectLaneIndex(path, currentLaneIndex, laneId) {
  if (currentLaneIndex < path.length && path[currentLaneIndex] === laneId) {
    return { index: currentLaneIndex, ambiguous: false };
  }
  let laterIndex = -1;
  let laterCount = 0;
  let hasEarlier = false;
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] !== laneId) continue;
    if (index < currentLaneIndex) {
      hasEarlier = true;
    } else if (index > currentLaneIndex) {
      if (laterIndex < 0) laterIndex = index;
      laterCount += 1;
    }
  }
  if (laterIndex < 0) return { index: -1, ambiguous: false };
  if (hasEarlier || laterCount > 1) return { index: -1, ambiguous: true };
  return { index: laterIndex, ambiguous: false };
}

function compareReprojectionCandidates(left, right) {
  if (left.offRouteDistanceM !== right.offRouteDistanceM) {
    return left.offRouteDistanceM - right.offRouteDistanceM;
  }
  if (left.segmentIndex !== right.segmentIndex) {
    return left.segmentIndex - right.segmentIndex;
  }
  return left.segmentProgress - right.segmentProgress;
}

function positionNearEarlierRouteSegment(model, graph, position, currentLaneIndex) {
  for (let laneIndex = 0; laneIndex < currentLaneIndex; laneIndex += 1) {
    const laneInfo = model.laneInfos[laneIndex];
    const projection = projectOnLanePolyline(laneInfo.lane, position);
    if (projection !== null && projection.distanceM <= RULES.lateralToleranceM + EPSILON) {
      return true;
    }
    if (laneIndex < model.connections.length) {
      const connection = model.connections[laneIndex];
      if (connection.lengthM > 1e-9) {
        const projected = projectOnSegment3D(
          position.x, position.y, position.z,
          connection.startPoint, connection.endPoint,
        );
        if (projected.distanceM <= RULES.lateralToleranceM + EPSILON) return true;
      }
    }
  }
  return false;
}

function projectRoutePosition(estimate, graph, position, referenceHeadingRad) {
  const model = estimate.model;
  const previousTraveled = estimate.traveledDistanceM;
  const located = locateRealLane(graph, position);
  if (located !== null) {
    const direct = findDirectLaneIndex(model.path, estimate.currentLaneIndex, located.laneId);
    if (direct.ambiguous) {
      return { ok: false, reason: REASON.OFF_ROUTE, detail: 'AMBIGUOUS_ROUTE_LANE' };
    }
    if (direct.index >= 0) {
      const directIndex = direct.index;
      const laneInfo = model.laneInfos[directIndex];
      const traveled = laneInfo.startDistanceM + located.longitudeM;
      if (traveled + RULES.progressEpsilonM < previousTraveled) {
        return { ok: false, reason: REASON.OFF_ROUTE, detail: 'BEHIND_CERTIFIED_PROGRESS' };
      }
      return {
        ok: true,
        direct: true,
        candidate: {
          laneIndex: directIndex,
          segmentIndex: 2 * directIndex,
          laneId: located.laneId,
          segmentKind: 'LANE',
          segmentProgress: located.fraction,
          traveledDistanceM: traveled,
          plannedRemainingSeconds: remainingForLane(model, directIndex, located.fraction),
          reprojected: false,
          offRouteDistanceM: 0,
        },
      };
    }
  }

  const locatedHeadingRad = located !== null
    && typeof located.headingRad === 'number'
    && Number.isFinite(located.headingRad)
    ? located.headingRad
    : referenceHeadingRad;
  const windowEnd = Math.min(
    model.path.length - 1,
    estimate.currentLaneIndex + estimate.reprojectionWindowLanes,
  );
  const rawCandidates = [];
  for (let laneIndex = estimate.currentLaneIndex; laneIndex <= windowEnd; laneIndex += 1) {
    const laneInfo = model.laneInfos[laneIndex];
    const projection = projectOnLanePolyline(laneInfo.lane, position);
    if (projection !== null && projection.distanceM <= RULES.lateralToleranceM + EPSILON) {
      if (!isOppositeDirection(projection.headingRad, locatedHeadingRad)) {
        rawCandidates.push({
          laneIndex,
          segmentIndex: 2 * laneIndex,
          laneId: laneInfo.laneId,
          segmentKind: 'LANE',
          segmentProgress: projection.fraction,
          traveledDistanceM: laneInfo.startDistanceM + projection.longitudeM,
          plannedRemainingSeconds: remainingForLane(model, laneIndex, projection.fraction),
          reprojected: true,
          offRouteDistanceM: projection.distanceM,
        });
      }
    }
    if (laneIndex < windowEnd && laneIndex < model.connections.length) {
      const connection = model.connections[laneIndex];
      if (connection.lengthM > 1e-9) {
        const projected = projectOnSegment3D(
          position.x, position.y, position.z,
          connection.startPoint, connection.endPoint,
        );
        if (projected.distanceM <= RULES.lateralToleranceM + EPSILON
          && !isOppositeDirection(connection.headingRad, locatedHeadingRad)) {
          rawCandidates.push({
            laneIndex,
            segmentIndex: 2 * laneIndex + 1,
            laneId: null,
            segmentKind: 'CONNECTION',
            segmentProgress: projected.t,
            traveledDistanceM: connection.startDistanceM + projected.t * connection.lengthM,
            plannedRemainingSeconds: remainingForConnection(model, laneIndex),
            reprojected: true,
            offRouteDistanceM: projected.distanceM,
          });
        }
      }
    }
  }
  const forwardCandidates = rawCandidates.filter(
    (candidate) => candidate.traveledDistanceM + RULES.progressEpsilonM >= previousTraveled,
  );
  if (forwardCandidates.length === 0) {
    if (rawCandidates.length > 0) {
      return { ok: false, reason: REASON.OFF_ROUTE, detail: 'BEHIND_CERTIFIED_PROGRESS' };
    }
    if (located !== null) {
      return { ok: false, reason: REASON.OFF_ROUTE, detail: 'NO_FORWARD_ROUTE_CANDIDATE' };
    }
    if (positionNearEarlierRouteSegment(model, graph, position, estimate.currentLaneIndex)) {
      return { ok: false, reason: REASON.OFF_ROUTE, detail: 'BEHIND_CERTIFIED_PROGRESS' };
    }
    return { ok: false, reason: REASON.POSITION_INVALID, detail: 'NO_LANE_OR_ROUTE_CANDIDATE' };
  }
  forwardCandidates.sort(compareReprojectionCandidates);
  return { ok: true, direct: false, candidate: forwardCandidates[0] };
}

function stageQueryRequest(ride, stage, path, route, serviceZones) {
  if (stage === 'PICKUP') {
    return { origin: path[0], destination: { zoneId: ride.pickupZoneId } };
  }
  let origin;
  if (serviceZones !== null) {
    let anchor;
    try {
      anchor = serviceZones.anchor(ride.pickupZoneId);
    } catch {
      anchor = null;
    }
    if (anchor === null || anchor === undefined || typeof anchor !== 'object'
      || !isValidIdText(anchor.laneId)) {
      return null;
    }
    origin = anchor.laneId;
  } else {
    origin = isValidIdText(route.originLaneId) ? route.originLaneId : path[0];
  }
  return { origin, destination: { zoneId: ride.dropoffZoneId } };
}

/**
 * Create the deterministic ETA/certified-progress domain over a ride lifecycle,
 * lane graph and route planner.
 */
export function createEtaProgress(options) {
  if (!isPlainObject(options)) {
    fail(ERROR_REASON.INVALID_INPUT, 'createEtaProgress: options must be a plain object');
  }
  checkKeys(options, OPTION_KEYS, 'options', { unknownReason: ERROR_REASON.UNKNOWN_OPTION });
  const lifecycle = options.lifecycle;
  if (!lifecycle || typeof lifecycle !== 'object' || typeof lifecycle.getRide !== 'function') {
    fail(ERROR_REASON.PORT_INVALID, 'ETA lifecycle port must expose getRide()');
  }
  const graph = options.graph;
  if (!graph || typeof graph !== 'object'
    || typeof graph.lane !== 'function'
    || typeof graph.locateLane !== 'function'
    || typeof graph.projectOnLane !== 'function'
    || typeof graph.connection !== 'function') {
    fail(
      ERROR_REASON.PORT_INVALID,
      'ETA graph port must expose lane(), locateLane(), projectOnLane() and connection()',
    );
  }
  const planner = options.planner;
  if (!planner || typeof planner !== 'object' || typeof planner.findRoute !== 'function') {
    fail(ERROR_REASON.PORT_INVALID, 'ETA planner port must expose findRoute() and signatures()/getters');
  }
  let serviceZones = null;
  if (options.serviceZones !== undefined) {
    if (!options.serviceZones || typeof options.serviceZones !== 'object'
      || typeof options.serviceZones.anchor !== 'function') {
      fail(ERROR_REASON.PORT_INVALID, 'ETA serviceZones port must expose anchor()');
    }
    serviceZones = options.serviceZones;
  }
  readPlannerSignatures(planner);

  let initialTick = 0;
  if (options.tick !== undefined) initialTick = requireTick(options.tick, 'options.tick');
  const lifecycleTick = readLifecycleTickFactory(lifecycle, ERROR_REASON.PORT_INVALID);
  let lastTick = Math.max(initialTick, lifecycleTick ?? 0);
  const initialServiceState = options.serviceState === undefined
    ? SERVICE_STATE.FREE_FLOW
    : requireServiceState(options.serviceState, 'options.serviceState');
  let currentServiceState = initialServiceState;
  let reprojectionWindowLanes = RULES.reprojectionWindowLanes;
  if (options.reprojectionWindowLanes !== undefined) {
    const value = options.reprojectionWindowLanes;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      fail(ERROR_REASON.INVALID_INPUT, 'options.reprojectionWindowLanes: expected an integer');
    }
    if (value < 1 || value > LIMITS.maxReprojectionWindowLanes) {
      fail(
        ERROR_REASON.INVALID_INPUT,
        `options.reprojectionWindowLanes: must be within 1..${LIMITS.maxReprojectionWindowLanes}`,
      );
    }
    reprojectionWindowLanes = value;
  }
  let baselineSignatureSnapshot = readPlannerSignatures(planner);

  let disposed = false;
  let counters = zeroCounters();
  /** Active stage estimates keyed by rideId. */
  const estimates = new Map();
  /** Bounded last estimate snapshots keyed by rideId for HUD/panels. */
  const lastEstimateByRide = new Map();

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'ETA/progress disposed');
  }

  function zeroCounters() {
    return {
      evaluations: 0,
      available: 0,
      arrived: 0,
      unavailable: 0,
      staleTicks: 0,
      wrongRides: 0,
      foreignVehicles: 0,
      terminalRides: 0,
      routeMissing: 0,
      routeStale: 0,
      routeInvalid: 0,
      positionInvalid: 0,
      offRoute: 0,
      serviceBlocked: 0,
      routeLoads: 0,
      stageChanges: 0,
      replansDetected: 0,
      clearedEstimates: 0,
      droppedLastEstimates: 0,
      resets: 0,
    };
  }

  function readLifecycleTick() {
    if (typeof lifecycle.tick !== 'function') return null;
    const value = lifecycle.tick();
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      fail(ERROR_REASON.PORT_INVALID, 'lifecycle.tick() must return a non-negative safe integer');
    }
    return value;
  }

  function readRide(rideId) {
    const rawRide = lifecycle.getRide(rideId);
    if (rawRide === null || rawRide === undefined) return null;
    if (!isPlainObject(rawRide)) return null;
    if (rawRide.rideId !== rideId) return null;
    if (!isValidIdText(rawRide.requestId, LIMITS.maxRequestIdCodeUnits)) return null;
    if (!isValidIdText(rawRide.taxiId)) return null;
    if (typeof rawRide.state !== 'string' || !RIDE_STATE_VALUES.has(rawRide.state)) return null;
    return rawRide;
  }

  function validateObservation(rawObservation) {
    checkKeys(rawObservation, OBSERVATION_KEYS, 'observation');
    for (const field of OBSERVATION_REQUIRED_KEYS) {
      if (!hasOwn(rawObservation, field)) {
        fail(ERROR_REASON.MISSING_FIELD, `observation.${field}: is required`, { field });
      }
    }
    const rideId = requireId(rawObservation.rideId, 'observation.rideId');
    const taxiId = requireId(rawObservation.taxiId, 'observation.taxiId');
    const tick = requireTick(rawObservation.tick, 'observation.tick');
    const x = requireCoordinate(rawObservation.x, 'observation.x');
    const z = requireCoordinate(rawObservation.z, 'observation.z');
    const y = rawObservation.y === undefined ? 0 : requireCoordinate(rawObservation.y, 'observation.y');
    const hasHeading = rawObservation.heading !== undefined;
    const hasHeadingRad = rawObservation.headingRad !== undefined;
    if (hasHeading && hasHeadingRad) {
      fail(ERROR_REASON.INVALID_HEADING, 'observation: supply only one of heading or headingRad');
    }
    let heading = null;
    let headingRad = null;
    let referenceHeadingRad = null;
    if (hasHeading) {
      heading = requireFiniteNumber(rawObservation.heading, 'observation.heading', ERROR_REASON.INVALID_HEADING);
      referenceHeadingRad = heading;
    } else if (hasHeadingRad) {
      headingRad = requireFiniteNumber(
        rawObservation.headingRad,
        'observation.headingRad',
        ERROR_REASON.INVALID_HEADING,
      );
      referenceHeadingRad = headingRad;
    }
    let observedSpeedMps = null;
    if (rawObservation.speedMps !== undefined) {
      observedSpeedMps = requireFiniteNumber(
        rawObservation.speedMps,
        'observation.speedMps',
        ERROR_REASON.INVALID_SPEED,
      );
    }
    let serviceStateOverride = null;
    if (rawObservation.serviceState !== undefined) {
      serviceStateOverride = requireServiceState(rawObservation.serviceState, 'observation.serviceState');
    }
    const lanePosition = { x, y, z };
    if (heading !== null) lanePosition.heading = heading;
    else if (headingRad !== null) lanePosition.headingRad = headingRad;
    return {
      rideId,
      taxiId,
      tick,
      lanePosition,
      referenceHeadingRad,
      observedSpeedMps,
      serviceState: serviceStateOverride ?? currentServiceState,
    };
  }

  function makeResult(fields) {
    const status = fields.status;
    if (!STATUS_SET.has(status)) {
      fail(ERROR_REASON.INVALID_INPUT, `ETA invariant: unknown status ${status}`);
    }
    const reason = fields.reason ?? null;
    if (reason !== null && !REASON_SET.has(reason)) {
      fail(ERROR_REASON.INVALID_INPUT, `ETA invariant: unknown reason ${reason}`);
    }
    const normalizeNumber = (value) => (
      typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null
    );
    return Object.freeze({
      version: ETA_PROGRESS_VERSION,
      schemaVersion: ETA_PROGRESS_SCHEMA_VERSION,
      status,
      reason,
      rideId: fields.rideId,
      requestId: fields.requestId ?? null,
      taxiId: fields.taxiId,
      state: fields.state ?? null,
      stage: fields.stage ?? null,
      tick: fields.tick,
      serviceState: fields.serviceState,
      etaSeconds: normalizeNumber(fields.etaSeconds),
      etaMin: normalizeNumber(fields.etaMin),
      etaMax: normalizeNumber(fields.etaMax),
      plannedRemainingSeconds: normalizeNumber(fields.plannedRemainingSeconds),
      plannedSpeedMps: normalizeNumber(fields.plannedSpeedMps),
      speedBasisMps: normalizeNumber(fields.speedBasisMps),
      observedSpeedMps: normalizeNumber(fields.observedSpeedMps),
      routeCostSeconds: normalizeNumber(fields.routeCostSeconds),
      laneDistanceM: normalizeNumber(fields.laneDistanceM),
      junctionDistanceM: normalizeNumber(fields.junctionDistanceM),
      totalDistanceM: normalizeNumber(fields.totalDistanceM),
      traveledDistanceM: normalizeNumber(fields.traveledDistanceM),
      remainingDistanceM: normalizeNumber(fields.remainingDistanceM),
      progressFraction: normalizeNumber(fields.progressFraction),
      segmentIndex: Number.isInteger(fields.segmentIndex) ? fields.segmentIndex : null,
      laneId: typeof fields.laneId === 'string' ? fields.laneId : null,
      segmentKind: typeof fields.segmentKind === 'string' ? fields.segmentKind : null,
      segmentProgress: normalizeNumber(fields.segmentProgress),
      reprojected: fields.reprojected === true,
      offRouteDistanceM: normalizeNumber(fields.offRouteDistanceM),
      detail: typeof fields.detail === 'string' ? fields.detail : null,
    });
  }

  function certifiedFields(estimate) {
    const totalDistanceM = estimate.model.totalDistanceM;
    const traveledDistanceM = estimate.traveledDistanceM;
    const remainingDistanceM = Math.max(0, totalDistanceM - traveledDistanceM);
    return {
      routeCostSeconds: estimate.model.routeCostSeconds,
      laneDistanceM: estimate.model.laneDistanceM,
      junctionDistanceM: estimate.model.junctionDistanceM,
      totalDistanceM,
      traveledDistanceM,
      remainingDistanceM,
      progressFraction: totalDistanceM > 0 ? traveledDistanceM / totalDistanceM : 0,
      segmentIndex: estimate.segmentIndex,
      laneId: estimate.laneId,
      segmentKind: estimate.segmentKind,
      segmentProgress: estimate.segmentProgress,
    };
  }

  function storeLastEstimate(result) {
    if (lastEstimateByRide.has(result.rideId)) lastEstimateByRide.delete(result.rideId);
    while (lastEstimateByRide.size >= LIMITS.maxRetainedLastEstimates) {
      const oldestKey = lastEstimateByRide.keys().next().value;
      lastEstimateByRide.delete(oldestKey);
      counters.droppedLastEstimates += 1;
    }
    lastEstimateByRide.set(result.rideId, result);
  }

  function advanceTick(tick) {
    if (tick > lastTick) lastTick = tick;
  }

  function storeEstimateLast(result) {
    storeLastEstimate(result);
    return result;
  }

  function unavailableResult({
    ride = null,
    rideId,
    requestId = null,
    taxiId,
    stage = null,
    tick,
    serviceState,
    observedSpeedMps = null,
    reason,
    detail = null,
    fields = null,
  }) {
    return makeResult({
      status: STATUS.UNAVAILABLE,
      reason,
      rideId,
      requestId,
      taxiId,
      state: ride !== null ? ride.state : null,
      stage,
      tick,
      serviceState,
      observedSpeedMps,
      detail,
      ...(fields ?? {}),
    });
  }

  function handleStaleTick(observation, detail, requestId = null, ride = null, stage = null) {
    counters.evaluations += 1;
    counters.staleTicks += 1;
    return unavailableResult({
      ride,
      rideId: observation.rideId,
      requestId,
      taxiId: observation.taxiId,
      stage,
      tick: observation.tick,
      serviceState: observation.serviceState,
      observedSpeedMps: observation.observedSpeedMps,
      reason: REASON.STALE_TICK,
      detail,
    });
  }

  function handleRouteFailure({
    ride,
    observation,
    stage,
    reason,
    detail,
  }) {
    counters.evaluations += 1;
    if (reason === REASON.ROUTE_MISSING) counters.routeMissing += 1;
    else if (reason === REASON.ROUTE_STALE) counters.routeStale += 1;
    else if (reason === REASON.ROUTE_INVALID) counters.routeInvalid += 1;
    counters.unavailable += 1;
    advanceTick(observation.tick);
    const result = unavailableResult({
      ride,
      rideId: observation.rideId,
      requestId: ride.requestId,
      taxiId: observation.taxiId,
      stage,
      tick: observation.tick,
      serviceState: observation.serviceState,
      observedSpeedMps: observation.observedSpeedMps,
      reason,
      detail,
    });
    return storeEstimateLast(result);
  }

  function queryStageRoute(ride, stage, path, route) {
    const request = stageQueryRequest(ride, stage, path, route, serviceZones);
    if (request === null) return { ok: false, detail: 'ANCHOR_MISSING' };
    const result = planner.findRoute({
      origin: request.origin,
      destination: request.destination,
      access: 'TAXI',
    });
    if (!result || typeof result !== 'object') {
      return { ok: false, detail: 'PLAN_INVALID_RESULT' };
    }
    if (result.status !== 'READY') {
      return { ok: false, detail: `PLAN_${typeof result.status === 'string' ? result.status : 'UNKNOWN'}` };
    }
    if (!Array.isArray(result.path) || result.path.length !== path.length) {
      return { ok: false, detail: 'PLAN_PATH_CHANGED' };
    }
    for (let index = 0; index < path.length; index += 1) {
      if (result.path[index] !== path[index]) {
        return { ok: false, detail: 'PLAN_PATH_CHANGED' };
      }
    }
    if (typeof result.costSeconds !== 'number' || !Number.isFinite(result.costSeconds)) {
      return { ok: false, detail: 'PLAN_COST_INVALID' };
    }
    if (result.costSeconds !== route.costSeconds) {
      return { ok: false, detail: 'PLAN_COST_CHANGED' };
    }
    return { ok: true };
  }

  function evaluate(rawObservation) {
    assertLive();
    const observation = validateObservation(rawObservation);
    const {
      rideId, taxiId, tick, lanePosition, referenceHeadingRad, observedSpeedMps, serviceState,
    } = observation;

    // 1. Tick freshness against module, lifecycle and later the ride record.
    if (tick < lastTick) {
      return handleStaleTick(observation, 'MODULE_TICK');
    }
    const authoritativeLifecycleTick = readLifecycleTick();
    if (authoritativeLifecycleTick !== null && tick < authoritativeLifecycleTick) {
      return handleStaleTick(observation, 'LIFECYCLE_TICK');
    }

    // 2. Ride existence.
    const ride = readRide(rideId);
    if (ride === null) {
      counters.evaluations += 1;
      counters.wrongRides += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      return unavailableResult({
        rideId,
        taxiId,
        tick,
        serviceState,
        observedSpeedMps,
        reason: REASON.WRONG_RIDE,
        detail: 'RIDE_UNKNOWN',
      });
    }
    if (typeof ride.updatedTick === 'number' && Number.isInteger(ride.updatedTick)
      && ride.updatedTick >= 0 && tick < ride.updatedTick) {
      return handleStaleTick(
        observation,
        'RIDE_TICK',
        ride.requestId,
        ride,
        STAGE_BY_RIDE_STATE[ride.state] ?? null,
      );
    }

    // 3. Claimed taxi ownership.
    if (taxiId !== ride.taxiId) {
      counters.evaluations += 1;
      counters.foreignVehicles += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      return unavailableResult({
        ride,
        rideId,
        requestId: ride.requestId,
        taxiId,
        tick,
        serviceState,
        observedSpeedMps,
        reason: REASON.FOREIGN_VEHICLE,
        detail: 'TAXI_MISMATCH',
      });
    }

    // 4. Terminal rides release route/progress immediately.
    if (ride.terminal === true || TERMINAL_RIDE_STATES.has(ride.state)) {
      if (estimates.delete(rideId)) counters.clearedEstimates += 1;
      counters.evaluations += 1;
      counters.terminalRides += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      const result = unavailableResult({
        ride,
        rideId,
        requestId: ride.requestId,
        taxiId,
        tick,
        serviceState,
        observedSpeedMps,
        reason: REASON.RIDE_TERMINAL,
        detail: 'RIDE_TERMINAL',
      });
      return storeEstimateLast(result);
    }

    const stage = STAGE_BY_RIDE_STATE[ride.state] ?? null;
    if (stage === null) {
      counters.evaluations += 1;
      counters.wrongRides += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      return unavailableResult({
        ride,
        rideId,
        requestId: ride.requestId,
        taxiId,
        tick,
        serviceState,
        observedSpeedMps,
        reason: REASON.WRONG_RIDE,
        detail: 'UNKNOWN_STATE',
      });
    }

    // 5. Arrival states report ARRIVED without inventing a route.
    if (ARRIVED_STATES.has(ride.state)) {
      if (estimates.delete(rideId)) counters.clearedEstimates += 1;
      counters.evaluations += 1;
      counters.arrived += 1;
      advanceTick(tick);
      const result = makeResult({
        status: STATUS.ARRIVED,
        reason: null,
        rideId,
        requestId: ride.requestId,
        taxiId,
        state: ride.state,
        stage,
        tick,
        serviceState,
        observedSpeedMps,
        etaSeconds: 0,
        etaMin: 0,
        etaMax: 0,
        plannedRemainingSeconds: 0,
        plannedSpeedMps: null,
        speedBasisMps: null,
        routeCostSeconds: null,
        laneDistanceM: null,
        junctionDistanceM: null,
        totalDistanceM: null,
        traveledDistanceM: null,
        remainingDistanceM: 0,
        progressFraction: 1,
        segmentIndex: null,
        laneId: null,
        segmentKind: null,
        segmentProgress: null,
        reprojected: false,
        offRouteDistanceM: null,
        detail: ride.state === RIDE_STATES.PICKUP ? 'AT_PICKUP' : 'AT_DROPOFF',
      });
      return storeEstimateLast(result);
    }

    // 6. Stage route validation/load or existing active estimate.
    let estimate = estimates.get(rideId) ?? null;
    if (estimate !== null && estimate.stage !== stage) {
      estimates.delete(rideId);
      counters.clearedEstimates += 1;
      counters.stageChanges += 1;
      estimate = null;
    }
    if (estimate !== null) {
      const currentSignatures = readPlannerSignatures(planner);
      if (!signaturesEqual(currentSignatures, estimate.capturedSignatures)) {
        counters.replansDetected += 1;
        return handleRouteFailure({
          ride,
          observation,
          stage,
          reason: REASON.ROUTE_STALE,
          detail: 'PLANNER_SIGNATURE_CHANGED',
        });
      }
    } else {
      const routeKey = stage === 'PICKUP' ? 'pickupRoute' : 'tripRoute';
      const resolved = resolveRouteModel(ride, stage, graph);
      if (!resolved.ok) {
        return handleRouteFailure({
          ride,
          observation,
          stage,
          reason: resolved.reason,
          detail: resolved.detail,
        });
      }
      if (estimates.size >= LIMITS.maxActiveEstimates) {
        fail(
          ERROR_REASON.ACTIVE_LIMIT,
          `ETA active estimate limit ${LIMITS.maxActiveEstimates} reached`,
        );
      }
      const route = ride[routeKey];
      const currentSignatures = readPlannerSignatures(planner);
      const freshness = queryStageRoute(ride, stage, resolved.model.path, route);
      if (!freshness.ok) {
        return handleRouteFailure({
          ride,
          observation,
          stage,
          reason: REASON.ROUTE_STALE,
          detail: freshness.detail,
        });
      }
      if (!routeSignaturesMatch(route, currentSignatures)) {
        return handleRouteFailure({
          ride,
          observation,
          stage,
          reason: REASON.ROUTE_STALE,
          detail: 'ROUTE_SIGNATURE_CHANGED',
        });
      }
      estimate = createEstimateState(
        resolved.model,
        tick,
        currentSignatures,
        reprojectionWindowLanes,
      );
      estimate.rideId = rideId;
      estimates.set(rideId, estimate);
      counters.routeLoads += 1;
    }

    // 7. Explicit blocked service keeps total/last certified progress readable.
    if (serviceState === SERVICE_STATE.BLOCKED) {
      estimate.lastTick = tick;
      counters.evaluations += 1;
      counters.serviceBlocked += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      const certified = certifiedFields(estimate);
      const result = unavailableResult({
        ride,
        rideId,
        requestId: ride.requestId,
        taxiId,
        stage,
        tick,
        serviceState,
        observedSpeedMps,
        reason: REASON.SERVICE_BLOCKED,
        detail: 'SERVICE_BLOCKED',
        fields: certified,
      });
      return storeEstimateLast(result);
    }

    // 8. Project position on the real stage route.
    const projected = projectRoutePosition(estimate, graph, lanePosition, referenceHeadingRad);
    if (!projected.ok) {
      estimate.lastTick = tick;
      counters.evaluations += 1;
      if (projected.reason === REASON.POSITION_INVALID) counters.positionInvalid += 1;
      else counters.offRoute += 1;
      counters.unavailable += 1;
      advanceTick(tick);
      const certified = certifiedFields(estimate);
      const result = unavailableResult({
        ride,
        rideId,
        requestId: ride.requestId,
        taxiId,
        stage,
        tick,
        serviceState,
        observedSpeedMps,
        reason: projected.reason,
        detail: projected.detail,
        fields: certified,
      });
      return storeEstimateLast(result);
    }

    const candidate = projected.candidate;
    const model = estimate.model;
    const totalDistanceM = model.totalDistanceM;
    const previousTraveled = estimate.traveledDistanceM;
    let traveledDistanceM = candidate.traveledDistanceM;
    if (traveledDistanceM < previousTraveled) traveledDistanceM = previousTraveled;
    if (traveledDistanceM < 0) traveledDistanceM = 0;
    if (traveledDistanceM > totalDistanceM) traveledDistanceM = totalDistanceM;
    const remainingDistanceM = Math.max(0, totalDistanceM - traveledDistanceM);
    const progressFraction = totalDistanceM > 0 ? traveledDistanceM / totalDistanceM : 0;

    estimate.traveledDistanceM = traveledDistanceM;
    estimate.currentLaneIndex = candidate.laneIndex;
    estimate.segmentIndex = candidate.segmentIndex;
    estimate.laneId = candidate.laneId;
    estimate.segmentKind = candidate.segmentKind;
    estimate.segmentProgress = candidate.segmentProgress;
    estimate.lastTick = tick;

    const factors = ETA_SERVICE_FACTORS[serviceState];
    const plannedRemainingSeconds = candidate.plannedRemainingSeconds;
    const etaSeconds = plannedRemainingSeconds / factors.nominalFactor;
    const etaMin = plannedRemainingSeconds / factors.maxFactor;
    const etaMax = plannedRemainingSeconds / factors.minFactor;
    const plannedSpeedMps = model.routeCostSeconds > 0
      ? model.laneDistanceM / model.routeCostSeconds
      : null;
    const speedBasisMps = plannedSpeedMps === null ? null : plannedSpeedMps * factors.nominalFactor;

    counters.evaluations += 1;
    counters.available += 1;
    advanceTick(tick);
    const result = makeResult({
      status: STATUS.AVAILABLE,
      reason: null,
      rideId,
      requestId: ride.requestId,
      taxiId,
      state: ride.state,
      stage,
      tick,
      serviceState,
      observedSpeedMps,
      etaSeconds,
      etaMin,
      etaMax,
      plannedRemainingSeconds,
      plannedSpeedMps,
      speedBasisMps,
      routeCostSeconds: model.routeCostSeconds,
      laneDistanceM: model.laneDistanceM,
      junctionDistanceM: model.junctionDistanceM,
      totalDistanceM,
      traveledDistanceM,
      remainingDistanceM,
      progressFraction,
      segmentIndex: candidate.segmentIndex,
      laneId: candidate.laneId,
      segmentKind: candidate.segmentKind,
      segmentProgress: candidate.segmentProgress,
      reprojected: candidate.reprojected,
      offRouteDistanceM: candidate.offRouteDistanceM,
      detail: candidate.laneId === null ? 'JUNCTION_GAP' : null,
    });
    return storeEstimateLast(result);
  }

  function getEstimate(rideIdInput) {
    const rideId = requireId(rideIdInput, 'rideId');
    if (disposed) return null;
    const estimate = estimates.get(rideId);
    if (estimate === undefined) return null;
    const certified = certifiedFields(estimate);
    return Object.freeze({
      rideId,
      stage: estimate.stage,
      tick: estimate.lastTick,
      routeLaneCount: estimate.model.path.length,
      routeCostSeconds: certified.routeCostSeconds,
      laneDistanceM: certified.laneDistanceM,
      junctionDistanceM: certified.junctionDistanceM,
      totalDistanceM: certified.totalDistanceM,
      traveledDistanceM: certified.traveledDistanceM,
      remainingDistanceM: certified.remainingDistanceM,
      progressFraction: certified.progressFraction,
      segmentIndex: certified.segmentIndex,
      laneId: certified.laneId,
      segmentKind: certified.segmentKind,
      segmentProgress: certified.segmentProgress,
      currentLaneIndex: estimate.currentLaneIndex,
      capturedSignatures: estimate.capturedSignatures,
    });
  }

  function lastEstimate(rideIdInput) {
    const rideId = requireId(rideIdInput, 'rideId');
    if (disposed) return null;
    return lastEstimateByRide.get(rideId) ?? null;
  }

  function lastEstimates() {
    if (disposed) return EMPTY;
    const list = [...lastEstimateByRide.values()]
      .sort((left, right) => compareIds(left.rideId, right.rideId));
    return Object.freeze(list);
  }

  function referenceDuration(rideIdInput) {
    const rideId = requireId(rideIdInput, 'rideId');
    if (disposed) return null;
    const ride = readRide(rideId);
    if (ride === null) return null;
    const pickup = ride.pickupCostSeconds;
    const trip = ride.tripCostSeconds;
    const total = ride.totalCostSeconds;
    if (typeof pickup !== 'number' || !Number.isFinite(pickup) || pickup < 0) return null;
    if (typeof trip !== 'number' || !Number.isFinite(trip) || trip < 0) return null;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null;
    const stage = STAGE_BY_RIDE_STATE[ride.state] ?? null;
    const stageCostSeconds = stage === 'PICKUP' ? pickup : stage === 'DROPOFF' ? trip : null;
    return Object.freeze({
      rideId,
      requestId: ride.requestId,
      taxiId: ride.taxiId,
      state: ride.state,
      stage,
      pickupCostSeconds: normalizeZero(pickup),
      tripCostSeconds: normalizeZero(trip),
      totalCostSeconds: normalizeZero(total),
      stageCostSeconds: stageCostSeconds === null ? null : normalizeZero(stageCostSeconds),
    });
  }

  function setServiceState(state) {
    assertLive();
    currentServiceState = requireServiceState(state, 'serviceState');
    return currentServiceState;
  }

  function serviceState() {
    return disposed ? null : currentServiceState;
  }

  function signatures() {
    return readPlannerSignatures(planner);
  }

  function baselineSignatures() {
    return baselineSignatureSnapshot;
  }

  function stats() {
    if (disposed) {
      return Object.freeze({
        version: ETA_PROGRESS_VERSION,
        schemaVersion: ETA_PROGRESS_SCHEMA_VERSION,
        units: ETA_PROGRESS_UNITS,
        tickHz: ETA_PROGRESS_TICK_HZ,
        tick: 0,
        disposed: true,
        serviceState: null,
        activeEstimates: 0,
        lastEstimates: 0,
        maxActiveEstimates: LIMITS.maxActiveEstimates,
        maxRetainedLastEstimates: LIMITS.maxRetainedLastEstimates,
        reprojectionWindowLanes: reprojectionWindowLanes,
        counters: Object.freeze(zeroCounters()),
      });
    }
    return Object.freeze({
      version: ETA_PROGRESS_VERSION,
      schemaVersion: ETA_PROGRESS_SCHEMA_VERSION,
      units: ETA_PROGRESS_UNITS,
      tickHz: ETA_PROGRESS_TICK_HZ,
      tick: lastTick,
      disposed: false,
      serviceState: currentServiceState,
      activeEstimates: estimates.size,
      lastEstimates: lastEstimateByRide.size,
      maxActiveEstimates: LIMITS.maxActiveEstimates,
      maxRetainedLastEstimates: LIMITS.maxRetainedLastEstimates,
      reprojectionWindowLanes: reprojectionWindowLanes,
      counters: Object.freeze({ ...counters }),
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    if (resetInput === undefined) resetInput = {};
    checkKeys(resetInput, RESET_KEYS, 'reset options');
    let tick = 0;
    if (hasOwn(resetInput, 'tick') && resetInput.tick !== undefined) {
      tick = requireTick(resetInput.tick, 'reset.tick');
    }
    let preserveStats = false;
    if (hasOwn(resetInput, 'preserveStats')) {
      if (typeof resetInput.preserveStats !== 'boolean') {
        fail(ERROR_REASON.INVALID_INPUT, 'reset options.preserveStats: expected a boolean');
      }
      preserveStats = resetInput.preserveStats;
    }
    const clearedEstimates = estimates.size;
    const clearedLastEstimates = lastEstimateByRide.size;
    estimates.clear();
    lastEstimateByRide.clear();
    lastTick = tick;
    currentServiceState = initialServiceState;
    baselineSignatureSnapshot = readPlannerSignatures(planner);
    if (!preserveStats) counters = zeroCounters();
    counters.resets += 1;
    counters.clearedEstimates += clearedEstimates;
    return Object.freeze({
      tick,
      clearedEstimates,
      clearedLastEstimates,
      preserveStats,
      serviceState: currentServiceState,
      signatures: baselineSignatureSnapshot,
    });
  }

  function tick() {
    return disposed ? 0 : lastTick;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    estimates.clear();
    lastEstimateByRide.clear();
    lastTick = 0;
    currentServiceState = initialServiceState;
    counters = zeroCounters();
  }

  const api = {
    version: ETA_PROGRESS_VERSION,
    schemaVersion: ETA_PROGRESS_SCHEMA_VERSION,
    units: ETA_PROGRESS_UNITS,
    tickHz: ETA_PROGRESS_TICK_HZ,
    rules: RULES,
    serviceFactors: ETA_SERVICE_FACTORS,
    tick,
    evaluate,
    getEstimate,
    lastEstimate,
    lastEstimates,
    referenceDuration,
    setServiceState,
    serviceState,
    signatures,
    baselineSignatures,
    stats,
    reset,
    dispose,
  };
  return Object.freeze(api);
}
