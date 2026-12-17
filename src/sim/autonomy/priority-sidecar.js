/**
 * Explicit map-derived priority sidecar and intersection priority/yield
 * observation evaluator (PBI 306, AUTOPILOT.md §7.6, TRAFFIC.md §3.3).
 *
 * Contract:
 * - `derivePriorityConflicts(map, { heightToleranceM? })` derives every
 *   geometrically incompatible movement pair from the real semantic map
 *   (`TURN` movement polylines, XZ intersection/overlap with vertical
 *   separation). Shared immediate entry points of movements from the same
 *   incoming lane and shared immediate exit points of movements to the same
 *   outgoing lane are not conflicts by themselves; crossings, merges and
 *   overlaps elsewhere are. Every conflict gets a stable `relationId` from
 *   `derivePriorityRelationId(intersectionId, movementA, movementB)`.
 * - `derivePrioritySidecar(map, { versionId, mapId?, intersections })` builds
 *   a strict schema-1 SI sidecar from the real map conflicts and authored
 *   policy. Every intersection with conflicts must be explicitly declared:
 *   `SIGNALIZED` emits `EQUAL` (`priorityMovementId: null`) for every conflict
 *   pair; `UNSIGNALIZED` requires an authored `approachOrder` (`['X','Z']` or
 *   `['Z','X']`, derived from real incoming-lane geometry) and explicit
 *   `straightBeforeTurn` boolean, ranking `(axis order, straight-before-turn
 *   when authored, lexical movement ID)`. No universal right-hand rule, street
 *   name, array order or scene-graph order is ever inferred.
 * - `validatePrioritySidecar(map, sidecar)` rejects omissions, duplicates,
 *   contradictions, foreign IDs, valid-but-not-conflicting pairs and every
 *   non-strict/extra/accessor field, returning the canonical frozen sidecar
 *   `{ schemaVersion: 1, units: 'SI', mapId, versionId, rules }` (also directly
 *   usable as the `priorityPolicy` sidecar for road-context).
 * - `createPrioritySidecar(map, sidecar, options?)` returns a frozen pure-CPU
 *   factory with conflict/priority queries (`conflicts`, `relationId`,
 *   `resolvePriority`, `movementRelations`) plus the stateful `observe(input)`
 *   evaluator. An observation is strict schema 1 / SI
 *   `{ schemaVersion: 1, units: 'SI', sessionId, worldEpoch, tick, subject,
 *   traffic, trafficComplete, discontinuity }`. Each actor is
 *   `{ vehicleId, incarnation, speedMps, active, observable, intersectionId,
 *   movementId, relations }` with intersection/movement either both known or
 *   both null; each relation is `{ relationId, distanceM, clearanceM }` with
 *   signed distance to conflict entry (positive before, `0` at entry/occupancy,
 *   negative after) and clearance covering the vehicle length to full exit.
 *   Relation IDs are the map-derived conflict relation IDs of that actor's
 *   movement. `observe` classifies each conflict pair's occupancy interval
 *   (`APPROACHING`, `OCCUPYING`, `STATIONARY`, `CLEARED`, `UNKNOWN`), resolves
 *   the priority from the sidecar, computes signed separation gaps
 *   `g = max(oEnter - cExit, cEnter - oExit)`, and reports closed reasons.
 *   `AVAILABLE` is marked `localPredictionOnly: true` /
 *   `drivingPermission: false` and is never driving permission. Incomplete
 *   coverage, unobservable actor, unknown route/distance or discontinuity masks
 *   every relevant gap to `UNKNOWN` after known pairs are evaluated in
 *   canonical order (actor-order independent). CLEARED conflict actors are
 *   excluded from gaps.
 * - Dwell: continuous stationary subject (`speed <= dwellSpeedMps`) before
 *   entry (`distance > 0`, within `dwellDistanceM`, exposed to a blocking
 *   priority conflict whose gap is below `minGapS`) emits one `YIELD_OBSERVED`
 *   after `dwellS` (default 0.25 s = 30 real 120 Hz intervals; legacy 15
 *   intervals at 60 Hz). One hold per vehicle; a change in the blocking
 *   conflict set, missing tick, discontinuity, route/clearance change or
 *   cumulative per-pair distance drift above `dwellDriftM` (default 0.01 m)
 *   resets the hold.
 * - `CROSSED_WITH_PRIORITY_EXPOSURE` needs two consecutive ticks with the same
 *   subject incarnation/route, subject displacement compatible with
 *   `max(speed) * tickDuration + displacementToleranceM` (default 0.05 m), the
 *   same priority actor identity/route/clearance on both ticks, and the
 *   subject crossing from before entry to entry/occupancy/cleared with the
 *   priority occupancy interval overlapping or within `minGapS`. Entry is
 *   linearly interpolated even when the subject is already CLEARED. Clearance/
 *   route change, missing tick, teleport, new actor or unknown coverage yields
 *   no event and a closed `UNKNOWN` exposure reason.
 * - Dwell/crossing evidence is physical context, not a legal verdict. Same-tick
 *   identical observations are idempotent with no new events; conflicting
 *   repeats and stale ticks throw before mutating history. History is per
 *   vehicle/incarnation/epoch with no hold inheritance. `forgetVehicle` keeps
 *   an incarnation tombstone; `advanceWorldEpoch(next)` requires a strictly
 *   increasing epoch and resets histories/tombstones; `dispose` is idempotent.
 * - Default caps: 128 live vehicles, 4096 identities per epoch, 128 traffic
 *   actors per observation, 4096 relation datums per observation (<= 128 per
 *   actor), canonical fingerprint <= 65536 code units; options may raise live/
 *   traffic actors up to 512 and fingerprint up to 131072. No LRU reopening of
 *   incarnations.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated; map,
 * sidecar, conflicts, queries, observations, relations, events and results are
 * deeply frozen; map heading zero is +X with positive heading toward +Z.
 * Exports: `createPrioritySidecar()`, `derivePriorityConflicts()`,
 * `derivePrioritySidecar()`, `validatePrioritySidecar()`,
 * `derivePriorityRelationId()`, `predictOccupationInterval()`,
 * `PRIORITY_SIDECAR_VERSION`, `PRIORITY_SIDECAR_SCHEMA_VERSION`,
 * `PRIORITY_SIDECAR_DEFAULTS`, `PRIORITY_SIDECAR_LIMITS`,
 * `PRIORITY_SIDECAR_STATUS`, `PRIORITY_SIDECAR_REASON`,
 * `PRIORITY_RESOLUTION_STATUS`, `PRIORITY_SIDECAR_RELATION`,
 * `PRIORITY_OCCUPATION_STATUS`, `PRIORITY_OCCUPATION_REASON`,
 * `PRIORITY_GAP_STATUS`, `PRIORITY_GAP_REASON`, `PRIORITY_MASK_REASON`,
 * `PRIORITY_EVENT_TYPES`, `PRIORITY_EXPOSURE_STATUS`,
 * `PRIORITY_EXPOSURE_REASON`.
 */
import { TICK_HZ } from '../events.js';
import { deterministicHash, validateMapData } from './semantic-map.js';

export const PRIORITY_SIDECAR_VERSION = '306-priority-sidecar-v1';
export const PRIORITY_SIDECAR_SCHEMA_VERSION = 1;

export const PRIORITY_SIDECAR_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  heightToleranceM: 1.5,
  minGapS: 2,
  horizonS: 10,
  dwellS: 0.25,
  dwellDistanceM: 3,
  dwellSpeedMps: 0.01,
  dwellDriftM: 0.01,
  displacementToleranceM: 0.05,
  maxActors: 128,
  maxTrafficActors: 128,
  maxFingerprintCodeUnits: 65536,
  straightMaxTurnRad: Math.PI / 4,
});

export const PRIORITY_SIDECAR_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxRules: 65536,
  maxIdLength: 256,
  maxVersionIdLength: 128,
  maxLiveVehicles: 512,
  maxTrafficActorsPerObservation: 512,
  maxDatumsPerActor: 128,
  maxDatumsPerObservation: 4096,
  maxIdentitiesPerEpoch: 4096,
  maxFingerprintCodeUnits: 131072,
  minFingerprintCodeUnits: 1024,
  maxCoordinateM: 1_000_000,
  maxDistanceM: 100000,
  maxClearanceM: 100000,
  maxSpeedMps: 100,
  minGapS: Object.freeze({ default: 2, min: 0, max: 60 }),
  horizonS: Object.freeze({ default: 10, min: 0.1, max: 60 }),
  dwellS: Object.freeze({ default: 0.25, min: 0, max: 60 }),
  dwellDistanceM: Object.freeze({ default: 3, min: 0, max: 1000 }),
  dwellSpeedMps: Object.freeze({ default: 0.01, min: 0, max: 10 }),
  dwellDriftM: Object.freeze({ default: 0.01, min: 0, max: 10 }),
  displacementToleranceM: Object.freeze({ default: 0.05, min: 0, max: 10 }),
  heightToleranceM: Object.freeze({ default: 1.5, min: 0, max: 100 }),
  maxTimeS: 60,
});

export const PRIORITY_SIDECAR_STATUS = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNKNOWN: 'UNKNOWN',
  IDEMPOTENT: 'IDEMPOTENT',
});

export const PRIORITY_SIDECAR_REASON = Object.freeze({
  OK: 'OK',
  IDEMPOTENT: 'IDEMPOTENT',
  NO_CONFLICTS: 'NO_CONFLICTS',
});

export const PRIORITY_RESOLUTION_STATUS = Object.freeze({
  OK: 'OK',
  NONE: 'NONE',
  UNKNOWN: 'UNKNOWN',
});

export const PRIORITY_SIDECAR_RELATION = Object.freeze({
  PRIORITY: 'PRIORITY',
  EQUAL: 'EQUAL',
  NONE: 'NONE',
  UNKNOWN: 'UNKNOWN',
});

export const PRIORITY_OCCUPATION_STATUS = Object.freeze({
  APPROACHING: 'APPROACHING',
  OCCUPYING: 'OCCUPYING',
  STATIONARY: 'STATIONARY',
  CLEARED: 'CLEARED',
  UNKNOWN: 'UNKNOWN',
});

export const PRIORITY_OCCUPATION_REASON = Object.freeze({
  APPROACHING: 'APPROACHING',
  OCCUPYING: 'OCCUPYING',
  STATIONARY_BEFORE_ENTRY: 'STATIONARY_BEFORE_ENTRY',
  UNKNOWN_RELEASE: 'UNKNOWN_RELEASE',
  CLEARED: 'CLEARED',
  UNOBSERVABLE_ACTOR: 'UNOBSERVABLE_ACTOR',
  TIME_BOUND: 'TIME_BOUND',
});

export const PRIORITY_GAP_STATUS = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNKNOWN: 'UNKNOWN',
  EXCLUDED: 'EXCLUDED',
});

export const PRIORITY_GAP_REASON = Object.freeze({
  OK: 'OK',
  CLEARED: 'CLEARED',
  SUBJECT_CLEARED: 'SUBJECT_CLEARED',
  MISSING_DATUM: 'MISSING_DATUM',
  EQUAL_PRIORITY: 'EQUAL_PRIORITY',
  UNKNOWN_PRIORITY: 'UNKNOWN_PRIORITY',
  INDEFINITE_INTERVAL: 'INDEFINITE_INTERVAL',
  HORIZON_EXCEEDED: 'HORIZON_EXCEEDED',
  UNOBSERVABLE_ACTOR: 'UNOBSERVABLE_ACTOR',
  TIME_BOUND: 'TIME_BOUND',
  UNKNOWN_ROUTE: 'UNKNOWN_ROUTE',
  NOT_RESOLVED: 'NOT_RESOLVED',
});

export const PRIORITY_MASK_REASON = Object.freeze({
  INCOMPLETE_COVERAGE: 'INCOMPLETE_COVERAGE',
  DISCONTINUITY: 'DISCONTINUITY',
  UNOBSERVABLE_ACTOR: 'UNOBSERVABLE_ACTOR',
  MISSING_ROUTE: 'MISSING_ROUTE',
  UNKNOWN_ROUTE: 'UNKNOWN_ROUTE',
  MISSING_DATUM: 'MISSING_DATUM',
});

export const PRIORITY_EVENT_TYPES = Object.freeze({
  YIELD_OBSERVED: 'YIELD_OBSERVED',
  CROSSED_WITH_PRIORITY_EXPOSURE: 'CROSSED_WITH_PRIORITY_EXPOSURE',
});

export const PRIORITY_EXPOSURE_STATUS = Object.freeze({
  CROSSED: 'CROSSED',
  NONE: 'NONE',
  UNKNOWN: 'UNKNOWN',
});

export const PRIORITY_EXPOSURE_REASON = Object.freeze({
  PRIORITY_OCCUPANCY_WITHIN_GAP: 'PRIORITY_OCCUPANCY_WITHIN_GAP',
  NO_PRIORITY_EXPOSURE: 'NO_PRIORITY_EXPOSURE',
  PRIORITY_CLEARED: 'PRIORITY_CLEARED',
  UNKNOWN_COVERAGE: 'UNKNOWN_COVERAGE',
  MISSING_TICK: 'MISSING_TICK',
  TELEPORT: 'TELEPORT',
  CLEARANCE_CHANGED: 'CLEARANCE_CHANGED',
  ROUTE_CHANGED: 'ROUTE_CHANGED',
  NEW_ACTOR: 'NEW_ACTOR',
  INCONSISTENT_DISPLACEMENT: 'INCONSISTENT_DISPLACEMENT',
  INDEFINITE_PRIORITY_INTERVAL: 'INDEFINITE_PRIORITY_INTERVAL',
  HORIZON_EXCEEDED: 'HORIZON_EXCEEDED',
  MISSING_DATUM: 'MISSING_DATUM',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
});

const PRIORITY_REASON_ORDER = Object.freeze([
  PRIORITY_MASK_REASON.INCOMPLETE_COVERAGE,
  PRIORITY_MASK_REASON.DISCONTINUITY,
  PRIORITY_MASK_REASON.UNOBSERVABLE_ACTOR,
  PRIORITY_MASK_REASON.MISSING_ROUTE,
  PRIORITY_MASK_REASON.UNKNOWN_ROUTE,
  PRIORITY_MASK_REASON.MISSING_DATUM,
  PRIORITY_GAP_REASON.EQUAL_PRIORITY,
  PRIORITY_GAP_REASON.UNKNOWN_PRIORITY,
  PRIORITY_GAP_REASON.INDEFINITE_INTERVAL,
  PRIORITY_GAP_REASON.HORIZON_EXCEEDED,
  PRIORITY_GAP_REASON.TIME_BOUND,
  PRIORITY_GAP_REASON.UNOBSERVABLE_ACTOR,
  PRIORITY_GAP_REASON.UNKNOWN_ROUTE,
  PRIORITY_GAP_REASON.NOT_RESOLVED,
]);

const SIDECAR_KEYS = Object.freeze(['schemaVersion', 'units', 'mapId', 'versionId', 'rules']);
const RULE_KEYS = Object.freeze(['intersectionId', 'movementIds', 'priorityMovementId']);
const OBSERVATION_KEYS = Object.freeze([
  'schemaVersion', 'units', 'sessionId', 'worldEpoch', 'tick', 'subject', 'traffic',
  'trafficComplete', 'discontinuity',
]);
const ACTOR_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'speedMps', 'active', 'observable', 'intersectionId',
  'movementId', 'relations',
]);
const RELATION_KEYS = Object.freeze(['relationId', 'distanceM', 'clearanceM']);
const OPTION_KEYS = Object.freeze([
  'minGapS', 'horizonS', 'dwellS', 'dwellDistanceM', 'dwellSpeedMps', 'dwellDriftM',
  'displacementToleranceM', 'maxActors', 'maxTrafficActors', 'maxFingerprintCodeUnits',
]);
const DERIVE_OPTIONS_KEYS = Object.freeze(['heightToleranceM']);
const DERIVE_CONFIG_KEYS = Object.freeze(['versionId', 'mapId', 'intersections']);
const DERIVE_INTERSECTION_KEYS = Object.freeze([
  'intersectionId', 'kind', 'approachOrder', 'straightBeforeTurn',
]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const EPS = 1e-9;
const GEOM_EPS_M = 1e-6;
const PARALLEL_SIN_EPS = 1e-9;
const EMPTY = Object.freeze([]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlain(value) {
  if (!isPlainObject(value)) return null;
  if (Object.getOwnPropertySymbols(value).length) return null;
  const keys = Object.keys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function ownKeysStrict(object, path) {
  const keys = inspectPlain(object);
  if (keys === null) throw new TypeError(`${path}: expected a plain data object`);
  return keys;
}

function checkKeys(object, allowed, path) {
  const keys = ownKeysStrict(object, path);
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireKeys(object, required, path) {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      throw new TypeError(`${path}.${key}: missing required field`);
    }
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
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

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireId(value, path, max = PRIORITY_SIDECAR_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) throw new RangeError(`${path}: control characters are not allowed`);
  return value;
}

function requireInteger(value, path, { min = 0, max = MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return cleanZero(value);
}

function requireFinite(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return cleanZero(value);
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') throw new TypeError(`${path}: expected a boolean`);
  return value;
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

function resolveMap(mapInput) {
  if (mapInput && typeof mapInput === 'object' && mapInput.map
    && typeof mapInput.map === 'object' && mapInput.map.schemaVersion === 'autonomy-map-v1') {
    return validateMapData(mapInput.map);
  }
  return validateMapData(mapInput);
}

function encodeRelationPart(text) {
  return `${text.length}:${text}`;
}

/**
 * Stable relation ID for one movement conflict pair in an intersection. The
 * pair is canonicalized lexicographically, so argument order never changes the
 * ID.
 */
export function derivePriorityRelationId(intersectionId, movementA, movementB) {
  const intersection = requireId(intersectionId, 'derivePriorityRelationId.intersectionId');
  const a = requireId(movementA, 'derivePriorityRelationId.movementA');
  const b = requireId(movementB, 'derivePriorityRelationId.movementB', PRIORITY_SIDECAR_LIMITS.maxIdLength);
  if (a === b) throw new RangeError('derivePriorityRelationId: movement IDs must differ');
  const pair = a < b ? [a, b] : [b, a];
  const payload = [
    PRIORITY_SIDECAR_VERSION,
    encodeRelationPart(intersection),
    encodeRelationPart(pair[0]),
    encodeRelationPart(pair[1]),
  ].join('|');
  return `prio-${deterministicHash(payload)}`;
}

function collectMovements(map) {
  const intersectionIds = new Set(map.intersections.map((intersection) => intersection.id));
  const laneById = new Map(map.lanes.map((lane) => [lane.id, lane]));
  const movementsByIntersection = new Map();
  const movementByKey = new Map();
  for (const intersectionId of intersectionIds) movementsByIntersection.set(intersectionId, []);
  for (const connection of map.connections) {
    if (connection.kind !== 'TURN' || !connection.intersectionId || !connection.movement) continue;
    const movement = {
      intersectionId: connection.intersectionId,
      movementId: connection.movement.id,
      fromLaneId: connection.from,
      toLaneId: connection.to,
      points: connection.movement.points,
      fromLane: laneById.get(connection.from) || null,
      toLane: laneById.get(connection.to) || null,
    };
    const bucket = movementsByIntersection.get(connection.intersectionId);
    if (!bucket) continue;
    bucket.push(movement);
    movementByKey.set(`${connection.intersectionId}\u0000${connection.movement.id}`, movement);
  }
  const movements = [...movementByKey.values()];
  movements.sort((a, b) => compareIds(a.intersectionId, b.intersectionId) || compareIds(a.movementId, b.movementId));
  for (const bucket of movementsByIntersection.values()) {
    bucket.sort((a, b) => compareIds(a.movementId, b.movementId));
  }
  return { intersectionIds, laneById, movements, movementsByIntersection, movementByKey };
}

function dist2D(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}

function isIgnorableSharedEndpoint(px, pz, movA, movB, tol) {
  const aFirst = movA.points[0];
  const bFirst = movB.points[0];
  if (movA.fromLaneId === movB.fromLaneId
    && dist2D(px, pz, aFirst[0], aFirst[2]) <= tol
    && dist2D(px, pz, bFirst[0], bFirst[2]) <= tol) {
    return true;
  }
  const aLast = movA.points[movA.points.length - 1];
  const bLast = movB.points[movB.points.length - 1];
  if (movA.toLaneId === movB.toLaneId
    && dist2D(px, pz, aLast[0], aLast[2]) <= tol
    && dist2D(px, pz, bLast[0], bLast[2]) <= tol) {
    return true;
  }
  return false;
}

function pointAlong(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function segmentsConflict(movA, a0, a1, movB, b0, b1, heightToleranceM) {
  const ax0 = a0[0];
  const az0 = a0[2];
  const ax1 = a1[0];
  const az1 = a1[2];
  const bx0 = b0[0];
  const bz0 = b0[2];
  const bx1 = b1[0];
  const bz1 = b1[2];
  const rx = ax1 - ax0;
  const rz = az1 - az0;
  const sx = bx1 - bx0;
  const sz = bz1 - bz0;
  const rLen = Math.hypot(rx, rz);
  const sLen = Math.hypot(sx, sz);
  if (rLen <= GEOM_EPS_M || sLen <= GEOM_EPS_M) return false;
  const crossRS = rx * sz - rz * sx;
  const qpx = bx0 - ax0;
  const qpz = bz0 - az0;
  if (Math.abs(crossRS) > PARALLEL_SIN_EPS * rLen * sLen) {
    const tRaw = (qpx * sz - qpz * sx) / crossRS;
    const uRaw = (qpx * rz - qpz * rx) / crossRS;
    if (tRaw < -1e-9 || tRaw > 1 + 1e-9 || uRaw < -1e-9 || uRaw > 1 + 1e-9) return false;
    const t = Math.min(1, Math.max(0, tRaw));
    const u = Math.min(1, Math.max(0, uRaw));
    const yA = a0[1] + (a1[1] - a0[1]) * t;
    const yB = b0[1] + (b1[1] - b0[1]) * u;
    if (Math.abs(yA - yB) > heightToleranceM + EPS) return false;
    const ix = ax0 + rx * t;
    const iz = az0 + rz * t;
    return !isIgnorableSharedEndpoint(ix, iz, movA, movB, GEOM_EPS_M);
  }
  const collinearDistance = Math.abs(qpx * rz - qpz * rx) / rLen;
  if (collinearDistance > GEOM_EPS_M) return false;
  const rLenSq = rLen * rLen;
  const t0 = ((bx0 - ax0) * rx + (bz0 - az0) * rz) / rLenSq;
  const t1 = ((bx1 - ax0) * rx + (bz1 - az0) * rz) / rLenSq;
  let lo = Math.max(0, Math.min(t0, t1));
  let hi = Math.min(1, Math.max(t0, t1));
  if (lo > hi + 1e-9) return false;
  if (hi < lo) {
    const mid = Math.min(1, Math.max(0, (lo + hi) * 0.5));
    lo = mid;
    hi = mid;
  }
  const sLenSq = sLen * sLen;
  const candidates = [];
  if (hi - lo > 1e-9) {
    candidates.push(lo, hi, (lo + hi) * 0.5);
  } else {
    candidates.push((lo + hi) * 0.5);
  }
  for (const t of candidates) {
    const point = pointAlong(a0, a1, t);
    const uRaw = ((point[0] - bx0) * sx + (point[2] - bz0) * sz) / sLenSq;
    const u = Math.min(1, Math.max(0, uRaw));
    const yB = b0[1] + (b1[1] - b0[1]) * u;
    if (Math.abs(point[1] - yB) > heightToleranceM + EPS) continue;
    if (isIgnorableSharedEndpoint(point[0], point[2], movA, movB, GEOM_EPS_M)) continue;
    return true;
  }
  return false;
}

function movementBounds(points) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    if (point[0] < minX) minX = point[0];
    if (point[0] > maxX) maxX = point[0];
    if (point[2] < minZ) minZ = point[2];
    if (point[2] > maxZ) maxZ = point[2];
  }
  return { minX, maxX, minZ, maxZ };
}

function movementsConflict(movA, movB, heightToleranceM) {
  const boundsA = movementBounds(movA.points);
  const boundsB = movementBounds(movB.points);
  if (boundsA.maxX + GEOM_EPS_M < boundsB.minX || boundsB.maxX + GEOM_EPS_M < boundsA.minX
    || boundsA.maxZ + GEOM_EPS_M < boundsB.minZ || boundsB.maxZ + GEOM_EPS_M < boundsA.minZ) {
    return false;
  }
  for (let i = 0; i < movA.points.length - 1; i++) {
    const a0 = movA.points[i];
    const a1 = movA.points[i + 1];
    for (let j = 0; j < movB.points.length - 1; j++) {
      const b0 = movB.points[j];
      const b1 = movB.points[j + 1];
      if (segmentsConflict(movA, a0, a1, movB, b0, b1, heightToleranceM)) return true;
    }
  }
  return false;
}

const conflictCache = new WeakMap();

/**
 * Derive every geometrically incompatible movement conflict pair from the real
 * map. Returns a frozen canonical array sorted by intersection and movement IDs.
 */
export function derivePriorityConflicts(mapInput, options = {}) {
  const optionKeys = ownKeysStrict(options, 'derivePriorityConflicts options');
  for (const key of optionKeys) {
    if (!DERIVE_OPTIONS_KEYS.includes(key)) {
      throw new TypeError(`derivePriorityConflicts options: unknown field "${key}"`);
    }
  }
  const heightToleranceM = options.heightToleranceM === undefined
    ? PRIORITY_SIDECAR_DEFAULTS.heightToleranceM
    : requireFinite(options.heightToleranceM, 'derivePriorityConflicts options.heightToleranceM', {
      min: PRIORITY_SIDECAR_LIMITS.heightToleranceM.min,
      max: PRIORITY_SIDECAR_LIMITS.heightToleranceM.max,
    });
  const map = resolveMap(mapInput);
  let byTolerance = conflictCache.get(map);
  if (byTolerance && byTolerance.has(heightToleranceM)) return byTolerance.get(heightToleranceM);
  const internals = collectMovements(map);
  const conflicts = [];
  const intersectionIds = [...internals.intersectionIds].sort(compareIds);
  for (const intersectionId of intersectionIds) {
    const bucket = internals.movementsByIntersection.get(intersectionId) || EMPTY;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const movA = bucket[i];
        const movB = bucket[j];
        if (!movementsConflict(movA, movB, heightToleranceM)) continue;
        const movementIds = movA.movementId < movB.movementId
          ? [movA.movementId, movB.movementId]
          : [movB.movementId, movA.movementId];
        conflicts.push(Object.freeze({
          intersectionId,
          movementIds: Object.freeze(movementIds),
          relationId: derivePriorityRelationId(intersectionId, movementIds[0], movementIds[1]),
        }));
      }
    }
  }
  conflicts.sort((a, b) => (
    compareIds(a.intersectionId, b.intersectionId)
    || compareIds(a.movementIds[0], b.movementIds[0])
    || compareIds(a.movementIds[1], b.movementIds[1])
  ));
  const frozen = Object.freeze(conflicts);
  if (!byTolerance) {
    byTolerance = new Map();
    conflictCache.set(map, byTolerance);
  }
  byTolerance.set(heightToleranceM, frozen);
  return frozen;
}

function lastNonZeroXZVectorFromLane(lane) {
  if (!lane || !Array.isArray(lane.points)) return null;
  for (let i = lane.points.length - 1; i > 0; i--) {
    const a = lane.points[i - 1];
    const b = lane.points[i];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > GEOM_EPS_M) return [dx, dz];
  }
  return null;
}

function movementStartVector(movement) {
  const laneVector = lastNonZeroXZVectorFromLane(movement.fromLane);
  if (laneVector) return laneVector;
  for (let i = 0; i < movement.points.length - 1; i++) {
    const a = movement.points[i];
    const b = movement.points[i + 1];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > GEOM_EPS_M) return [dx, dz];
  }
  return null;
}

function movementEndVector(movement) {
  for (let i = movement.points.length - 1; i > 0; i--) {
    const a = movement.points[i - 1];
    const b = movement.points[i];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > GEOM_EPS_M) return [dx, dz];
  }
  return null;
}

function movementApproachAxis(movement) {
  const vector = movementStartVector(movement);
  if (!vector) {
    throw new RangeError(
      `movement "${movement.movementId}": cannot derive approach axis from horizontal geometry`,
    );
  }
  return Math.abs(vector[0]) >= Math.abs(vector[1]) ? 'X' : 'Z';
}

function movementIsStraight(movement) {
  const start = movementStartVector(movement);
  const end = movementEndVector(movement);
  if (!start || !end) {
    throw new RangeError(
      `movement "${movement.movementId}": cannot classify straight/turn from horizontal geometry`,
    );
  }
  const startLen = Math.hypot(start[0], start[1]);
  const endLen = Math.hypot(end[0], end[1]);
  const dot = (start[0] * end[0] + start[1] * end[1]) / (startLen * endLen);
  const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
  return angle <= PRIORITY_SIDECAR_DEFAULTS.straightMaxTurnRad + 1e-9;
}

function normalizeApproachOrder(value, path) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${path}: expected an array with two axes ["X","Z"] or ["Z","X"]`);
  }
  const seen = new Set();
  const order = [];
  for (let i = 0; i < value.length; i++) {
    const axis = value[i];
    if (axis !== 'X' && axis !== 'Z') {
      throw new RangeError(`${path}[${i}]: expected "X" or "Z"`);
    }
    if (seen.has(axis)) throw new RangeError(`${path}: duplicate axis "${axis}"`);
    seen.add(axis);
    order.push(axis);
  }
  return order;
}

function compareMovementRank(rankA, rankB) {
  if (rankA.axisIndex !== rankB.axisIndex) return rankA.axisIndex - rankB.axisIndex;
  if (rankA.straightIndex !== rankB.straightIndex) return rankA.straightIndex - rankB.straightIndex;
  return compareIds(rankA.movementId, rankB.movementId);
}

/**
 * Derive an explicit priority sidecar from the real map conflicts and authored
 * intersection policies. Every intersection that has at least one geometric
 * movement conflict must be declared; there is no implicit right-hand rule.
 */
export function derivePrioritySidecar(mapInput, configInput) {
  const map = resolveMap(mapInput);
  const configKeys = checkKeys(configInput, DERIVE_CONFIG_KEYS, 'derivePrioritySidecar config');
  requireKeys(configInput, ['versionId', 'intersections'], 'derivePrioritySidecar config');
  void configKeys;
  const versionId = requireId(
    configInput.versionId,
    'derivePrioritySidecar config.versionId',
    PRIORITY_SIDECAR_LIMITS.maxVersionIdLength,
  );
  if (configInput.mapId !== undefined) {
    const mapId = requireId(configInput.mapId, 'derivePrioritySidecar config.mapId');
    if (mapId !== map.mapId) {
      throw new RangeError('derivePrioritySidecar config.mapId: must match the map');
    }
  }
  if (!Array.isArray(configInput.intersections)) {
    throw new TypeError('derivePrioritySidecar config.intersections: expected an array');
  }
  const internals = collectMovements(map);
  const policyByIntersection = new Map();
  for (let i = 0; i < configInput.intersections.length; i++) {
    const raw = configInput.intersections[i];
    const path = `derivePrioritySidecar config.intersections[${i}]`;
    const keys = checkKeys(raw, DERIVE_INTERSECTION_KEYS, path);
    if (!keys.includes('intersectionId') || !keys.includes('kind')) {
      throw new TypeError(`${path}: expected intersectionId and kind`);
    }
    const intersectionId = requireId(raw.intersectionId, `${path}.intersectionId`);
    if (!internals.intersectionIds.has(intersectionId)) {
      throw new RangeError(`${path}.intersectionId: unknown intersection "${intersectionId}"`);
    }
    if (policyByIntersection.has(intersectionId)) {
      throw new RangeError(`${path}.intersectionId: duplicate policy for "${intersectionId}"`);
    }
    if (raw.kind === 'SIGNALIZED') {
      for (const key of keys) {
        if (key !== 'intersectionId' && key !== 'kind') {
          throw new TypeError(`${path}.${key}: SIGNALIZED intersections do not take an approach order`);
        }
      }
      policyByIntersection.set(intersectionId, Object.freeze({ kind: 'SIGNALIZED' }));
    } else if (raw.kind === 'UNSIGNALIZED') {
      if (!hasOwn(raw, 'approachOrder')) {
        throw new TypeError(`${path}.approachOrder: missing required field`);
      }
      if (!hasOwn(raw, 'straightBeforeTurn')) {
        throw new TypeError(`${path}.straightBeforeTurn: missing required field`);
      }
      const approachOrder = normalizeApproachOrder(raw.approachOrder, `${path}.approachOrder`);
      const straightBeforeTurn = requireBoolean(raw.straightBeforeTurn, `${path}.straightBeforeTurn`);
      policyByIntersection.set(intersectionId, Object.freeze({
        kind: 'UNSIGNALIZED',
        approachOrder: Object.freeze(approachOrder),
        straightBeforeTurn,
      }));
    } else {
      throw new RangeError(`${path}.kind: expected SIGNALIZED or UNSIGNALIZED`);
    }
  }
  const conflicts = derivePriorityConflicts(map);
  const rankByMovement = new Map();
  const rankFor = (movement) => {
    const key = `${movement.intersectionId}\u0000${movement.movementId}`;
    const cached = rankByMovement.get(key);
    if (cached) return cached;
    const policy = policyByIntersection.get(movement.intersectionId);
    const axis = movementApproachAxis(movement);
    const axisIndex = policy && policy.kind === 'UNSIGNALIZED'
      ? policy.approachOrder.indexOf(axis)
      : 0;
    const straightIndex = policy && policy.kind === 'UNSIGNALIZED' && policy.straightBeforeTurn
      ? (movementIsStraight(movement) ? 0 : 1)
      : 0;
    const rank = { axisIndex, straightIndex, movementId: movement.movementId };
    rankByMovement.set(key, rank);
    return rank;
  };
  const rules = [];
  for (const conflict of conflicts) {
    const policy = policyByIntersection.get(conflict.intersectionId);
    if (!policy) {
      throw new RangeError(
        `derivePrioritySidecar: missing authored policy for intersection "${conflict.intersectionId}"`,
      );
    }
    let priorityMovementId = null;
    if (policy.kind === 'UNSIGNALIZED') {
      const movementA = internals.movementByKey.get(`${conflict.intersectionId}\u0000${conflict.movementIds[0]}`);
      const movementB = internals.movementByKey.get(`${conflict.intersectionId}\u0000${conflict.movementIds[1]}`);
      const winner = compareMovementRank(rankFor(movementA), rankFor(movementB)) <= 0
        ? movementA.movementId
        : movementB.movementId;
      priorityMovementId = winner;
    }
    rules.push({
      intersectionId: conflict.intersectionId,
      movementIds: [conflict.movementIds[0], conflict.movementIds[1]],
      priorityMovementId,
    });
  }
  return validatePrioritySidecar(map, {
    schemaVersion: PRIORITY_SIDECAR_SCHEMA_VERSION,
    units: 'SI',
    mapId: map.mapId,
    versionId,
    rules,
  });
}

/**
 * Strictly validate a priority sidecar against the real map conflict pairs.
 * Returns the canonical, deeply frozen sidecar or throws before returning.
 */
export function validatePrioritySidecar(mapInput, sidecarInput, options = {}) {
  const map = resolveMap(mapInput);
  const optionKeys = ownKeysStrict(options, 'validatePrioritySidecar options');
  for (const key of optionKeys) {
    if (!DERIVE_OPTIONS_KEYS.includes(key)) {
      throw new TypeError(`validatePrioritySidecar options: unknown field "${key}"`);
    }
  }
  const heightToleranceM = options.heightToleranceM === undefined
    ? PRIORITY_SIDECAR_DEFAULTS.heightToleranceM
    : requireFinite(options.heightToleranceM, 'validatePrioritySidecar options.heightToleranceM', {
      min: PRIORITY_SIDECAR_LIMITS.heightToleranceM.min,
      max: PRIORITY_SIDECAR_LIMITS.heightToleranceM.max,
    });
  const keys = checkKeys(sidecarInput, SIDECAR_KEYS, 'sidecar');
  requireKeys(sidecarInput, SIDECAR_KEYS, 'sidecar');
  for (const key of keys) {
    if (!SIDECAR_KEYS.includes(key)) throw new TypeError(`sidecar: unknown field "${key}"`);
  }
  if (sidecarInput.schemaVersion !== PRIORITY_SIDECAR_SCHEMA_VERSION) {
    throw new RangeError(`sidecar.schemaVersion: expected ${PRIORITY_SIDECAR_SCHEMA_VERSION}`);
  }
  if (sidecarInput.units !== 'SI') throw new RangeError('sidecar.units: expected "SI"');
  const mapId = requireId(sidecarInput.mapId, 'sidecar.mapId');
  if (mapId !== map.mapId) {
    throw new RangeError('sidecar.mapId: must match the map mapId');
  }
  const versionId = requireId(
    sidecarInput.versionId,
    'sidecar.versionId',
    PRIORITY_SIDECAR_LIMITS.maxVersionIdLength,
  );
  if (!Array.isArray(sidecarInput.rules)) {
    throw new TypeError('sidecar.rules: expected an array');
  }
  if (sidecarInput.rules.length > PRIORITY_SIDECAR_LIMITS.maxRules) {
    throw new RangeError(`sidecar.rules: exceeds ${PRIORITY_SIDECAR_LIMITS.maxRules} rules`);
  }
  const internals = collectMovements(map);
  const expected = derivePriorityConflicts(map, { heightToleranceM });
  const expectedByKey = new Map();
  for (const conflict of expected) {
    expectedByKey.set(
      `${conflict.intersectionId}\u0000${conflict.movementIds[0]}\u0000${conflict.movementIds[1]}`,
      conflict,
    );
  }
  const seen = new Set();
  const rules = [];
  for (let i = 0; i < sidecarInput.rules.length; i++) {
    const raw = sidecarInput.rules[i];
    const path = `sidecar.rules[${i}]`;
    checkKeys(raw, RULE_KEYS, path);
    requireKeys(raw, RULE_KEYS, path);
    const intersectionId = requireId(raw.intersectionId, `${path}.intersectionId`);
    if (!internals.intersectionIds.has(intersectionId)) {
      throw new RangeError(`${path}.intersectionId: unknown intersection "${intersectionId}"`);
    }
    if (!Array.isArray(raw.movementIds) || raw.movementIds.length !== 2) {
      throw new TypeError(`${path}.movementIds: expected exactly two movement IDs`);
    }
    const movementA = requireId(raw.movementIds[0], `${path}.movementIds[0]`);
    const movementB = requireId(raw.movementIds[1], `${path}.movementIds[1]`);
    if (movementA === movementB) throw new RangeError(`${path}.movementIds: must differ`);
    if (!internals.movementByKey.has(`${intersectionId}\u0000${movementA}`)
      || !internals.movementByKey.has(`${intersectionId}\u0000${movementB}`)) {
      throw new RangeError(`${path}.movementIds: foreign movement for intersection "${intersectionId}"`);
    }
    let priorityMovementId = null;
    if (raw.priorityMovementId !== null) {
      if (typeof raw.priorityMovementId !== 'string') {
        throw new TypeError(`${path}.priorityMovementId: expected a movement ID or null`);
      }
      priorityMovementId = requireId(raw.priorityMovementId, `${path}.priorityMovementId`);
      if (priorityMovementId !== movementA && priorityMovementId !== movementB) {
        throw new RangeError(`${path}.priorityMovementId: must be one of movementIds or null`);
      }
    }
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    const key = `${intersectionId}\u0000${pair[0]}\u0000${pair[1]}`;
    if (seen.has(key)) {
      throw new RangeError(`${path}: duplicate or contradictory priority rule for conflict pair`);
    }
    if (!expectedByKey.has(key)) {
      throw new RangeError(`${path}: movement pair "${pair[0]}" / "${pair[1]}" is not a geometrically conflicting pair`);
    }
    seen.add(key);
    rules.push(Object.freeze({
      intersectionId,
      movementIds: Object.freeze(pair),
      priorityMovementId,
    }));
  }
  for (const conflict of expected) {
    const key = `${conflict.intersectionId}\u0000${conflict.movementIds[0]}\u0000${conflict.movementIds[1]}`;
    if (!seen.has(key)) {
      throw new RangeError(
        `sidecar.rules: missing rule for conflict pair "${conflict.movementIds[0]}" / "${conflict.movementIds[1]}" in "${conflict.intersectionId}"`,
      );
    }
  }
  rules.sort((a, b) => (
    compareIds(a.intersectionId, b.intersectionId)
    || compareIds(a.movementIds[0], b.movementIds[0])
    || compareIds(a.movementIds[1], b.movementIds[1])
  ));
  return deepFreeze({
    schemaVersion: PRIORITY_SIDECAR_SCHEMA_VERSION,
    units: 'SI',
    mapId,
    versionId,
    rules,
  });
}

/**
 * Predict the conflict occupancy interval of one actor from real signed
 * distance, clearance and speed facts. `distanceM` is positive before conflict
 * entry and negative after entry; `clearanceM` covers the vehicle length to
 * full exit. Non-active or zero-speed actors before entry are `STATIONARY`
 * with null times; an occupying actor has entry `0` and null exit when release
 * timing is unknown. No fabricated timing is produced.
 */
export function predictOccupationInterval(facts) {
  const keys = checkKeys(facts, ['distanceM', 'clearanceM', 'speedMps', 'active'], 'occupation facts');
  requireKeys(facts, ['distanceM', 'clearanceM', 'speedMps', 'active'], 'occupation facts');
  void keys;
  const distanceM = requireFinite(facts.distanceM, 'occupation facts.distanceM', {
    min: -PRIORITY_SIDECAR_LIMITS.maxDistanceM,
    max: PRIORITY_SIDECAR_LIMITS.maxDistanceM,
  });
  const clearanceM = requireFinite(facts.clearanceM, 'occupation facts.clearanceM', {
    min: 0,
    max: PRIORITY_SIDECAR_LIMITS.maxClearanceM,
  });
  const speedMps = requireFinite(facts.speedMps, 'occupation facts.speedMps', {
    min: 0,
    max: PRIORITY_SIDECAR_LIMITS.maxSpeedMps,
  });
  const active = requireBoolean(facts.active, 'occupation facts.active');
  const make = (status, reason, enterS, exitS) => deepFreeze({
    status,
    reason,
    enterS: enterS === null ? null : cleanZero(enterS),
    exitS: exitS === null ? null : cleanZero(exitS),
    distanceM,
    clearanceM,
    speedMps,
    active,
  });
  if (distanceM <= -clearanceM) {
    return make(PRIORITY_OCCUPATION_STATUS.CLEARED, PRIORITY_OCCUPATION_REASON.CLEARED, null, null);
  }
  if (distanceM > 0) {
    if (!active || speedMps <= 0) {
      return make(
        PRIORITY_OCCUPATION_STATUS.STATIONARY,
        PRIORITY_OCCUPATION_REASON.STATIONARY_BEFORE_ENTRY,
        null,
        null,
      );
    }
    const enterS = distanceM / speedMps;
    const exitS = (distanceM + clearanceM) / speedMps;
    if (!Number.isFinite(enterS) || !Number.isFinite(exitS)
      || enterS < 0 || exitS < enterS || exitS > PRIORITY_SIDECAR_LIMITS.maxTimeS) {
      return make(PRIORITY_OCCUPATION_STATUS.UNKNOWN, PRIORITY_OCCUPATION_REASON.TIME_BOUND, null, null);
    }
    return make(PRIORITY_OCCUPATION_STATUS.APPROACHING, PRIORITY_OCCUPATION_REASON.APPROACHING, enterS, exitS);
  }
  if (!active || speedMps <= 0) {
    return make(PRIORITY_OCCUPATION_STATUS.OCCUPYING, PRIORITY_OCCUPATION_REASON.UNKNOWN_RELEASE, 0, null);
  }
  const remainingM = clearanceM + distanceM;
  const exitS = remainingM / speedMps;
  if (!Number.isFinite(exitS) || exitS < 0 || exitS > PRIORITY_SIDECAR_LIMITS.maxTimeS) {
    return make(PRIORITY_OCCUPATION_STATUS.UNKNOWN, PRIORITY_OCCUPATION_REASON.TIME_BOUND, null, null);
  }
  return make(PRIORITY_OCCUPATION_STATUS.OCCUPYING, PRIORITY_OCCUPATION_REASON.OCCUPYING, 0, exitS);
}

function normalizeOptionNumber(options, key, limits) {
  if (options[key] === undefined) return PRIORITY_SIDECAR_DEFAULTS[key];
  return requireFinite(options[key], `createPrioritySidecar options.${key}`, {
    min: limits.min,
    max: limits.max,
  });
}

function normalizeOptionInteger(options, key, limits) {
  if (options[key] === undefined) return PRIORITY_SIDECAR_DEFAULTS[key];
  return requireInteger(options[key], `createPrioritySidecar options.${key}`, {
    min: limits.min,
    max: limits.max,
  });
}

/**
 * Create a validated priority sidecar factory with deterministic observation
 * evaluation, conflict/priority queries and bounded per-vehicle history.
 */
export function createPrioritySidecar(mapInput, sidecarInput, options = {}) {
  const optionKeys = ownKeysStrict(options, 'createPrioritySidecar options');
  for (const key of optionKeys) {
    if (!OPTION_KEYS.includes(key)) throw new TypeError(`createPrioritySidecar options: unknown field "${key}"`);
  }
  const minGapS = normalizeOptionNumber(options, 'minGapS', PRIORITY_SIDECAR_LIMITS.minGapS);
  const horizonS = normalizeOptionNumber(options, 'horizonS', PRIORITY_SIDECAR_LIMITS.horizonS);
  const dwellS = normalizeOptionNumber(options, 'dwellS', PRIORITY_SIDECAR_LIMITS.dwellS);
  const dwellDistanceM = normalizeOptionNumber(options, 'dwellDistanceM', PRIORITY_SIDECAR_LIMITS.dwellDistanceM);
  const dwellSpeedMps = normalizeOptionNumber(options, 'dwellSpeedMps', PRIORITY_SIDECAR_LIMITS.dwellSpeedMps);
  const dwellDriftM = normalizeOptionNumber(options, 'dwellDriftM', PRIORITY_SIDECAR_LIMITS.dwellDriftM);
  const displacementToleranceM = normalizeOptionNumber(
    options,
    'displacementToleranceM',
    PRIORITY_SIDECAR_LIMITS.displacementToleranceM,
  );
  const maxActors = normalizeOptionInteger(options, 'maxActors', {
    min: 1,
    max: PRIORITY_SIDECAR_LIMITS.maxLiveVehicles,
  });
  const maxTrafficActors = normalizeOptionInteger(options, 'maxTrafficActors', {
    min: 1,
    max: PRIORITY_SIDECAR_LIMITS.maxTrafficActorsPerObservation,
  });
  let maxFingerprintCodeUnits = PRIORITY_SIDECAR_DEFAULTS.maxFingerprintCodeUnits;
  if (options.maxFingerprintCodeUnits !== undefined) {
    maxFingerprintCodeUnits = requireInteger(
      options.maxFingerprintCodeUnits,
      'createPrioritySidecar options.maxFingerprintCodeUnits',
      {
        min: PRIORITY_SIDECAR_LIMITS.minFingerprintCodeUnits,
        max: PRIORITY_SIDECAR_LIMITS.maxFingerprintCodeUnits,
      },
    );
  }

  const map = resolveMap(mapInput);
  const sidecar = validatePrioritySidecar(map, sidecarInput);
  const internals = collectMovements(map);
  const conflicts = derivePriorityConflicts(map);
  const conflictById = new Map(conflicts.map((conflict) => [conflict.relationId, conflict]));
  const conflictByMovementPair = new Map();
  for (const conflict of conflicts) {
    const key = `${conflict.intersectionId}\u0000${conflict.movementIds[0]}\u0000${conflict.movementIds[1]}`;
    conflictByMovementPair.set(key, conflict);
  }
  const ruleByConflictId = new Map();
  for (const rule of sidecar.rules) {
    const relationId = derivePriorityRelationId(rule.intersectionId, rule.movementIds[0], rule.movementIds[1]);
    if (!conflictById.has(relationId)) {
      throw new Error(`priority sidecar invariant: rule has no map conflict relation ${relationId}`);
    }
    ruleByConflictId.set(relationId, rule);
  }
  const relationsByMovement = new Map();
  for (const conflict of conflicts) {
    for (const movementId of conflict.movementIds) {
      const key = `${conflict.intersectionId}\u0000${movementId}`;
      let list = relationsByMovement.get(key);
      if (!list) {
        list = [];
        relationsByMovement.set(key, list);
      }
      list.push(conflict.relationId);
    }
  }
  for (const [key, list] of relationsByMovement) {
    relationsByMovement.set(key, Object.freeze([...list].sort(compareIds)));
  }

  let disposed = false;
  let currentSessionId = null;
  let currentEpoch = null;
  let globalTick = null;
  const live = new Map();
  const identities = new Set();
  const maxIncarnationByVehicle = new Map();
  const tombstones = new Map();
  const counters = {
    observations: 0,
    idempotentRepeats: 0,
    yieldObservedEvents: 0,
    crossedExposureEvents: 0,
    maskedObservations: 0,
    unknownObservations: 0,
  };

  function assertActive() {
    if (disposed) throw new Error('priority sidecar has been disposed');
  }

  function identityKey(vehicleId, incarnation) {
    return `${vehicleId}\u0000${incarnation}`;
  }

  function resolvePriorityInternal(intersectionId, movementA, movementB) {
    if (!internals.intersectionIds.has(intersectionId)) {
      return {
        status: PRIORITY_RESOLUTION_STATUS.UNKNOWN,
        reason: 'UNKNOWN_INTERSECTION',
        relation: PRIORITY_SIDECAR_RELATION.UNKNOWN,
        priorityMovementId: null,
        relationId: null,
        overlap: false,
      };
    }
    const keyA = `${intersectionId}\u0000${movementA}`;
    const keyB = `${intersectionId}\u0000${movementB}`;
    if (!internals.movementByKey.has(keyA) || !internals.movementByKey.has(keyB)) {
      return {
        status: PRIORITY_RESOLUTION_STATUS.UNKNOWN,
        reason: 'UNKNOWN_MOVEMENT',
        relation: PRIORITY_SIDECAR_RELATION.UNKNOWN,
        priorityMovementId: null,
        relationId: null,
        overlap: false,
      };
    }
    if (movementA === movementB) {
      return {
        status: PRIORITY_RESOLUTION_STATUS.NONE,
        reason: 'SAME_MOVEMENT',
        relation: PRIORITY_SIDECAR_RELATION.NONE,
        priorityMovementId: null,
        relationId: null,
        overlap: false,
      };
    }
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    const pairKey = `${intersectionId}\u0000${pair[0]}\u0000${pair[1]}`;
    const conflict = conflictByMovementPair.get(pairKey);
    if (!conflict) {
      return {
        status: PRIORITY_RESOLUTION_STATUS.NONE,
        reason: 'NO_GEOMETRIC_CONFLICT',
        relation: PRIORITY_SIDECAR_RELATION.NONE,
        priorityMovementId: null,
        relationId: null,
        overlap: false,
      };
    }
    const rule = ruleByConflictId.get(conflict.relationId);
    return {
      status: PRIORITY_RESOLUTION_STATUS.OK,
      reason: 'OK',
      relation: rule.priorityMovementId === null
        ? PRIORITY_SIDECAR_RELATION.EQUAL
        : PRIORITY_SIDECAR_RELATION.PRIORITY,
      priorityMovementId: rule.priorityMovementId,
      relationId: conflict.relationId,
      overlap: true,
    };
  }

  function resolvePriority(intersectionIdInput, movementAInput, movementBInput) {
    assertActive();
    const intersectionId = requireId(intersectionIdInput, 'resolvePriority.intersectionId');
    const movementA = requireId(movementAInput, 'resolvePriority.movementA');
    const movementB = requireId(movementBInput, 'resolvePriority.movementB');
    const resolved = resolvePriorityInternal(intersectionId, movementA, movementB);
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    const relationId = resolved.relationId
      ?? (internals.intersectionIds.has(intersectionId)
        && internals.movementByKey.has(`${intersectionId}\u0000${movementA}`)
        && internals.movementByKey.has(`${intersectionId}\u0000${movementB}`)
        && movementA !== movementB
        ? derivePriorityRelationId(intersectionId, pair[0], pair[1])
        : null);
    return deepFreeze({
      schemaVersion: PRIORITY_SIDECAR_VERSION,
      status: resolved.status,
      reason: resolved.reason,
      intersectionId,
      movementIds: Object.freeze(pair),
      relation: resolved.relation,
      priorityMovementId: resolved.priorityMovementId,
      relationId,
      overlap: resolved.overlap,
      sidecarVersion: sidecar.versionId,
      mapId: map.mapId,
    });
  }

  function relationIdFor(intersectionIdInput, movementAInput, movementBInput) {
    assertActive();
    const intersectionId = requireId(intersectionIdInput, 'relationIdFor.intersectionId');
    const movementA = requireId(movementAInput, 'relationIdFor.movementA');
    const movementB = requireId(movementBInput, 'relationIdFor.movementB');
    if (movementA === movementB) throw new RangeError('relationIdFor: movement IDs must differ');
    if (!internals.movementByKey.has(`${intersectionId}\u0000${movementA}`)
      || !internals.movementByKey.has(`${intersectionId}\u0000${movementB}`)) {
      throw new RangeError('relationIdFor: unknown intersection or movement');
    }
    const pair = movementA < movementB ? [movementA, movementB] : [movementB, movementA];
    return derivePriorityRelationId(intersectionId, pair[0], pair[1]);
  }

  function movementRelations(intersectionIdInput, movementIdInput) {
    assertActive();
    const intersectionId = requireId(intersectionIdInput, 'movementRelations.intersectionId');
    const movementId = requireId(movementIdInput, 'movementRelations.movementId');
    if (!internals.movementByKey.has(`${intersectionId}\u0000${movementId}`)) return EMPTY;
    const ids = relationsByMovement.get(`${intersectionId}\u0000${movementId}`) || EMPTY;
    const out = [];
    for (const relationId of ids) {
      const conflict = conflictById.get(relationId);
      const otherMovementId = conflict.movementIds[0] === movementId
        ? conflict.movementIds[1]
        : conflict.movementIds[0];
      const rule = ruleByConflictId.get(relationId);
      const selfHasPriority = rule.priorityMovementId === null
        ? null
        : rule.priorityMovementId === movementId;
      out.push(Object.freeze({
        relationId,
        intersectionId,
        movementId,
        otherMovementId,
        relation: rule.priorityMovementId === null
          ? PRIORITY_SIDECAR_RELATION.EQUAL
          : PRIORITY_SIDECAR_RELATION.PRIORITY,
        priorityMovementId: rule.priorityMovementId,
        selfHasPriority,
      }));
    }
    out.sort((a, b) => compareIds(a.otherMovementId, b.otherMovementId));
    return Object.freeze(out);
  }

  function normalizeActor(raw, path) {
    checkKeys(raw, ACTOR_KEYS, path);
    requireKeys(raw, ACTOR_KEYS, path);
    const vehicleId = requireId(raw.vehicleId, `${path}.vehicleId`);
    const incarnation = requireInteger(raw.incarnation, `${path}.incarnation`);
    const speedMps = requireFinite(raw.speedMps, `${path}.speedMps`, {
      min: 0,
      max: PRIORITY_SIDECAR_LIMITS.maxSpeedMps,
    });
    const active = requireBoolean(raw.active, `${path}.active`);
    const observable = requireBoolean(raw.observable, `${path}.observable`);
    const intersectionRaw = raw.intersectionId;
    const movementRaw = raw.movementId;
    if ((intersectionRaw === null) !== (movementRaw === null)) {
      throw new TypeError(`${path}: intersectionId and movementId must be both known or both null`);
    }
    let intersectionId = null;
    let movementId = null;
    if (intersectionRaw !== null) {
      intersectionId = requireId(intersectionRaw, `${path}.intersectionId`);
      movementId = requireId(movementRaw, `${path}.movementId`);
    }
    if (!Array.isArray(raw.relations)) {
      throw new TypeError(`${path}.relations: expected an array`);
    }
    if (raw.relations.length > PRIORITY_SIDECAR_LIMITS.maxDatumsPerActor) {
      throw new RangeError(`${path}.relations: exceeds ${PRIORITY_SIDECAR_LIMITS.maxDatumsPerActor} relation datums`);
    }
    if (intersectionId === null && raw.relations.length > 0) {
      throw new RangeError(`${path}.relations: a route-less actor must not carry conflict relation datums`);
    }
    const routeKnownInMap = intersectionId !== null
      && internals.intersectionIds.has(intersectionId)
      && internals.movementByKey.has(`${intersectionId}\u0000${movementId}`);
    const relationIdsForRoute = routeKnownInMap
      ? relationsByMovement.get(`${intersectionId}\u0000${movementId}`) || EMPTY
      : null;
    const relationSeen = new Set();
    const relations = [];
    for (let i = 0; i < raw.relations.length; i++) {
      const rel = raw.relations[i];
      const relPath = `${path}.relations[${i}]`;
      checkKeys(rel, RELATION_KEYS, relPath);
      requireKeys(rel, RELATION_KEYS, relPath);
      const relationId = requireId(rel.relationId, `${relPath}.relationId`);
      if (relationSeen.has(relationId)) {
        throw new RangeError(`${relPath}.relationId: duplicate relation "${relationId}"`);
      }
      relationSeen.add(relationId);
      if (relationIdsForRoute !== null && !relationIdsForRoute.includes(relationId)) {
        throw new RangeError(
          `${relPath}.relationId: "${relationId}" is not a map conflict relation for movement "${movementId}"`,
        );
      }
      const distanceM = requireFinite(rel.distanceM, `${relPath}.distanceM`, {
        min: -PRIORITY_SIDECAR_LIMITS.maxDistanceM,
        max: PRIORITY_SIDECAR_LIMITS.maxDistanceM,
      });
      const clearanceM = requireFinite(rel.clearanceM, `${relPath}.clearanceM`, {
        min: 0,
        max: PRIORITY_SIDECAR_LIMITS.maxClearanceM,
      });
      relations.push(Object.freeze({ relationId, distanceM, clearanceM }));
    }
    relations.sort((a, b) => compareIds(a.relationId, b.relationId));
    return Object.freeze({
      vehicleId,
      incarnation,
      speedMps,
      active,
      observable,
      intersectionId,
      movementId,
      routeKnownInMap,
      relations: Object.freeze(relations),
    });
  }

  function relationMap(actor) {
    const mapById = new Map();
    for (const relation of actor.relations) mapById.set(relation.relationId, relation);
    return mapById;
  }

  function routeKeyOf(actor) {
    return actor.intersectionId === null ? null : `${actor.intersectionId}\u0000${actor.movementId}`;
  }

  function intervalWithinHorizon(interval) {
    if (interval.status !== PRIORITY_OCCUPATION_STATUS.APPROACHING
      && interval.status !== PRIORITY_OCCUPATION_STATUS.OCCUPYING) return false;
    if (interval.enterS === null || interval.enterS < 0) return false;
    if (interval.exitS !== null && interval.exitS > horizonS + EPS) return false;
    return true;
  }

  function decodeInterval(relationDatum, actor, observable) {
    if (!relationDatum) {
      return deepFreeze({
        status: PRIORITY_OCCUPATION_STATUS.UNKNOWN,
        reason: PRIORITY_GAP_REASON.MISSING_DATUM,
        enterS: null,
        exitS: null,
        distanceM: null,
        clearanceM: null,
        speedMps: actor.speedMps,
        active: actor.active,
        observable,
        withinHorizon: false,
      });
    }
    if (!observable) {
      return deepFreeze({
        status: PRIORITY_OCCUPATION_STATUS.UNKNOWN,
        reason: PRIORITY_GAP_REASON.UNOBSERVABLE_ACTOR,
        enterS: null,
        exitS: null,
        distanceM: relationDatum.distanceM,
        clearanceM: relationDatum.clearanceM,
        speedMps: actor.speedMps,
        active: actor.active,
        observable,
        withinHorizon: false,
      });
    }
    const predicted = predictOccupationInterval({
      distanceM: relationDatum.distanceM,
      clearanceM: relationDatum.clearanceM,
      speedMps: actor.speedMps,
      active: actor.active,
    });
    return deepFreeze({
      status: predicted.status,
      reason: predicted.reason,
      enterS: predicted.enterS,
      exitS: predicted.exitS,
      distanceM: predicted.distanceM,
      clearanceM: predicted.clearanceM,
      speedMps: predicted.speedMps,
      active: predicted.active,
      observable: true,
      withinHorizon: intervalWithinHorizon(predicted),
    });
  }

  function computeGap(subjectInterval, otherInterval) {
    const base = { minGapS, horizonS };
    if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED) {
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.EXCLUDED,
        reason: PRIORITY_GAP_REASON.CLEARED,
        gapS: null,
      });
    }
    if (subjectInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED) {
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.EXCLUDED,
        reason: PRIORITY_GAP_REASON.SUBJECT_CLEARED,
        gapS: null,
      });
    }
    if (subjectInterval.status === PRIORITY_OCCUPATION_STATUS.UNKNOWN) {
      const reason = subjectInterval.reason === PRIORITY_GAP_REASON.MISSING_DATUM
        ? PRIORITY_GAP_REASON.MISSING_DATUM
        : subjectInterval.reason;
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.UNKNOWN,
        reason,
        gapS: null,
      });
    }
    if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.UNKNOWN) {
      const reason = otherInterval.reason === PRIORITY_GAP_REASON.MISSING_DATUM
        ? PRIORITY_GAP_REASON.MISSING_DATUM
        : otherInterval.reason;
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.UNKNOWN,
        reason,
        gapS: null,
      });
    }
    const subjectFinite = subjectInterval.enterS !== null && subjectInterval.exitS !== null;
    const otherFinite = otherInterval.enterS !== null && otherInterval.exitS !== null;
    if (!subjectFinite || !otherFinite) {
      // Blocking exposure for a stationary candidate is derived from the
      // priority actor's approach/occupancy, never from a fabricated launch.
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.UNKNOWN,
        reason: PRIORITY_GAP_REASON.INDEFINITE_INTERVAL,
        gapS: null,
      });
    }
    if (subjectInterval.exitS > horizonS + EPS || otherInterval.exitS > horizonS + EPS
      || subjectInterval.enterS > horizonS + EPS || otherInterval.enterS > horizonS + EPS) {
      return Object.freeze({
        ...base,
        status: PRIORITY_GAP_STATUS.UNKNOWN,
        reason: PRIORITY_GAP_REASON.HORIZON_EXCEEDED,
        gapS: null,
      });
    }
    const gapS = cleanZero(Math.max(
      otherInterval.enterS - subjectInterval.exitS,
      subjectInterval.enterS - otherInterval.exitS,
    ));
    return Object.freeze({
      ...base,
      status: PRIORITY_GAP_STATUS.AVAILABLE,
      reason: PRIORITY_GAP_REASON.OK,
      gapS,
    });
  }

  function computeBlocking(relationRecord, subjectInterval, otherInterval, globalMaskActive) {
    if (globalMaskActive) return false;
    if (relationRecord.relation !== PRIORITY_SIDECAR_RELATION.PRIORITY
      || relationRecord.priorityMovementId !== relationRecord.otherMovementId) {
      return false;
    }
    if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED
      || otherInterval.status === PRIORITY_OCCUPATION_STATUS.UNKNOWN) {
      return false;
    }
    if (subjectInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED) return false;
    if (relationRecord.gap.status === PRIORITY_GAP_STATUS.AVAILABLE) {
      return relationRecord.gap.gapS + EPS < minGapS;
    }
    if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING) return true;
    if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.APPROACHING
      && otherInterval.enterS !== null
      && otherInterval.exitS !== null
      && otherInterval.exitS <= horizonS + EPS
      && otherInterval.enterS < minGapS - EPS) {
      return true;
    }
    return false;
  }

  function pickPrimaryReason(reasons) {
    for (const candidate of PRIORITY_REASON_ORDER) {
      if (reasons.includes(candidate)) return candidate;
    }
    return reasons.length > 0 ? reasons[0] : PRIORITY_SIDECAR_REASON.OK;
  }

  function buildSnapshot(observation, subject, traffic, globalMaskReasons) {
    const trafficSnapshot = new Map();
    for (const actor of traffic) {
      const key = identityKey(actor.vehicleId, actor.incarnation);
      const actorRelations = new Map();
      for (const rel of actor.relations) actorRelations.set(rel.relationId, rel);
      trafficSnapshot.set(key, {
        vehicleId: actor.vehicleId,
        incarnation: actor.incarnation,
        routeKey: routeKeyOf(actor),
        intersectionId: actor.intersectionId,
        movementId: actor.movementId,
        observable: actor.observable,
        active: actor.active,
        speedMps: actor.speedMps,
        relations: actorRelations,
      });
    }
    const subjectRelationSnapshot = new Map();
    for (const rel of subject.relations) {
      subjectRelationSnapshot.set(rel.relationId, {
        distanceM: rel.distanceM,
        clearanceM: rel.clearanceM,
      });
    }
    return {
      tick: observation.tick,
      sessionId: observation.sessionId,
      worldEpoch: observation.worldEpoch,
      clean: globalMaskReasons.length === 0,
      maskReasons: [...globalMaskReasons],
      subject: {
        vehicleId: subject.vehicleId,
        incarnation: subject.incarnation,
        routeKey: routeKeyOf(subject),
        intersectionId: subject.intersectionId,
        movementId: subject.movementId,
        observable: subject.observable,
        active: subject.active,
        speedMps: subject.speedMps,
        relations: subjectRelationSnapshot,
      },
      traffic: trafficSnapshot,
      trafficComplete: observation.trafficComplete,
      discontinuity: observation.discontinuity,
    };
  }

  function evaluateExposureCandidates({ observation, subject, traffic, subjectRelations, currentRelations, currentClean, previous }) {
    const exposures = [];
    const events = [];
    if (!previous) return { exposures, events };
    if (previous.subject.vehicleId !== subject.vehicleId
      || previous.subject.incarnation !== subject.incarnation) {
      return { exposures, events };
    }
    const previousData = previous.observation;
    if (!previousData) return { exposures, events };
    const consecutive = previous.tick === observation.tick - 1;
    const currentTick = observation.tick;
    const dtSeconds = 1 / TICK_HZ;
    const currentRouteKey = routeKeyOf(subject);
    const trafficByKey = new Map();
    for (const actor of traffic) trafficByKey.set(identityKey(actor.vehicleId, actor.incarnation), actor);
    for (const relation of currentRelations) {
      if (relation.relation !== PRIORITY_SIDECAR_RELATION.PRIORITY) continue;
      if (relation.priorityMovementId !== relation.otherMovementId) continue;
      const relationId = relation.relationId;
      const prevSubjectRel = previousData.subject.relations.get(relationId) || null;
      if (!consecutive) {
        if (prevSubjectRel && prevSubjectRel.distanceM > 0 && relation.subjectInterval.distanceM !== null
          && relation.subjectInterval.distanceM <= 0) {
          exposures.push(Object.freeze({
            relationId,
            otherVehicleId: relation.otherVehicleId,
            otherIncarnation: relation.otherIncarnation,
            status: PRIORITY_EXPOSURE_STATUS.UNKNOWN,
            reason: PRIORITY_EXPOSURE_REASON.MISSING_TICK,
            emitted: false,
          }));
        }
        continue;
      }
      const currentSubjectRel = subjectRelations.get(relationId) || null;
      if (!prevSubjectRel || !currentSubjectRel) {
        if (prevSubjectRel && prevSubjectRel.distanceM > 0 && relation.subjectInterval.distanceM !== null
          && relation.subjectInterval.distanceM <= 0) {
          exposures.push(Object.freeze({
            relationId,
            otherVehicleId: relation.otherVehicleId,
            otherIncarnation: relation.otherIncarnation,
            status: PRIORITY_EXPOSURE_STATUS.UNKNOWN,
            reason: PRIORITY_EXPOSURE_REASON.MISSING_DATUM,
            emitted: false,
          }));
        }
        continue;
      }
      if (!(prevSubjectRel.distanceM > 0 && currentSubjectRel.distanceM <= 0)) continue;
      const exposureBase = {
        relationId,
        otherVehicleId: relation.otherVehicleId,
        otherIncarnation: relation.otherIncarnation,
        previousTick: previous.tick,
        tick: currentTick,
      };
      const unknown = (reason) => {
        exposures.push(Object.freeze({
          ...exposureBase,
          status: PRIORITY_EXPOSURE_STATUS.UNKNOWN,
          reason,
          emitted: false,
        }));
      };
      if (!currentClean || !previousData.clean) {
        unknown(PRIORITY_EXPOSURE_REASON.UNKNOWN_COVERAGE);
        continue;
      }
      if (previousData.subject.routeKey !== currentRouteKey) {
        unknown(PRIORITY_EXPOSURE_REASON.ROUTE_CHANGED);
        continue;
      }
      if (Math.abs(prevSubjectRel.clearanceM - currentSubjectRel.clearanceM) > EPS) {
        unknown(PRIORITY_EXPOSURE_REASON.CLEARANCE_CHANGED);
        continue;
      }
      let clearanceChanged = false;
      let displacementM = 0;
      let inconsistent = false;
      const crossingDelta = prevSubjectRel.distanceM - currentSubjectRel.distanceM;
      const currentSubjectRelationMap = subjectRelations;
      for (const [relId, currentRel] of currentSubjectRelationMap) {
        const prevRel = previousData.subject.relations.get(relId);
        if (!prevRel) continue;
        if (Math.abs(prevRel.clearanceM - currentRel.clearanceM) > EPS) {
          clearanceChanged = true;
          break;
        }
        const delta = prevRel.distanceM - currentRel.distanceM;
        const absDelta = Math.abs(delta);
        if (absDelta > displacementM) displacementM = absDelta;
        if (Math.abs(delta - crossingDelta) > displacementToleranceM + EPS) inconsistent = true;
      }
      if (clearanceChanged) {
        unknown(PRIORITY_EXPOSURE_REASON.CLEARANCE_CHANGED);
        continue;
      }
      if (inconsistent) {
        unknown(PRIORITY_EXPOSURE_REASON.INCONSISTENT_DISPLACEMENT);
        continue;
      }
      const maxSpeedMps = Math.max(previousData.subject.speedMps, subject.speedMps);
      if (displacementM > maxSpeedMps * dtSeconds + displacementToleranceM + EPS) {
        unknown(PRIORITY_EXPOSURE_REASON.TELEPORT);
        continue;
      }
      const prevTrafficEntry = previousData.traffic.get(
        identityKey(relation.otherVehicleId, relation.otherIncarnation),
      ) || null;
      if (!prevTrafficEntry) {
        unknown(PRIORITY_EXPOSURE_REASON.NEW_ACTOR);
        continue;
      }
      const currentOther = trafficByKey.get(identityKey(relation.otherVehicleId, relation.otherIncarnation)) || null;
      if (!currentOther) {
        unknown(PRIORITY_EXPOSURE_REASON.MISSING_DATUM);
        continue;
      }
      if (prevTrafficEntry.routeKey !== routeKeyOf(currentOther)) {
        unknown(PRIORITY_EXPOSURE_REASON.ROUTE_CHANGED);
        continue;
      }
      const prevOtherRel = prevTrafficEntry.relations.get(relationId) || null;
      const currentOtherRel = currentOther.relations.find((rel) => rel.relationId === relationId) || null;
      if (!prevOtherRel || !currentOtherRel) {
        unknown(PRIORITY_EXPOSURE_REASON.MISSING_DATUM);
        continue;
      }
      if (Math.abs(prevOtherRel.clearanceM - currentOtherRel.clearanceM) > EPS) {
        unknown(PRIORITY_EXPOSURE_REASON.CLEARANCE_CHANGED);
        continue;
      }
      const dPrev = prevSubjectRel.distanceM;
      const dCurr = currentSubjectRel.distanceM;
      const clearanceM = currentSubjectRel.clearanceM;
      const fraction = dPrev / (dPrev - dCurr);
      const entryOffsetS = -dtSeconds * (1 - fraction);
      const effectiveSpeedMps = (dPrev - dCurr) / dtSeconds;
      if (!(effectiveSpeedMps > 0)) {
        unknown(PRIORITY_EXPOSURE_REASON.TELEPORT);
        continue;
      }
      const exitOffsetS = entryOffsetS + clearanceM / effectiveSpeedMps;
      const emitCrossed = (priorityEnterS, priorityExitS, separationS, overlap) => {
        const event = deepFreeze({
          type: PRIORITY_EVENT_TYPES.CROSSED_WITH_PRIORITY_EXPOSURE,
          tick: currentTick,
          sessionId: observation.sessionId,
          worldEpoch: observation.worldEpoch,
          subject: { vehicleId: subject.vehicleId, incarnation: subject.incarnation },
          otherVehicleId: relation.otherVehicleId,
          otherIncarnation: relation.otherIncarnation,
          relationId,
          intersectionId: relation.intersectionId,
          subjectMovementId: relation.subjectMovementId,
          otherMovementId: relation.otherMovementId,
          priorityMovementId: relation.priorityMovementId,
          reason: PRIORITY_EXPOSURE_REASON.PRIORITY_OCCUPANCY_WITHIN_GAP,
          separationS,
          minGapS,
          horizonS,
          overlap,
          interpolatedEntryOffsetS: cleanZero(entryOffsetS),
          interpolatedExitOffsetS: cleanZero(exitOffsetS),
          priorityInterval: {
            enterS: priorityEnterS,
            exitS: priorityExitS,
          },
        });
        events.push(event);
        exposures.push(Object.freeze({
          ...exposureBase,
          status: PRIORITY_EXPOSURE_STATUS.CROSSED,
          reason: PRIORITY_EXPOSURE_REASON.PRIORITY_OCCUPANCY_WITHIN_GAP,
          separationS,
          overlap,
          emitted: true,
        }));
      };
      const otherInterval = relation.otherInterval;
      if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED) {
        exposures.push(Object.freeze({
          ...exposureBase,
          status: PRIORITY_EXPOSURE_STATUS.NONE,
          reason: PRIORITY_EXPOSURE_REASON.PRIORITY_CLEARED,
          emitted: false,
        }));
        continue;
      }
      if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.UNKNOWN) {
        unknown(
          otherInterval.reason === PRIORITY_OCCUPATION_REASON.TIME_BOUND
            ? PRIORITY_EXPOSURE_REASON.HORIZON_EXCEEDED
            : PRIORITY_EXPOSURE_REASON.MISSING_DATUM,
        );
        continue;
      }
      if (otherInterval.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING
        && otherInterval.enterS === 0
        && otherInterval.exitS === null) {
        // A stationary priority actor occupying the conflict now has a proven
        // overlap at the observation tick but no proven release time.
        if (exitOffsetS >= -EPS) {
          emitCrossed(0, null, 0, true);
        } else {
          unknown(PRIORITY_EXPOSURE_REASON.INDEFINITE_PRIORITY_INTERVAL);
        }
        continue;
      }
      if (otherInterval.status !== PRIORITY_OCCUPATION_STATUS.APPROACHING
        && otherInterval.status !== PRIORITY_OCCUPATION_STATUS.OCCUPYING) {
        unknown(PRIORITY_EXPOSURE_REASON.INDEFINITE_PRIORITY_INTERVAL);
        continue;
      }
      if (otherInterval.enterS === null || otherInterval.exitS === null) {
        unknown(PRIORITY_EXPOSURE_REASON.INDEFINITE_PRIORITY_INTERVAL);
        continue;
      }
      if (otherInterval.exitS > horizonS + EPS || otherInterval.enterS > horizonS + EPS) {
        unknown(PRIORITY_EXPOSURE_REASON.HORIZON_EXCEEDED);
        continue;
      }
      const separationS = cleanZero(Math.max(
        otherInterval.enterS - exitOffsetS,
        entryOffsetS - otherInterval.exitS,
      ));
      const overlap = !(exitOffsetS < otherInterval.enterS - EPS || otherInterval.exitS < entryOffsetS - EPS);
      if (separationS <= minGapS + EPS) {
        emitCrossed(otherInterval.enterS, otherInterval.exitS, separationS, overlap);
      } else {
        exposures.push(Object.freeze({
          ...exposureBase,
          status: PRIORITY_EXPOSURE_STATUS.NONE,
          reason: PRIORITY_EXPOSURE_REASON.NO_PRIORITY_EXPOSURE,
          separationS,
          overlap,
          emitted: false,
        }));
      }
    }
    return { exposures, events };
  }

  function evaluateDwell({ observation, subject, subjectRelations, relations, globalMaskActive, previous, events }) {
    const blocking = [];
    if (!globalMaskActive) {
      for (const relation of relations) {
        if (relation.blockingForSubject !== true) continue;
        if (relation.otherInterval.status === PRIORITY_OCCUPATION_STATUS.CLEARED) continue;
        blocking.push({
          relationId: relation.relationId,
          otherVehicleId: relation.otherVehicleId,
          otherIncarnation: relation.otherIncarnation,
        });
      }
    }
    blocking.sort((a, b) => (
      compareIds(a.relationId, b.relationId)
      || compareIds(a.otherVehicleId, b.otherVehicleId)
      || a.otherIncarnation - b.otherIncarnation
    ));
    const blockingKey = blocking.map(
      (item) => `${item.relationId}\u0000${item.otherVehicleId}\u0000${item.otherIncarnation}`,
    ).join('|');
    const stationary = subject.speedMps <= dwellSpeedMps + 1e-12;
    let beforeEntryAndNear = false;
    if (blocking.length > 0) {
      let allBeforeEntry = true;
      for (const item of blocking) {
        const rel = subjectRelations.get(item.relationId) || null;
        if (!rel || !(rel.distanceM > 0)) {
          allBeforeEntry = false;
          break;
        }
        if (rel.distanceM <= dwellDistanceM + EPS) beforeEntryAndNear = true;
      }
      if (!allBeforeEntry) beforeEntryAndNear = false;
    }
    const condition = !globalMaskActive && stationary && blocking.length > 0 && beforeEntryAndNear;
    let hold = null;
    if (condition) {
      const prevHold = previous && previous.hold ? previous.hold : null;
      const consecutive = previous && previous.tick === observation.tick - 1;
      const prevSubject = previous && previous.observation ? previous.observation.subject : null;
      const sameIdentity = prevSubject && prevSubject.vehicleId === subject.vehicleId
        && prevSubject.incarnation === subject.incarnation;
      let reset = false;
      let driftByRelation = {};
      let startedTick = observation.tick;
      let emitted = false;
      if (prevHold && consecutive && sameIdentity && prevHold.blockingKey === blockingKey) {
        startedTick = prevHold.startedTick;
        emitted = prevHold.emitted;
        for (const item of blocking) {
          const rel = subjectRelations.get(item.relationId) || null;
          const prevRel = prevSubject.relations.get(item.relationId) || null;
          const prevClearance = prevRel ? prevRel.clearanceM : null;
          if (!rel || !prevRel || Math.abs(prevClearance - rel.clearanceM) > EPS) {
            reset = true;
            break;
          }
          const cumulative = (prevHold.driftByRelation[item.relationId] || 0)
            + Math.abs(rel.distanceM - prevRel.distanceM);
          if (cumulative > dwellDriftM + 1e-12) {
            reset = true;
            break;
          }
          driftByRelation[item.relationId] = cumulative;
        }
      } else {
        reset = true;
      }
      if (reset) {
        startedTick = observation.tick;
        emitted = false;
        driftByRelation = {};
        for (const item of blocking) driftByRelation[item.relationId] = 0;
      }
      const elapsedS = cleanZero((observation.tick - startedTick) / TICK_HZ);
      if (!emitted && observation.tick > startedTick && elapsedS + 1e-9 >= dwellS) {
        emitted = true;
        events.push(deepFreeze({
          type: PRIORITY_EVENT_TYPES.YIELD_OBSERVED,
          tick: observation.tick,
          sessionId: observation.sessionId,
          worldEpoch: observation.worldEpoch,
          subject: { vehicleId: subject.vehicleId, incarnation: subject.incarnation },
          reason: 'BLOCKING_CONFLICT_DWELL',
          durationS: elapsedS,
          blockingConflicts: blocking,
        }));
      }
      hold = {
        blockingKey,
        blocking,
        startedTick,
        lastTick: observation.tick,
        elapsedS,
        emitted,
        driftByRelation,
      };
      return {
        hold,
        holdSummary: deepFreeze({
          blocking,
          startedTick,
          elapsedS,
          emitted,
          driftM: Object.freeze({ ...driftByRelation }),
        }),
      };
    }
    return { hold: null, holdSummary: null };
  }

  function observe(rawObservation) {
    assertActive();
    counters.observations += 1;
    const keys = checkKeys(rawObservation, OBSERVATION_KEYS, 'observation');
    requireKeys(rawObservation, OBSERVATION_KEYS, 'observation');
    void keys;
    if (rawObservation.schemaVersion !== PRIORITY_SIDECAR_SCHEMA_VERSION) {
      throw new RangeError(`observation.schemaVersion: expected ${PRIORITY_SIDECAR_SCHEMA_VERSION}`);
    }
    if (rawObservation.units !== 'SI') throw new RangeError('observation.units: expected "SI"');
    const sessionId = requireId(rawObservation.sessionId, 'observation.sessionId');
    const worldEpoch = requireInteger(rawObservation.worldEpoch, 'observation.worldEpoch');
    const tick = requireInteger(rawObservation.tick, 'observation.tick');
    const trafficComplete = requireBoolean(rawObservation.trafficComplete, 'observation.trafficComplete');
    const discontinuity = requireBoolean(rawObservation.discontinuity, 'observation.discontinuity');
    if (!Array.isArray(rawObservation.traffic)) {
      throw new TypeError('observation.traffic: expected an array');
    }
    if (rawObservation.traffic.length > maxTrafficActors) {
      throw new RangeError(`observation.traffic: exceeds ${maxTrafficActors} traffic actors`);
    }
    const subject = normalizeActor(rawObservation.subject, 'observation.subject');
    const traffic = [];
    const trafficIds = new Set();
    let totalDatums = subject.relations.length;
    for (let i = 0; i < rawObservation.traffic.length; i++) {
      const actor = normalizeActor(rawObservation.traffic[i], `observation.traffic[${i}]`);
      if (actor.vehicleId === subject.vehicleId) {
        throw new RangeError(`observation.traffic[${i}].vehicleId: duplicates subject "${subject.vehicleId}"`);
      }
      if (trafficIds.has(actor.vehicleId)) {
        throw new RangeError(`observation.traffic[${i}].vehicleId: duplicate vehicle "${actor.vehicleId}"`);
      }
      trafficIds.add(actor.vehicleId);
      totalDatums += actor.relations.length;
      if (totalDatums > PRIORITY_SIDECAR_LIMITS.maxDatumsPerObservation) {
        throw new RangeError(
          `observation: exceeds ${PRIORITY_SIDECAR_LIMITS.maxDatumsPerObservation} relation datums`,
        );
      }
      traffic.push(actor);
    }
    traffic.sort((a, b) => compareIds(a.vehicleId, b.vehicleId));
    const canonicalObservation = {
      schemaVersion: PRIORITY_SIDECAR_SCHEMA_VERSION,
      units: 'SI',
      sessionId,
      worldEpoch,
      tick,
      subject: canonicalActor(subject),
      traffic: traffic.map(canonicalActor),
      trafficComplete,
      discontinuity,
    };
    const canonicalFingerprint = stableStringify(canonicalObservation);
    if (canonicalFingerprint.length > maxFingerprintCodeUnits) {
      throw new RangeError(`observation: canonical fingerprint exceeds ${maxFingerprintCodeUnits} code units`);
    }
    const fingerprintHash = deterministicHash(canonicalFingerprint);

    if (currentEpoch !== null) {
      if (sessionId !== currentSessionId) {
        throw new RangeError(`observation.sessionId: foreign session "${sessionId}"`);
      }
      if (worldEpoch !== currentEpoch) {
        throw new RangeError(`observation.worldEpoch: ${worldEpoch} != active epoch ${currentEpoch}`);
      }
    }
    if (globalTick !== null && tick < globalTick) {
      throw new RangeError(`observation.tick: stale tick ${tick} < ${globalTick}`);
    }
    const tombstone = tombstones.get(subject.vehicleId);
    if (tombstone !== undefined && subject.incarnation <= tombstone) {
      throw new RangeError(
        `observation.subject.incarnation: stale invalidated identity ${subject.incarnation} <= ${tombstone}`,
      );
    }
    const existingRecord = live.get(subject.vehicleId) || null;
    const maxInc = maxIncarnationByVehicle.get(subject.vehicleId);
    if (maxInc !== undefined && subject.incarnation < maxInc) {
      throw new RangeError(
        `observation.subject.incarnation: stale incarnation ${subject.incarnation} < ${maxInc}`,
      );
    }
    if (existingRecord && subject.incarnation < existingRecord.incarnation) {
      throw new RangeError(
        `observation.subject.incarnation: stale incarnation ${subject.incarnation} < ${existingRecord.incarnation}`,
      );
    }
    const sameIdentity = existingRecord !== null && existingRecord.incarnation === subject.incarnation;
    if (sameIdentity && tick === existingRecord.lastTick) {
      if (fingerprintHash !== existingRecord.lastFingerprintHash) {
        throw new RangeError(`observation: conflicting repeat for "${subject.vehicleId}" at tick ${tick}`);
      }
      counters.idempotentRepeats += 1;
      const last = existingRecord.lastResult;
      return deepFreeze({
        ...last,
        ok: true,
        status: PRIORITY_SIDECAR_STATUS.IDEMPOTENT,
        reason: PRIORITY_SIDECAR_REASON.IDEMPOTENT,
        events: EMPTY,
        idempotent: true,
      });
    }
    const idKey = identityKey(subject.vehicleId, subject.incarnation);
    if (!identities.has(idKey) && identities.size >= PRIORITY_SIDECAR_LIMITS.maxIdentitiesPerEpoch) {
      throw new RangeError(
        `priority sidecar identity limit ${PRIORITY_SIDECAR_LIMITS.maxIdentitiesPerEpoch} exceeded`,
      );
    }
    if (!existingRecord && live.size >= maxActors) {
      throw new RangeError(`priority sidecar live vehicle limit ${maxActors} exceeded`);
    }

    const maskReasons = [];
    if (!trafficComplete) maskReasons.push(PRIORITY_MASK_REASON.INCOMPLETE_COVERAGE);
    if (discontinuity) maskReasons.push(PRIORITY_MASK_REASON.DISCONTINUITY);
    if (!subject.observable) maskReasons.push(PRIORITY_MASK_REASON.UNOBSERVABLE_ACTOR);
    const subjectRouteKnown = subject.routeKnownInMap;
    if (subject.intersectionId === null) {
      maskReasons.push(PRIORITY_MASK_REASON.MISSING_ROUTE);
    } else if (!subjectRouteKnown) {
      maskReasons.push(PRIORITY_MASK_REASON.UNKNOWN_ROUTE);
    }
    for (const actor of traffic) {
      if (!actor.observable) maskReasons.push(PRIORITY_MASK_REASON.UNOBSERVABLE_ACTOR);
      if (actor.intersectionId === null) {
        if (actor.active) maskReasons.push(PRIORITY_MASK_REASON.MISSING_ROUTE);
      } else if (!actor.routeKnownInMap && actor.active) {
        maskReasons.push(PRIORITY_MASK_REASON.UNKNOWN_ROUTE);
      }
    }

    const subjectRelations = relationMap(subject);
    const relationRecords = [];
    let missingDatumMask = false;
    if (subjectRouteKnown) {
      for (const actor of traffic) {
        if (!actor.routeKnownInMap) continue;
        if (actor.intersectionId !== subject.intersectionId) continue;
        if (actor.movementId === subject.movementId) continue;
        const resolved = resolvePriorityInternal(
          subject.intersectionId,
          subject.movementId,
          actor.movementId,
        );
        if (resolved.status !== PRIORITY_RESOLUTION_STATUS.OK) continue;
        const relationId = resolved.relationId;
        const conflict = conflictById.get(relationId);
        const subjectRelationDatum = subjectRelations.get(relationId) || null;
        const actorRelations = relationMap(actor);
        const otherRelationDatum = actorRelations.get(relationId) || null;
        if (!subjectRelationDatum || !otherRelationDatum) missingDatumMask = true;
        const subjectInterval = decodeInterval(subjectRelationDatum, subject, subject.observable);
        const otherInterval = decodeInterval(otherRelationDatum, actor, actor.observable);
        const otherMovementId = conflict.movementIds[0] === subject.movementId
          ? conflict.movementIds[1]
          : conflict.movementIds[0];
        let gap;
        if (resolved.relation === PRIORITY_SIDECAR_RELATION.EQUAL) {
          gap = Object.freeze({
            status: PRIORITY_GAP_STATUS.UNKNOWN,
            reason: PRIORITY_GAP_REASON.EQUAL_PRIORITY,
            gapS: null,
            minGapS,
            horizonS,
          });
        } else if (resolved.relation !== PRIORITY_SIDECAR_RELATION.PRIORITY) {
          gap = Object.freeze({
            status: PRIORITY_GAP_STATUS.UNKNOWN,
            reason: PRIORITY_GAP_REASON.UNKNOWN_PRIORITY,
            gapS: null,
            minGapS,
            horizonS,
          });
        } else {
          gap = computeGap(subjectInterval, otherInterval);
        }
        relationRecords.push({
          relationId,
          intersectionId: subject.intersectionId,
          subjectVehicleId: subject.vehicleId,
          subjectIncarnation: subject.incarnation,
          subjectMovementId: subject.movementId,
          otherVehicleId: actor.vehicleId,
          otherIncarnation: actor.incarnation,
          otherMovementId,
          relation: resolved.relation,
          priorityMovementId: resolved.priorityMovementId,
          sidecarVersion: sidecar.versionId,
          subjectInterval,
          otherInterval,
          gap,
          blockingForSubject: false,
          blockingForOther: false,
        });
      }
    }
    if (missingDatumMask) maskReasons.push(PRIORITY_MASK_REASON.MISSING_DATUM);
    // Deduplicate mask reasons in deterministic order.
    const maskReasonSet = new Set(maskReasons);
    const sortedMaskReasons = [...maskReasonSet].sort(
      (a, b) => PRIORITY_REASON_ORDER.indexOf(a) - PRIORITY_REASON_ORDER.indexOf(b),
    );
    const globalMaskActive = sortedMaskReasons.length > 0;
    const primaryMaskReason = sortedMaskReasons.length > 0 ? sortedMaskReasons[0] : null;

    for (let i = 0; i < relationRecords.length; i++) {
      const record = relationRecords[i];
      let next = record;
      if (globalMaskActive && record.gap.status !== PRIORITY_GAP_STATUS.EXCLUDED) {
        next = { ...next, gap: Object.freeze({
          status: PRIORITY_GAP_STATUS.UNKNOWN,
          reason: primaryMaskReason,
          gapS: null,
          minGapS,
          horizonS,
        }) };
      }
      const blockingSubject = computeBlocking(next, next.subjectInterval, next.otherInterval, globalMaskActive);
      const otherYields = next.relation === PRIORITY_SIDECAR_RELATION.PRIORITY
        && next.priorityMovementId === next.subjectMovementId;
      let blockingOther = false;
      if (!globalMaskActive && otherYields
        && next.subjectInterval.status !== PRIORITY_OCCUPATION_STATUS.CLEARED
        && next.subjectInterval.status !== PRIORITY_OCCUPATION_STATUS.UNKNOWN
        && next.otherInterval.status !== PRIORITY_OCCUPATION_STATUS.CLEARED) {
        if (next.gap.status === PRIORITY_GAP_STATUS.AVAILABLE) {
          blockingOther = next.gap.gapS + EPS < minGapS;
        } else if (next.subjectInterval.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING) {
          blockingOther = true;
        } else if (next.subjectInterval.status === PRIORITY_OCCUPATION_STATUS.APPROACHING
          && next.subjectInterval.enterS !== null && next.subjectInterval.exitS !== null
          && next.subjectInterval.exitS <= horizonS + EPS
          && next.subjectInterval.enterS < minGapS - EPS) {
          blockingOther = true;
        }
      }
      next = deepFreeze({
        ...next,
        gap: next.gap,
        blockingForSubject: blockingSubject,
        blockingForOther: blockingOther,
      });
      relationRecords[i] = next;
    }
    relationRecords.sort((a, b) => (
      compareIds(a.relationId, b.relationId)
      || compareIds(a.otherVehicleId, b.otherVehicleId)
      || a.otherIncarnation - b.otherIncarnation
    ));
    const frozenRelations = Object.freeze(relationRecords);

    const previous = existingRecord && existingRecord.incarnation === subject.incarnation
      ? {
        tick: existingRecord.lastTick,
        hold: existingRecord.hold,
        observation: existingRecord.lastSnapshot,
      }
      : null;
    const currentClean = sortedMaskReasons.length === 0;
    const exposuresResult = evaluateExposureCandidates({
      observation: {
        sessionId,
        worldEpoch,
        tick,
      },
      subject,
      traffic,
      subjectRelations,
      currentRelations: frozenRelations,
      currentClean,
      previous: previous ? {
        tick: previous.tick,
        hold: previous.hold,
        observation: previous.observation,
        subject: previous.observation ? previous.observation.subject : null,
      } : null,
    });
    const events = [...exposuresResult.events];
    const dwellResult = evaluateDwell({
      observation: {
        sessionId,
        worldEpoch,
        tick,
      },
      subject,
      subjectRelations,
      relations: frozenRelations,
      globalMaskActive,
      previous,
      events,
    });
    events.sort((a, b) => (
      compareIds(a.type, b.type)
      || compareIds(a.relationId || '', b.relationId || '')
      || compareIds(a.otherVehicleId || '', b.otherVehicleId || '')
    ));
    const frozenEvents = Object.freeze(events);
    const unknownRelationReasons = [];
    for (const relation of frozenRelations) {
      if (relation.gap.status === PRIORITY_GAP_STATUS.UNKNOWN) {
        unknownRelationReasons.push(relation.gap.reason);
      }
    }
    const allReasons = [...sortedMaskReasons, ...unknownRelationReasons];
    const primaryReason = allReasons.length > 0 ? pickPrimaryReason(allReasons) : PRIORITY_SIDECAR_REASON.OK;
    const status = allReasons.length > 0
      ? PRIORITY_SIDECAR_STATUS.UNKNOWN
      : PRIORITY_SIDECAR_STATUS.AVAILABLE;
    if (globalMaskActive) counters.maskedObservations += 1;
    if (status === PRIORITY_SIDECAR_STATUS.UNKNOWN) counters.unknownObservations += 1;
    for (const event of frozenEvents) {
      if (event.type === PRIORITY_EVENT_TYPES.YIELD_OBSERVED) counters.yieldObservedEvents += 1;
      else if (event.type === PRIORITY_EVENT_TYPES.CROSSED_WITH_PRIORITY_EXPOSURE) {
        counters.crossedExposureEvents += 1;
      }
    }
    const result = deepFreeze({
      schemaVersion: PRIORITY_SIDECAR_VERSION,
      ok: status === PRIORITY_SIDECAR_STATUS.AVAILABLE,
      status,
      reason: primaryReason,
      idempotent: false,
      sessionId,
      worldEpoch,
      tick,
      mapId: map.mapId,
      sidecarVersion: sidecar.versionId,
      subject: Object.freeze({
        vehicleId: subject.vehicleId,
        incarnation: subject.incarnation,
        intersectionId: subject.intersectionId,
        movementId: subject.movementId,
      }),
      relations: frozenRelations,
      maskReasons: Object.freeze(sortedMaskReasons),
      unresolvedReasons: Object.freeze([...new Set(unknownRelationReasons)].sort(compareIds)),
      events: frozenEvents,
      exposures: Object.freeze(exposuresResult.exposures),
      hold: dwellResult.holdSummary,
      blockingConflictCount: frozenRelations.filter((relation) => relation.blockingForSubject).length,
      conflictCount: frozenRelations.length,
      localPredictionOnly: true,
      drivingPermission: false,
      parameters: Object.freeze({
        minGapS,
        horizonS,
        dwellS,
        dwellDistanceM,
        dwellSpeedMps,
        dwellDriftM,
        displacementToleranceM,
      }),
    });

    // Commit validated state atomically (all validation and evaluation succeeded).
    if (currentEpoch === null) {
      currentEpoch = worldEpoch;
      currentSessionId = sessionId;
    }
    if (currentSessionId === null) currentSessionId = sessionId;
    globalTick = tick;
    identities.add(idKey);
    maxIncarnationByVehicle.set(subject.vehicleId, subject.incarnation);
    const snapshot = buildSnapshot(
      { sessionId, worldEpoch, tick, trafficComplete, discontinuity },
      subject,
      traffic,
      sortedMaskReasons,
    );
    snapshot.clean = currentClean;
    snapshot.hold = dwellResult.hold;
    live.set(subject.vehicleId, {
      vehicleId: subject.vehicleId,
      incarnation: subject.incarnation,
      lastTick: tick,
      lastFingerprintHash: fingerprintHash,
      lastResult: result,
      lastSnapshot: snapshot,
      hold: dwellResult.hold,
    });
    return result;
  }

  function canonicalActor(actor) {
    return {
      vehicleId: actor.vehicleId,
      incarnation: actor.incarnation,
      speedMps: actor.speedMps,
      active: actor.active,
      observable: actor.observable,
      intersectionId: actor.intersectionId,
      movementId: actor.movementId,
      relations: actor.relations.map((relation) => ({
        relationId: relation.relationId,
        distanceM: relation.distanceM,
        clearanceM: relation.clearanceM,
      })),
    };
  }

  function forgetVehicle(vehicleIdInput, incarnationInput) {
    assertActive();
    const vehicleId = requireId(vehicleIdInput, 'forgetVehicle.vehicleId');
    let incarnation = null;
    if (incarnationInput !== undefined && incarnationInput !== null) {
      incarnation = requireInteger(incarnationInput, 'forgetVehicle.incarnation');
    }
    const record = live.get(vehicleId);
    if (!record) return false;
    if (incarnation !== null && record.incarnation !== incarnation) return false;
    const previousTombstone = tombstones.get(vehicleId);
    if (previousTombstone === undefined || record.incarnation > previousTombstone) {
      tombstones.set(vehicleId, record.incarnation);
    }
    live.delete(vehicleId);
    return true;
  }

  function advanceWorldEpoch(nextEpochInput) {
    assertActive();
    const nextEpoch = requireInteger(nextEpochInput, 'advanceWorldEpoch.nextEpoch');
    if (currentEpoch !== null && nextEpoch <= currentEpoch) {
      throw new RangeError(
        `advanceWorldEpoch: epoch must be strictly increasing (${nextEpoch} <= ${currentEpoch})`,
      );
    }
    currentEpoch = nextEpoch;
    globalTick = null;
    live.clear();
    identities.clear();
    maxIncarnationByVehicle.clear();
    tombstones.clear();
    return true;
  }

  function stats() {
    return deepFreeze({
      schemaVersion: PRIORITY_SIDECAR_VERSION,
      disposed,
      sessionId: currentSessionId,
      worldEpoch: currentEpoch,
      tick: globalTick,
      mapId: map.mapId,
      graphVersion: map.graphVersion || null,
      sidecarVersion: sidecar.versionId,
      conflicts: conflicts.length,
      rules: sidecar.rules.length,
      liveVehicles: live.size,
      maxVehicles: maxActors,
      identityCount: identities.size,
      maxIdentitiesPerEpoch: PRIORITY_SIDECAR_LIMITS.maxIdentitiesPerEpoch,
      tombstoneCount: tombstones.size,
      observations: counters.observations,
      idempotentRepeats: counters.idempotentRepeats,
      yieldObservedEvents: counters.yieldObservedEvents,
      crossedExposureEvents: counters.crossedExposureEvents,
      maskedObservations: counters.maskedObservations,
      unknownObservations: counters.unknownObservations,
      parameters: Object.freeze({
        minGapS,
        horizonS,
        dwellS,
        dwellDistanceM,
        dwellSpeedMps,
        dwellDriftM,
        displacementToleranceM,
        maxActors,
        maxTrafficActors,
        maxFingerprintCodeUnits,
      }),
      historyRetained: 0,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    live.clear();
    identities.clear();
    maxIncarnationByVehicle.clear();
    tombstones.clear();
  }

  const api = {
    schemaVersion: PRIORITY_SIDECAR_VERSION,
    mapId: map.mapId,
    versionId: sidecar.versionId,
    sidecar,
    conflicts: Object.freeze(conflicts),
    observe,
    resolvePriority,
    relationId: relationIdFor,
    movementRelations,
    forgetVehicle,
    advanceWorldEpoch,
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
    get worldEpoch() {
      return currentEpoch;
    },
    get tick() {
      return globalTick;
    },
  };
  return Object.freeze(api);
}
