/**
 * Authoritative tick-tagged road context built from validated snapshots.
 *
 * Contract: `createRoadContext(map, { priorityPolicy, decisionPeriodTicks,
 * queryRadiusM })` validates a semantic map (or reuses a lane graph), builds a
 * pure CPU road context and returns a frozen API. `publish(input)` (aliases
 * `buildFrame`, `update`) validates and canonicalizes a complete or partial
 * authoritative tick snapshot (`sessionId`, `worldEpoch`, `tick`, `vehicles`,
 * `intent`, `distances`, `obstacles`, `zones`, `signals`, `completeness`),
 * then returns a frozen canonical frame. The same input at the same tick is
 * idempotent; a differing frame for a built tick or any older tick is rejected
 * before mutation. `getFrame()`, `fingerprint()` and
 * `getContext(actorId, { force, tick })` expose the canonical snapshot and a
 * cached per-actor context (lane projection, left/right neighbors, semantic
 * leader, movement signal, priority conflicts, local obstacle/vehicle/zone
 * neighborhood, intent/distances and closed missing-data reasons). Context
 * age is at most 6 fixed ticks inclusive (lowered by `decisionPeriodTicks`);
 * future frame ticks and stale frames are rejected with closed reasons.
 * `invalidate(vehicleId, incarnation)` removes/forbids only the exact live
 * identity; `setMap`, `advanceWorldEpoch`/`setWorldEpoch`, `setBlockedLanes`
 * and `setTick` immediately clear cached contexts. `getSignal`,
 * `getMovementSignal`, `getPriorityRelation`, `queryEntities` and
 * `queryObstacles` expose closed signal/priority/obstacle queries; a local
 * query radius is never proof of globally free space.
 *
 * Limits: 110 vehicles, 96 obstacles, 512 zones, 128 vertices per zone, 128
 * datums per vehicle and 4096 per frame, 4096 signal snapshots, 110 cached
 * contexts, 1024 identities per epoch across all kinds, fingerprint at most
 * 16*1024*1024 code units and at most 110 lane projections per frame.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock or
 * unseeded randomness; map/frame/context/query results are immutable; map
 * heading zero is +X with positive heading toward +Z (base yaw converts via
 * `baseYawToMapHeading` / `mapHeadingToBaseYaw`).
 * Exports: `createRoadContext()`, `ROAD_CONTEXT_LIMITS`,
 * `ROAD_CONTEXT_DEFAULTS`, `CONTEXT_REASON`, `CONTEXT_LANE_STATUS`,
 * `CONTEXT_NEIGHBOR_STATUS`, `CONTEXT_LEADER_STATUS`, `CONTEXT_SIGNAL_STATE`,
 * `CONTEXT_PRIORITY_RELATION`, `CONTEXT_COVERAGE`, `baseYawToMapHeading()`,
 * `mapHeadingToBaseYaw()`, `normalizeHeading()`.
 */
import {
  ACCESS_CLASSES,
  deterministicHash,
  validateMapData,
} from './semantic-map.js';
import { createLaneGraph } from './lane-graph.js';
import { createSpatialIndex } from './spatial-index.js';
import { CONTEXT_CACHE_TICKS, DECISION_CADENCE_TICKS } from '../events.js';

export const ROAD_CONTEXT_DEFAULTS = Object.freeze({
  decisionPeriodTicks: DECISION_CADENCE_TICKS,
  queryRadiusM: 60,
  contextCacheMaxAgeTicks: CONTEXT_CACHE_TICKS,
});

export const ROAD_CONTEXT_LIMITS = Object.freeze({
  maxVehicles: 110,
  maxObstacles: 96,
  maxZones: 512,
  maxZoneVertices: 128,
  maxTotalZoneVertices: 65536,
  maxDatumsPerVehicle: 128,
  maxDatumsPerFrame: 4096,
  maxSignalSnapshots: 4096,
  maxCachedContexts: 110,
  maxLaneProjectionCacheEntries: 110,
  maxIdentitiesPerEpoch: 1024,
  maxFingerprintCodeUnits: 16 * 1024 * 1024,
  maxIdLength: 256,
  maxDatumKeyLength: 128,
  maxDatumStringLength: 1024,
  maxDecisionPeriodTicks: 240,
  maxCoordinateM: 1_000_000,
  maxRadiusM: 1_000_000,
  maxSpeedAbsMps: 1_000_000,
  maxPriorityRules: 65536,
  contextCacheMaxAgeTicks: CONTEXT_CACHE_TICKS,
  defaultQueryRadiusM: 60,
  maxLaneOffsetM: 4,
  laneHeightToleranceM: 1.5,
  laneHeadingToleranceRad: Math.PI / 3,
  signalVerticalEnvelopeM: 1.5,
});

export const CONTEXT_REASON = Object.freeze({
  OK: 'OK',
  NO_LEADER: 'NO_LEADER',
  NO_CONFLICTS: 'NO_CONFLICTS',
  MISSING_LANE: 'MISSING_LANE',
  MISSING_NEIGHBOR: 'MISSING_NEIGHBOR',
  NO_ADJACENT_LANE: 'NO_ADJACENT_LANE',
  INCOMPLETE_LANE_COVERAGE: 'INCOMPLETE_LANE_COVERAGE',
  MISSING_OBSERVATION: 'MISSING_OBSERVATION',
  MISSING_ROUTE: 'MISSING_ROUTE',
  UNKNOWN_ROUTE: 'UNKNOWN_ROUTE',
  UNSIGNALIZED: 'UNSIGNALIZED',
  MISSING_PRIORITY_POLICY: 'MISSING_PRIORITY_POLICY',
  MISSING_PRIORITY_RULE: 'MISSING_PRIORITY_RULE',
  MISSING_DATUM: 'MISSING_DATUM',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FUTURE_TICK: 'FUTURE_TICK',
  MISSING_IDENTITY: 'MISSING_IDENTITY',
  INVALIDATED: 'INVALIDATED',
  LANE_BLOCKED: 'LANE_BLOCKED',
  LOCAL_ONLY: 'LOCAL_ONLY',
  ACCESS_MISMATCH: 'ACCESS_MISMATCH',
  DISPOSED: 'DISPOSED',
});

export const CONTEXT_LANE_STATUS = Object.freeze({
  ON_LANE: 'ON_LANE',
  UNKNOWN: 'UNKNOWN',
});

export const CONTEXT_NEIGHBOR_STATUS = Object.freeze({
  PRESENT: 'PRESENT',
  MISSING: 'MISSING',
  UNKNOWN: 'UNKNOWN',
});

export const CONTEXT_LEADER_STATUS = Object.freeze({
  FOUND: 'FOUND',
  NONE: 'NONE',
  UNKNOWN: 'UNKNOWN',
});

export const CONTEXT_SIGNAL_STATE = Object.freeze({
  RED: 'RED',
  YELLOW: 'YELLOW',
  GREEN: 'GREEN',
  UNKNOWN: 'UNKNOWN',
});

export const CONTEXT_PRIORITY_RELATION = Object.freeze({
  PRIORITY: 'PRIORITY',
  EQUAL: 'EQUAL',
  UNKNOWN: 'UNKNOWN',
});

export const CONTEXT_COVERAGE = Object.freeze({
  COMPLETE: 'COMPLETE',
  LOCAL_ONLY: 'LOCAL_ONLY',
  UNKNOWN: 'UNKNOWN',
});

const SIGNAL_STATES = new Set(['RED', 'YELLOW', 'GREEN']);
const ACCESS_SET = new Set(ACCESS_CLASSES);
const EMPTY = Object.freeze([]);
const EPSILON = 1e-9;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const COMPLETENESS_DOMAINS = Object.freeze([
  'vehicles', 'intent', 'distances', 'obstacles', 'zones', 'signals', 'priority',
]);
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const TWO_PI = Math.PI * 2;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function checkKeys(object, allowed, path) {
  if (!isPlainObject(object)) throw new TypeError(`${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    throw new TypeError(`${path}: symbol keys are not allowed`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function requireId(value, path, max = ROAD_CONTEXT_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

function requireKey(value, path) {
  const key = requireId(value, path, ROAD_CONTEXT_LIMITS.maxDatumKeyLength);
  if (RESERVED_KEYS.has(key)) throw new RangeError(`${path}: reserved key "${key}"`);
  return key;
}

function requireFinite(value, path, { min = -Infinity, max = Infinity, exclusiveMin = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (exclusiveMin ? value <= min : value < min) {
    throw new RangeError(`${path}: must be ${exclusiveMin ? '>' : '>='} ${min}`);
  }
  if (value > max) throw new RangeError(`${path}: must be <= ${max}`);
  return cleanZero(value);
}

function requireInteger(value, path, { min = 0, max = MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return cleanZero(value);
}

function requireVector3(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${path}: expected [x, y, z]`);
  }
  const limit = ROAD_CONTEXT_LIMITS.maxCoordinateM;
  return [
    requireFinite(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFinite(value[1], `${path}[1]`, { min: -limit, max: limit }),
    requireFinite(value[2], `${path}[2]`, { min: -limit, max: limit }),
  ];
}

function requirePoint2(value, path) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${path}: expected [x, z]`);
  }
  const limit = ROAD_CONTEXT_LIMITS.maxCoordinateM;
  return [
    requireFinite(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFinite(value[1], `${path}[1]`, { min: -limit, max: limit }),
  ];
}

function requireAccess(value, path = 'access') {
  if (typeof value !== 'string' || !ACCESS_SET.has(value)) {
    throw new RangeError(`${path}: expected TAXI or CIVIL`);
  }
  return value;
}

function normalizeAngleRaw(value, path = 'heading') {
  const radians = requireFinite(value, path);
  let angle = radians % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return cleanZero(angle);
}

/** Normalize an angle in radians into (-PI, PI]. */
export function normalizeHeading(value) {
  return normalizeAngleRaw(value, 'heading');
}

/** Convert a base vehicle yaw (0 faces -Z, positive right) to map heading (+X zero, positive toward +Z). */
export function baseYawToMapHeading(yaw) {
  const normalized = normalizeAngleRaw(yaw, 'yaw');
  let angle = normalized - Math.PI / 2;
  angle = angle % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return cleanZero(angle);
}

/** Convert a map heading (+X zero, positive toward +Z) to base vehicle yaw (0 faces -Z, positive right). */
export function mapHeadingToBaseYaw(heading) {
  const normalized = normalizeAngleRaw(heading, 'heading');
  let angle = normalized + Math.PI / 2;
  angle = angle % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return cleanZero(angle);
}

function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('stableStringify: non-finite number');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareIds);
    const parts = [];
    for (const key of keys) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('stableStringify: unsupported value');
}

function makeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointOnSegment2D(px, pz, a, b, tolerance = EPSILON) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  if (lengthSq === 0) return Math.hypot(px - a[0], pz - a[1]) <= tolerance;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lengthSq));
  const cx = a[0] + t * dx;
  const cz = a[1] + t * dz;
  return Math.hypot(px - cx, pz - cz) <= tolerance;
}

function segmentsIntersect2D(a, b, c, d) {
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  if (((o1 > EPSILON && o2 < -EPSILON) || (o1 < -EPSILON && o2 > EPSILON))
    && ((o3 > EPSILON && o4 < -EPSILON) || (o3 < -EPSILON && o4 > EPSILON))) {
    return true;
  }
  if (Math.abs(o1) <= EPSILON && pointOnSegment2D(c[0], c[1], a, b)) return true;
  if (Math.abs(o2) <= EPSILON && pointOnSegment2D(d[0], d[1], a, b)) return true;
  if (Math.abs(o3) <= EPSILON && pointOnSegment2D(a[0], a[1], c, d)) return true;
  if (Math.abs(o4) <= EPSILON && pointOnSegment2D(b[0], b[1], c, d)) return true;
  return false;
}

function normalizePolygon(value, path) {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected an array of [x, z] vertices`);
  if (value.length > ROAD_CONTEXT_LIMITS.maxZoneVertices + 1) {
    throw new RangeError(`${path}: exceeds ${ROAD_CONTEXT_LIMITS.maxZoneVertices} vertices`);
  }
  let polygon = value.map((entry, index) => requirePoint2(entry, `${path}[${index}]`));
  if (polygon.length >= 2) {
    const first = polygon[0];
    const last = polygon[polygon.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) polygon = polygon.slice(0, -1);
  }
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 vertices`);
  if (polygon.length > ROAD_CONTEXT_LIMITS.maxZoneVertices) {
    throw new RangeError(`${path}: exceeds ${ROAD_CONTEXT_LIMITS.maxZoneVertices} vertices`);
  }
  for (let i = 0; i < polygon.length; i++) {
    const current = polygon[i];
    const next = polygon[(i + 1) % polygon.length];
    if (current[0] === next[0] && current[1] === next[1]) {
      throw new RangeError(`${path}[${i}]: duplicate consecutive vertex`);
    }
  }
  const n = polygon.length;
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = polygon[j];
      const d = polygon[(j + 1) % n];
      if (segmentsIntersect2D(a, b, c, d)) {
        throw new RangeError(`${path}: polygon self-intersects`);
      }
    }
  }
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(area2) * 0.5 <= EPSILON) {
    throw new RangeError(`${path}: polygon must have non-zero area`);
  }
  return polygon;
}

function pointInPolygonInclusive(px, pz, polygon) {
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    if (pointOnSegment2D(px, pz, polygon[j], polygon[i], EPSILON)) return true;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const zi = polygon[i][1];
    const xj = polygon[j][0];
    const zj = polygon[j][1];
    if (((zi > pz) !== (zj > pz))
      && (px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function convexHullXZ(points) {
  const unique = new Map();
  for (const point of points) {
    unique.set(`${point[0]},${point[1]}`, [point[0], point[1]]);
  }
  const sorted = [...unique.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return null;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= EPSILON) {
      lower.pop();
    }
    lower.push(point);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const point = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= EPSILON) {
      upper.pop();
    }
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  if (hull.length < 3) return null;
  let area2 = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(area2) * 0.5 <= EPSILON) return null;
  return hull;
}

function isLaneGraphLike(input) {
  return Boolean(input && typeof input === 'object'
    && typeof input.lane === 'function'
    && typeof input.laneIds === 'function'
    && typeof input.locateLane === 'function'
    && typeof input.neighbors === 'function'
    && typeof input.connection === 'function'
    && typeof input.graphVersion === 'string'
    && input.map && typeof input.map === 'object'
    && Array.isArray(input.map.lanes));
}

function compileMapInternals(input) {
  let graph;
  if (isLaneGraphLike(input)) {
    const map = validateMapData(input.map);
    graph = input;
    if (graph.mapId !== map.mapId) {
      graph = createLaneGraph(map);
    }
  } else {
    graph = createLaneGraph(input);
  }
  const map = graph.map;
  const mapFingerprint = stableStringify(map);
  const movementByIntersection = new Map();
  const connectionByMovement = new Map();
  for (const intersection of map.intersections) {
    movementByIntersection.set(intersection.id, new Map());
  }
  for (const connection of map.connections) {
    if (connection.kind !== 'TURN' || !connection.intersectionId || !connection.movement) continue;
    const record = Object.freeze({
      intersectionId: connection.intersectionId,
      movementId: connection.movement.id,
      fromLaneId: connection.from,
      toLaneId: connection.to,
      points: connection.movement.points,
    });
    const bucket = movementByIntersection.get(connection.intersectionId);
    if (!bucket) continue;
    bucket.set(connection.movement.id, record);
    connectionByMovement.set(`${connection.intersectionId}\u0000${connection.movement.id}`, record);
  }
  const intersectionRegions = new Map();
  for (const intersection of map.intersections) {
    const points = [[intersection.center[0], intersection.center[2]]];
    const bucket = movementByIntersection.get(intersection.id);
    if (bucket) {
      for (const movement of bucket.values()) {
        for (const point of movement.points) points.push([point[0], point[2]]);
      }
    }
    const hull = convexHullXZ(points);
    intersectionRegions.set(intersection.id, Object.freeze({
      intersectionId: intersection.id,
      centerY: intersection.center[1],
      polygon: hull ? Object.freeze(hull.map((point) => Object.freeze([point[0], point[1]]))) : null,
    }));
  }
  return {
    graph,
    map,
    mapFingerprint,
    movementByIntersection,
    connectionByMovement,
    intersectionRegions,
  };
}

function compilePriorityPolicy(input, mapInternals) {
  if (input === undefined || input === null) {
    return Object.freeze({
      kind: 'none', versionId: null, mapId: null, rules: null, resolve: null,
    });
  }
  if (typeof input === 'function') {
    return Object.freeze({
      kind: 'resolver', versionId: null, mapId: mapInternals.map.mapId, rules: null, resolve: input,
    });
  }
  if (!isPlainObject(input)) {
    throw new TypeError('options.priorityPolicy: expected an explicit sidecar object or resolver function');
  }
  if (typeof input.resolve === 'function' || typeof input.resolvePriority === 'function') {
    checkKeys(input, ['resolve', 'resolvePriority', 'versionId', 'mapId'], 'options.priorityPolicy');
    const resolveFn = typeof input.resolve === 'function' ? input.resolve : input.resolvePriority;
    let versionId = null;
    if (input.versionId !== undefined) versionId = requireId(input.versionId, 'priorityPolicy.versionId', 128);
    if (input.mapId !== undefined && input.mapId !== mapInternals.map.mapId) {
      throw new RangeError('options.priorityPolicy.mapId: foreign map');
    }
    return Object.freeze({
      kind: 'resolver', versionId, mapId: mapInternals.map.mapId, rules: null, resolve: resolveFn,
    });
  }
  checkKeys(input, [
    'schemaVersion', 'version', 'units', 'mapId', 'versionId', 'rules',
  ], 'options.priorityPolicy');
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1) {
    throw new RangeError('options.priorityPolicy.schemaVersion: expected 1');
  }
  if (input.version !== undefined && input.version !== 1) {
    throw new RangeError('options.priorityPolicy.version: expected 1');
  }
  if (input.units !== undefined && input.units !== 'SI') {
    throw new RangeError('options.priorityPolicy.units: expected "SI"');
  }
  if (input.mapId !== mapInternals.map.mapId) {
    throw new RangeError('options.priorityPolicy.mapId: must match the road context map');
  }
  const versionId = requireId(input.versionId, 'options.priorityPolicy.versionId', 128);
  if (!Array.isArray(input.rules)) {
    throw new TypeError('options.priorityPolicy.rules: expected an array');
  }
  if (input.rules.length > ROAD_CONTEXT_LIMITS.maxPriorityRules) {
    throw new RangeError('options.priorityPolicy.rules: too many rules');
  }
  const rules = new Map();
  for (let i = 0; i < input.rules.length; i++) {
    const raw = input.rules[i];
    const path = `options.priorityPolicy.rules[${i}]`;
    checkKeys(raw, ['intersectionId', 'movementIds', 'priorityMovementId'], path);
    const intersectionId = requireId(raw.intersectionId, `${path}.intersectionId`);
    if (!mapInternals.movementByIntersection.has(intersectionId)) {
      throw new RangeError(`${path}.intersectionId: unknown intersection "${intersectionId}"`);
    }
    if (!Array.isArray(raw.movementIds) || raw.movementIds.length !== 2) {
      throw new TypeError(`${path}.movementIds: expected exactly two movement IDs`);
    }
    const movementA = requireId(raw.movementIds[0], `${path}.movementIds[0]`);
    const movementB = requireId(raw.movementIds[1], `${path}.movementIds[1]`);
    if (movementA === movementB) throw new RangeError(`${path}.movementIds: must differ`);
    const bucket = mapInternals.movementByIntersection.get(intersectionId);
    if (!bucket.has(movementA) || !bucket.has(movementB)) {
      throw new RangeError(`${path}.movementIds: movement does not belong to intersection "${intersectionId}"`);
    }
    let priorityMovementId = null;
    if (raw.priorityMovementId !== null && raw.priorityMovementId !== undefined) {
      priorityMovementId = requireId(raw.priorityMovementId, `${path}.priorityMovementId`);
      if (priorityMovementId !== movementA && priorityMovementId !== movementB) {
        throw new RangeError(`${path}.priorityMovementId: must be one of movementIds or null`);
      }
    }
    const sortedPair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    const key = `${intersectionId}\u0000${sortedPair[0]}\u0000${sortedPair[1]}`;
    if (rules.has(key)) throw new RangeError(`${path}: duplicate or contradictory priority rule`);
    rules.set(key, Object.freeze({
      intersectionId,
      movementIdA: sortedPair[0],
      movementIdB: sortedPair[1],
      priorityMovementId,
    }));
  }
  return Object.freeze({
    kind: 'sidecar', versionId, mapId: input.mapId, rules, resolve: null,
  });
}

function normalizeVehicles(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new TypeError('facts.vehicles: expected an array');
  if (raw.length > ROAD_CONTEXT_LIMITS.maxVehicles) {
    throw new RangeError(`facts.vehicles: exceeds ${ROAD_CONTEXT_LIMITS.maxVehicles} vehicles`);
  }
  const seen = new Set();
  const list = [];
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    const path = `facts.vehicles[${i}]`;
    checkKeys(value, ['id', 'incarnation', 'pos', 'heading', 'access', 'speed', 'radius'], path);
    const id = requireId(value.id, `${path}.id`);
    if (seen.has(id)) throw new RangeError(`${path}.id: duplicate ID "${id}"`);
    seen.add(id);
    const incarnation = value.incarnation === undefined
      ? 0
      : requireInteger(value.incarnation, `${path}.incarnation`);
    const pos = requireVector3(value.pos, `${path}.pos`);
    const heading = normalizeHeading(value.heading);
    const access = requireAccess(value.access, `${path}.access`);
    const speed = requireFinite(value.speed, `${path}.speed`, {
      min: -ROAD_CONTEXT_LIMITS.maxSpeedAbsMps,
      max: ROAD_CONTEXT_LIMITS.maxSpeedAbsMps,
    });
    const radius = requireFinite(value.radius, `${path}.radius`, {
      min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
    });
    list.push({ id, incarnation, pos, heading, access, speed, radius });
  }
  list.sort((a, b) => compareIds(a.id, b.id));
  return list;
}

function normalizeObstacles(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new TypeError('facts.obstacles: expected an array');
  if (raw.length > ROAD_CONTEXT_LIMITS.maxObstacles) {
    throw new RangeError(`facts.obstacles: exceeds ${ROAD_CONTEXT_LIMITS.maxObstacles} obstacles`);
  }
  const seen = new Set();
  const list = [];
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    const path = `facts.obstacles[${i}]`;
    checkKeys(value, ['id', 'incarnation', 'pos', 'radius'], path);
    const id = requireId(value.id, `${path}.id`);
    if (seen.has(id)) throw new RangeError(`${path}.id: duplicate ID "${id}"`);
    seen.add(id);
    const incarnation = value.incarnation === undefined
      ? 0
      : requireInteger(value.incarnation, `${path}.incarnation`);
    const pos = requireVector3(value.pos, `${path}.pos`);
    const radius = requireFinite(value.radius, `${path}.radius`, {
      min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
    });
    list.push({ id, incarnation, pos, radius });
  }
  list.sort((a, b) => compareIds(a.id, b.id));
  return list;
}

function normalizeZones(raw) {
  if (raw === undefined) return { zones: [], totalVertices: 0 };
  if (!Array.isArray(raw)) throw new TypeError('facts.zones: expected an array');
  if (raw.length > ROAD_CONTEXT_LIMITS.maxZones) {
    throw new RangeError(`facts.zones: exceeds ${ROAD_CONTEXT_LIMITS.maxZones} zones`);
  }
  const seen = new Set();
  const list = [];
  let totalVertices = 0;
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    const path = `facts.zones[${i}]`;
    checkKeys(value, ['id', 'incarnation', 'polygon', 'minHeightM', 'maxHeightM'], path);
    const id = requireId(value.id, `${path}.id`);
    if (seen.has(id)) throw new RangeError(`${path}.id: duplicate ID "${id}"`);
    seen.add(id);
    const incarnation = value.incarnation === undefined
      ? 0
      : requireInteger(value.incarnation, `${path}.incarnation`);
    const polygon = normalizePolygon(value.polygon, `${path}.polygon`);
    const limit = ROAD_CONTEXT_LIMITS.maxCoordinateM;
    const minHeightM = requireFinite(value.minHeightM, `${path}.minHeightM`, { min: -limit, max: limit });
    const maxHeightM = requireFinite(value.maxHeightM, `${path}.maxHeightM`, { min: -limit, max: limit });
    if (maxHeightM < minHeightM) throw new RangeError(`${path}.maxHeightM: must be >= minHeightM`);
    totalVertices += polygon.length;
    if (totalVertices > ROAD_CONTEXT_LIMITS.maxTotalZoneVertices) {
      throw new RangeError(`facts.zones: total vertex limit (${ROAD_CONTEXT_LIMITS.maxTotalZoneVertices}) exceeded`);
    }
    list.push({ id, incarnation, polygon, minHeightM, maxHeightM });
  }
  list.sort((a, b) => compareIds(a.id, b.id));
  return { zones: list, totalVertices };
}

function normalizeCompleteness(raw) {
  const out = {};
  for (const domain of COMPLETENESS_DOMAINS) out[domain] = false;
  if (raw === undefined) return out;
  checkKeys(raw, COMPLETENESS_DOMAINS, 'facts.completeness');
  for (const domain of COMPLETENESS_DOMAINS) {
    if (raw[domain] === undefined) continue;
    if (typeof raw[domain] !== 'boolean') {
      throw new TypeError(`facts.completeness.${domain}: expected a boolean`);
    }
    out[domain] = raw[domain];
  }
  return out;
}

function normalizeDatums(intentRaw, distancesRaw, vehicleById) {
  const perVehicle = new Map();
  let total = 0;
  const countDatum = (vehicleId, path) => {
    const current = perVehicle.get(vehicleId) || 0;
    if (current + 1 > ROAD_CONTEXT_LIMITS.maxDatumsPerVehicle) {
      throw new RangeError(`${path}: vehicle "${vehicleId}" exceeds ${ROAD_CONTEXT_LIMITS.maxDatumsPerVehicle} datums`);
    }
    if (total + 1 > ROAD_CONTEXT_LIMITS.maxDatumsPerFrame) {
      throw new RangeError(`facts: exceeds ${ROAD_CONTEXT_LIMITS.maxDatumsPerFrame} datums per frame`);
    }
    perVehicle.set(vehicleId, current + 1);
    total++;
  };
  const intent = [];
  if (intentRaw !== undefined) {
    if (!Array.isArray(intentRaw)) throw new TypeError('facts.intent: expected an array');
    const seen = new Set();
    for (let i = 0; i < intentRaw.length; i++) {
      const value = intentRaw[i];
      const path = `facts.intent[${i}]`;
      checkKeys(value, ['vehicleId', 'incarnation', 'key', 'value'], path);
      const vehicleId = requireId(value.vehicleId, `${path}.vehicleId`);
      const vehicle = vehicleById.get(vehicleId);
      if (!vehicle) throw new RangeError(`${path}.vehicleId: unknown vehicle "${vehicleId}"`);
      const incarnation = value.incarnation === undefined
        ? vehicle.incarnation
        : requireInteger(value.incarnation, `${path}.incarnation`);
      if (incarnation !== vehicle.incarnation) {
        throw new RangeError(`${path}.incarnation: does not match the observed vehicle incarnation`);
      }
      const key = requireKey(value.key, `${path}.key`);
      const dedupKey = `${vehicleId}\u0000${key}`;
      if (seen.has(dedupKey)) throw new RangeError(`${path}.key: duplicate intent key "${key}"`);
      seen.add(dedupKey);
      let datumValue;
      if (value.value === null || typeof value.value === 'boolean') datumValue = value.value;
      else if (typeof value.value === 'number') {
        datumValue = requireFinite(value.value, `${path}.value`, { min: -1e9, max: 1e9 });
      } else if (typeof value.value === 'string') {
        if (value.value.length > ROAD_CONTEXT_LIMITS.maxDatumStringLength) {
          throw new RangeError(`${path}.value: exceeds ${ROAD_CONTEXT_LIMITS.maxDatumStringLength} UTF-16 code units`);
        }
        if (/[\u0000-\u001f\u007f]/.test(value.value)) {
          throw new RangeError(`${path}.value: control characters are not allowed`);
        }
        datumValue = value.value;
      } else {
        throw new TypeError(`${path}.value: expected a bounded scalar`);
      }
      countDatum(vehicleId, path);
      intent.push({ vehicleId, incarnation, key, value: datumValue });
    }
    intent.sort((a, b) => compareIds(a.vehicleId, b.vehicleId) || compareIds(a.key, b.key));
  }
  const distances = [];
  if (distancesRaw !== undefined) {
    if (!Array.isArray(distancesRaw)) throw new TypeError('facts.distances: expected an array');
    const seen = new Set();
    for (let i = 0; i < distancesRaw.length; i++) {
      const value = distancesRaw[i];
      const path = `facts.distances[${i}]`;
      checkKeys(value, ['vehicleId', 'incarnation', 'key', 'valueM'], path);
      const vehicleId = requireId(value.vehicleId, `${path}.vehicleId`);
      const vehicle = vehicleById.get(vehicleId);
      if (!vehicle) throw new RangeError(`${path}.vehicleId: unknown vehicle "${vehicleId}"`);
      const incarnation = value.incarnation === undefined
        ? vehicle.incarnation
        : requireInteger(value.incarnation, `${path}.incarnation`);
      if (incarnation !== vehicle.incarnation) {
        throw new RangeError(`${path}.incarnation: does not match the observed vehicle incarnation`);
      }
      const key = requireKey(value.key, `${path}.key`);
      const dedupKey = `${vehicleId}\u0000${key}`;
      if (seen.has(dedupKey)) throw new RangeError(`${path}.key: duplicate distance key "${key}"`);
      seen.add(dedupKey);
      const limit = ROAD_CONTEXT_LIMITS.maxCoordinateM;
      const valueM = requireFinite(value.valueM, `${path}.valueM`, { min: -limit, max: limit });
      countDatum(vehicleId, path);
      distances.push({ vehicleId, incarnation, key, valueM });
    }
    distances.sort((a, b) => compareIds(a.vehicleId, b.vehicleId) || compareIds(a.key, b.key));
  }
  return { intent, distances };
}

function normalizeSignals(raw, frameTick, mapInternals) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new TypeError('facts.signals: expected an array');
  if (raw.length > ROAD_CONTEXT_LIMITS.maxSignalSnapshots) {
    throw new RangeError(`facts.signals: exceeds ${ROAD_CONTEXT_LIMITS.maxSignalSnapshots} snapshots`);
  }
  const seen = new Set();
  const list = [];
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    const path = `facts.signals[${i}]`;
    checkKeys(value, ['intersectionId', 'movementId', 'state', 'phaseStartedTick'], path);
    const intersectionId = requireId(value.intersectionId, `${path}.intersectionId`);
    const movementId = requireId(value.movementId, `${path}.movementId`);
    const key = `${intersectionId}\u0000${movementId}`;
    if (!mapInternals.connectionByMovement.has(key)) {
      throw new RangeError(`${path}: movement "${movementId}" is not authored in intersection "${intersectionId}"`);
    }
    if (typeof value.state !== 'string' || !SIGNAL_STATES.has(value.state)) {
      throw new RangeError(`${path}.state: expected RED, YELLOW or GREEN`);
    }
    let phaseStartedTick = null;
    if (value.phaseStartedTick !== undefined && value.phaseStartedTick !== null) {
      phaseStartedTick = requireInteger(value.phaseStartedTick, `${path}.phaseStartedTick`);
      if (phaseStartedTick > frameTick) {
        throw new RangeError(`${path}.phaseStartedTick: must not be in the future`);
      }
    }
    if (seen.has(key)) throw new RangeError(`${path}: duplicate signal snapshot`);
    seen.add(key);
    list.push({ intersectionId, movementId, state: value.state, phaseStartedTick });
  }
  list.sort((a, b) => compareIds(a.intersectionId, b.intersectionId)
    || compareIds(a.movementId, b.movementId));
  return list;
}

function normalizeFrameInput(input, mapInternals) {
  if (!isPlainObject(input)) throw new TypeError('facts: expected a plain object');
  checkKeys(input, [
    'sessionId', 'worldEpoch', 'tick', 'vehicles', 'intent', 'distances',
    'obstacles', 'zones', 'signals', 'completeness',
  ], 'facts');
  const sessionId = requireId(input.sessionId, 'facts.sessionId');
  const worldEpoch = requireInteger(input.worldEpoch, 'facts.worldEpoch');
  const tick = requireInteger(input.tick, 'facts.tick');
  const completeness = normalizeCompleteness(input.completeness);
  const vehicles = normalizeVehicles(input.vehicles);
  const obstacles = normalizeObstacles(input.obstacles);
  const { zones } = normalizeZones(input.zones);
  const idSet = new Set();
  for (const record of vehicles) {
    if (idSet.has(record.id)) throw new RangeError(`facts: duplicate entity ID "${record.id}"`);
    idSet.add(record.id);
  }
  for (const record of obstacles) {
    if (idSet.has(record.id)) throw new RangeError(`facts: duplicate entity ID "${record.id}"`);
    idSet.add(record.id);
  }
  for (const record of zones) {
    if (idSet.has(record.id)) throw new RangeError(`facts: duplicate entity ID "${record.id}"`);
    idSet.add(record.id);
  }
  const vehicleById = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle]));
  const { intent, distances } = normalizeDatums(input.intent, input.distances, vehicleById);
  const signals = normalizeSignals(input.signals, tick, mapInternals);
  const frame = {
    sessionId,
    worldEpoch,
    tick,
    vehicles,
    intent,
    distances,
    obstacles,
    zones,
    signals,
    completeness,
  };
  deepFreeze(frame);
  return frame;
}

function buildContextReasons(parts) {
  const reasons = new Set();
  const add = (reason) => {
    if (reason && reason !== CONTEXT_REASON.OK) reasons.add(reason);
  };
  add(parts.lane.reason);
  add(parts.neighbors.reason);
  add(parts.neighbors.left.reason);
  add(parts.neighbors.right.reason);
  if (parts.neighbors.coverage !== CONTEXT_COVERAGE.COMPLETE
    && parts.lane.status === CONTEXT_LANE_STATUS.ON_LANE) {
    add(CONTEXT_REASON.INCOMPLETE_LANE_COVERAGE);
  }
  add(parts.leader.reason);
  add(parts.signal.reason);
  add(parts.conflicts.reason);
  add(parts.local.reason);
  return Object.freeze([...reasons].sort(compareIds));
}

function freezeSignalResult(fields) {
  return Object.freeze({
    status: fields.status,
    reason: fields.reason,
    state: fields.state,
    intersectionId: fields.intersectionId ?? null,
    movementId: fields.movementId ?? null,
    phaseStartedTick: fields.phaseStartedTick ?? null,
    coverage: fields.coverage ?? CONTEXT_COVERAGE.LOCAL_ONLY,
  });
}

function freezeGap(fields) {
  return Object.freeze({
    status: fields.status,
    reason: fields.reason,
    coverage: fields.coverage,
    gapM: fields.gapM ?? null,
  });
}

/**
 * Create a pure authoritative road context over a validated semantic map.
 */
export function createRoadContext(mapInput, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createRoadContext options: expected a plain object');
  checkKeys(options, ['priorityPolicy', 'decisionPeriodTicks', 'queryRadiusM', 'sessionId'], 'options');
  let mapInternals = compileMapInternals(mapInput);
  const decisionPeriodTicks = options.decisionPeriodTicks === undefined
    ? ROAD_CONTEXT_DEFAULTS.decisionPeriodTicks
    : requireInteger(options.decisionPeriodTicks, 'options.decisionPeriodTicks', {
      min: 1, max: ROAD_CONTEXT_LIMITS.maxDecisionPeriodTicks,
    });
  const queryRadiusM = options.queryRadiusM === undefined
    ? ROAD_CONTEXT_DEFAULTS.queryRadiusM
    : requireFinite(options.queryRadiusM, 'options.queryRadiusM', {
      min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
    });
  const maxContextAgeTicks = Math.min(CONTEXT_CACHE_TICKS, decisionPeriodTicks);
  if (options.sessionId !== undefined) requireId(options.sessionId, 'options.sessionId');
  let priorityPolicy = compilePriorityPolicy(options.priorityPolicy, mapInternals);
  let disposed = false;
  let sessionId = options.sessionId === undefined ? null : options.sessionId;
  let currentEpoch = null;
  let currentTick = null;
  let latestFrame = null;
  let latestFingerprint = null;
  let latestFingerprintHash = null;
  let lastFactsKey = null;
  let identityRegistry = new Map();
  let tombstones = new Map();
  let blockedLaneSet = new Set();
  let cacheGeneration = 0;
  let cacheUseCounter = 0;
  const contextCache = new Map();
  let derivedDirty = true;
  let frameDirty = true;
  let projectionDirty = true;
  let signalsDirty = true;
  let visibleFrame = null;
  let visibleByKindId = {
    vehicle: new Map(), obstacle: new Map(), zone: new Map(),
  };
  let projectionById = new Map();
  let laneRoster = new Map();
  let entityIndexMeta = new Map();
  let signalByKey = new Map();
  const spatialIndex = createSpatialIndex();
  const counters = {
    framesPublished: 0,
    idempotentFrames: 0,
    contextBuilds: 0,
    contextCacheHits: 0,
    contextCacheMisses: 0,
    contextCacheEvictions: 0,
    contextCacheExpirations: 0,
    futureTickQueries: 0,
    staleQueries: 0,
    entityQueries: 0,
    obstacleQueries: 0,
    signalQueries: 0,
    movementSignalQueries: 0,
    priorityQueries: 0,
    cacheEntriesInvalidated: 0,
    invalidations: {
      map: 0,
      epoch: 0,
      blockage: 0,
      identity: 0,
      frame: 0,
      stale: 0,
      policy: 0,
      manual: 0,
      dispose: 0,
      total: 0,
    },
  };

  function assertActive() {
    if (disposed) throw new Error('road context has been disposed');
  }

  function incrementInvalidation(reason) {
    if (Object.prototype.hasOwnProperty.call(counters.invalidations, reason)) {
      counters.invalidations[reason]++;
    }
    counters.invalidations.total++;
  }

  function clearContexts(reason) {
    const removed = contextCache.size;
    contextCache.clear();
    cacheGeneration++;
    counters.cacheEntriesInvalidated += removed;
    if (reason) incrementInvalidation(reason);
    return removed;
  }

  function isForbidden(id, incarnation) {
    const forbidden = tombstones.get(id);
    return forbidden !== undefined && incarnation <= forbidden;
  }

  function internalIndexKey(kind, id) {
    return `e${deterministicHash(`${kind}\u0000${id}`)}`;
  }

  function rebuildVisibleFrame() {
    if (!latestFrame) {
      visibleFrame = null;
      visibleByKindId = { vehicle: new Map(), obstacle: new Map(), zone: new Map() };
      return;
    }
    const vehicles = latestFrame.vehicles.filter((record) => !isForbidden(record.id, record.incarnation));
    const obstacles = latestFrame.obstacles.filter((record) => !isForbidden(record.id, record.incarnation));
    const zones = latestFrame.zones.filter((record) => !isForbidden(record.id, record.incarnation));
    const removedVehicleIds = new Set();
    if (vehicles.length !== latestFrame.vehicles.length) {
      const liveIds = new Set(vehicles.map((record) => record.id));
      for (const record of latestFrame.vehicles) {
        if (!liveIds.has(record.id)) removedVehicleIds.add(record.id);
      }
    }
    if (vehicles.length === latestFrame.vehicles.length
      && obstacles.length === latestFrame.obstacles.length
      && zones.length === latestFrame.zones.length) {
      visibleFrame = latestFrame;
    } else {
      const intent = removedVehicleIds.size === 0
        ? latestFrame.intent
        : latestFrame.intent.filter((datum) => !removedVehicleIds.has(datum.vehicleId));
      const distances = removedVehicleIds.size === 0
        ? latestFrame.distances
        : latestFrame.distances.filter((datum) => !removedVehicleIds.has(datum.vehicleId));
      visibleFrame = deepFreeze({
        sessionId: latestFrame.sessionId,
        worldEpoch: latestFrame.worldEpoch,
        tick: latestFrame.tick,
        vehicles: Object.freeze(vehicles),
        intent: Object.freeze(intent),
        distances: Object.freeze(distances),
        obstacles: Object.freeze(obstacles),
        zones: Object.freeze(zones),
        signals: latestFrame.signals,
        completeness: latestFrame.completeness,
      });
    }
    visibleByKindId = {
      vehicle: new Map(visibleFrame.vehicles.map((record) => [record.id, record])),
      obstacle: new Map(visibleFrame.obstacles.map((record) => [record.id, record])),
      zone: new Map(visibleFrame.zones.map((record) => [record.id, record])),
    };
  }

  function rebuildSpatialIndex() {
    spatialIndex.reset();
    entityIndexMeta = new Map();
    if (!visibleFrame) return;
    const addEntity = (kind, record, indexRecord) => {
      const key = internalIndexKey(kind, record.id);
      if (entityIndexMeta.has(key)) {
        throw new Error(`road context invariant: spatial index key collision for ${kind} "${record.id}"`);
      }
      spatialIndex.upsert(indexRecord(key));
      entityIndexMeta.set(key, Object.freeze({ kind, id: record.id }));
    };
    for (const vehicle of visibleFrame.vehicles) {
      addEntity('vehicle', vehicle, (key) => ({
        kind: 'vehicle',
        id: key,
        incarnation: vehicle.incarnation,
        centerM: vehicle.pos,
        radiusM: vehicle.radius,
      }));
    }
    for (const obstacle of visibleFrame.obstacles) {
      addEntity('obstacle', obstacle, (key) => ({
        kind: 'obstacle',
        id: key,
        incarnation: obstacle.incarnation,
        centerM: obstacle.pos,
        radiusM: obstacle.radius,
      }));
    }
    for (const zone of visibleFrame.zones) {
      addEntity('zone', zone, (key) => ({
        kind: 'zone',
        id: key,
        incarnation: zone.incarnation,
        polygon: zone.polygon,
        minHeightM: zone.minHeightM,
        maxHeightM: zone.maxHeightM,
      }));
    }
  }

  function projectVehicle(vehicle) {
    const located = mapInternals.graph.locateLane({
      x: vehicle.pos[0],
      y: vehicle.pos[1],
      z: vehicle.pos[2],
      heading: vehicle.heading,
    }, {
      access: vehicle.access,
      maxDistanceM: ROAD_CONTEXT_LIMITS.maxLaneOffsetM,
      maxHeightDifferenceM: ROAD_CONTEXT_LIMITS.laneHeightToleranceM,
      headingToleranceRad: ROAD_CONTEXT_LIMITS.laneHeadingToleranceRad,
    });
    if (!located) return null;
    if (located.lateralOffset !== null
      && Math.abs(located.lateralOffset) > ROAD_CONTEXT_LIMITS.maxLaneOffsetM + EPSILON) {
      return null;
    }
    return located;
  }

  function rebuildProjections() {
    projectionById = new Map();
    laneRoster = new Map();
    if (!visibleFrame) return;
    for (const vehicle of visibleFrame.vehicles) {
      const projection = projectVehicle(vehicle);
      projectionById.set(vehicle.id, projection);
      if (!projection) continue;
      let bucket = laneRoster.get(projection.laneId);
      if (!bucket) {
        bucket = [];
        laneRoster.set(projection.laneId, bucket);
      }
      bucket.push(Object.freeze({ vehicle, projection }));
    }
    for (const [laneId, bucket] of laneRoster) {
      bucket.sort((a, b) => (
        a.projection.longitudeM - b.projection.longitudeM
        || compareIds(a.vehicle.id, b.vehicle.id)
      ));
      laneRoster.set(laneId, Object.freeze(bucket));
    }
  }

  function rebuildSignals() {
    signalByKey = new Map();
    if (!visibleFrame) return;
    for (const snapshot of visibleFrame.signals) {
      signalByKey.set(`${snapshot.intersectionId}\u0000${snapshot.movementId}`, snapshot);
    }
  }

  function ensureDerived() {
    if (!derivedDirty && !frameDirty && !projectionDirty && !signalsDirty) return;
    if (frameDirty) {
      rebuildVisibleFrame();
      rebuildSpatialIndex();
      frameDirty = false;
      projectionDirty = true;
      signalsDirty = true;
    }
    if (projectionDirty) {
      rebuildProjections();
      projectionDirty = false;
    }
    if (signalsDirty) {
      rebuildSignals();
      signalsDirty = false;
    }
    derivedDirty = false;
  }

  function actorIntentMap(actorId, intent) {
    const out = {};
    for (const datum of intent) {
      if (datum.vehicleId !== actorId) continue;
      out[datum.key] = datum.value;
    }
    return Object.freeze(out);
  }

  function actorDistanceList(actorId, distances) {
    return Object.freeze(distances.filter((datum) => datum.vehicleId === actorId));
  }

  function buildLaneResult(actor, projection) {
    if (!projection) {
      return Object.freeze({
        status: CONTEXT_LANE_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_LANE,
        laneId: null,
        segment: null,
        fraction: null,
        longitudeM: null,
        distanceToEndM: null,
        lateralOffsetM: null,
        heightOffsetM: null,
        headingErrorRad: null,
        speedLimitMps: null,
        category: null,
        blocked: false,
      });
    }
    const lane = mapInternals.graph.lane(projection.laneId);
    const blocked = blockedLaneSet.has(projection.laneId);
    return Object.freeze({
      status: CONTEXT_LANE_STATUS.ON_LANE,
      reason: blocked ? CONTEXT_REASON.LANE_BLOCKED : CONTEXT_REASON.OK,
      laneId: projection.laneId,
      segment: projection.segment,
      fraction: projection.fraction,
      longitudeM: projection.longitudeM,
      distanceToEndM: Math.max(0, lane.lengthM - projection.longitudeM),
      lateralOffsetM: projection.lateralOffset,
      heightOffsetM: projection.heightOffset,
      headingErrorRad: projection.headingErrorRad,
      speedLimitMps: lane.speedLimitMps,
      category: lane.category,
      blocked,
    });
  }

  function buildNeighborSide(actor, laneId, side, laneRecord) {
    if (!laneRecord) {
      return Object.freeze({
        status: CONTEXT_NEIGHBOR_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_LANE,
        laneId: null,
        blocked: false,
      });
    }
    const authored = side === 'left' ? laneRecord.leftNeighborId : laneRecord.rightNeighborId;
    if (authored === null) {
      return Object.freeze({
        status: CONTEXT_NEIGHBOR_STATUS.MISSING,
        reason: CONTEXT_REASON.NO_ADJACENT_LANE,
        laneId: null,
        blocked: false,
      });
    }
    const neighbor = side === 'left'
      ? mapInternals.graph.leftNeighbor(laneId, actor.access)
      : mapInternals.graph.rightNeighbor(laneId, actor.access);
    if (neighbor === null) {
      return Object.freeze({
        status: CONTEXT_NEIGHBOR_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_NEIGHBOR,
        laneId: null,
        blocked: false,
      });
    }
    return Object.freeze({
      status: CONTEXT_NEIGHBOR_STATUS.PRESENT,
      reason: CONTEXT_REASON.OK,
      laneId: neighbor,
      blocked: blockedLaneSet.has(neighbor),
    });
  }

  function buildNeighbors(actor, projection, laneResult) {
    if (!projection) {
      const side = Object.freeze({
        status: CONTEXT_NEIGHBOR_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_LANE,
        laneId: null,
        blocked: false,
      });
      return Object.freeze({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_LANE,
        coverage: CONTEXT_COVERAGE.UNKNOWN,
        left: side,
        right: side,
      });
    }
    const laneRecord = mapInternals.graph.lane(projection.laneId);
    const left = buildNeighborSide(actor, projection.laneId, 'left', laneRecord);
    const right = buildNeighborSide(actor, projection.laneId, 'right', laneRecord);
    const bothPresent = left.status === CONTEXT_NEIGHBOR_STATUS.PRESENT
      && right.status === CONTEXT_NEIGHBOR_STATUS.PRESENT;
    return Object.freeze({
      status: 'AVAILABLE',
      reason: bothPresent ? CONTEXT_REASON.OK : CONTEXT_REASON.MISSING_NEIGHBOR,
      coverage: bothPresent ? CONTEXT_COVERAGE.COMPLETE : CONTEXT_COVERAGE.LOCAL_ONLY,
      left,
      right,
    });
  }

  function buildLeader(actor, projection, completeness) {
    if (!projection) {
      return Object.freeze({
        status: CONTEXT_LEADER_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_LANE,
        leaderId: null,
        leaderIncarnation: null,
        gapM: null,
        speedMps: null,
        distanceM: null,
        coverage: CONTEXT_COVERAGE.UNKNOWN,
      });
    }
    if (completeness.vehicles !== true) {
      return Object.freeze({
        status: CONTEXT_LEADER_STATUS.UNKNOWN,
        reason: CONTEXT_REASON.MISSING_OBSERVATION,
        leaderId: null,
        leaderIncarnation: null,
        gapM: null,
        speedMps: null,
        distanceM: null,
        coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      });
    }
    const roster = laneRoster.get(projection.laneId) || EMPTY;
    let leader = null;
    for (const entry of roster) {
      if (entry.projection.longitudeM > projection.longitudeM) {
        leader = entry;
        break;
      }
    }
    if (!leader) {
      return Object.freeze({
        status: CONTEXT_LEADER_STATUS.NONE,
        reason: CONTEXT_REASON.NO_LEADER,
        leaderId: null,
        leaderIncarnation: null,
        gapM: null,
        speedMps: null,
        distanceM: null,
        coverage: CONTEXT_COVERAGE.COMPLETE,
      });
    }
    const distanceM = leader.projection.longitudeM - projection.longitudeM;
    const gapM = Math.max(0, distanceM - actor.radius - leader.vehicle.radius);
    return Object.freeze({
      status: CONTEXT_LEADER_STATUS.FOUND,
      reason: CONTEXT_REASON.OK,
      leaderId: leader.vehicle.id,
      leaderIncarnation: leader.vehicle.incarnation,
      gapM,
      speedMps: leader.vehicle.speed,
      distanceM,
      coverage: CONTEXT_COVERAGE.COMPLETE,
    });
  }

  function insideIntersection(region, pos) {
    if (!region || !region.polygon) return false;
    if (Math.abs(pos[1] - region.centerY) > ROAD_CONTEXT_LIMITS.signalVerticalEnvelopeM + EPSILON) {
      return false;
    }
    return pointInPolygonInclusive(pos[0], pos[2], region.polygon);
  }

  function evaluateMovementSignal(intersectionId, movementId, frame) {
    const coverage = frame && frame.completeness.signals
      ? CONTEXT_COVERAGE.COMPLETE
      : CONTEXT_COVERAGE.LOCAL_ONLY;
    const key = `${intersectionId}\u0000${movementId}`;
    if (!mapInternals.connectionByMovement.has(key)) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNKNOWN_ROUTE,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
        coverage,
      });
    }
    if (!frame || frame.completeness.signals !== true) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_OBSERVATION,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
        coverage,
      });
    }
    const snapshot = signalByKey.get(key) || null;
    if (!snapshot) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNSIGNALIZED,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
        coverage,
      });
    }
    return freezeSignalResult({
      status: 'OK',
      reason: CONTEXT_REASON.OK,
      state: snapshot.state,
      intersectionId,
      movementId,
      phaseStartedTick: snapshot.phaseStartedTick,
      coverage: CONTEXT_COVERAGE.COMPLETE,
    });
  }

  function evaluateActorSignal(actor, frame, explicitRequest) {
    if (!frame) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_OBSERVATION,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
      });
    }
    let intersectionId = null;
    let movementId = null;
    if (explicitRequest !== undefined) {
      checkKeys(explicitRequest, ['intersectionId', 'movementId'], 'signalRequest');
      intersectionId = requireId(explicitRequest.intersectionId, 'signalRequest.intersectionId');
      movementId = requireId(explicitRequest.movementId, 'signalRequest.movementId');
    } else {
      const intent = actorIntentMap(actor.id, frame.intent);
      if (typeof intent.intersectionId === 'string' && typeof intent.movementId === 'string') {
        intersectionId = intent.intersectionId;
        movementId = intent.movementId;
      } else {
        return freezeSignalResult({
          status: 'UNKNOWN',
          reason: CONTEXT_REASON.MISSING_ROUTE,
          state: CONTEXT_SIGNAL_STATE.UNKNOWN,
          coverage: frame.completeness.signals ? CONTEXT_COVERAGE.COMPLETE : CONTEXT_COVERAGE.LOCAL_ONLY,
        });
      }
    }
    const key = `${intersectionId}\u0000${movementId}`;
    const movement = mapInternals.connectionByMovement.get(key) || null;
    if (!movement) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNKNOWN_ROUTE,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
        coverage: frame.completeness.signals ? CONTEXT_COVERAGE.COMPLETE : CONTEXT_COVERAGE.LOCAL_ONLY,
      });
    }
    const projection = projectionById.get(actor.id) || null;
    const region = mapInternals.intersectionRegions.get(intersectionId) || null;
    const onIncomingLane = projection !== null && projection.laneId === movement.fromLaneId;
    if (!onIncomingLane && !insideIntersection(region, actor.pos)) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNKNOWN_ROUTE,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
        coverage: frame.completeness.signals ? CONTEXT_COVERAGE.COMPLETE : CONTEXT_COVERAGE.LOCAL_ONLY,
      });
    }
    return evaluateMovementSignal(intersectionId, movementId, frame);
  }

  function resolvePriorityRule(intersectionId, movementA, movementB) {
    if (movementA === movementB) {
      return Object.freeze({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNKNOWN_ROUTE,
        relation: CONTEXT_PRIORITY_RELATION.UNKNOWN,
        priorityMovementId: null,
      });
    }
    const keyA = `${intersectionId}\u0000${movementA}`;
    const keyB = `${intersectionId}\u0000${movementB}`;
    if (!mapInternals.connectionByMovement.has(keyA)
      || !mapInternals.connectionByMovement.has(keyB)) {
      return Object.freeze({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.UNKNOWN_ROUTE,
        relation: CONTEXT_PRIORITY_RELATION.UNKNOWN,
        priorityMovementId: null,
      });
    }
    if (priorityPolicy.kind === 'none' || priorityPolicy.mapId !== mapInternals.map.mapId) {
      return Object.freeze({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_PRIORITY_POLICY,
        relation: CONTEXT_PRIORITY_RELATION.UNKNOWN,
        priorityMovementId: null,
      });
    }
    if (priorityPolicy.kind === 'resolver') {
      const result = priorityPolicy.resolve(intersectionId, movementA, movementB);
      if (result === null || result === undefined) {
        return Object.freeze({
          status: 'UNKNOWN',
          reason: CONTEXT_REASON.MISSING_PRIORITY_RULE,
          relation: CONTEXT_PRIORITY_RELATION.UNKNOWN,
          priorityMovementId: null,
        });
      }
      let winner = null;
      let hasWinner = false;
      if (typeof result === 'string') {
        winner = result;
        hasWinner = true;
      } else if (isPlainObject(result) && Object.prototype.hasOwnProperty.call(result, 'priorityMovementId')) {
        if (result.priorityMovementId !== null && result.priorityMovementId !== undefined) {
          if (typeof result.priorityMovementId !== 'string') {
            throw new TypeError('priority resolver priorityMovementId: expected string or null');
          }
          winner = result.priorityMovementId;
          hasWinner = true;
        }
      } else {
        throw new TypeError('priority resolver: expected movement ID, null or { priorityMovementId }');
      }
      if (hasWinner && winner !== movementA && winner !== movementB) {
        throw new RangeError('priority resolver: winner must be one of the queried movements');
      }
      return Object.freeze({
        status: 'OK',
        reason: CONTEXT_REASON.OK,
        relation: hasWinner ? CONTEXT_PRIORITY_RELATION.PRIORITY : CONTEXT_PRIORITY_RELATION.EQUAL,
        priorityMovementId: hasWinner ? winner : null,
      });
    }
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    const rule = priorityPolicy.rules.get(`${intersectionId}\u0000${pair[0]}\u0000${pair[1]}`) || null;
    if (!rule) {
      return Object.freeze({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_PRIORITY_RULE,
        relation: CONTEXT_PRIORITY_RELATION.UNKNOWN,
        priorityMovementId: null,
      });
    }
    return Object.freeze({
      status: 'OK',
      reason: CONTEXT_REASON.OK,
      relation: rule.priorityMovementId === null
        ? CONTEXT_PRIORITY_RELATION.EQUAL
        : CONTEXT_PRIORITY_RELATION.PRIORITY,
      priorityMovementId: rule.priorityMovementId,
    });
  }

  function distanceDatumValue(frame, vehicleId, key) {
    for (const datum of frame.distances) {
      if (datum.vehicleId === vehicleId && datum.key === key) return datum.valueM;
    }
    return null;
  }

  function buildConflicts(actor, frame) {
    const base = {
      status: 'UNKNOWN',
      reason: CONTEXT_REASON.MISSING_ROUTE,
      intersectionId: null,
      movementId: null,
      relations: EMPTY,
      coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      sidecarVersion: priorityPolicy.versionId,
    };
    const actorIntent = actorIntentMap(actor.id, frame.intent);
    const intersectionId = typeof actorIntent.intersectionId === 'string' ? actorIntent.intersectionId : null;
    const movementId = typeof actorIntent.movementId === 'string' ? actorIntent.movementId : null;
    if (intersectionId === null || movementId === null) {
      return Object.freeze({ ...base });
    }
    base.intersectionId = intersectionId;
    base.movementId = movementId;
    if (!mapInternals.connectionByMovement.has(`${intersectionId}\u0000${movementId}`)) {
      return Object.freeze({ ...base, reason: CONTEXT_REASON.UNKNOWN_ROUTE });
    }
    if (priorityPolicy.kind === 'none' || priorityPolicy.mapId !== mapInternals.map.mapId) {
      return Object.freeze({ ...base, reason: CONTEXT_REASON.MISSING_PRIORITY_POLICY });
    }
    if (frame.completeness.vehicles !== true || frame.completeness.intent !== true) {
      return Object.freeze({ ...base, reason: CONTEXT_REASON.MISSING_OBSERVATION });
    }
    const relations = [];
    let anyUnknown = false;
    let anyCompleteGap = false;
    for (const other of frame.vehicles) {
      if (other.id === actor.id) continue;
      const otherIntent = actorIntentMap(other.id, frame.intent);
      if (typeof otherIntent.intersectionId !== 'string'
        || otherIntent.intersectionId !== intersectionId
        || typeof otherIntent.movementId !== 'string'
        || otherIntent.movementId === movementId) {
        continue;
      }
      const resolved = resolvePriorityRule(intersectionId, movementId, otherIntent.movementId);
      if (resolved.status !== 'OK') anyUnknown = true;
      let gap;
      if (frame.completeness.priority === true && frame.completeness.distances === true) {
        const subjectDistance = distanceDatumValue(frame, actor.id, 'conflictEntryDistanceM');
        const otherDistance = distanceDatumValue(frame, other.id, 'conflictEntryDistanceM');
        if (subjectDistance !== null && otherDistance !== null) {
          gap = freezeGap({
            status: 'OK',
            reason: CONTEXT_REASON.OK,
            coverage: CONTEXT_COVERAGE.COMPLETE,
            gapM: otherDistance - subjectDistance,
          });
          anyCompleteGap = true;
        } else {
          gap = freezeGap({
            status: 'UNKNOWN',
            reason: CONTEXT_REASON.MISSING_DATUM,
            coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
          });
        }
      } else {
        gap = freezeGap({
          status: 'UNKNOWN',
          reason: CONTEXT_REASON.LOCAL_ONLY,
          coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
        });
      }
      relations.push(Object.freeze({
        otherVehicleId: other.id,
        otherIncarnation: other.incarnation,
        otherMovementId: otherIntent.movementId,
        status: resolved.status,
        reason: resolved.reason,
        relation: resolved.relation,
        priorityMovementId: resolved.priorityMovementId,
        sidecarVersion: priorityPolicy.versionId,
        coverage: gap.coverage,
        gap,
      }));
    }
    relations.sort((a, b) => compareIds(a.otherVehicleId, b.otherVehicleId));
    if (relations.length === 0) {
      return Object.freeze({
        ...base,
        status: 'NONE',
        reason: CONTEXT_REASON.NO_CONFLICTS,
        relations: EMPTY,
        coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      });
    }
    return Object.freeze({
      status: anyUnknown ? 'UNKNOWN' : 'OK',
      reason: anyUnknown ? CONTEXT_REASON.MISSING_PRIORITY_RULE : CONTEXT_REASON.OK,
      intersectionId,
      movementId,
      relations: Object.freeze(relations),
      coverage: anyCompleteGap ? CONTEXT_COVERAGE.COMPLETE : CONTEXT_COVERAGE.LOCAL_ONLY,
      sidecarVersion: priorityPolicy.versionId,
    });
  }

  function queryIndexRaw(queryInput) {
    ensureDerived();
    if (!visibleFrame) {
      return Object.freeze({ vehicles: EMPTY, obstacles: EMPTY, zones: EMPTY });
    }
    const results = spatialIndex.query(queryInput);
    const vehicles = [];
    const obstacles = [];
    const zones = [];
    for (const record of results) {
      const meta = entityIndexMeta.get(record.id);
      if (!meta) continue;
      const original = visibleByKindId[meta.kind].get(meta.id);
      if (!original) continue;
      if (meta.kind === 'vehicle') vehicles.push(original);
      else if (meta.kind === 'obstacle') obstacles.push(original);
      else zones.push(original);
    }
    vehicles.sort((a, b) => compareIds(a.id, b.id));
    obstacles.sort((a, b) => compareIds(a.id, b.id));
    zones.sort((a, b) => compareIds(a.id, b.id));
    return Object.freeze({
      vehicles: Object.freeze(vehicles),
      obstacles: Object.freeze(obstacles),
      zones: Object.freeze(zones),
    });
  }

  function buildLocal(actor, frame) {
    const queryForIndex = normalizeContextQueryForIndex({
      centerM: actor.pos,
      radiusM: queryRadiusM,
      exclude: [{ id: actor.id, incarnation: actor.incarnation }],
    });
    const result = queryIndexRaw(queryForIndex);
    const complete = frame.completeness.vehicles === true
      && frame.completeness.obstacles === true
      && frame.completeness.zones === true;
    return Object.freeze({
      status: complete ? 'OK' : 'UNKNOWN',
      reason: complete ? CONTEXT_REASON.OK : CONTEXT_REASON.MISSING_OBSERVATION,
      coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      radiusM: queryRadiusM,
      centerM: actor.pos,
      vehicles: result.vehicles,
      obstacles: result.obstacles,
      zones: result.zones,
      counts: Object.freeze({
        vehicles: result.vehicles.length,
        obstacles: result.obstacles.length,
        zones: result.zones.length,
      }),
      completeness: Object.freeze({
        vehicles: frame.completeness.vehicles === true,
        obstacles: frame.completeness.obstacles === true,
        zones: frame.completeness.zones === true,
      }),
    });
  }

  function buildContextSnapshot(actor, frame) {
    ensureDerived();
    const projection = projectionById.get(actor.id) || null;
    const lane = buildLaneResult(actor, projection);
    const neighbors = buildNeighbors(actor, projection, lane);
    const leader = buildLeader(actor, projection, frame.completeness);
    const signal = evaluateActorSignal(actor, frame);
    const conflicts = buildConflicts(actor, frame);
    const local = buildLocal(actor, frame);
    const actorIntent = actorIntentMap(actor.id, frame.intent);
    const actorDistances = actorDistanceList(actor.id, frame.distances);
    const reasons = buildContextReasons({
      lane, neighbors, leader, signal, conflicts, local,
    });
    return deepFreeze({
      sessionId: frame.sessionId,
      worldEpoch: frame.worldEpoch,
      tick: frame.tick,
      vehicles: frame.vehicles,
      intent: frame.intent,
      distances: frame.distances,
      obstacles: frame.obstacles,
      zones: frame.zones,
      signals: frame.signals,
      completeness: frame.completeness,
      mapId: mapInternals.map.mapId,
      graphVersion: mapInternals.graph.graphVersion,
      actor,
      lane,
      neighbors,
      leader,
      signal,
      conflicts,
      local,
      actorIntent,
      actorDistances,
      reasons,
      blockedLaneIds: Object.freeze([...blockedLaneSet].sort(compareIds)),
    });
  }

  function lookupActor(frame, actorId) {
    if (!frame) return null;
    return visibleByKindId.vehicle.get(actorId) || null;
  }

  function contextCacheGet(actorId, effectiveTick, incarnation) {
    const entry = contextCache.get(actorId);
    if (!entry) return null;
    if (entry.generation !== cacheGeneration || entry.incarnation !== incarnation) {
      contextCache.delete(actorId);
      return null;
    }
    const age = effectiveTick - entry.context.tick;
    if (age < 0 || age > maxContextAgeTicks) {
      contextCache.delete(actorId);
      counters.contextCacheExpirations++;
      return null;
    }
    entry.lastUsed = ++cacheUseCounter;
    counters.contextCacheHits++;
    return entry;
  }

  function contextCachePut(actorId, actor, context) {
    if (contextCache.has(actorId)) contextCache.delete(actorId);
    while (contextCache.size >= ROAD_CONTEXT_LIMITS.maxCachedContexts) {
      let victimKey = null;
      let victimLastUsed = Infinity;
      for (const [key, entry] of contextCache) {
        if (entry.lastUsed < victimLastUsed
          || (entry.lastUsed === victimLastUsed
            && (victimKey === null || compareIds(key, victimKey) < 0))) {
          victimKey = key;
          victimLastUsed = entry.lastUsed;
        }
      }
      if (victimKey === null) break;
      contextCache.delete(victimKey);
      counters.contextCacheEvictions++;
    }
    contextCache.set(actorId, {
      context,
      incarnation: actor.incarnation,
      generation: cacheGeneration,
      lastUsed: ++cacheUseCounter,
    });
  }

  function checkStaleAgainstTick(tick) {
    if (!latestFrame) return { ok: false, reason: CONTEXT_REASON.MISSING_OBSERVATION };
    if (tick === null) return { ok: false, reason: CONTEXT_REASON.STALE_CONTEXT };
    if (tick < latestFrame.tick) return { ok: false, reason: CONTEXT_REASON.FUTURE_TICK };
    const age = tick - latestFrame.tick;
    if (age > maxContextAgeTicks) {
      if (contextCache.size > 0) clearContexts('stale');
      return { ok: false, reason: CONTEXT_REASON.STALE_CONTEXT };
    }
    return { ok: true, age };
  }

  function getContext(actorIdInput, contextOptions = {}) {
    assertActive();
    const actorId = requireId(actorIdInput, 'actorId');
    if (!isPlainObject(contextOptions)) throw new TypeError('getContext options: expected a plain object');
    checkKeys(contextOptions, ['force', 'tick'], 'getContext options');
    let force = false;
    if (contextOptions.force !== undefined) {
      if (typeof contextOptions.force !== 'boolean') {
        throw new TypeError('getContext options.force: expected a boolean');
      }
      force = contextOptions.force;
    }
    const explicitTick = contextOptions.tick === undefined
      ? null
      : requireInteger(contextOptions.tick, 'getContext options.tick');
    if (!latestFrame) return null;
    const effectiveTick = explicitTick === null ? currentTick : explicitTick;
    const freshness = checkStaleAgainstTick(effectiveTick);
    if (!freshness.ok) {
      if (freshness.reason === CONTEXT_REASON.FUTURE_TICK) counters.futureTickQueries++;
      else counters.staleQueries++;
      return null;
    }
    ensureDerived();
    const actor = lookupActor(visibleFrame, actorId);
    if (!actor) {
      if (contextCache.delete(actorId)) counters.cacheEntriesInvalidated++;
      return null;
    }
    if (!force) {
      const cached = contextCacheGet(actorId, effectiveTick, actor.incarnation);
      if (cached) return cached.context;
    }
    counters.contextCacheMisses++;
    const existing = contextCache.get(actorId);
    if (existing) contextCache.delete(actorId);
    const context = buildContextSnapshot(actor, visibleFrame);
    counters.contextBuilds++;
    contextCachePut(actorId, actor, context);
    return context;
  }

  function publish(input) {
    assertActive();
    const frame = normalizeFrameInput(input, mapInternals);
    const fingerprint = stableStringify(frame);
    if (fingerprint.length > ROAD_CONTEXT_LIMITS.maxFingerprintCodeUnits) {
      throw new RangeError(
        `facts: canonical fingerprint exceeds ${ROAD_CONTEXT_LIMITS.maxFingerprintCodeUnits} code units`,
      );
    }
    const fingerprintHash = deterministicHash(fingerprint);
    if (sessionId !== null && frame.sessionId !== sessionId) {
      throw makeError(`facts.sessionId: foreign session "${frame.sessionId}"`, 'FOREIGN_SESSION');
    }
    if (currentEpoch !== null && frame.worldEpoch < currentEpoch) {
      throw makeError(`facts.worldEpoch: stale epoch ${frame.worldEpoch} < ${currentEpoch}`, 'STALE_EPOCH');
    }
    const epochChanged = currentEpoch === null || frame.worldEpoch > currentEpoch;
    if (!epochChanged) {
      if (latestFrame !== null) {
        if (frame.tick < latestFrame.tick) {
          throw makeError(`facts.tick: stale tick ${frame.tick} < ${latestFrame.tick}`, 'STALE_TICK');
        }
        if (frame.tick === latestFrame.tick) {
          if (fingerprint === latestFingerprint) {
            counters.idempotentFrames++;
            return latestFrame;
          }
          throw makeError(
            `facts: conflicting frame for already-built tick ${frame.tick}`,
            'CONFLICTING_TICK',
          );
        }
        if (currentTick !== null && frame.tick < currentTick) {
          throw makeError(`facts.tick: stale tick ${frame.tick} < current tick ${currentTick}`, 'STALE_TICK');
        }
      } else if (currentTick !== null && frame.tick < currentTick) {
        throw makeError(`facts.tick: stale tick ${frame.tick} < current tick ${currentTick}`, 'STALE_TICK');
      }
    }
    const factsKey = stableStringify({
      sessionId: frame.sessionId,
      worldEpoch: frame.worldEpoch,
      vehicles: frame.vehicles,
      intent: frame.intent,
      distances: frame.distances,
      obstacles: frame.obstacles,
      zones: frame.zones,
      signals: frame.signals,
      completeness: frame.completeness,
    });
    const entities = [];
    for (const record of frame.vehicles) entities.push({ kind: 'vehicle', record });
    for (const record of frame.obstacles) entities.push({ kind: 'obstacle', record });
    for (const record of frame.zones) entities.push({ kind: 'zone', record });
    const nextRegistry = epochChanged ? new Map() : new Map(identityRegistry);
    const nextTombstones = epochChanged ? new Map() : new Map(tombstones);
    for (const entry of entities) {
      const { kind, record } = entry;
      const existing = nextRegistry.get(record.id);
      if (existing) {
        if (existing.kind !== kind) {
          throw makeError(
            `facts: identity "${record.id}" changed kind from ${existing.kind} to ${kind}`,
            'IDENTITY_CONFLICT',
          );
        }
        if (record.incarnation < existing.maxIncarnation) {
          throw makeError(
            `facts: stale identity "${record.id}" incarnation ${record.incarnation} < ${existing.maxIncarnation}`,
            'STALE_IDENTITY',
          );
        }
        if (record.incarnation > existing.maxIncarnation) existing.maxIncarnation = record.incarnation;
      } else {
        if (nextRegistry.size >= ROAD_CONTEXT_LIMITS.maxIdentitiesPerEpoch) {
          throw makeError(
            `facts: identity limit ${ROAD_CONTEXT_LIMITS.maxIdentitiesPerEpoch} exceeded for epoch`,
            'IDENTITY_LIMIT',
          );
        }
        nextRegistry.set(record.id, { kind, maxIncarnation: record.incarnation });
      }
      const tombstone = nextTombstones.get(record.id);
      if (tombstone !== undefined) {
        if (record.incarnation <= tombstone) {
          throw makeError(
            `facts: identity "${record.id}" incarnation ${record.incarnation} is invalidated`,
            'STALE_IDENTITY',
          );
        }
        nextTombstones.delete(record.id);
      }
    }
    const factsChanged = epochChanged
      || latestFrame === null
      || factsKey !== lastFactsKey;
    if (epochChanged && currentEpoch !== null) {
      clearContexts('epoch');
    } else if (factsChanged && latestFrame !== null) {
      clearContexts('frame');
    } else if (factsChanged && latestFrame === null && contextCache.size > 0) {
      clearContexts('frame');
    }
    if (epochChanged) {
      identityRegistry = nextRegistry;
      tombstones = nextTombstones;
      currentEpoch = frame.worldEpoch;
      currentTick = frame.tick;
      projectionById = new Map();
      laneRoster = new Map();
      frameDirty = true;
      projectionDirty = true;
      signalsDirty = true;
      derivedDirty = true;
    } else {
      identityRegistry = nextRegistry;
      tombstones = nextTombstones;
      currentTick = frame.tick;
      if (factsChanged) {
        frameDirty = true;
        projectionDirty = true;
        signalsDirty = true;
        derivedDirty = true;
      } else if (latestFrame !== null && visibleFrame === latestFrame) {
        visibleFrame = frame;
        visibleByKindId = {
          vehicle: new Map(frame.vehicles.map((record) => [record.id, record])),
          obstacle: new Map(frame.obstacles.map((record) => [record.id, record])),
          zone: new Map(frame.zones.map((record) => [record.id, record])),
        };
      }
    }
    if (sessionId === null) sessionId = frame.sessionId;
    latestFrame = frame;
    latestFingerprint = fingerprint;
    latestFingerprintHash = fingerprintHash;
    lastFactsKey = factsKey;
    counters.framesPublished++;
    return frame;
  }

  function getFrame() {
    assertActive();
    return latestFrame;
  }

  function fingerprint() {
    assertActive();
    return latestFingerprint;
  }

  function frameFingerprintHash() {
    assertActive();
    return latestFingerprintHash;
  }

  function setTick(tickInput) {
    assertActive();
    const tick = requireInteger(tickInput, 'tick');
    if (currentTick !== null && tick < currentTick) {
      throw makeError(`setTick: stale tick ${tick} < ${currentTick}`, 'STALE_TICK');
    }
    if (currentTick === tick) return false;
    currentTick = tick;
    if (latestFrame && currentTick - latestFrame.tick > maxContextAgeTicks) {
      if (contextCache.size > 0) clearContexts('stale');
    }
    return true;
  }

  function setMap(nextMapInput) {
    assertActive();
    const nextInternals = compileMapInternals(nextMapInput);
    if (nextInternals.mapFingerprint === mapInternals.mapFingerprint
      && nextInternals.graph.graphVersion === mapInternals.graph.graphVersion) {
      return false;
    }
    mapInternals = nextInternals;
    clearContexts('map');
    projectionById = new Map();
    laneRoster = new Map();
    projectionDirty = true;
    signalsDirty = true;
    derivedDirty = true;
    if (blockedLaneSet.size > 0) {
      const nextBlocked = [...blockedLaneSet].filter((laneId) => mapInternals.graph.lane(laneId) !== null);
      if (nextBlocked.length !== blockedLaneSet.size) {
        blockedLaneSet = new Set(nextBlocked);
      }
    }
    return true;
  }

  function setWorldEpoch(nextEpochInput) {
    assertActive();
    const nextEpoch = requireInteger(nextEpochInput, 'worldEpoch');
    if (currentEpoch !== null && nextEpoch <= currentEpoch) {
      throw makeError(
        `setWorldEpoch: epoch must be strictly increasing (${nextEpoch} <= ${currentEpoch})`,
        'STALE_EPOCH',
      );
    }
    currentEpoch = nextEpoch;
    identityRegistry = new Map();
    tombstones = new Map();
    latestFrame = null;
    latestFingerprint = null;
    latestFingerprintHash = null;
    lastFactsKey = null;
    currentTick = null;
    visibleFrame = null;
    visibleByKindId = {
      vehicle: new Map(), obstacle: new Map(), zone: new Map(),
    };
    entityIndexMeta = new Map();
    signalByKey = new Map();
    projectionById = new Map();
    laneRoster = new Map();
    spatialIndex.reset();
    frameDirty = false;
    projectionDirty = false;
    signalsDirty = false;
    derivedDirty = false;
    clearContexts('epoch');
    return true;
  }

  function setBlockedLanes(laneIds) {
    assertActive();
    if (!Array.isArray(laneIds)) throw new TypeError('setBlockedLanes: expected an array of lane IDs');
    const next = new Set();
    for (let i = 0; i < laneIds.length; i++) {
      const laneId = requireId(laneIds[i], `setBlockedLanes[${i}]`);
      if (!mapInternals.graph.lane(laneId)) {
        throw new RangeError(`setBlockedLanes[${i}]: unknown lane "${laneId}"`);
      }
      next.add(laneId);
    }
    const currentSorted = [...blockedLaneSet].sort(compareIds);
    const nextSorted = [...next].sort(compareIds);
    if (currentSorted.length === nextSorted.length
      && currentSorted.every((id, index) => id === nextSorted[index])) {
      return false;
    }
    blockedLaneSet = next;
    clearContexts('blockage');
    return true;
  }

  function blockedLanes() {
    assertActive();
    return Object.freeze([...blockedLaneSet].sort(compareIds));
  }

  function invalidate(vehicleIdInput, incarnationInput) {
    assertActive();
    const vehicleId = requireId(vehicleIdInput, 'vehicleId');
    const incarnation = requireInteger(incarnationInput, 'incarnation');
    const forbidden = tombstones.get(vehicleId);
    if (forbidden !== undefined) {
      if (incarnation < forbidden) {
        throw makeError(
          `invalidate("${vehicleId}"): stale incarnation ${incarnation} < ${forbidden}`,
          'STALE_IDENTITY',
        );
      }
      if (incarnation === forbidden) return false;
    }
    if (!latestFrame) return false;
    ensureDerived();
    const entity = visibleByKindId.vehicle.get(vehicleId)
      || visibleByKindId.obstacle.get(vehicleId)
      || visibleByKindId.zone.get(vehicleId)
      || null;
    if (entity) {
      if (incarnation < entity.incarnation) {
        throw makeError(
          `invalidate("${vehicleId}"): lower incarnation ${incarnation} rejected (live ${entity.incarnation})`,
          'STALE_IDENTITY',
        );
      }
      if (incarnation > entity.incarnation) return false;
    } else {
      const registered = identityRegistry.get(vehicleId);
      if (registered && incarnation < registered.maxIncarnation) {
        throw makeError(
          `invalidate("${vehicleId}"): lower incarnation ${incarnation} rejected (live ${registered.maxIncarnation})`,
          'STALE_IDENTITY',
        );
      }
      return false;
    }
    tombstones.set(vehicleId, incarnation);
    frameDirty = true;
    projectionDirty = true;
    signalsDirty = true;
    derivedDirty = true;
    clearContexts('identity');
    return true;
  }

  function setPriorityPolicy(policyInput) {
    assertActive();
    const nextPolicy = compilePriorityPolicy(policyInput, mapInternals);
    const same = nextPolicy.kind === priorityPolicy.kind
      && nextPolicy.versionId === priorityPolicy.versionId
      && nextPolicy.mapId === priorityPolicy.mapId
      && nextPolicy.resolve === priorityPolicy.resolve
      && (nextPolicy.rules === priorityPolicy.rules || nextPolicy.rules === null
        || stableStringify([...nextPolicy.rules.values()]) === stableStringify([...priorityPolicy.rules.values()]));
    if (same) return false;
    priorityPolicy = nextPolicy;
    clearContexts('policy');
    return true;
  }

  function getMovementSignal(intersectionIdInput, movementIdInput) {
    assertActive();
    ensureDerived();
    const intersectionId = requireId(intersectionIdInput, 'intersectionId');
    const movementId = requireId(movementIdInput, 'movementId');
    counters.movementSignalQueries++;
    if (!latestFrame) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_OBSERVATION,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
      });
    }
    const freshness = checkStaleAgainstTick(currentTick);
    if (!freshness.ok) {
      counters.staleQueries++;
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: freshness.reason,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
        intersectionId,
        movementId,
      });
    }
    return evaluateMovementSignal(intersectionId, movementId, visibleFrame);
  }

  function getSignal(actorIdInput, request) {
    assertActive();
    const actorId = requireId(actorIdInput, 'actorId');
    ensureDerived();
    counters.signalQueries++;
    if (!latestFrame) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_OBSERVATION,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
      });
    }
    const freshness = checkStaleAgainstTick(currentTick);
    if (!freshness.ok) {
      if (freshness.reason === CONTEXT_REASON.FUTURE_TICK) counters.futureTickQueries++;
      else counters.staleQueries++;
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: freshness.reason,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
      });
    }
    const actor = lookupActor(visibleFrame, actorId);
    if (!actor) {
      return freezeSignalResult({
        status: 'UNKNOWN',
        reason: CONTEXT_REASON.MISSING_IDENTITY,
        state: CONTEXT_SIGNAL_STATE.UNKNOWN,
      });
    }
    return evaluateActorSignal(actor, visibleFrame, request);
  }

  function getPriorityRelation(intersectionIdInput, movementAInput, movementBInput, gapOptions = {}) {
    assertActive();
    const intersectionId = requireId(intersectionIdInput, 'intersectionId');
    const movementA = requireId(movementAInput, 'movementA');
    const movementB = requireId(movementBInput, 'movementB');
    checkKeys(gapOptions, ['subjectDistanceM', 'otherDistanceM', 'coverage'], 'priorityOptions');
    counters.priorityQueries++;
    let coverageOption = null;
    if (gapOptions.coverage !== undefined) {
      if (gapOptions.coverage !== CONTEXT_COVERAGE.COMPLETE
        && gapOptions.coverage !== CONTEXT_COVERAGE.LOCAL_ONLY) {
        throw new RangeError('priorityOptions.coverage: expected COMPLETE or LOCAL_ONLY');
      }
      coverageOption = gapOptions.coverage;
    }
    let subjectDistanceM = null;
    let otherDistanceM = null;
    if (gapOptions.subjectDistanceM !== undefined) {
      subjectDistanceM = requireFinite(gapOptions.subjectDistanceM, 'priorityOptions.subjectDistanceM', {
        min: -ROAD_CONTEXT_LIMITS.maxCoordinateM, max: ROAD_CONTEXT_LIMITS.maxCoordinateM,
      });
    }
    if (gapOptions.otherDistanceM !== undefined) {
      otherDistanceM = requireFinite(gapOptions.otherDistanceM, 'priorityOptions.otherDistanceM', {
        min: -ROAD_CONTEXT_LIMITS.maxCoordinateM, max: ROAD_CONTEXT_LIMITS.maxCoordinateM,
      });
    }
    const resolved = resolvePriorityRule(intersectionId, movementA, movementB);
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    let gap;
    if (coverageOption === CONTEXT_COVERAGE.COMPLETE
      && subjectDistanceM !== null && otherDistanceM !== null) {
      gap = freezeGap({
        status: 'OK',
        reason: CONTEXT_REASON.OK,
        coverage: CONTEXT_COVERAGE.COMPLETE,
        gapM: otherDistanceM - subjectDistanceM,
      });
    } else {
      gap = freezeGap({
        status: 'UNKNOWN',
        reason: coverageOption === CONTEXT_COVERAGE.COMPLETE
          ? CONTEXT_REASON.MISSING_DATUM
          : CONTEXT_REASON.LOCAL_ONLY,
        coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      });
    }
    return deepFreeze({
      status: resolved.status,
      reason: resolved.reason,
      relation: resolved.relation,
      intersectionId,
      movementIds: pair,
      priorityMovementId: resolved.priorityMovementId,
      sidecarVersion: priorityPolicy.versionId,
      coverage: gap.coverage,
      gap,
    });
  }

  function queryEntities(queryInput) {
    assertActive();
    if (!isPlainObject(queryInput)) throw new TypeError('query: expected a plain object');
    checkKeys(queryInput, ['centerM', 'radiusM', 'kinds', 'exclude'], 'query');
    counters.entityQueries++;
    const validation = normalizeContextQueryForIndex(queryInput);
    if (!latestFrame) return EMPTY;
    const freshness = checkStaleAgainstTick(currentTick);
    if (!freshness.ok) {
      counters.staleQueries++;
      return EMPTY;
    }
    const raw = queryIndexRaw(validation);
    const all = [...raw.vehicles, ...raw.obstacles, ...raw.zones];
    all.sort((a, b) => compareIds(a.id, b.id));
    return Object.freeze(all);
  }

  function validateQueryKinds(raw) {
    if (!Array.isArray(raw)) throw new TypeError('query.kinds: expected an array');
    const kinds = [];
    for (let i = 0; i < raw.length; i++) {
      const kind = raw[i];
      if (kind !== 'vehicle' && kind !== 'obstacle' && kind !== 'zone') {
        throw new RangeError(`query.kinds[${i}]: expected vehicle, obstacle or zone`);
      }
      if (kinds.includes(kind)) throw new RangeError(`query.kinds: duplicate kind "${kind}"`);
      kinds.push(kind);
    }
    return kinds;
  }

  function normalizeContextQueryForIndex(queryInput) {
    checkKeys(queryInput, ['centerM', 'radiusM', 'kinds', 'exclude'], 'query');
    if (!Array.isArray(queryInput.centerM) || queryInput.centerM.length !== 3) {
      throw new TypeError('query.centerM: expected [x, y, z]');
    }
    const centerM = requireVector3(queryInput.centerM, 'query.centerM');
    const radiusM = requireFinite(queryInput.radiusM, 'query.radiusM', {
      min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
    });
    const out = { centerM, radiusM };
    if (queryInput.kinds !== undefined) out.kinds = validateQueryKinds(queryInput.kinds);
    const rawExclude = [];
    if (queryInput.exclude !== undefined) {
      if (!Array.isArray(queryInput.exclude)) throw new TypeError('query.exclude: expected an array');
      for (let i = 0; i < queryInput.exclude.length; i++) {
        const entry = queryInput.exclude[i];
        if (typeof entry === 'string') {
          const id = requireId(entry, `query.exclude[${i}]`);
          rawExclude.push({ id, incarnation: null });
        } else {
          checkKeys(entry, ['id', 'incarnation'], `query.exclude[${i}]`);
          const id = requireId(entry.id, `query.exclude[${i}].id`);
          const incarnation = entry.incarnation === undefined
            ? null
            : requireInteger(entry.incarnation, `query.exclude[${i}].incarnation`);
          rawExclude.push({ id, incarnation });
        }
      }
    }
    ensureDerived();
    const indexExclude = [];
    for (const entry of rawExclude) {
      for (const kind of ['vehicle', 'obstacle', 'zone']) {
        const record = visibleByKindId[kind].get(entry.id);
        if (!record) continue;
        if (entry.incarnation !== null && record.incarnation !== entry.incarnation) continue;
        indexExclude.push({ id: internalIndexKey(kind, entry.id), incarnation: record.incarnation });
      }
    }
    out.exclude = indexExclude;
    return out;
  }

  function queryObstacles(actorOrQuery, optionsInput = {}) {
    assertActive();
    counters.obstacleQueries++;
    let centerM;
    let kinds = ['obstacle'];
    let radiusM = queryRadiusM;
    let exclude = [];
    if (typeof actorOrQuery === 'string') {
      const actorId = requireId(actorOrQuery, 'actorId');
      if (!isPlainObject(optionsInput)) {
        throw new TypeError('queryObstacles options: expected a plain object');
      }
      checkKeys(optionsInput, ['radiusM', 'kinds', 'exclude'], 'queryObstacles options');
      if (optionsInput.radiusM !== undefined) {
        radiusM = requireFinite(optionsInput.radiusM, 'queryObstacles.radiusM', {
          min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
        });
      }
      if (optionsInput.kinds !== undefined) kinds = optionsInput.kinds;
      if (optionsInput.exclude !== undefined) exclude = optionsInput.exclude;
      kinds = validateQueryKinds(kinds);
      if (!latestFrame) {
        return obstacleQueryResult({
          status: 'UNKNOWN', reason: CONTEXT_REASON.MISSING_OBSERVATION, centerM: null,
          radiusM, kinds, entities: EMPTY, completeness: emptyQueryCompleteness(),
        });
      }
      const freshness = checkStaleAgainstTick(currentTick);
      if (!freshness.ok) {
        if (freshness.reason === CONTEXT_REASON.FUTURE_TICK) counters.futureTickQueries++;
        else counters.staleQueries++;
        return obstacleQueryResult({
          status: 'UNKNOWN', reason: freshness.reason, centerM: null,
          radiusM, kinds, entities: EMPTY, completeness: emptyQueryCompleteness(),
        });
      }
      ensureDerived();
      const actor = lookupActor(visibleFrame, actorId);
      if (!actor) {
        return obstacleQueryResult({
          status: 'UNKNOWN', reason: CONTEXT_REASON.MISSING_IDENTITY, centerM: null,
          radiusM, kinds, entities: EMPTY, completeness: emptyQueryCompleteness(),
        });
      }
      centerM = actor.pos;
      exclude = [...exclude, { id: actor.id, incarnation: actor.incarnation }];
    } else if (isPlainObject(actorOrQuery)) {
      checkKeys(actorOrQuery, ['centerM', 'radiusM', 'kinds', 'exclude'], 'queryObstacles');
      centerM = requireVector3(actorOrQuery.centerM, 'queryObstacles.centerM');
      if (actorOrQuery.radiusM !== undefined) {
        radiusM = requireFinite(actorOrQuery.radiusM, 'queryObstacles.radiusM', {
          min: 0, max: ROAD_CONTEXT_LIMITS.maxRadiusM,
        });
      }
      if (actorOrQuery.kinds !== undefined) kinds = actorOrQuery.kinds;
      if (actorOrQuery.exclude !== undefined) exclude = actorOrQuery.exclude;
      kinds = validateQueryKinds(kinds);
      if (!latestFrame) {
        return obstacleQueryResult({
          status: 'UNKNOWN', reason: CONTEXT_REASON.MISSING_OBSERVATION, centerM,
          radiusM, kinds, entities: EMPTY, completeness: emptyQueryCompleteness(),
        });
      }
      const freshness = checkStaleAgainstTick(currentTick);
      if (!freshness.ok) {
        if (freshness.reason === CONTEXT_REASON.FUTURE_TICK) counters.futureTickQueries++;
        else counters.staleQueries++;
        return obstacleQueryResult({
          status: 'UNKNOWN', reason: freshness.reason, centerM,
          radiusM, kinds, entities: EMPTY, completeness: emptyQueryCompleteness(),
        });
      }
    } else {
      throw new TypeError('queryObstacles: expected an actor ID or { centerM, radiusM, kinds, exclude }');
    }
    const queryForIndex = normalizeContextQueryForIndex({
      centerM,
      radiusM,
      kinds,
      exclude,
    });
    const raw = queryIndexRaw(queryForIndex);
    const entities = [...raw.vehicles, ...raw.obstacles, ...raw.zones].sort(
      (a, b) => compareIds(a.id, b.id),
    );
    const requestedKinds = queryForIndex.kinds || ['vehicle', 'obstacle', 'zone'];
    const complete = requestedKinds.every((kind) => {
      if (kind === 'vehicle') return visibleFrame.completeness.vehicles === true;
      if (kind === 'obstacle') return visibleFrame.completeness.obstacles === true;
      return visibleFrame.completeness.zones === true;
    });
    return obstacleQueryResult({
      status: complete ? 'OK' : 'UNKNOWN',
      reason: complete ? CONTEXT_REASON.OK : CONTEXT_REASON.MISSING_OBSERVATION,
      centerM,
      radiusM,
      kinds: requestedKinds,
      entities,
      completeness: Object.freeze({
        vehicles: visibleFrame.completeness.vehicles === true,
        obstacles: visibleFrame.completeness.obstacles === true,
        zones: visibleFrame.completeness.zones === true,
      }),
    });
  }

  function emptyQueryCompleteness() {
    return Object.freeze({ vehicles: false, obstacles: false, zones: false });
  }

  function obstacleQueryResult(fields) {
    return deepFreeze({
      status: fields.status,
      reason: fields.reason,
      coverage: CONTEXT_COVERAGE.LOCAL_ONLY,
      centerM: fields.centerM,
      radiusM: fields.radiusM,
      kinds: Object.freeze([...(fields.kinds || ['obstacle'])]),
      entities: Object.freeze([...(fields.entities || [])]),
      count: fields.entities ? fields.entities.length : 0,
      completeness: fields.completeness || emptyQueryCompleteness(),
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearContexts('dispose');
    contextCache.clear();
    latestFrame = null;
    latestFingerprint = null;
    lastFactsKey = null;
    identityRegistry = new Map();
    tombstones = new Map();
    projectionById = new Map();
    laneRoster = new Map();
    visibleFrame = null;
    visibleByKindId = {
      vehicle: new Map(), obstacle: new Map(), zone: new Map(),
    };
    spatialIndex.dispose();
  }

  function stats() {
    ensureDerivedSafe();
    const indexStats = spatialIndex.stats();
    return deepFreeze({
      disposed,
      sessionId,
      worldEpoch: currentEpoch,
      tick: currentTick,
      mapId: mapInternals.map.mapId,
      graphVersion: mapInternals.graph.graphVersion,
      mapVersion: deterministicHash(mapInternals.mapFingerprint),
      priorityPolicyVersion: priorityPolicy.versionId,
      priorityPolicyKind: priorityPolicy.kind,
      decisionPeriodTicks,
      queryRadiusM,
      maxContextAgeTicks,
      contextCacheMaxAgeTicks: maxContextAgeTicks,
      blockedLaneCount: blockedLaneSet.size,
      frameTick: latestFrame ? latestFrame.tick : null,
      fingerprintLength: latestFingerprint ? latestFingerprint.length : 0,
      fingerprintHash: latestFingerprintHash,
      identityCount: identityRegistry.size,
      tombstoneCount: tombstones.size,
      cacheEntries: contextCache.size,
      maxCacheEntries: ROAD_CONTEXT_LIMITS.maxCachedContexts,
      projectionCacheEntries: projectionById.size,
      maxProjectionCacheEntries: ROAD_CONTEXT_LIMITS.maxLaneProjectionCacheEntries,
      framesPublished: counters.framesPublished,
      idempotentFrames: counters.idempotentFrames,
      contextBuilds: counters.contextBuilds,
      cacheHits: counters.contextCacheHits,
      cacheMisses: counters.contextCacheMisses,
      cacheEvictions: counters.contextCacheEvictions,
      cacheExpirations: counters.contextCacheExpirations,
      cacheEntriesInvalidated: counters.cacheEntriesInvalidated,
      futureTickQueries: counters.futureTickQueries,
      staleQueries: counters.staleQueries,
      entityQueries: counters.entityQueries,
      obstacleQueries: counters.obstacleQueries,
      signalQueries: counters.signalQueries,
      movementSignalQueries: counters.movementSignalQueries,
      priorityQueries: counters.priorityQueries,
      invalidations: Object.freeze({ ...counters.invalidations }),
      spatialIndex: indexStats,
    });
  }

  function ensureDerivedSafe() {
    if (disposed) return;
    try {
      ensureDerived();
    } catch {
      // Stats must stay readable even if derived state cannot be rebuilt.
    }
  }

  const api = {
    publish,
    buildFrame(input) {
      return publish(input);
    },
    update(input) {
      return publish(input);
    },
    getFrame,
    fingerprint,
    frameFingerprintHash,
    getContext,
    setTick,
    advanceToTick(tick) {
      return setTick(tick);
    },
    setMap,
    setWorldEpoch,
    advanceWorldEpoch(nextEpoch) {
      return setWorldEpoch(nextEpoch);
    },
    setBlockedLanes,
    blockedLanes,
    invalidate,
    setPriorityPolicy,
    getSignal,
    getMovementSignal,
    getPriorityRelation,
    priorityFor(intersectionId, movementA, movementB, gapOptions) {
      return getPriorityRelation(intersectionId, movementA, movementB, gapOptions);
    },
    queryEntities,
    query(queryInput) {
      return queryEntities(queryInput);
    },
    queryObstacles,
    stats,
    dispose,
    get graph() {
      return mapInternals.graph;
    },
    get map() {
      return mapInternals.map;
    },
    get mapId() {
      return mapInternals.map.mapId;
    },
    get graphVersion() {
      return mapInternals.graph.graphVersion;
    },
    get sessionId() {
      return sessionId;
    },
    get worldEpoch() {
      return currentEpoch;
    },
    get tick() {
      return currentTick;
    },
    get decisionPeriodTicks() {
      return decisionPeriodTicks;
    },
    get queryRadiusM() {
      return queryRadiusM;
    },
    get maxContextAgeTicks() {
      return maxContextAgeTicks;
    },
    get disposed() {
      return disposed;
    },
  };
  return Object.freeze(api);
}
