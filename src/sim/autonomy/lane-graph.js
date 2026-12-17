/**
 * Directed lane graph over validated semantic map data.
 *
 * Contract: `createLaneGraph(mapData)` validates (or reuses an already frozen
 * validated) map and returns an immutable query API: `lane()`, `laneIds()`,
 * `lanes()`, access-filtered `connections()`, `successors()`,
 * `turnConnections()`, `predecessors()`, `incomingConnections()`,
 * `leftNeighbor()`, `rightNeighbor()`, `neighbors()`, `projectOnLane()`,
 * `locateLane()`, `serviceZone()`, `serviceZones()` and `stats()`. Map axes
 * use `+X` as heading zero and positive heading toward `+Z`; lateral offset is
 * positive left of travel direction in X/Z. Projection/locate limits are
 * `maxHeightDifferenceM` (default 1.5, range 0..100) and
 * `headingToleranceRad` (default PI/3, max PI/2); tie order is 3D distance,
 * heading error, lexicographic lane ID, segment index. The X/Z candidate index
 * uses 32 m cells, at most 256 cells per lane and 32768 references total;
 * over-capacity falls back to full scanning and never truncates candidates.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock or
 * unseeded randomness; map, lanes, connections and projection results are
 * immutable. Exports: `createLaneGraph()`, `LANE_INDEX_LIMITS`,
 * `LANE_QUERY_DEFAULTS`.
 */
import {
  ACCESS_CLASSES,
  MAP_SCHEMA_VERSION,
  validateMapData,
} from './semantic-map.js';

export const LANE_INDEX_LIMITS = Object.freeze({
  cellSizeM: 32,
  maxCellsPerLane: 256,
  maxReferences: 32768,
  maxQueryCells: 4096,
});

export const LANE_QUERY_DEFAULTS = Object.freeze({
  maxHeightDifferenceM: 1.5,
  headingToleranceRad: Math.PI / 3,
  maxHeadingToleranceRad: Math.PI / 2,
  maxHeightDifferenceLimitM: 100,
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const EMPTY = Object.freeze([]);
const COORD_LIMIT = 1_000_000;
const XZ_EPSILON = 1e-18;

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

function requireLaneId(value, path = 'laneId') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${path}: expected a non-empty lane ID string`);
  }
  return value;
}

function requireOptionalAccess(access) {
  if (access === undefined) return null;
  if (typeof access !== 'string' || !ACCESS_SET.has(access)) {
    throw new RangeError('access: expected TAXI or CIVIL');
  }
  return access;
}

function requireFinite(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return value;
}

function normalizePosition(position) {
  checkKeys(position, ['x', 'y', 'z', 'heading', 'headingRad'], 'position');
  const x = requireFinite(position.x, 'position.x', { min: -COORD_LIMIT, max: COORD_LIMIT });
  const y = requireFinite(position.y, 'position.y', { min: -COORD_LIMIT, max: COORD_LIMIT });
  const z = requireFinite(position.z, 'position.z', { min: -COORD_LIMIT, max: COORD_LIMIT });
  if (position.heading !== undefined && position.headingRad !== undefined) {
    throw new TypeError('position: supply only one of heading or headingRad');
  }
  let heading = null;
  if (position.heading !== undefined) heading = requireFinite(position.heading, 'position.heading');
  else if (position.headingRad !== undefined) heading = requireFinite(position.headingRad, 'position.headingRad');
  return { x, y, z, heading };
}

function angularDifference(a, b) {
  const tau = Math.PI * 2;
  let delta = Math.abs(a - b) % tau;
  if (delta > Math.PI) delta = tau - delta;
  return delta;
}

function buildLaneRecord(rawLane) {
  const points = rawLane.points;
  const segments = [];
  let lengthM = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i];
    const end = points[i + 1];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const dz = end[2] - start[2];
    const segmentLengthM = Math.hypot(dx, dy, dz);
    const xzLengthSq = dx * dx + dz * dz;
    const headingRad = xzLengthSq > XZ_EPSILON ? Math.atan2(dz, dx) : null;
    const segment = Object.freeze({
      index: i,
      start,
      end,
      lengthM: segmentLengthM,
      cumulativeStartM: lengthM,
      headingRad,
    });
    segments.push(segment);
    lengthM += segmentLengthM;
  }
  return Object.freeze({
    id: rawLane.id,
    access: rawLane.access,
    category: rawLane.category,
    speedLimitMps: rawLane.speedLimitMps,
    points,
    segments: Object.freeze(segments),
    lengthM,
    leftNeighborId: rawLane.leftNeighborId,
    rightNeighborId: rawLane.rightNeighborId,
    startHeadingRad: segments[0].headingRad,
    endHeadingRad: segments[segments.length - 1].headingRad,
  });
}

function projectLaneGeometry(lane, x, y, z) {
  let best = null;
  for (const segment of lane.segments) {
    const start = segment.start;
    const end = segment.end;
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const dz = end[2] - start[2];
    const xzLengthSq = dx * dx + dz * dz;
    let t;
    let centerX;
    let centerY;
    let centerZ;
    let lateralOffset;
    let distance3D;
    let headingRad;
    if (xzLengthSq > XZ_EPSILON) {
      t = ((x - start[0]) * dx + (z - start[2]) * dz) / xzLengthSq;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      centerX = start[0] + t * dx;
      centerY = start[1] + t * dy;
      centerZ = start[2] + t * dz;
      const lengthXZ = Math.sqrt(xzLengthSq);
      const fx = dx / lengthXZ;
      const fz = dz / lengthXZ;
      lateralOffset = (x - centerX) * fz - (z - centerZ) * fx;
      const heightOffset = y - centerY;
      distance3D = Math.hypot(lateralOffset, heightOffset);
      headingRad = segment.headingRad;
    } else {
      t = dy === 0 ? 0 : (y - start[1]) / dy;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      centerX = start[0];
      centerY = start[1] + t * dy;
      centerZ = start[2];
      lateralOffset = null;
      distance3D = Math.hypot(x - centerX, y - centerY, z - centerZ);
      headingRad = null;
    }
    const longitudeM = segment.cumulativeStartM + t * segment.lengthM;
    const heightOffset = y - centerY;
    const candidate = Object.freeze({
      laneId: lane.id,
      segment: segment.index,
      segmentFraction: t,
      fraction: lane.lengthM === 0 ? 0 : longitudeM / lane.lengthM,
      longitudeM,
      center: Object.freeze([centerX, centerY, centerZ]),
      distance3D,
      heightOffset,
      lateralOffset,
      headingRad,
    });
    if (best === null || candidate.distance3D < best.distance3D) best = candidate;
  }
  return best;
}

function boxesOverlapCells(minX, maxX, minZ, maxZ, cellSizeM) {
  const ix0 = Math.floor(minX / cellSizeM);
  const ix1 = Math.floor(maxX / cellSizeM);
  const iz0 = Math.floor(minZ / cellSizeM);
  const iz1 = Math.floor(maxZ / cellSizeM);
  return { ix0, ix1, iz0, iz1, count: (ix1 - ix0 + 1) * (iz1 - iz0 + 1) };
}

/**
 * Build a directed, immutable lane graph from semantic map data.
 */
export function createLaneGraph(mapInput) {
  const map = validateMapData(mapInput);
  const rawLaneById = new Map(map.lanes.map((lane) => [lane.id, lane]));
  const laneIds = map.lanes.map((lane) => lane.id).sort(compareIds);
  const laneById = new Map();
  const laneList = [];
  for (const id of laneIds) {
    const lane = buildLaneRecord(rawLaneById.get(id));
    laneById.set(id, lane);
    laneList.push(lane);
  }
  const lanesFrozen = Object.freeze(laneList);
  const laneIdsFrozen = Object.freeze([...laneIds]);

  const outgoingAll = new Map();
  const incomingAll = new Map();
  const connectionByPair = new Map();
  for (const connection of map.connections) {
    let list = outgoingAll.get(connection.from);
    if (!list) {
      list = [];
      outgoingAll.set(connection.from, list);
    }
    list.push(connection);
    let incoming = incomingAll.get(connection.to);
    if (!incoming) {
      incoming = [];
      incomingAll.set(connection.to, incoming);
    }
    incoming.push(connection);
    connectionByPair.set(`${connection.from}\u0000${connection.to}`, connection);
  }
  for (const list of outgoingAll.values()) {
    list.sort((a, b) => compareIds(a.to, b.to) || compareIds(a.from, b.from));
  }
  for (const list of incomingAll.values()) {
    list.sort((a, b) => compareIds(a.from, b.from) || compareIds(a.to, b.to));
  }

  const outgoingAllFrozen = new Map();
  const incomingAllFrozen = new Map();
  const turnAllFrozen = new Map();
  const outgoingByAccess = new Map();
  const incomingByAccess = new Map();
  const successorsAll = new Map();
  const predecessorsAll = new Map();
  const successorsByAccess = new Map();
  const predecessorsByAccess = new Map();
  const turnByAccess = new Map();
  const freezeList = (list) => (list && list.length ? Object.freeze(list) : EMPTY);

  for (const laneId of laneIds) {
    const outgoing = freezeList(outgoingAll.get(laneId));
    const incoming = freezeList(incomingAll.get(laneId));
    outgoingAllFrozen.set(laneId, outgoing);
    incomingAllFrozen.set(laneId, incoming);
    const turns = freezeList(outgoing.filter((connection) => connection.kind === 'TURN'));
    turnAllFrozen.set(laneId, turns);
    successorsAll.set(laneId, freezeList(outgoing.map((connection) => connection.to)));
    predecessorsAll.set(laneId, freezeList(incoming.map((connection) => connection.from)));
    for (const access of ACCESS_CLASSES) {
      const fromLane = laneById.get(laneId);
      const toKey = `${laneId}\u0000${access}`;
      if (!fromLane.access.includes(access)) {
        outgoingByAccess.set(toKey, EMPTY);
        incomingByAccess.set(toKey, EMPTY);
        successorsByAccess.set(toKey, EMPTY);
        predecessorsByAccess.set(toKey, EMPTY);
        turnByAccess.set(toKey, EMPTY);
        continue;
      }
      const filteredOutgoing = outgoing.filter((connection) => {
        const target = laneById.get(connection.to);
        return target.access.includes(access);
      });
      const filteredIncoming = incoming.filter((connection) => {
        const source = laneById.get(connection.from);
        return source.access.includes(access);
      });
      outgoingByAccess.set(toKey, freezeList(filteredOutgoing));
      incomingByAccess.set(toKey, freezeList(filteredIncoming));
      successorsByAccess.set(toKey, freezeList(filteredOutgoing.map((connection) => connection.to)));
      predecessorsByAccess.set(toKey, freezeList(filteredIncoming.map((connection) => connection.from)));
      turnByAccess.set(
        toKey,
        freezeList(filteredOutgoing.filter((connection) => connection.kind === 'TURN')),
      );
    }
  }

  /* 32 m spatial index over lane X/Z bounding boxes. */
  const cellSizeM = LANE_INDEX_LIMITS.cellSizeM;
  const cellMap = new Map();
  const fallbackLanes = [];
  let cellReferenceCount = 0;
  let indexedLaneCount = 0;
  let overflowingLaneCount = 0;
  let referenceCapFallbackCount = 0;
  for (const lane of laneList) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const point of lane.points) {
      if (point[0] < minX) minX = point[0];
      if (point[0] > maxX) maxX = point[0];
      if (point[2] < minZ) minZ = point[2];
      if (point[2] > maxZ) maxZ = point[2];
    }
    const box = boxesOverlapCells(minX, maxX, minZ, maxZ, cellSizeM);
    if (box.count > LANE_INDEX_LIMITS.maxCellsPerLane) {
      overflowingLaneCount++;
      fallbackLanes.push(lane.id);
      continue;
    }
    if (cellReferenceCount + box.count > LANE_INDEX_LIMITS.maxReferences) {
      referenceCapFallbackCount++;
      fallbackLanes.push(lane.id);
      continue;
    }
    for (let ix = box.ix0; ix <= box.ix1; ix++) {
      for (let iz = box.iz0; iz <= box.iz1; iz++) {
        const key = `${ix},${iz}`;
        let bucket = cellMap.get(key);
        if (!bucket) {
          bucket = [];
          cellMap.set(key, bucket);
        }
        bucket.push(lane.id);
        cellReferenceCount++;
      }
    }
    indexedLaneCount++;
  }
  const fallbackLanesFrozen = Object.freeze([...fallbackLanes].sort(compareIds));
  const queryStats = {
    locateCalls: 0,
    indexQueries: 0,
    fullScans: 0,
    indexCandidates: 0,
  };

  const serviceZoneById = new Map(map.serviceZones.map((zone) => [zone.zoneId, zone]));
  const serviceZonesFrozen = map.serviceZones;

  function gatherCandidates(position, maxDistanceM) {
    if (maxDistanceM === null) {
      queryStats.fullScans++;
      return laneIdsFrozen;
    }
    const box = boxesOverlapCells(
      position.x - maxDistanceM,
      position.x + maxDistanceM,
      position.z - maxDistanceM,
      position.z + maxDistanceM,
      cellSizeM,
    );
    if (box.count > LANE_INDEX_LIMITS.maxQueryCells) {
      queryStats.fullScans++;
      return laneIdsFrozen;
    }
    queryStats.indexQueries++;
    const found = new Set();
    for (const laneId of fallbackLanesFrozen) found.add(laneId);
    for (let ix = box.ix0; ix <= box.ix1; ix++) {
      for (let iz = box.iz0; iz <= box.iz1; iz++) {
        const bucket = cellMap.get(`${ix},${iz}`);
        if (!bucket) continue;
        for (const laneId of bucket) found.add(laneId);
      }
    }
    const candidates = [...found].sort(compareIds);
    queryStats.indexCandidates += candidates.length;
    return candidates;
  }

  function laneOrNull(id) {
    requireLaneId(id);
    return laneById.get(id) || null;
  }

  function neighborsOf(laneId, access) {
    requireLaneId(laneId);
    const filter = requireOptionalAccess(access);
    const lane = laneById.get(laneId);
    if (!lane) return Object.freeze({ left: null, right: null });
    if (filter && !lane.access.includes(filter)) return Object.freeze({ left: null, right: null });
    const check = (neighborId) => {
      if (neighborId === null) return null;
      const neighbor = laneById.get(neighborId);
      if (!neighbor) return null;
      if (filter && !neighbor.access.includes(filter)) return null;
      return neighborId;
    };
    return Object.freeze({ left: check(lane.leftNeighborId), right: check(lane.rightNeighborId) });
  }

  const api = {
    mapId: map.mapId,
    schemaVersion: MAP_SCHEMA_VERSION,
    graphVersion: map.graphVersion,
    map,
    laneCount: laneList.length,
    lane(id) {
      return laneOrNull(id);
    },
    laneIds() {
      return laneIdsFrozen;
    },
    lanes() {
      return lanesFrozen;
    },
    connection(fromId, toId) {
      requireLaneId(fromId, 'fromId');
      requireLaneId(toId, 'toId');
      return connectionByPair.get(`${fromId}\u0000${toId}`) || null;
    },
    connections(fromId, access) {
      requireLaneId(fromId, 'fromId');
      const filter = requireOptionalAccess(access);
      if (filter === null) return outgoingAllFrozen.get(fromId) || EMPTY;
      return outgoingByAccess.get(`${fromId}\u0000${filter}`) || EMPTY;
    },
    successors(fromId, access) {
      requireLaneId(fromId, 'fromId');
      const filter = requireOptionalAccess(access);
      if (filter === null) return successorsAll.get(fromId) || EMPTY;
      return successorsByAccess.get(`${fromId}\u0000${filter}`) || EMPTY;
    },
    turnConnections(fromId, access) {
      requireLaneId(fromId, 'fromId');
      const filter = requireOptionalAccess(access);
      if (filter === null) return turnAllFrozen.get(fromId) || EMPTY;
      return turnByAccess.get(`${fromId}\u0000${filter}`) || EMPTY;
    },
    predecessors(toId, access) {
      requireLaneId(toId, 'toId');
      const filter = requireOptionalAccess(access);
      if (filter === null) return predecessorsAll.get(toId) || EMPTY;
      return predecessorsByAccess.get(`${toId}\u0000${filter}`) || EMPTY;
    },
    incomingConnections(toId, access) {
      requireLaneId(toId, 'toId');
      const filter = requireOptionalAccess(access);
      if (filter === null) return incomingAllFrozen.get(toId) || EMPTY;
      return incomingByAccess.get(`${toId}\u0000${filter}`) || EMPTY;
    },
    leftNeighbor(laneId, access) {
      return neighborsOf(laneId, access).left;
    },
    rightNeighbor(laneId, access) {
      return neighborsOf(laneId, access).right;
    },
    neighbors(laneId, access) {
      return neighborsOf(laneId, access);
    },
    projectOnLane(laneId, position) {
      requireLaneId(laneId);
      const pos = normalizePosition(position);
      const lane = laneById.get(laneId);
      if (!lane) return null;
      const projection = projectLaneGeometry(lane, pos.x, pos.y, pos.z);
      if (projection === null) return null;
      if (pos.heading !== null && projection.headingRad === null) return null;
      return projection;
    },
    locateLane(position, options = {}) {
      const pos = normalizePosition(position);
      checkKeys(options, ['access', 'maxDistanceM', 'maxHeightDifferenceM', 'headingToleranceRad'], 'options');
      const access = requireOptionalAccess(options.access);
      const maxDistanceM = options.maxDistanceM === undefined
        ? null
        : requireFinite(options.maxDistanceM, 'options.maxDistanceM', { min: 0 });
      const maxHeightDifferenceM = options.maxHeightDifferenceM === undefined
        ? LANE_QUERY_DEFAULTS.maxHeightDifferenceM
        : requireFinite(options.maxHeightDifferenceM, 'options.maxHeightDifferenceM', {
          min: 0, max: LANE_QUERY_DEFAULTS.maxHeightDifferenceLimitM,
        });
      const headingToleranceRad = options.headingToleranceRad === undefined
        ? LANE_QUERY_DEFAULTS.headingToleranceRad
        : requireFinite(options.headingToleranceRad, 'options.headingToleranceRad', {
          min: 0, max: LANE_QUERY_DEFAULTS.maxHeadingToleranceRad,
        });
      queryStats.locateCalls++;
      const candidates = gatherCandidates(pos, maxDistanceM);
      let best = null;
      for (const laneId of candidates) {
        const lane = laneById.get(laneId);
        if (!lane) continue;
        if (access && !lane.access.includes(access)) continue;
        const projection = projectLaneGeometry(lane, pos.x, pos.y, pos.z);
        if (!projection) continue;
        if (Math.abs(projection.heightOffset) > maxHeightDifferenceM) continue;
        if (maxDistanceM !== null && projection.distance3D > maxDistanceM) continue;
        let headingErrorRad = 0;
        if (pos.heading !== null) {
          if (projection.headingRad === null) continue;
          headingErrorRad = angularDifference(pos.heading, projection.headingRad);
          if (headingErrorRad > headingToleranceRad) continue;
        }
        const located = Object.freeze({ ...projection, headingErrorRad });
        if (best === null) {
          best = located;
          continue;
        }
        if (located.distance3D < best.distance3D) {
          best = located;
        } else if (located.distance3D === best.distance3D) {
          if (located.headingErrorRad < best.headingErrorRad) {
            best = located;
          } else if (located.headingErrorRad === best.headingErrorRad) {
            const laneOrder = compareIds(located.laneId, best.laneId);
            if (laneOrder < 0 || (laneOrder === 0 && located.segment < best.segment)) best = located;
          }
        }
      }
      return best;
    },
    serviceZone(zoneId) {
      if (typeof zoneId !== 'string' || zoneId.length === 0) {
        throw new TypeError('zoneId: expected a non-empty string');
      }
      return serviceZoneById.get(zoneId) || null;
    },
    serviceZones() {
      return serviceZonesFrozen;
    },
    stats() {
      return Object.freeze({
        mapId: map.mapId,
        graphVersion: map.graphVersion,
        laneCount: laneList.length,
        connectionCount: map.connections.length,
        serviceZoneCount: map.serviceZones.length,
        index: Object.freeze({
          cellSizeM,
          maxCellsPerLane: LANE_INDEX_LIMITS.maxCellsPerLane,
          maxReferences: LANE_INDEX_LIMITS.maxReferences,
          cellCount: cellMap.size,
          cellReferenceCount,
          indexedLaneCount,
          fallbackLaneCount: fallbackLanesFrozen.length,
          overflowingLaneCount,
          referenceCapFallbackCount,
        }),
        queries: Object.freeze({ ...queryStats }),
      });
    },
  };
  return Object.freeze(api);
}
