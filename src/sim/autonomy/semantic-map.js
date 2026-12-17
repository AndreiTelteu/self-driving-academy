/**
 * Semantic map data: validation, immutable normalization and deterministic 120 m grid generation.
 *
 * Contract: `validateMapData(input)` returns a deeply frozen canonical map
 * (`schemaVersion: 'autonomy-map-v1'`, SI metres, map axes `+X` zero heading
 * with positive heading toward `+Z`), sorting lanes/intersections/connections/
 * zones by stable ID and computing a content fingerprint when `graphVersion`
 * is omitted. `createGridMap(config?)` builds the procedural 120 m street grid
 * (junctions at multiples of 120, ±600 m defaults, inset junction boxes and
 * lane offset 7.5 m), with explicit CONTINUATION and TURN connections carrying
 * validated movement points. Exports: `MAP_SCHEMA_VERSION`, `ACCESS_CLASSES`,
 * `MAP_LIMITS`, `deterministicHash()`, `validateMapData()`, `createGridMap()`.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock or
 * unseeded randomness; never mutates caller input; deterministic across runs.
 */

export const MAP_SCHEMA_VERSION = 'autonomy-map-v1';
export const ACCESS_CLASSES = Object.freeze(['CIVIL', 'TAXI']);
export const MAP_LIMITS = Object.freeze({
  maxIdLength: 256,
  maxGraphVersionLength: 128,
  maxPointsPerLane: 4096,
  maxPolygonVertices: 256,
  maxCoordinateM: 1_000_000,
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const ROAD_CATEGORIES = new Set(['urban', 'residential']);
const ZONE_KINDS = new Set(['PICKUP', 'DROPOFF', 'BOTH']);
const VALIDATED_MAPS = new WeakSet();
const EPSILON = 1e-9;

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

function requireString(value, path, { max = MAP_LIMITS.maxIdLength } = {}) {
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

function requirePoint3(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${path}: expected [x, y, z]`);
  }
  const limit = MAP_LIMITS.maxCoordinateM;
  return [
    requireFiniteNumber(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFiniteNumber(value[1], `${path}[1]`, { min: -limit, max: limit }),
    requireFiniteNumber(value[2], `${path}[2]`, { min: -limit, max: limit }),
  ];
}

function requirePoint2(value, path) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${path}: expected [x, z]`);
  }
  const limit = MAP_LIMITS.maxCoordinateM;
  return [
    requireFiniteNumber(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFiniteNumber(value[1], `${path}[1]`, { min: -limit, max: limit }),
  ];
}

function normalizeAccess(value, path, { requireTaxi = false } = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${path}: expected a non-empty array of access classes`);
  }
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string' || !ACCESS_SET.has(item)) {
      throw new RangeError(`${path}[${i}]: expected TAXI or CIVIL`);
    }
    if (seen.has(item)) throw new RangeError(`${path}: duplicate access class "${item}"`);
    seen.add(item);
  }
  const sorted = ACCESS_CLASSES.filter((item) => seen.has(item));
  if (requireTaxi && !seen.has('TAXI')) {
    throw new RangeError(`${path}: service zones must include TAXI access`);
  }
  return sorted;
}

function normalizeLanePoints(value, path) {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected an array of points`);
  if (value.length < 2) throw new RangeError(`${path}: a lane needs at least 2 points`);
  if (value.length > MAP_LIMITS.maxPointsPerLane) {
    throw new RangeError(`${path}: exceeds ${MAP_LIMITS.maxPointsPerLane} points`);
  }
  const points = [];
  let previous = null;
  for (let i = 0; i < value.length; i++) {
    const point = requirePoint3(value[i], `${path}[${i}]`);
    if (previous && point[0] === previous[0] && point[1] === previous[1] && point[2] === previous[2]) {
      throw new RangeError(`${path}[${i}]: consecutive duplicate point`);
    }
    points.push(point);
    previous = point;
  }
  return points;
}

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
  const eps = EPSILON;
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps))
    && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  if (Math.abs(o1) <= eps && pointOnSegment2D(c, a, b, eps)) return true;
  if (Math.abs(o2) <= eps && pointOnSegment2D(d, a, b, eps)) return true;
  if (Math.abs(o3) <= eps && pointOnSegment2D(a, c, d, eps)) return true;
  if (Math.abs(o4) <= eps && pointOnSegment2D(b, c, d, eps)) return true;
  return false;
}

function pointInPolygonInclusive(px, pz, polygon) {
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    if (pointOnSegment2D([px, pz], polygon[j], polygon[i], EPSILON)) return true;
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

function normalizePolygon(value, path) {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected an array of [x, z] vertices`);
  if (value.length > MAP_LIMITS.maxPolygonVertices + 1) {
    throw new RangeError(`${path}: exceeds ${MAP_LIMITS.maxPolygonVertices} vertices`);
  }
  let polygon = value.map((entry, index) => requirePoint2(entry, `${path}[${index}]`));
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 vertices`);
  const first = polygon[0];
  const last = polygon[polygon.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) polygon = polygon.slice(0, -1);
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 distinct vertices`);
  if (polygon.length > MAP_LIMITS.maxPolygonVertices) {
    throw new RangeError(`${path}: exceeds ${MAP_LIMITS.maxPolygonVertices} vertices`);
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

function validateGrid(value, path) {
  checkKeys(value, ['blockM', 'minX', 'maxX', 'minZ', 'maxZ'], path);
  const limit = MAP_LIMITS.maxCoordinateM;
  const blockM = requireFiniteNumber(value.blockM, `${path}.blockM`, { min: 0, exclusiveMin: true, max: limit });
  const minX = requireFiniteNumber(value.minX, `${path}.minX`, { min: -limit, max: limit });
  const maxX = requireFiniteNumber(value.maxX, `${path}.maxX`, { min: -limit, max: limit });
  const minZ = requireFiniteNumber(value.minZ, `${path}.minZ`, { min: -limit, max: limit });
  const maxZ = requireFiniteNumber(value.maxZ, `${path}.maxZ`, { min: -limit, max: limit });
  if (!(maxX > minX)) throw new RangeError(`${path}: maxX must be greater than minX`);
  if (!(maxZ > minZ)) throw new RangeError(`${path}: maxZ must be greater than minZ`);
  for (const [name, span] of [['X', maxX - minX], ['Z', maxZ - minZ]]) {
    const steps = span / blockM;
    if (Math.abs(steps - Math.round(steps)) > 1e-9) {
      throw new RangeError(`${path}: ${name} span must be a multiple of blockM`);
    }
  }
  for (const [name, coordinate] of [['minX', minX], ['maxX', maxX], ['minZ', minZ], ['maxZ', maxZ]]) {
    const steps = coordinate / blockM;
    if (Math.abs(steps - Math.round(steps)) > 1e-9) {
      throw new RangeError(`${path}.${name}: must be aligned to a multiple of blockM`);
    }
  }
  return { blockM, minX, maxX, minZ, maxZ };
}

function normalizeMovement(value, path) {
  checkKeys(value, ['id', 'points'], path);
  const id = requireString(value.id, `${path}.id`);
  if (!Array.isArray(value.points)) {
    throw new TypeError(`${path}.points: expected an array of points`);
  }
  if (value.points.length < 2) throw new RangeError(`${path}.points: needs at least 2 points`);
  if (value.points.length > MAP_LIMITS.maxPointsPerLane) {
    throw new RangeError(`${path}.points: exceeds ${MAP_LIMITS.maxPointsPerLane} points`);
  }
  const points = [];
  let previous = null;
  for (let i = 0; i < value.points.length; i++) {
    const point = requirePoint3(value.points[i], `${path}.points[${i}]`);
    if (previous && point[0] === previous[0] && point[1] === previous[1] && point[2] === previous[2]) {
      throw new RangeError(`${path}.points[${i}]: consecutive duplicate point`);
    }
    points.push(point);
    previous = point;
  }
  return { id, points };
}

function normalizeServiceZone(value, path, laneById) {
  checkKeys(value, [
    'zoneId', 'kind', 'access', 'polygon', 'laneIds', 'anchor', 'minHeightM', 'maxHeightM',
  ], path);
  const zoneId = requireString(value.zoneId, `${path}.zoneId`);
  if (typeof value.kind !== 'string' || !ZONE_KINDS.has(value.kind)) {
    throw new RangeError(`${path}.kind: expected PICKUP, DROPOFF or BOTH`);
  }
  const access = normalizeAccess(value.access, `${path}.access`, { requireTaxi: true });
  const polygon = normalizePolygon(value.polygon, `${path}.polygon`);
  if (!Array.isArray(value.laneIds) || value.laneIds.length === 0) {
    throw new TypeError(`${path}.laneIds: expected a non-empty array of lane IDs`);
  }
  const laneIdsSeen = new Set();
  for (let i = 0; i < value.laneIds.length; i++) {
    const laneId = requireString(value.laneIds[i], `${path}.laneIds[${i}]`);
    if (!laneById.has(laneId)) {
      throw new RangeError(`${path}.laneIds[${i}]: unknown lane "${laneId}"`);
    }
    if (laneIdsSeen.has(laneId)) {
      throw new RangeError(`${path}.laneIds: duplicate lane "${laneId}"`);
    }
    laneIdsSeen.add(laneId);
  }
  const laneIds = [...laneIdsSeen].sort(compareIds);
  checkKeys(value.anchor, ['point', 'laneId'], `${path}.anchor`);
  const anchorPoint = requirePoint3(value.anchor.point, `${path}.anchor.point`);
  const anchorLaneId = requireString(value.anchor.laneId, `${path}.anchor.laneId`);
  if (!laneIdsSeen.has(anchorLaneId)) {
    throw new RangeError(`${path}.anchor.laneId: must be one of the zone laneIds`);
  }
  if (!pointInPolygonInclusive(anchorPoint[0], anchorPoint[2], polygon)) {
    throw new RangeError(`${path}.anchor.point: must lie inside the zone polygon`);
  }
  const minHeightM = value.minHeightM === undefined
    ? null
    : requireFiniteNumber(value.minHeightM, `${path}.minHeightM`, {
      min: -MAP_LIMITS.maxCoordinateM, max: MAP_LIMITS.maxCoordinateM,
    });
  const maxHeightM = value.maxHeightM === undefined
    ? null
    : requireFiniteNumber(value.maxHeightM, `${path}.maxHeightM`, {
      min: -MAP_LIMITS.maxCoordinateM, max: MAP_LIMITS.maxCoordinateM,
    });
  if (minHeightM !== null && maxHeightM !== null && !(maxHeightM > minHeightM)) {
    throw new RangeError(`${path}: maxHeightM must be greater than minHeightM`);
  }
  return {
    zoneId,
    kind: value.kind,
    access,
    polygon,
    laneIds,
    anchor: { point: anchorPoint, laneId: anchorLaneId },
    minHeightM,
    maxHeightM,
  };
}

function normalizeGridInput(config) {
  const limit = MAP_LIMITS.maxCoordinateM;
  const blockM = requireFiniteNumber(config.blockM ?? 120, 'config.blockM', {
    min: 0, exclusiveMin: true, max: limit,
  });
  const coordinate = (value, fallback, name) => requireFiniteNumber(value ?? fallback, `config.${name}`, {
    min: -limit, max: limit,
  });
  const minX = coordinate(config.minX, -600, 'minX');
  const maxX = coordinate(config.maxX, 600, 'maxX');
  const minZ = coordinate(config.minZ, -600, 'minZ');
  const maxZ = coordinate(config.maxZ, 600, 'maxZ');
  for (const [name, value] of [['minX', minX], ['maxX', maxX], ['minZ', minZ], ['maxZ', maxZ]]) {
    const steps = value / blockM;
    if (Math.abs(steps - Math.round(steps)) > 1e-9) {
      throw new RangeError(`config.${name}: must be a multiple of blockM (${blockM})`);
    }
  }
  if (!(maxX > minX)) throw new RangeError('config: maxX must be greater than minX');
  if (!(maxZ > minZ)) throw new RangeError('config: maxZ must be greater than minZ');
  const laneOffsetM = requireFiniteNumber(config.laneOffsetM ?? 7.5, 'config.laneOffsetM', {
    min: 0, exclusiveMin: true,
  });
  const junctionInsetM = requireFiniteNumber(config.junctionInsetM ?? 15, 'config.junctionInsetM', {
    min: 0, exclusiveMin: true,
  });
  if (!(junctionInsetM > laneOffsetM)) {
    throw new RangeError('config.junctionInsetM: must be greater than laneOffsetM');
  }
  if (!(junctionInsetM * 2 < blockM)) {
    throw new RangeError('config.junctionInsetM: 2 * inset must be smaller than blockM');
  }
  const speedLimitMps = requireFiniteNumber(config.speedLimitMps ?? 13.89, 'config.speedLimitMps', {
    min: 0, exclusiveMin: true, max: 200,
  });
  const category = config.category ?? 'urban';
  if (typeof category !== 'string' || !ROAD_CATEGORIES.has(category)) {
    throw new RangeError('config.category: expected urban or residential');
  }
  const access = normalizeAccess(config.access ?? ['CIVIL', 'TAXI'], 'config.access');
  const serviceZones = config.serviceZones ?? [];
  if (!Array.isArray(serviceZones)) {
    throw new TypeError('config.serviceZones: expected an array');
  }
  return {
    blockM, minX, maxX, minZ, maxZ, laneOffsetM, junctionInsetM, speedLimitMps, category, access, serviceZones,
  };
}

function rotateVector(x, z, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [x * cos - z * sin, x * sin + z * cos];
}

function turnMovementPoints(fromPoint, toPoint, rightVector, radius, sweep) {
  const centerX = fromPoint[0] + radius * rightVector[0];
  const centerZ = fromPoint[2] + radius * rightVector[1];
  const vx = fromPoint[0] - centerX;
  const vz = fromPoint[2] - centerZ;
  const points = [];
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const angle = sweep * (i / steps);
    const [rx, rz] = rotateVector(vx, vz, angle);
    points.push([centerX + rx, 0, centerZ + rz]);
  }
  points[0] = [fromPoint[0], fromPoint[1], fromPoint[2]];
  points[steps] = [toPoint[0], toPoint[1], toPoint[2]];
  return points;
}

/**
 * Deterministic 64-bit FNV-style text fingerprint (16 lowercase hex digits).
 * Used only for version tags and cache signatures; never for security.
 */
export function deterministicHash(text) {
  if (typeof text !== 'string') throw new TypeError('deterministicHash expects a string');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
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
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  throw new TypeError('stableStringify: unsupported value');
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function normalizeDestinationId(value, path) {
  return requireString(value, path);
}

/**
 * Validate and canonicalize semantic map data into a deeply frozen map.
 */
export function validateMapData(input) {
  if (VALIDATED_MAPS.has(input)) return input;
  checkKeys(input, [
    'schemaVersion', 'mapId', 'units', 'graphVersion', 'grid', 'lanes',
    'intersections', 'connections', 'serviceZones',
  ], 'map');
  if (input.schemaVersion !== MAP_SCHEMA_VERSION) {
    throw new RangeError(`map.schemaVersion: expected "${MAP_SCHEMA_VERSION}"`);
  }
  const mapId = requireString(input.mapId, 'map.mapId');
  if (input.units !== 'SI') throw new RangeError('map.units: expected "SI"');
  let explicitVersion = null;
  if (input.graphVersion !== undefined) {
    explicitVersion = requireString(input.graphVersion, 'map.graphVersion', {
      max: MAP_LIMITS.maxGraphVersionLength,
    });
  }
  const grid = input.grid === undefined || input.grid === null ? null : validateGrid(input.grid, 'map.grid');

  if (!Array.isArray(input.lanes)) throw new TypeError('map.lanes: expected an array');
  const laneById = new Map();
  for (let i = 0; i < input.lanes.length; i++) {
    const raw = input.lanes[i];
    const path = `map.lanes[${i}]`;
    checkKeys(raw, [
      'id', 'access', 'category', 'speedLimitMps', 'points', 'leftNeighborId', 'rightNeighborId',
    ], path);
    const id = requireString(raw.id, `${path}.id`);
    if (laneById.has(id)) throw new RangeError(`${path}.id: duplicate lane ID "${id}"`);
    const access = normalizeAccess(raw.access, `${path}.access`);
    if (typeof raw.category !== 'string' || !ROAD_CATEGORIES.has(raw.category)) {
      throw new RangeError(`${path}.category: expected urban or residential`);
    }
    const category = raw.category;
    const speedLimitMps = requireFiniteNumber(raw.speedLimitMps, `${path}.speedLimitMps`, {
      min: 0, exclusiveMin: true, max: 200,
    });
    const points = normalizeLanePoints(raw.points, `${path}.points`);
    const leftNeighborId = raw.leftNeighborId === undefined || raw.leftNeighborId === null
      ? null
      : normalizeDestinationId(raw.leftNeighborId, `${path}.leftNeighborId`);
    const rightNeighborId = raw.rightNeighborId === undefined || raw.rightNeighborId === null
      ? null
      : normalizeDestinationId(raw.rightNeighborId, `${path}.rightNeighborId`);
    if (leftNeighborId !== null && rightNeighborId !== null && leftNeighborId === rightNeighborId) {
      throw new RangeError(`${path}: leftNeighborId and rightNeighborId must differ`);
    }
    const lane = {
      id, access, category, speedLimitMps, points, leftNeighborId, rightNeighborId,
    };
    laneById.set(id, lane);
  }

  for (const lane of laneById.values()) {
    for (const [side, neighborId, opposite] of [
      ['leftNeighborId', lane.leftNeighborId, 'rightNeighborId'],
      ['rightNeighborId', lane.rightNeighborId, 'leftNeighborId'],
    ]) {
      if (neighborId === null) continue;
      const neighbor = laneById.get(neighborId);
      if (!neighbor) {
        throw new RangeError(`lane "${lane.id}".${side}: unknown lane "${neighborId}"`);
      }
      if (neighbor.id === lane.id) {
        throw new RangeError(`lane "${lane.id}".${side}: a lane cannot be its own neighbor`);
      }
      if (neighbor[opposite] !== lane.id) {
        throw new RangeError(
          `lane "${lane.id}".${side}: adjacency must be reciprocal (${neighborId}.${opposite} === "${lane.id}")`,
        );
      }
    }
  }

  const intersectionById = new Map();
  const rawIntersections = input.intersections ?? [];
  if (!Array.isArray(rawIntersections)) throw new TypeError('map.intersections: expected an array');
  for (let i = 0; i < rawIntersections.length; i++) {
    const raw = rawIntersections[i];
    const path = `map.intersections[${i}]`;
    checkKeys(raw, ['id', 'center'], path);
    const id = requireString(raw.id, `${path}.id`);
    if (intersectionById.has(id)) throw new RangeError(`${path}.id: duplicate intersection "${id}"`);
    const center = requirePoint3(raw.center, `${path}.center`);
    intersectionById.set(id, { id, center });
  }

  const rawConnections = input.connections ?? [];
  if (!Array.isArray(rawConnections)) throw new TypeError('map.connections: expected an array');
  const pairSeen = new Set();
  const movementSeen = new Set();
  const connections = [];
  for (let i = 0; i < rawConnections.length; i++) {
    const raw = rawConnections[i];
    const path = `map.connections[${i}]`;
    checkKeys(raw, ['from', 'to', 'kind', 'intersectionId', 'movement'], path);
    const from = requireString(raw.from, `${path}.from`);
    const to = requireString(raw.to, `${path}.to`);
    if (!laneById.has(from)) throw new RangeError(`${path}.from: unknown lane "${from}"`);
    if (!laneById.has(to)) throw new RangeError(`${path}.to: unknown lane "${to}"`);
    if (from === to) throw new RangeError(`${path}: a connection cannot join a lane to itself`);
    const pairKey = `${from}\u0000${to}`;
    if (pairSeen.has(pairKey)) {
      throw new RangeError(`${path}: duplicate connection from "${from}" to "${to}"`);
    }
    pairSeen.add(pairKey);
    if (raw.kind !== 'CONTINUATION' && raw.kind !== 'TURN') {
      throw new RangeError(`${path}.kind: expected CONTINUATION or TURN`);
    }
    let intersectionId = null;
    let movement = null;
    if (raw.kind === 'CONTINUATION') {
      if (raw.intersectionId !== undefined && raw.intersectionId !== null) {
        throw new RangeError(`${path}.intersectionId: CONTINUATION must not name an intersection`);
      }
      if (raw.movement !== undefined && raw.movement !== null) {
        throw new RangeError(`${path}.movement: CONTINUATION must have movement = null`);
      }
    } else {
      intersectionId = requireString(raw.intersectionId, `${path}.intersectionId`);
      if (!intersectionById.has(intersectionId)) {
        throw new RangeError(`${path}.intersectionId: unknown intersection "${intersectionId}"`);
      }
      if (raw.movement === undefined || raw.movement === null) {
        throw new RangeError(`${path}.movement: TURN must carry a movement`);
      }
      movement = normalizeMovement(raw.movement, `${path}.movement`);
      const movementKey = `${intersectionId}\u0000${movement.id}`;
      if (movementSeen.has(movementKey)) {
        throw new RangeError(`${path}.movement.id: duplicate movement "${movement.id}" in "${intersectionId}"`);
      }
      movementSeen.add(movementKey);
    }
    connections.push({ from, to, kind: raw.kind, intersectionId, movement });
  }

  const rawZones = input.serviceZones ?? [];
  if (!Array.isArray(rawZones)) throw new TypeError('map.serviceZones: expected an array');
  const zoneById = new Map();
  for (let i = 0; i < rawZones.length; i++) {
    const zone = normalizeServiceZone(rawZones[i], `map.serviceZones[${i}]`, laneById);
    if (zoneById.has(zone.zoneId)) {
      throw new RangeError(`map.serviceZones[${i}].zoneId: duplicate zone "${zone.zoneId}"`);
    }
    zoneById.set(zone.zoneId, zone);
  }

  const lanes = [...laneById.values()].sort((a, b) => compareIds(a.id, b.id));
  const intersections = [...intersectionById.values()].sort((a, b) => compareIds(a.id, b.id));
  connections.sort((a, b) => (compareIds(a.from, b.from) || compareIds(a.to, b.to)));
  const serviceZones = [...zoneById.values()].sort((a, b) => compareIds(a.zoneId, b.zoneId));

  const content = {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId,
    units: 'SI',
    grid,
    lanes,
    intersections,
    connections,
    serviceZones,
  };
  const graphVersion = explicitVersion ?? `map-${deterministicHash(stableStringify(content))}`;
  const normalized = {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId,
    units: 'SI',
    graphVersion,
    grid,
    lanes,
    intersections,
    connections,
    serviceZones,
  };
  deepFreeze(normalized);
  VALIDATED_MAPS.add(normalized);
  return normalized;
}

const GRID_DIRECTIONS = Object.freeze({
  E: { forward: [1, 0], right: [0, 1], rightDir: 'S', leftDir: 'N' },
  W: { forward: [-1, 0], right: [0, -1], rightDir: 'N', leftDir: 'S' },
  S: { forward: [0, 1], right: [-1, 0], rightDir: 'W', leftDir: 'E' },
  N: { forward: [0, -1], right: [1, 0], rightDir: 'E', leftDir: 'W' },
});

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Build and validate the deterministic procedural 120 m grid map. Defaults are
 * proposed map configuration (urban 13.89 m/s, 7.5 m lane offset, 15 m junction
 * box inset) and can be overridden explicitly; no gameplay calibration is
 * implied by these defaults.
 */
export function createGridMap(config = {}) {
  checkKeys(config, [
    'mapId', 'graphVersion', 'blockM', 'minX', 'maxX', 'minZ', 'maxZ',
    'laneOffsetM', 'junctionInsetM', 'speedLimitMps', 'category', 'access', 'serviceZones',
  ], 'config');
  if (config.mapId !== undefined) requireString(config.mapId, 'config.mapId');
  if (config.graphVersion !== undefined) {
    requireString(config.graphVersion, 'config.graphVersion', { max: MAP_LIMITS.maxGraphVersionLength });
  }
  const cfg = normalizeGridInput(config);
  const {
    blockM, minX, maxX, minZ, maxZ, laneOffsetM, junctionInsetM, speedLimitMps, category, access, serviceZones,
  } = cfg;
  const nx = Math.round((maxX - minX) / blockM) + 1;
  const nz = Math.round((maxZ - minZ) / blockM) + 1;
  const xs = Array.from({ length: nx }, (_, i) => cleanZero(minX + i * blockM));
  const zs = Array.from({ length: nz }, (_, i) => cleanZero(minZ + i * blockM));

  const hLaneId = (dir, z, x0) => `grid:h:${dir}:${z}:${x0}`;
  const vLaneId = (dir, x, z0) => `grid:v:${dir}:${x}:${z0}`;

  const lanes = [];
  const laneById = new Map();
  const addLane = (id, points) => {
    const lane = {
      id,
      access: [...access],
      category,
      speedLimitMps,
      points,
      leftNeighborId: null,
      rightNeighborId: null,
    };
    lanes.push(lane);
    laneById.set(id, lane);
  };

  for (const z of zs) {
    for (let xIndex = 0; xIndex < xs.length - 1; xIndex++) {
      const x0 = xs[xIndex];
      const x1 = xs[xIndex + 1];
      addLane(hLaneId('E', z, x0), [
        [cleanZero(x0 + junctionInsetM), 0, cleanZero(z + laneOffsetM)],
        [cleanZero(x1 - junctionInsetM), 0, cleanZero(z + laneOffsetM)],
      ]);
      addLane(hLaneId('W', z, x0), [
        [cleanZero(x1 - junctionInsetM), 0, cleanZero(z - laneOffsetM)],
        [cleanZero(x0 + junctionInsetM), 0, cleanZero(z - laneOffsetM)],
      ]);
    }
  }
  for (const x of xs) {
    for (let zIndex = 0; zIndex < zs.length - 1; zIndex++) {
      const z0 = zs[zIndex];
      const z1 = zs[zIndex + 1];
      addLane(vLaneId('S', x, z0), [
        [cleanZero(x - laneOffsetM), 0, cleanZero(z0 + junctionInsetM)],
        [cleanZero(x - laneOffsetM), 0, cleanZero(z1 - junctionInsetM)],
      ]);
      addLane(vLaneId('N', x, z0), [
        [cleanZero(x + laneOffsetM), 0, cleanZero(z1 - junctionInsetM)],
        [cleanZero(x + laneOffsetM), 0, cleanZero(z0 + junctionInsetM)],
      ]);
    }
  }

  const intersections = [];
  const connections = [];
  const epsilon = 1e-9;
  const hasMoreX = (x) => x < maxX - epsilon;
  const hasLessX = (x) => x > minX + epsilon;
  const hasMoreZ = (z) => z < maxZ - epsilon;
  const hasLessZ = (z) => z > minZ + epsilon;

  for (const z of zs) {
    for (const x of xs) {
      const intersectionId = `grid:junction:${x}:${z}`;
      intersections.push({ id: intersectionId, center: [x, 0, z] });
      const incoming = [];
      if (hasLessX(x)) incoming.push({ id: hLaneId('E', z, cleanZero(x - blockM)), dir: 'E' });
      if (hasMoreX(x)) incoming.push({ id: hLaneId('W', z, x), dir: 'W' });
      if (hasLessZ(z)) incoming.push({ id: vLaneId('S', x, cleanZero(z - blockM)), dir: 'S' });
      if (hasMoreZ(z)) incoming.push({ id: vLaneId('N', x, z), dir: 'N' });
      const outgoing = new Map();
      if (hasMoreX(x)) outgoing.set('E', hLaneId('E', z, x));
      if (hasLessX(x)) outgoing.set('W', hLaneId('W', z, cleanZero(x - blockM)));
      if (hasMoreZ(z)) outgoing.set('S', vLaneId('S', x, z));
      if (hasLessZ(z)) outgoing.set('N', vLaneId('N', x, cleanZero(z - blockM)));

      for (const approach of incoming) {
        const fromLane = laneById.get(approach.id);
        if (!fromLane) throw new Error(`grid map invariant: missing incoming lane ${approach.id}`);
        const straight = outgoing.get(approach.dir);
        if (straight) {
          connections.push({
            from: approach.id,
            to: straight,
            kind: 'CONTINUATION',
            intersectionId: null,
            movement: null,
          });
        }
        const direction = GRID_DIRECTIONS[approach.dir];
        for (const [outDir, turn] of [
          [direction.rightDir, 'right'],
          [direction.leftDir, 'left'],
        ]) {
          const to = outgoing.get(outDir);
          if (!to) continue;
          const toLane = laneById.get(to);
          if (!toLane) throw new Error(`grid map invariant: missing outgoing lane ${to}`);
          const fromPoint = fromLane.points[fromLane.points.length - 1];
          const toPoint = toLane.points[0];
          const right = direction.right;
          const radius = turn === 'right'
            ? junctionInsetM - laneOffsetM
            : junctionInsetM + laneOffsetM;
          const sweep = turn === 'right' ? Math.PI / 2 : -Math.PI / 2;
          const centerDirection = turn === 'right' ? right : [-right[0], -right[1]];
          const points = turnMovementPoints(fromPoint, toPoint, centerDirection, radius, sweep);
          connections.push({
            from: approach.id,
            to,
            kind: 'TURN',
            intersectionId,
            movement: {
              id: `${approach.id}->${to}`,
              points,
            },
          });
        }
      }
    }
  }

  const raw = {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: config.mapId ?? 'shuto-grid-120',
    units: 'SI',
    grid: { blockM, minX, maxX, minZ, maxZ },
    lanes,
    intersections,
    connections,
    serviceZones,
  };
  if (config.graphVersion !== undefined) raw.graphVersion = config.graphVersion;
  return validateMapData(raw);
}
