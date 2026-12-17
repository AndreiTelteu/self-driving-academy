/**
 * Deterministic taxi service zones, lane anchors and reachable routes on the procedural grid map.
 *
 * Contract: `createServiceZones(options?)` builds a pure frozen service-zone
 * domain over the validated semantic map (default `createGridMap()`):
 * deterministic axis-aligned rectangular zones on kerb-side lane centrelines
 * (defaults 14 m along the lane x 3.2 m across, one grid-lane midpoint
 * candidate per axis-aligned lane, seeded selection, `PICKUP`/`DROPOFF`/`BOTH`
 * kinds, 24 default target zones) or caller-authored zone records, world-bound
 * and BUILDING/WATER/FORBIDDEN exclusion checks, TAXI lane/anchor accessibility
 * verification, and pairwise route verification. Zones that fail validation
 * (no TAXI access, missing/off-lane anchor, outside world, exclusion overlap,
 * invalid schema or no real route to/from the other active zones) are reported
 * in `closedZones()` with closed reason codes and are excluded from the active
 * `map`, `zones()`, `pickupZones()`, `dropoffZones()`, `anchors()`, routes and
 * circulation. Active zones are mutually reachable with real planner routes
 * (`route-cost-v1`); the returned API exposes `map`, `graph`, immutable zone/
 * anchor/route/circulation data, `createPlanner(options?)` for caller-owned live
 * re-planning, lookup helpers, `stats()` and `snapshot()`.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, timers, wall
 * clock or unseeded randomness; never mutates caller input; all returned data
 * is deeply frozen; same map/seed/options/config produce identical zones,
 * anchors, routes and reports. Exports: `createServiceZones()`,
 * `pointInServiceZone()`, `zoneAllowsPickup()`, `zoneAllowsDropoff()`,
 * `SERVICE_ZONES_SCHEMA_VERSION`, `SERVICE_ZONE_KINDS`,
 * `SERVICE_ZONE_KIND_MODES`, `SERVICE_ZONE_EXCLUSION_KINDS`,
 * `SERVICE_ZONE_ACCESS_CLASS`, `SERVICE_ZONE_LIMITS`,
 * `SERVICE_ZONE_DEFAULTS`, `SERVICE_ZONE_REASONS`.
 */
import {
  createGridMap,
  deterministicHash,
  validateMapData,
} from './autonomy/semantic-map.js';
import { createLaneGraph } from './autonomy/lane-graph.js';
import {
  ROUTE_COST_MODEL,
  ROUTE_STATUS,
  createRoutePlanner,
} from './autonomy/route-planner.js';
import {
  deriveScenarioSeed,
  randomUint32,
} from './fleet-registry.js';

export const SERVICE_ZONES_SCHEMA_VERSION = 'service-zones-v1';
export const SERVICE_ZONE_KINDS = Object.freeze(['PICKUP', 'DROPOFF', 'BOTH']);
export const SERVICE_ZONE_KIND_MODES = Object.freeze(['MIXED', 'BOTH']);
export const SERVICE_ZONE_EXCLUSION_KINDS = Object.freeze(['BUILDING', 'WATER', 'FORBIDDEN']);
export const SERVICE_ZONE_ACCESS_CLASS = 'TAXI';

export const SERVICE_ZONE_LIMITS = Object.freeze({
  maxZones: 64,
  maxExclusions: 256,
  minZoneLengthM: 2,
  maxZoneLengthM: 60,
  minZoneWidthM: 0.5,
  maxZoneWidthM: 8,
  polygonVertices: 256,
  anchorLaneToleranceM: 0.05,
  maxIdLength: 256,
  maxCoordinateM: 1_000_000,
});

export const SERVICE_ZONE_DEFAULTS = Object.freeze({
  seed: 0,
  targetCount: 24,
  zoneLengthM: 14,
  zoneWidthM: 3.2,
  kindMode: 'MIXED',
});

/** Closed reason codes for zones/candidates excluded from requests and routes. */
export const SERVICE_ZONE_REASONS = Object.freeze({
  INVALID_ZONE: 'INVALID_ZONE',
  NO_TAXI_ACCESS: 'NO_TAXI_ACCESS',
  NO_ACCESSIBLE_LANE: 'NO_ACCESSIBLE_LANE',
  ANCHOR_MISSING: 'ANCHOR_MISSING',
  ANCHOR_OFF_LANE: 'ANCHOR_OFF_LANE',
  OUTSIDE_WORLD: 'OUTSIDE_WORLD',
  BUILDING_OVERLAP: 'BUILDING_OVERLAP',
  WATER_OVERLAP: 'WATER_OVERLAP',
  FORBIDDEN_OVERLAP: 'FORBIDDEN_OVERLAP',
  NO_ROUTE: 'NO_ROUTE',
});

const EPSILON = 1e-9;
const EMPTY = Object.freeze([]);
const KIND_SET = new Set(SERVICE_ZONE_KINDS);
const KIND_MODE_SET = new Set(SERVICE_ZONE_KIND_MODES);
const EXCLUSION_KIND_SET = new Set(SERVICE_ZONE_EXCLUSION_KINDS);
const REASON_SET = new Set(Object.values(SERVICE_ZONE_REASONS));
const COORD_LIMIT = SERVICE_ZONE_LIMITS.maxCoordinateM;
const MAX_ID_LENGTH = SERVICE_ZONE_LIMITS.maxIdLength;
const OVERLAP_REASON_BY_KIND = Object.freeze({
  BUILDING: SERVICE_ZONE_REASONS.BUILDING_OVERLAP,
  WATER: SERVICE_ZONE_REASONS.WATER_OVERLAP,
  FORBIDDEN: SERVICE_ZONE_REASONS.FORBIDDEN_OVERLAP,
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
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

function requireId(value, path, max = MAX_ID_LENGTH) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

function requireFiniteNumber(value, path, { min = -Infinity, max = Infinity, exclusiveMin = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (exclusiveMin ? value <= min : value < min) {
    throw new RangeError(`${path}: must be ${exclusiveMin ? '>' : '>='} ${min}`);
  }
  if (value > max) throw new RangeError(`${path}: must be <= ${max}`);
  return value;
}

function requireInteger(value, path, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return value;
}

function requireSeed(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected a uint32 seed`);
  }
  if (value < 0 || value > 0xffffffff) throw new RangeError(`${path}: expected a uint32 seed`);
  return value;
}

function normalizeBounds(value, path) {
  checkKeys(value, ['minX', 'maxX', 'minZ', 'maxZ'], path);
  const minX = requireFiniteNumber(value.minX, `${path}.minX`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const maxX = requireFiniteNumber(value.maxX, `${path}.maxX`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const minZ = requireFiniteNumber(value.minZ, `${path}.minZ`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const maxZ = requireFiniteNumber(value.maxZ, `${path}.maxZ`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  if (!(maxX > minX)) throw new RangeError(`${path}: maxX must be greater than minX`);
  if (!(maxZ > minZ)) throw new RangeError(`${path}: maxZ must be greater than minZ`);
  return Object.freeze({ minX, maxX, minZ, maxZ });
}

/* -------------------------------------------------------------------------- */
/* 2D polygon helpers (boundary inclusive, deterministic EPSILON)             */
/* -------------------------------------------------------------------------- */

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointOnSegment2D(p, a, b, tolerance = EPSILON) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  if (lengthSq === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= tolerance;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / lengthSq));
  const cx = a[0] + t * dx;
  const cz = a[1] + t * dz;
  return Math.hypot(p[0] - cx, p[1] - cz) <= tolerance;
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
  if (Math.abs(o1) <= EPSILON && pointOnSegment2D(c, a, b)) return true;
  if (Math.abs(o2) <= EPSILON && pointOnSegment2D(d, a, b)) return true;
  if (Math.abs(o3) <= EPSILON && pointOnSegment2D(a, c, d)) return true;
  if (Math.abs(o4) <= EPSILON && pointOnSegment2D(b, c, d)) return true;
  return false;
}

function pointInPolygonInclusive(px, pz, polygon) {
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    if (pointOnSegment2D([px, pz], polygon[j], polygon[i])) return true;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const zi = polygon[i][1];
    const xj = polygon[j][0];
    const zj = polygon[j][1];
    if (((zi > pz) !== (zj > pz)) && (px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function polygonsOverlap(a, b) {
  for (let i = 0; i < a.length; i++) {
    const aNext = (i + 1) % a.length;
    for (let j = 0; j < b.length; j++) {
      const bNext = (j + 1) % b.length;
      if (segmentsIntersect2D(a[i], a[aNext], b[j], b[bNext])) return true;
    }
  }
  if (pointInPolygonInclusive(a[0][0], a[0][1], b)) return true;
  if (pointInPolygonInclusive(b[0][0], b[0][1], a)) return true;
  return false;
}

function polygonInsideBounds(polygon, bounds) {
  for (const point of polygon) {
    if (point[0] < bounds.minX - EPSILON || point[0] > bounds.maxX + EPSILON) return false;
    if (point[1] < bounds.minZ - EPSILON || point[1] > bounds.maxZ + EPSILON) return false;
  }
  return true;
}

function normalizeSimplePolygon(value, path) {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected an array of [x, z] vertices`);
  if (value.length > SERVICE_ZONE_LIMITS.polygonVertices + 1) {
    throw new RangeError(`${path}: exceeds ${SERVICE_ZONE_LIMITS.polygonVertices} vertices`);
  }
  let polygon = [];
  for (let i = 0; i < value.length; i++) {
    const point = value[i];
    if (!Array.isArray(point) || point.length !== 2) {
      throw new TypeError(`${path}[${i}]: expected [x, z]`);
    }
    polygon.push([
      requireFiniteNumber(point[0], `${path}[${i}][0]`, { min: -COORD_LIMIT, max: COORD_LIMIT }),
      requireFiniteNumber(point[1], `${path}[${i}][1]`, { min: -COORD_LIMIT, max: COORD_LIMIT }),
    ]);
  }
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 vertices`);
  const first = polygon[0];
  const last = polygon[polygon.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) polygon = polygon.slice(0, -1);
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 distinct vertices`);
  if (polygon.length > SERVICE_ZONE_LIMITS.polygonVertices) {
    throw new RangeError(`${path}: exceeds ${SERVICE_ZONE_LIMITS.polygonVertices} vertices`);
  }
  for (let i = 0; i < polygon.length; i++) {
    const next = polygon[(i + 1) % polygon.length];
    const current = polygon[i];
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
      if (segmentsIntersect2D(a, b, c, d)) throw new RangeError(`${path}: polygon self-intersects`);
    }
  }
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(area2) * 0.5 <= EPSILON) throw new RangeError(`${path}: polygon must have non-zero area`);
  return Object.freeze(polygon.map((point) => Object.freeze(point)));
}

function normalizeRect(rect, path) {
  checkKeys(rect, ['minX', 'maxX', 'minZ', 'maxZ'], path);
  const minX = requireFiniteNumber(rect.minX, `${path}.minX`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const maxX = requireFiniteNumber(rect.maxX, `${path}.maxX`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const minZ = requireFiniteNumber(rect.minZ, `${path}.minZ`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  const maxZ = requireFiniteNumber(rect.maxZ, `${path}.maxZ`, { min: -COORD_LIMIT, max: COORD_LIMIT });
  if (!(maxX > minX)) throw new RangeError(`${path}: maxX must be greater than minX`);
  if (!(maxZ > minZ)) throw new RangeError(`${path}: maxZ must be greater than minZ`);
  return Object.freeze([
    Object.freeze([cleanZero(minX), cleanZero(minZ)]),
    Object.freeze([cleanZero(maxX), cleanZero(minZ)]),
    Object.freeze([cleanZero(maxX), cleanZero(maxZ)]),
    Object.freeze([cleanZero(minX), cleanZero(maxZ)]),
  ]);
}

function normalizeExclusions(value) {
  if (value === undefined) return EMPTY;
  if (!Array.isArray(value)) throw new TypeError('options.exclusions: expected an array');
  if (value.length > SERVICE_ZONE_LIMITS.maxExclusions) {
    throw new RangeError(`options.exclusions: exceeds ${SERVICE_ZONE_LIMITS.maxExclusions} entries`);
  }
  const seen = new Set();
  const entries = [];
  for (let i = 0; i < value.length; i++) {
    const path = `options.exclusions[${i}]`;
    const raw = value[i];
    if (!isPlainObject(raw)) throw new TypeError(`${path}: expected a plain object`);
    checkKeys(raw, ['exclusionId', 'kind', 'rect', 'polygon'], path);
    const exclusionId = requireId(raw.exclusionId, `${path}.exclusionId`);
    if (seen.has(exclusionId)) {
      throw new RangeError(`${path}.exclusionId: duplicate exclusion id "${exclusionId}"`);
    }
    seen.add(exclusionId);
    if (typeof raw.kind !== 'string' || !EXCLUSION_KIND_SET.has(raw.kind)) {
      throw new RangeError(`${path}.kind: expected BUILDING, WATER or FORBIDDEN`);
    }
    const hasRect = raw.rect !== undefined;
    const hasPolygon = raw.polygon !== undefined;
    if (Number(hasRect) + Number(hasPolygon) !== 1) {
      throw new TypeError(`${path}: expected exactly one of rect or polygon`);
    }
    const polygon = hasRect
      ? normalizeRect(raw.rect, `${path}.rect`)
      : normalizeSimplePolygon(raw.polygon, `${path}.polygon`);
    entries.push(Object.freeze({ exclusionId, kind: raw.kind, polygon }));
  }
  entries.sort((a, b) => compareIds(a.exclusionId, b.exclusionId));
  return Object.freeze(entries);
}

function findExclusionOverlap(polygon, exclusions) {
  for (const exclusion of exclusions) {
    if (polygonsOverlap(polygon, exclusion.polygon)) return exclusion;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Options, generation and helper builders                                    */
/* -------------------------------------------------------------------------- */

function normalizeGeneration(value) {
  if (value === undefined) return Object.freeze({ ...SERVICE_ZONE_DEFAULTS });
  checkKeys(value, ['targetCount', 'zoneLengthM', 'zoneWidthM', 'kindMode'], 'options.generation');
  const targetCount = value.targetCount === undefined
    ? SERVICE_ZONE_DEFAULTS.targetCount
    : requireInteger(value.targetCount, 'options.generation.targetCount', {
      min: 1, max: SERVICE_ZONE_LIMITS.maxZones,
    });
  const zoneLengthM = value.zoneLengthM === undefined
    ? SERVICE_ZONE_DEFAULTS.zoneLengthM
    : requireFiniteNumber(value.zoneLengthM, 'options.generation.zoneLengthM', {
      min: SERVICE_ZONE_LIMITS.minZoneLengthM, max: SERVICE_ZONE_LIMITS.maxZoneLengthM,
    });
  const zoneWidthM = value.zoneWidthM === undefined
    ? SERVICE_ZONE_DEFAULTS.zoneWidthM
    : requireFiniteNumber(value.zoneWidthM, 'options.generation.zoneWidthM', {
      min: SERVICE_ZONE_LIMITS.minZoneWidthM, max: SERVICE_ZONE_LIMITS.maxZoneWidthM,
    });
  const kindMode = value.kindMode === undefined ? SERVICE_ZONE_DEFAULTS.kindMode : value.kindMode;
  if (typeof kindMode !== 'string' || !KIND_MODE_SET.has(kindMode)) {
    throw new RangeError('options.generation.kindMode: expected MIXED or BOTH');
  }
  return Object.freeze({ targetCount, zoneLengthM, zoneWidthM, kindMode });
}

function straightAxisLaneInfo(lane) {
  if (!lane.points || lane.points.length < 2) return null;
  const first = lane.points[0];
  const last = lane.points[lane.points.length - 1];
  const dx = last[0] - first[0];
  const dz = last[2] - first[2];
  if (Math.abs(first[1] - last[1]) > EPSILON) return null;
  const straightDistanceM = Math.hypot(dx, dz);
  if (!(straightDistanceM > 0)) return null;
  if (Math.abs(lane.lengthM - straightDistanceM) > 1e-6) return null;
  const horizontal = Math.abs(dz) <= EPSILON;
  const vertical = Math.abs(dx) <= EPSILON;
  if (horizontal === vertical) return null;
  const cx = cleanZero((first[0] + last[0]) / 2);
  const cy = cleanZero((first[1] + last[1]) / 2);
  const cz = cleanZero((first[2] + last[2]) / 2);
  const ux = cleanZero(dx / straightDistanceM);
  const uz = cleanZero(dz / straightDistanceM);
  return { center: [cx, cy, cz], direction: [ux, uz], lengthM: lane.lengthM, horizontal, vertical };
}

function rectanglePolygon(center, direction, lengthM, widthM) {
  const [cx, , cz] = center;
  const [ux, uz] = direction;
  const halfLength = lengthM / 2;
  const halfWidth = widthM / 2;
  const alongX = ux * halfLength;
  const alongZ = uz * halfLength;
  const acrossX = -uz * halfWidth;
  const acrossZ = ux * halfWidth;
  return [
    [cleanZero(cx - alongX - acrossX), cleanZero(cz - alongZ - acrossZ)],
    [cleanZero(cx - alongX + acrossX), cleanZero(cz - alongZ + acrossZ)],
    [cleanZero(cx + alongX + acrossX), cleanZero(cz + alongZ + acrossZ)],
    [cleanZero(cx + alongX - acrossX), cleanZero(cz + alongZ - acrossZ)],
  ];
}

function boundedSemanticId(preferred, hashPrefix, hashText) {
  if (preferred.length <= MAX_ID_LENGTH) return preferred;
  return `${hashPrefix}${deterministicHash(hashText)}`;
}

/** Convert a canonical service zone back into validator input (null heights omitted). */
function zoneForMapInput(zone) {
  const record = {
    zoneId: zone.zoneId,
    kind: zone.kind,
    access: zone.access,
    polygon: zone.polygon,
    laneIds: zone.laneIds,
    anchor: zone.anchor,
  };
  if (zone.minHeightM !== null && zone.minHeightM !== undefined) record.minHeightM = zone.minHeightM;
  if (zone.maxHeightM !== null && zone.maxHeightM !== undefined) record.maxHeightM = zone.maxHeightM;
  return record;
}

function buildCandidates(baseGraph, worldBounds, generation) {
  const candidates = [];
  for (const lane of baseGraph.lanes()) {
    const info = straightAxisLaneInfo(lane);
    if (info === null) continue;
    if (info.lengthM + EPSILON < generation.zoneLengthM) continue;
    const polygon = rectanglePolygon(info.center, info.direction, generation.zoneLengthM, generation.zoneWidthM);
    if (worldBounds !== null && !polygonInsideBounds(polygon, worldBounds)) continue;
    const candidateId = boundedSemanticId(
      `zone-candidate:${lane.id}:mid`,
      'zone-candidate:',
      `candidate:${lane.id}:mid`,
    );
    candidates.push({
      candidateId,
      laneId: lane.id,
      hasTaxiAccess: lane.access.includes(SERVICE_ZONE_ACCESS_CLASS),
      polygon,
      anchorPoint: info.center,
    });
  }
  return candidates;
}

function generatedKinds(count, kindMode) {
  if (kindMode === 'BOTH') return Array.from({ length: count }, () => 'BOTH');
  if (count === 1) return ['BOTH'];
  return Array.from({ length: count }, (_, index) => SERVICE_ZONE_KINDS[index % SERVICE_ZONE_KINDS.length]);
}

function routeMatrix(planner, zones) {
  const n = zones.length;
  const matrix = Array.from({ length: n }, () => new Array(n).fill(null));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      matrix[i][j] = planner.findRoute({
        origin: zones[i].anchor.laneId,
        destination: { zoneId: zones[j].zoneId },
        access: SERVICE_ZONE_ACCESS_CLASS,
      });
    }
  }
  return matrix;
}

function isReadyRoute(result) {
  return result !== null && result !== undefined && result.status === ROUTE_STATUS.READY;
}

/**
 * Choose the largest pairwise directly-routed active subset. Strongly connected
 * components are found through directed READY edges; any SCC whose members are
 * not all directly READY with each other is pruned deterministically (removing
 * the lexicographically larger zone ID of the first offending pair). Ties
 * between equal-sized subsets go to the subset with the smallest zone ID.
 */
function choosePrimaryIndices(zones, matrix) {
  const n = zones.length;
  if (n === 0) return [];
  if (n === 1) return [0];
  const ready = (i, j) => isReadyRoute(matrix[i][j]);
  const reach = Array.from({ length: n }, (_, i) => Array.from(
    { length: n },
    (_, j) => i === j || ready(i, j),
  ));
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      if (!reach[i][k]) continue;
      for (let j = 0; j < n; j++) {
        if (reach[k][j]) reach[i][j] = true;
      }
    }
  }
  const componentOf = new Array(n).fill(-1);
  let componentCount = 0;
  for (let i = 0; i < n; i++) {
    if (componentOf[i] !== -1) continue;
    componentOf[i] = componentCount;
    for (let j = i + 1; j < n; j++) {
      if (componentOf[j] === -1 && reach[i][j] && reach[j][i]) componentOf[j] = componentCount;
    }
    componentCount++;
  }
  const groups = Array.from({ length: componentCount }, () => []);
  for (let i = 0; i < n; i++) groups[componentOf[i]].push(i);
  let best = null;
  for (const group of groups) {
    let subset = group.slice();
    let changed = true;
    while (changed) {
      changed = false;
      for (let a = 0; a < subset.length && !changed; a++) {
        for (let b = 0; b < subset.length; b++) {
          if (a === b) continue;
          if (ready(subset[a], subset[b])) continue;
          const removeIndex = compareIds(zones[subset[a]].zoneId, zones[subset[b]].zoneId) >= 0
            ? subset[a]
            : subset[b];
          subset = subset.filter((index) => index !== removeIndex);
          changed = true;
          break;
        }
      }
    }
    if (subset.length === 0) continue;
    if (best === null
      || subset.length > best.length
      || (subset.length === best.length
        && compareIds(zones[subset[0]].zoneId, zones[best[0]].zoneId) < 0)) {
      best = subset;
    }
  }
  return best ?? [];
}

function requireZoneId(zoneId, path = 'zoneId') {
  if (typeof zoneId !== 'string' || zoneId.length === 0) {
    throw new TypeError(`${path}: expected a non-empty string`);
  }
  return zoneId;
}

function requireZoneRecord(zone, name) {
  if (!zone || typeof zone !== 'object' || Array.isArray(zone)
    || typeof zone.kind !== 'string' || !KIND_SET.has(zone.kind) || !Array.isArray(zone.access)) {
    throw new TypeError(`${name}: expected a service zone record`);
  }
}

function reportEntry({ candidateId = null, zoneId = null, kind = null, reason, detail = null }) {
  if (!REASON_SET.has(reason)) throw new Error(`service zones invariant: unknown reason ${reason}`);
  return { candidateId, zoneId, kind, reason, detail };
}

function buildZoneAnchor(graph, zone) {
  const lane = graph.lane(zone.anchor.laneId);
  const projection = graph.projectOnLane(zone.anchor.laneId, {
    x: zone.anchor.point[0],
    y: zone.anchor.point[1],
    z: zone.anchor.point[2],
  });
  if (lane === null || projection === null) {
    throw new Error(`service zones invariant: anchor lane projection failed for ${zone.zoneId}`);
  }
  return Object.freeze({
    anchorId: boundedSemanticId(
      `service-anchor:${zone.zoneId}`,
      'service-anchor:',
      zone.zoneId,
    ),
    zoneId: zone.zoneId,
    kind: zone.kind,
    laneId: zone.anchor.laneId,
    point: zone.anchor.point,
    longitudeM: projection.longitudeM,
    fraction: projection.fraction,
    segment: projection.segment,
    headingRad: projection.headingRad,
    laneLengthM: lane.lengthM,
    pickupEligible: zoneAllowsPickup(zone),
    dropoffEligible: zoneAllowsDropoff(zone),
  });
}

function evaluateAuthoredZone({
  raw, zoneId, kind, baseMap, baseGraph, worldBounds, exclusions, reports,
}) {
  const base = { zoneId, kind };
  if (!Array.isArray(raw.access) || !raw.access.includes(SERVICE_ZONE_ACCESS_CLASS)) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.NO_TAXI_ACCESS, detail: 'ZONE_ACCESS' }));
    return null;
  }
  if (kind === null) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.INVALID_ZONE, detail: 'KIND_INVALID' }));
    return null;
  }
  if (!Array.isArray(raw.laneIds) || raw.laneIds.length === 0) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.NO_ACCESSIBLE_LANE, detail: 'LANE_IDS_MISSING' }));
    return null;
  }
  for (const laneId of raw.laneIds) {
    if (typeof laneId !== 'string' || laneId.length === 0 || baseGraph.lane(laneId) === null) {
      reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.NO_ACCESSIBLE_LANE, detail: 'UNKNOWN_LANE' }));
      return null;
    }
  }
  const anchor = raw.anchor;
  if (!isPlainObject(anchor)
    || typeof anchor.laneId !== 'string' || anchor.laneId.length === 0
    || !Array.isArray(anchor.point) || anchor.point.length !== 3
    || anchor.point.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_MISSING }));
    return null;
  }
  const anchorLane = baseGraph.lane(anchor.laneId);
  if (anchorLane === null) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE, detail: 'UNKNOWN_LANE' }));
    return null;
  }
  if (!raw.laneIds.includes(anchor.laneId)) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE, detail: 'LANE_NOT_IN_ZONE' }));
    return null;
  }
  if (!anchorLane.access.includes(SERVICE_ZONE_ACCESS_CLASS)) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.NO_TAXI_ACCESS, detail: 'ANCHOR_LANE' }));
    return null;
  }
  let normalized;
  try {
    const single = validateMapData({ ...baseMap, serviceZones: [raw] });
    normalized = single.serviceZones[0];
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/must include TAXI access/.test(message)) {
      reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.NO_TAXI_ACCESS, detail: 'ZONE_ACCESS' }));
    } else if (/anchor\.point: must lie inside/.test(message)) {
      reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE, detail: 'OUTSIDE_POLYGON' }));
    } else if (/anchor\.laneId: must be one of/.test(message)) {
      reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE, detail: 'LANE_NOT_IN_ZONE' }));
    } else {
      reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.INVALID_ZONE }));
    }
    return null;
  }
  const projection = baseGraph.projectOnLane(normalized.anchor.laneId, {
    x: normalized.anchor.point[0],
    y: normalized.anchor.point[1],
    z: normalized.anchor.point[2],
  });
  if (projection === null || projection.distance3D > SERVICE_ZONE_LIMITS.anchorLaneToleranceM) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE, detail: 'OFF_LANE' }));
    return null;
  }
  if (worldBounds !== null && !polygonInsideBounds(normalized.polygon, worldBounds)) {
    reports.push(reportEntry({ ...base, reason: SERVICE_ZONE_REASONS.OUTSIDE_WORLD }));
    return null;
  }
  const overlap = findExclusionOverlap(normalized.polygon, exclusions);
  if (overlap !== null) {
    reports.push(reportEntry({
      ...base,
      reason: OVERLAP_REASON_BY_KIND[overlap.kind],
      detail: overlap.exclusionId,
    }));
    return null;
  }
  return { zone: zoneForMapInput(normalized) };
}

/* -------------------------------------------------------------------------- */
/* Public helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Boundary-inclusive point-in-polygon test in XZ over a service zone record. */
export function pointInServiceZone(zone, x, z) {
  if (!zone || typeof zone !== 'object' || Array.isArray(zone) || !Array.isArray(zone.polygon)) {
    throw new TypeError('pointInServiceZone: expected a service zone with a polygon');
  }
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new TypeError('pointInServiceZone: expected finite X/Z coordinates');
  }
  return pointInPolygonInclusive(x, z, zone.polygon);
}

/** Pickup eligibility: TAXI access and kind is not exclusively DROPOFF. */
export function zoneAllowsPickup(zone) {
  requireZoneRecord(zone, 'zoneAllowsPickup');
  return zone.access.includes(SERVICE_ZONE_ACCESS_CLASS) && zone.kind !== 'DROPOFF';
}

/** Dropoff eligibility: TAXI access and kind is not exclusively PICKUP. */
export function zoneAllowsDropoff(zone) {
  requireZoneRecord(zone, 'zoneAllowsDropoff');
  return zone.access.includes(SERVICE_ZONE_ACCESS_CLASS) && zone.kind !== 'PICKUP';
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Build the immutable service-zone domain: active zones, lane anchors, pairwise
 * routes, a closed circulation route over all active zones and explicit closed
 * reports for every rejected candidate or authored zone.
 */
export function createServiceZones(options = {}) {
  checkKeys(options, [
    'map', 'mapConfig', 'seed', 'domainId', 'exclusions', 'zones', 'generation', 'worldBounds',
  ], 'options');
  if (options.map !== undefined && options.mapConfig !== undefined) {
    throw new TypeError('options: supply only one of map or mapConfig');
  }
  const seed = options.seed === undefined
    ? SERVICE_ZONE_DEFAULTS.seed
    : requireSeed(options.seed, 'options.seed');
  const generation = normalizeGeneration(options.generation);
  const exclusions = normalizeExclusions(options.exclusions);
  const explicitWorldBounds = options.worldBounds === undefined
    ? null
    : normalizeBounds(options.worldBounds, 'options.worldBounds');

  let baseMap;
  let buildMap;
  let embeddedZones;
  if (options.map !== undefined) {
    if (!isPlainObject(options.map)) throw new TypeError('options.map: expected a plain object');
    if (options.map.serviceZones !== undefined && !Array.isArray(options.map.serviceZones)) {
      throw new TypeError('options.map.serviceZones: expected an array');
    }
    embeddedZones = options.map.serviceZones === undefined ? [] : [...options.map.serviceZones];
    const mapWithoutZones = { ...options.map, serviceZones: [] };
    baseMap = validateMapData(mapWithoutZones);
    buildMap = (zones) => validateMapData({ ...mapWithoutZones, serviceZones: zones });
  } else {
    const config = options.mapConfig === undefined ? {} : options.mapConfig;
    if (!isPlainObject(config)) throw new TypeError('options.mapConfig: expected a plain object');
    if (config.serviceZones !== undefined && !Array.isArray(config.serviceZones)) {
      throw new TypeError('options.mapConfig.serviceZones: expected an array');
    }
    embeddedZones = config.serviceZones === undefined ? [] : [...config.serviceZones];
    const configWithoutZones = { ...config, serviceZones: [] };
    baseMap = createGridMap(configWithoutZones);
    buildMap = (zones) => createGridMap({ ...configWithoutZones, serviceZones: zones });
  }

  const worldBounds = explicitWorldBounds !== null
    ? explicitWorldBounds
    : baseMap.grid !== null && baseMap.grid !== undefined
      ? Object.freeze({
        minX: baseMap.grid.minX,
        maxX: baseMap.grid.maxX,
        minZ: baseMap.grid.minZ,
        maxZ: baseMap.grid.maxZ,
      })
      : null;

  let domainId;
  if (options.domainId === undefined) {
    domainId = `service-zones:${baseMap.mapId}`;
  } else {
    domainId = requireId(options.domainId, 'options.domainId');
  }

  const authoredFromMap = embeddedZones.length > 0;
  if (options.zones !== undefined && authoredFromMap) {
    throw new TypeError('options: supply authored zones in only one of map/mapConfig or options.zones');
  }
  if (options.zones !== undefined && !Array.isArray(options.zones)) {
    throw new TypeError('options.zones: expected an array');
  }
  const authoredZones = options.zones !== undefined ? options.zones : embeddedZones;
  if (authoredZones.length > SERVICE_ZONE_LIMITS.maxZones) {
    throw new RangeError(`zones: exceeds ${SERVICE_ZONE_LIMITS.maxZones} entries`);
  }

  const baseGraph = createLaneGraph(baseMap);
  const reports = [];
  const candidateIdByZoneId = new Map();
  let acceptedInputs = [];

  if (authoredZones.length > 0) {
    const seenZoneIds = new Set();
    for (let index = 0; index < authoredZones.length; index++) {
      const raw = authoredZones[index];
      const path = `zones[${index}]`;
      if (!isPlainObject(raw)) throw new TypeError(`${path}: expected a plain object`);
      const zoneId = requireId(raw.zoneId, `${path}.zoneId`);
      const kind = typeof raw.kind === 'string' && KIND_SET.has(raw.kind) ? raw.kind : null;
      if (seenZoneIds.has(zoneId)) {
        reports.push(reportEntry({
          zoneId,
          kind,
          reason: SERVICE_ZONE_REASONS.INVALID_ZONE,
          detail: 'DUPLICATE_ZONE_ID',
        }));
        continue;
      }
      seenZoneIds.add(zoneId);
      const accepted = evaluateAuthoredZone({
        raw, zoneId, kind, baseMap, baseGraph, worldBounds, exclusions, reports,
      });
      if (accepted !== null) {
        acceptedInputs.push(accepted.zone);
        candidateIdByZoneId.set(accepted.zone.zoneId, null);
      }
    }
  } else {
    const candidates = buildCandidates(baseGraph, worldBounds, generation);
    const rankSeed = deriveScenarioSeed(seed, domainId);
    const ranked = candidates
      .map((candidate) => ({
        ...candidate,
        rank: randomUint32(rankSeed, `service-zone-rank:${candidate.candidateId}`, 0),
      }))
      .sort((a, b) => (a.rank - b.rank) || compareIds(a.candidateId, b.candidateId));
    const selected = [];
    for (const candidate of ranked) {
      if (selected.length >= generation.targetCount) break;
      if (!candidate.hasTaxiAccess) {
        reports.push(reportEntry({
          candidateId: candidate.candidateId,
          reason: SERVICE_ZONE_REASONS.NO_TAXI_ACCESS,
          detail: candidate.laneId,
        }));
        continue;
      }
      const overlap = findExclusionOverlap(candidate.polygon, exclusions);
      if (overlap !== null) {
        reports.push(reportEntry({
          candidateId: candidate.candidateId,
          reason: OVERLAP_REASON_BY_KIND[overlap.kind],
          detail: overlap.exclusionId,
        }));
        continue;
      }
      selected.push(candidate);
    }
    selected.sort((a, b) => compareIds(a.candidateId, b.candidateId));
    const kinds = generatedKinds(selected.length, generation.kindMode);
    acceptedInputs = selected.map((candidate, index) => {
      const kind = kinds[index];
      const zoneId = boundedSemanticId(
        `zone:${candidate.laneId}:mid:${kind}`,
        'zone:',
        `zone:${candidate.laneId}:mid:${kind}`,
      );
      if (candidateIdByZoneId.has(zoneId)) {
        throw new Error(`service zones invariant: duplicate generated zone ${zoneId}`);
      }
      candidateIdByZoneId.set(zoneId, candidate.candidateId);
      return {
        zoneId,
        kind,
        access: [SERVICE_ZONE_ACCESS_CLASS],
        polygon: candidate.polygon,
        laneIds: [candidate.laneId],
        anchor: { point: candidate.anchorPoint, laneId: candidate.laneId },
      };
    });
  }

  let finalMap;
  let finalGraph;
  let finalMatrix = null;

  if (acceptedInputs.length > 0) {
    const candidateMap = buildMap(acceptedInputs);
    const candidateZones = candidateMap.serviceZones;
    if (candidateZones.length !== acceptedInputs.length) {
      throw new Error('service zones invariant: zone count changed during canonicalization');
    }
    const candidateGraph = createLaneGraph(candidateMap);
    let primaryIndices = candidateZones.map((_, index) => index);
    let candidateMatrix = null;
    if (candidateZones.length >= 2) {
      const planner = createRoutePlanner(candidateGraph);
      candidateMatrix = routeMatrix(planner, candidateZones);
      primaryIndices = choosePrimaryIndices(candidateZones, candidateMatrix);
    }
    if (primaryIndices.length !== candidateZones.length) {
      const primarySet = new Set(primaryIndices);
      const activeZones = [];
      for (let index = 0; index < candidateZones.length; index++) {
        const zone = candidateZones[index];
        if (primarySet.has(index)) {
          activeZones.push(zone);
          continue;
        }
        let detail = null;
        for (const primaryIndex of primaryIndices) {
          if (!isReadyRoute(candidateMatrix[index][primaryIndex])) {
            const result = candidateMatrix[index][primaryIndex];
            detail = result === null ? null : result.status;
            break;
          }
        }
        if (detail === null) {
          for (const primaryIndex of primaryIndices) {
            if (!isReadyRoute(candidateMatrix[primaryIndex][index])) {
              const result = candidateMatrix[primaryIndex][index];
              detail = result === null ? null : result.status;
              break;
            }
          }
        }
        reports.push(reportEntry({
          candidateId: candidateIdByZoneId.get(zone.zoneId) ?? null,
          zoneId: zone.zoneId,
          kind: zone.kind,
          reason: SERVICE_ZONE_REASONS.NO_ROUTE,
          detail,
        }));
      }
      finalMap = buildMap(activeZones.map(zoneForMapInput));
      finalGraph = createLaneGraph(finalMap);
      if (finalMap.serviceZones.length >= 2) {
        const finalPlanner = createRoutePlanner(finalGraph);
        finalMatrix = routeMatrix(finalPlanner, finalMap.serviceZones);
        for (let i = 0; i < finalMap.serviceZones.length; i++) {
          for (let j = 0; j < finalMap.serviceZones.length; j++) {
            if (i !== j && !isReadyRoute(finalMatrix[i][j])) {
              throw new Error('service zones invariant: active pair route is not READY');
            }
          }
        }
      }
    } else {
      finalMap = candidateMap;
      finalGraph = candidateGraph;
      finalMatrix = candidateMatrix;
    }
  } else {
    finalMap = buildMap([]);
    finalGraph = createLaneGraph(finalMap);
  }

  const finalZones = finalMap.serviceZones;
  const zoneById = new Map(finalZones.map((zone) => [zone.zoneId, zone]));
  const zoneIndexById = new Map(finalZones.map((zone, index) => [zone.zoneId, index]));
  const anchors = Object.freeze(finalZones.map((zone) => buildZoneAnchor(finalGraph, zone)));
  const anchorById = new Map(anchors.map((anchor) => [anchor.zoneId, anchor]));

  const routeRecords = [];
  const routeByPair = new Map();
  if (finalZones.length >= 2) {
    if (finalMatrix === null) throw new Error('service zones invariant: missing route matrix');
    for (let i = 0; i < finalZones.length; i++) {
      for (let j = 0; j < finalZones.length; j++) {
        if (i === j) continue;
        const fromZone = finalZones[i];
        const toZone = finalZones[j];
        const result = finalMatrix[i][j];
        if (!isReadyRoute(result)) throw new Error('service zones invariant: missing READY route');
        const routeId = boundedSemanticId(
          `service-route:${fromZone.zoneId}->${toZone.zoneId}`,
          'service-route:',
          `${fromZone.zoneId}->${toZone.zoneId}`,
        );
        const record = Object.freeze({
          routeId,
          status: ROUTE_STATUS.READY,
          fromZoneId: fromZone.zoneId,
          toZoneId: toZone.zoneId,
          fromLaneId: fromZone.anchor.laneId,
          toLaneId: result.destinationLaneId,
          path: result.path,
          laneCount: result.laneCount,
          costSeconds: result.costSeconds,
          distanceM: result.distanceM,
          graphVersion: result.graphVersion,
          costVersion: result.costVersion,
          blockedSignature: result.blockedSignature,
          trafficSignature: result.trafficSignature,
        });
        routeRecords.push(record);
        routeByPair.set(`${fromZone.zoneId}\u0000${toZone.zoneId}`, record);
      }
    }
  }
  const routes = Object.freeze(routeRecords);
  const circulationRoutes = finalZones.length >= 2
    ? Object.freeze(finalZones.map((zone, index) => {
      const nextZone = finalZones[(index + 1) % finalZones.length];
      const record = routeByPair.get(`${zone.zoneId}\u0000${nextZone.zoneId}`);
      if (record === undefined) throw new Error('service zones invariant: missing circulation route');
      return record;
    }))
    : EMPTY;
  const pickupZones = Object.freeze(finalZones.filter((zone) => zoneAllowsPickup(zone)));
  const dropoffZones = Object.freeze(finalZones.filter((zone) => zoneAllowsDropoff(zone)));

  reports.sort((a, b) => (
    compareIds(a.candidateId ?? '', b.candidateId ?? '')
    || compareIds(a.zoneId ?? '', b.zoneId ?? '')
    || compareIds(a.reason, b.reason)
    || compareIds(a.detail ?? '', b.detail ?? '')
  ));
  const closedZones = Object.freeze(reports.map((report) => Object.freeze({
    candidateId: report.candidateId,
    zoneId: report.zoneId,
    kind: report.kind,
    reason: report.reason,
    detail: report.detail,
  })));

  const costVersion = ROUTE_COST_MODEL.version;
  const graphVersion = finalMap.graphVersion;
  const closedByReason = {};
  for (const reason of Object.values(SERVICE_ZONE_REASONS)) closedByReason[reason] = 0;
  for (const report of closedZones) closedByReason[report.reason] += 1;
  const stats = Object.freeze({
    schemaVersion: SERVICE_ZONES_SCHEMA_VERSION,
    domainId,
    seed,
    mapId: finalMap.mapId,
    graphVersion,
    costVersion,
    laneCount: finalGraph.laneCount,
    zoneCount: finalZones.length,
    pickupZoneCount: pickupZones.length,
    dropoffZoneCount: dropoffZones.length,
    anchorCount: anchors.length,
    routeCount: routes.length,
    circulationRouteCount: circulationRoutes.length,
    closedZoneCount: closedZones.length,
    closedByReason: Object.freeze(closedByReason),
    exclusionCount: exclusions.length,
  });
  const circulationOrder = Object.freeze(finalZones.map((zone) => zone.zoneId));
  const circulationRouteIds = Object.freeze(circulationRoutes.map((route) => route.routeId));
  const snapshot = Object.freeze({
    schemaVersion: SERVICE_ZONES_SCHEMA_VERSION,
    domainId,
    seed,
    mapId: finalMap.mapId,
    graphVersion,
    costVersion,
    worldBounds,
    zones: finalZones,
    anchors,
    routes,
    circulation: Object.freeze({ order: circulationOrder, routeIds: circulationRouteIds }),
    closedZones,
  });

  const api = {
    schemaVersion: SERVICE_ZONES_SCHEMA_VERSION,
    domainId,
    seed,
    mapId: finalMap.mapId,
    graphVersion,
    costVersion,
    map: finalMap,
    graph: finalGraph,
    worldBounds() {
      return worldBounds;
    },
    zones() {
      return finalZones;
    },
    zone(zoneId) {
      requireZoneId(zoneId);
      return zoneById.get(zoneId) ?? null;
    },
    pickupZones() {
      return pickupZones;
    },
    dropoffZones() {
      return dropoffZones;
    },
    anchors() {
      return anchors;
    },
    anchor(zoneId) {
      requireZoneId(zoneId);
      return anchorById.get(zoneId) ?? null;
    },
    routes() {
      return routes;
    },
    routeBetween(fromZoneId, toZoneId) {
      requireZoneId(fromZoneId, 'fromZoneId');
      requireZoneId(toZoneId, 'toZoneId');
      if (fromZoneId === toZoneId) return null;
      return routeByPair.get(`${fromZoneId}\u0000${toZoneId}`) ?? null;
    },
    circulationRoutes() {
      return circulationRoutes;
    },
    circulationRoute(zoneId) {
      requireZoneId(zoneId);
      const index = zoneIndexById.get(zoneId);
      if (index === undefined || finalZones.length < 2) return null;
      const nextZone = finalZones[(index + 1) % finalZones.length];
      return routeByPair.get(`${zoneId}\u0000${nextZone.zoneId}`) ?? null;
    },
    closedZones() {
      return closedZones;
    },
    createPlanner(plannerOptions) {
      return createRoutePlanner(finalGraph, plannerOptions);
    },
    stats() {
      return stats;
    },
    snapshot() {
      return snapshot;
    },
  };
  return Object.freeze(api);
}
