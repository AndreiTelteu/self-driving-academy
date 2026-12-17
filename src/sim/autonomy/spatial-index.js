/**
 * Mutable semantic 3D spatial index for vehicles, obstacles and zones.
 *
 * Contract: `createSpatialIndex(options?)` stores vehicles/obstacles as 3D
 * spheres (`{ kind, id, incarnation?, centerM, radiusM }`) and zones as
 * vertical prisms (`{ kind: 'zone', id, incarnation?, polygon, minHeightM,
 * maxHeightM }`, simple X/Z polygon including concave shapes). `upsert`
 * validates and deep-copies before atomic replacement (stale lower
 * incarnations are rejected); `remove(id, incarnation)` removes only the exact
 * identity and rejects a lower incarnation while leaving no tombstones after
 * removal; `reset()` increments the generation; `dispose()` is idempotent.
 * `query({ centerM, radiusM, kinds, exclude })` exact-tests geometry
 * intersection (including tangency and zone edges), separates overpasses by
 * height and returns intersecting entities sorted lexicographically by ID.
 * Limits: 110 vehicles, 96 obstacles, 512 zones, 128 vertices per zone (max
 * 718 entities and 65536 vertices), ID at most 128 characters, coordinates
 * within +/-1,000,000 m, query radius 0..1,000,000 m. Grid cells default to
 * 16 m with floor indexing (including negative coordinates); objects over 256
 * cells or beyond the 16384 reference cap fall back to scan inclusion, and a
 * query over more than 256 cells is exhaustive; candidates are never truncated.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock or
 * unseeded randomness; stored records and query results are frozen.
 * Exports: `createSpatialIndex()`, `SPATIAL_INDEX_LIMITS`, `SPATIAL_KINDS`.
 */

export const SPATIAL_INDEX_LIMITS = Object.freeze({
  cellSizeM: 16,
  maxVehicles: 110,
  maxObstacles: 96,
  maxZones: 512,
  maxZoneVertices: 128,
  maxEntities: 718,
  maxTotalVertices: 65536,
  maxReferencesPerObject: 256,
  maxTotalReferences: 16384,
  maxQueryCells: 256,
  maxIdLength: 128,
  maxCoordinateM: 1_000_000,
  maxSphereRadiusM: 1_000_000,
});

export const SPATIAL_KINDS = Object.freeze(['vehicle', 'obstacle', 'zone']);

const KIND_SET = new Set(SPATIAL_KINDS);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const EPSILON = 1e-9;
const KIND_LIMITS = Object.freeze({
  vehicle: SPATIAL_INDEX_LIMITS.maxVehicles,
  obstacle: SPATIAL_INDEX_LIMITS.maxObstacles,
  zone: SPATIAL_INDEX_LIMITS.maxZones,
});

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

function requireId(value, path = 'id') {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > SPATIAL_INDEX_LIMITS.maxIdLength) {
    throw new RangeError(`${path}: exceeds ${SPATIAL_INDEX_LIMITS.maxIdLength} UTF-16 code units`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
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
  const limit = SPATIAL_INDEX_LIMITS.maxCoordinateM;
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
  const limit = SPATIAL_INDEX_LIMITS.maxCoordinateM;
  return [
    requireFinite(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFinite(value[1], `${path}[1]`, { min: -limit, max: limit }),
  ];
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
  if (value.length > SPATIAL_INDEX_LIMITS.maxZoneVertices + 1) {
    throw new RangeError(`${path}: exceeds ${SPATIAL_INDEX_LIMITS.maxZoneVertices} vertices`);
  }
  let polygon = value.map((entry, index) => requirePoint2(entry, `${path}[${index}]`));
  if (polygon.length >= 2) {
    const first = polygon[0];
    const last = polygon[polygon.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) polygon = polygon.slice(0, -1);
  }
  if (polygon.length < 3) throw new RangeError(`${path}: a polygon needs at least 3 vertices`);
  if (polygon.length > SPATIAL_INDEX_LIMITS.maxZoneVertices) {
    throw new RangeError(`${path}: exceeds ${SPATIAL_INDEX_LIMITS.maxZoneVertices} vertices`);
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

function normalizeEntity(input) {
  if (!isPlainObject(input)) throw new TypeError('entity: expected a plain object');
  const kind = input.kind;
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    throw new RangeError('entity.kind: expected vehicle, obstacle or zone');
  }
  if (kind === 'zone') {
    checkKeys(input, ['kind', 'id', 'incarnation', 'polygon', 'minHeightM', 'maxHeightM'], 'entity');
    const id = requireId(input.id, 'entity.id');
    const incarnation = input.incarnation === undefined
      ? 0
      : requireInteger(input.incarnation, 'entity.incarnation');
    const polygon = normalizePolygon(input.polygon, 'entity.polygon');
    const limit = SPATIAL_INDEX_LIMITS.maxCoordinateM;
    const minHeightM = requireFinite(input.minHeightM, 'entity.minHeightM', { min: -limit, max: limit });
    const maxHeightM = requireFinite(input.maxHeightM, 'entity.maxHeightM', { min: -limit, max: limit });
    if (maxHeightM < minHeightM) {
      throw new RangeError('entity.maxHeightM: must be >= entity.minHeightM');
    }
    return deepFreeze({
      kind: 'zone', id, incarnation, polygon, minHeightM, maxHeightM,
    });
  }
  checkKeys(input, ['kind', 'id', 'incarnation', 'centerM', 'radiusM'], 'entity');
  const id = requireId(input.id, 'entity.id');
  const incarnation = input.incarnation === undefined
    ? 0
    : requireInteger(input.incarnation, 'entity.incarnation');
  const centerM = requireVector3(input.centerM, 'entity.centerM');
  const radiusM = requireFinite(input.radiusM, 'entity.radiusM', {
    min: 0, max: SPATIAL_INDEX_LIMITS.maxSphereRadiusM,
  });
  return deepFreeze({
    kind, id, incarnation, centerM, radiusM,
  });
}

function recordBbox(record) {
  if (record.kind === 'zone') {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const point of record.polygon) {
      if (point[0] < minX) minX = point[0];
      if (point[0] > maxX) maxX = point[0];
      if (point[1] < minZ) minZ = point[1];
      if (point[1] > maxZ) maxZ = point[1];
    }
    return { minX, maxX, minZ, maxZ };
  }
  return {
    minX: record.centerM[0] - record.radiusM,
    maxX: record.centerM[0] + record.radiusM,
    minZ: record.centerM[2] - record.radiusM,
    maxZ: record.centerM[2] + record.radiusM,
  };
}

function cellBox(minX, maxX, minZ, maxZ, cellSizeM) {
  const ix0 = Math.floor(minX / cellSizeM);
  const ix1 = Math.floor(maxX / cellSizeM);
  const iz0 = Math.floor(minZ / cellSizeM);
  const iz1 = Math.floor(maxZ / cellSizeM);
  return { ix0, ix1, iz0, iz1, count: (ix1 - ix0 + 1) * (iz1 - iz0 + 1) };
}

function distancePointToSegment2D(px, pz, a, b) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  if (lengthSq === 0) return Math.hypot(px - a[0], pz - a[1]);
  let t = ((px - a[0]) * dx + (pz - a[1]) * dz) / lengthSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (a[0] + t * dx), pz - (a[1] + t * dz));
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

function horizontalDistanceToPolygon(px, pz, polygon) {
  if (pointInPolygonInclusive(px, pz, polygon)) return 0;
  let best = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const distance = distancePointToSegment2D(px, pz, a, b);
    if (distance < best) best = distance;
  }
  return best;
}

function intersectsQuery(record, centerM, radiusM) {
  if (record.kind === 'zone') {
    const horizontal = horizontalDistanceToPolygon(centerM[0], centerM[2], record.polygon);
    let vertical = 0;
    if (centerM[1] < record.minHeightM) vertical = record.minHeightM - centerM[1];
    else if (centerM[1] > record.maxHeightM) vertical = centerM[1] - record.maxHeightM;
    return Math.hypot(horizontal, vertical) <= radiusM + EPSILON;
  }
  const distance = Math.hypot(
    centerM[0] - record.centerM[0],
    centerM[1] - record.centerM[1],
    centerM[2] - record.centerM[2],
  );
  return distance <= radiusM + record.radiusM + EPSILON;
}

function normalizeQuery(query) {
  if (!isPlainObject(query)) throw new TypeError('query: expected a plain object');
  checkKeys(query, ['centerM', 'radiusM', 'kinds', 'exclude'], 'query');
  const centerM = requireVector3(query.centerM, 'query.centerM');
  const radiusM = requireFinite(query.radiusM, 'query.radiusM', {
    min: 0, max: SPATIAL_INDEX_LIMITS.maxSphereRadiusM,
  });
  let kinds = null;
  if (query.kinds !== undefined) {
    if (!Array.isArray(query.kinds)) throw new TypeError('query.kinds: expected an array');
    const seen = new Set();
    for (let i = 0; i < query.kinds.length; i++) {
      const kind = query.kinds[i];
      if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
        throw new RangeError(`query.kinds[${i}]: expected vehicle, obstacle or zone`);
      }
      if (seen.has(kind)) throw new RangeError(`query.kinds: duplicate kind "${kind}"`);
      seen.add(kind);
    }
    kinds = seen;
  }
  const excludes = [];
  if (query.exclude !== undefined) {
    if (!Array.isArray(query.exclude)) throw new TypeError('query.exclude: expected an array');
    for (let i = 0; i < query.exclude.length; i++) {
      const entry = query.exclude[i];
      if (typeof entry === 'string') {
        excludes.push(Object.freeze({ id: requireId(entry, `query.exclude[${i}]`), incarnation: null }));
      } else {
        checkKeys(entry, ['id', 'incarnation'], `query.exclude[${i}]`);
        const id = requireId(entry.id, `query.exclude[${i}].id`);
        const incarnation = entry.incarnation === undefined
          ? null
          : requireInteger(entry.incarnation, `query.exclude[${i}].incarnation`);
        excludes.push(Object.freeze({ id, incarnation }));
      }
    }
  }
  return { centerM, radiusM, kinds, excludes };
}

function matchesExclude(record, excludes) {
  for (const exclusion of excludes) {
    if (exclusion.id !== record.id) continue;
    if (exclusion.incarnation === null || exclusion.incarnation === record.incarnation) return true;
  }
  return false;
}

/**
 * Create a mutable semantic spatial index with grid acceleration and exact
 * 3D sphere/prism intersection tests.
 */
export function createSpatialIndex(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createSpatialIndex options: expected a plain object');
  checkKeys(options, ['cellSizeM'], 'options');
  const cellSizeM = options.cellSizeM === undefined
    ? SPATIAL_INDEX_LIMITS.cellSizeM
    : requireFinite(options.cellSizeM, 'options.cellSizeM', {
      min: 0, exclusiveMin: true, max: SPATIAL_INDEX_LIMITS.maxCoordinateM,
    });
  let disposed = false;
  let generation = 0;
  const entries = new Map();
  const cellMap = new Map();
  const fallbackIds = new Set();
  const counts = { vehicle: 0, obstacle: 0, zone: 0 };
  let totalVertices = 0;
  let cellReferenceCount = 0;
  let overflowFallbackCount = 0;
  let referenceCapFallbackCount = 0;
  const queryCounters = {
    calls: 0,
    indexQueries: 0,
    exhaustiveQueries: 0,
    candidateTests: 0,
    exactTests: 0,
  };

  function assertActive() {
    if (disposed) throw new Error('spatial index has been disposed');
  }

  function removeFromGrid(id, entry) {
    if (!entry.indexed) {
      fallbackIds.delete(id);
      return;
    }
    const bounds = recordBbox(entry.record);
    const cells = cellBox(bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ, cellSizeM);
    for (let ix = cells.ix0; ix <= cells.ix1; ix++) {
      for (let iz = cells.iz0; iz <= cells.iz1; iz++) {
        const key = `${ix},${iz}`;
        const bucket = cellMap.get(key);
        if (!bucket) continue;
        const index = bucket.indexOf(id);
        if (index !== -1) {
          bucket.splice(index, 1);
          cellReferenceCount--;
        }
        if (bucket.length === 0) cellMap.delete(key);
      }
    }
  }

  function addToGrid(id, record) {
    const bounds = recordBbox(record);
    const cells = cellBox(bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ, cellSizeM);
    if (cells.count > SPATIAL_INDEX_LIMITS.maxReferencesPerObject) {
      overflowFallbackCount++;
      fallbackIds.add(id);
      return false;
    }
    if (cellReferenceCount + cells.count > SPATIAL_INDEX_LIMITS.maxTotalReferences) {
      referenceCapFallbackCount++;
      fallbackIds.add(id);
      return false;
    }
    for (let ix = cells.ix0; ix <= cells.ix1; ix++) {
      for (let iz = cells.iz0; iz <= cells.iz1; iz++) {
        const key = `${ix},${iz}`;
        let bucket = cellMap.get(key);
        if (!bucket) {
          bucket = [];
          cellMap.set(key, bucket);
        }
        bucket.push(id);
        cellReferenceCount++;
      }
    }
    return true;
  }

  function entityVertices(record) {
    return record.kind === 'zone' ? record.polygon.length : 0;
  }

  function upsert(entity) {
    assertActive();
    const record = normalizeEntity(entity);
    const existing = entries.get(record.id) || null;
    if (existing) {
      const oldRecord = existing.record;
      if (record.incarnation < oldRecord.incarnation) {
        throw new RangeError(
          `upsert("${record.id}"): stale incarnation ${record.incarnation} < live ${oldRecord.incarnation}`,
        );
      }
      if (record.kind !== oldRecord.kind && record.incarnation <= oldRecord.incarnation) {
        throw new RangeError(
          `upsert("${record.id}"): kind change requires a newer incarnation`,
        );
      }
      if (record.kind !== oldRecord.kind) {
        if (counts[record.kind] + 1 > KIND_LIMITS[record.kind]) {
          throw new RangeError(`${record.kind} limit (${KIND_LIMITS[record.kind]}) exceeded`);
        }
      }
      const nextVertices = totalVertices - entityVertices(oldRecord) + entityVertices(record);
      if (nextVertices > SPATIAL_INDEX_LIMITS.maxTotalVertices) {
        throw new RangeError(
          `total zone vertex limit (${SPATIAL_INDEX_LIMITS.maxTotalVertices}) exceeded`,
        );
      }
      removeFromGrid(record.id, existing);
      if (record.kind !== oldRecord.kind) {
        counts[oldRecord.kind]--;
        counts[record.kind]++;
      }
      totalVertices = nextVertices;
      const indexed = addToGrid(record.id, record);
      entries.set(record.id, { record, indexed });
      return record;
    }
    if (counts[record.kind] + 1 > KIND_LIMITS[record.kind]) {
      throw new RangeError(`${record.kind} limit (${KIND_LIMITS[record.kind]}) exceeded`);
    }
    if (entries.size + 1 > SPATIAL_INDEX_LIMITS.maxEntities) {
      throw new RangeError(`entity limit (${SPATIAL_INDEX_LIMITS.maxEntities}) exceeded`);
    }
    const nextVertices = totalVertices + entityVertices(record);
    if (nextVertices > SPATIAL_INDEX_LIMITS.maxTotalVertices) {
      throw new RangeError(
        `total zone vertex limit (${SPATIAL_INDEX_LIMITS.maxTotalVertices}) exceeded`,
      );
    }
    const indexed = addToGrid(record.id, record);
    entries.set(record.id, { record, indexed });
    counts[record.kind]++;
    totalVertices = nextVertices;
    return record;
  }

  function remove(id, incarnation) {
    assertActive();
    const entityId = requireId(id, 'id');
    const generationValue = requireInteger(incarnation, 'incarnation');
    const existing = entries.get(entityId);
    if (!existing) return false;
    const live = existing.record.incarnation;
    if (generationValue < live) {
      throw new RangeError(`remove("${entityId}"): stale incarnation ${generationValue} < live ${live}`);
    }
    if (generationValue > live) return false;
    removeFromGrid(entityId, existing);
    entries.delete(entityId);
    counts[existing.record.kind]--;
    totalVertices -= entityVertices(existing.record);
    return true;
  }

  function get(id) {
    assertActive();
    const entityId = requireId(id, 'id');
    const entry = entries.get(entityId);
    return entry ? entry.record : null;
  }

  function query(queryInput) {
    assertActive();
    const query = normalizeQuery(queryInput);
    queryCounters.calls++;
    const bounds = cellBox(
      query.centerM[0] - query.radiusM,
      query.centerM[0] + query.radiusM,
      query.centerM[2] - query.radiusM,
      query.centerM[2] + query.radiusM,
      cellSizeM,
    );
    let candidates;
    if (bounds.count > SPATIAL_INDEX_LIMITS.maxQueryCells) {
      queryCounters.exhaustiveQueries++;
      candidates = [...entries.keys()].sort(compareIds);
    } else {
      queryCounters.indexQueries++;
      const found = new Set(fallbackIds);
      for (let ix = bounds.ix0; ix <= bounds.ix1; ix++) {
        for (let iz = bounds.iz0; iz <= bounds.iz1; iz++) {
          const bucket = cellMap.get(`${ix},${iz}`);
          if (!bucket) continue;
          for (const id of bucket) found.add(id);
        }
      }
      candidates = [...found].sort(compareIds);
    }
    queryCounters.candidateTests += candidates.length;
    const results = [];
    for (const id of candidates) {
      const entry = entries.get(id);
      if (!entry) continue;
      const record = entry.record;
      if (query.kinds && !query.kinds.has(record.kind)) continue;
      if (matchesExclude(record, query.excludes)) continue;
      queryCounters.exactTests++;
      if (intersectsQuery(record, query.centerM, query.radiusM)) results.push(record);
    }
    results.sort((a, b) => compareIds(a.id, b.id));
    return Object.freeze(results);
  }

  function reset() {
    assertActive();
    generation++;
    entries.clear();
    cellMap.clear();
    fallbackIds.clear();
    counts.vehicle = 0;
    counts.obstacle = 0;
    counts.zone = 0;
    totalVertices = 0;
    cellReferenceCount = 0;
    overflowFallbackCount = 0;
    referenceCapFallbackCount = 0;
    queryCounters.calls = 0;
    queryCounters.indexQueries = 0;
    queryCounters.exhaustiveQueries = 0;
    queryCounters.candidateTests = 0;
    queryCounters.exactTests = 0;
    return generation;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    entries.clear();
    cellMap.clear();
    fallbackIds.clear();
    counts.vehicle = 0;
    counts.obstacle = 0;
    counts.zone = 0;
    totalVertices = 0;
    cellReferenceCount = 0;
  }

  function stats() {
    return Object.freeze({
      disposed,
      generation,
      cellSizeM,
      entityCount: entries.size,
      counts: Object.freeze({ vehicle: counts.vehicle, obstacle: counts.obstacle, zone: counts.zone }),
      totalVertices,
      cellCount: cellMap.size,
      cellReferenceCount,
      fallbackObjectCount: fallbackIds.size,
      fallbackIds: Object.freeze([...fallbackIds].sort(compareIds)),
      overflowFallbackCount,
      referenceCapFallbackCount,
      queries: Object.freeze({ ...queryCounters }),
    });
  }

  return Object.freeze({
    upsert,
    remove,
    get,
    query,
    reset,
    dispose,
    stats,
    get generation() {
      return generation;
    },
    get disposed() {
      return disposed;
    },
  });
}
