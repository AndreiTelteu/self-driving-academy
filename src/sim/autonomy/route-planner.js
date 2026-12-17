/**
 * Deterministic A* route planner over the directed lane graph.
 *
 * Contract: `createRoutePlanner(graph, options?)` searches access-filtered
 * directed connections (`TAXI`/`CIVIL`) with `ROUTE_COST_MODEL` version
 * `route-cost-v1`: lane cost `lengthM / max(speedLimitMps, minSpeedMps)` plus
 * optional caller traffic seconds, `TURN` adds `turnPenaltyS`, `CONTINUATION`
 * adds `continuationPenaltyS`; the admissible heuristic is the straight-line
 * distance from the current lane end to the destination lane start divided by
 * the maximum map speed. `findRoute({ origin, destination, access })` returns
 * `READY` (frozen lane `path` and finite `costSeconds`) or one of `BLOCKED`,
 * `UNREACHABLE`, `ORIGIN_UNKNOWN`, `DESTINATION_UNKNOWN`,
 * `SERVICE_ACCESS_MISMATCH`, `BUDGET_EXHAUSTED` with `path = null` and
 * `costSeconds = Infinity`. Destinations may be a lane or a service zone
 * resolved through `resolveDestination`. The LRU cache holds at most 64
 * entries (configurable up to 256) keyed by graph/cost versions, blocked and
 * traffic signatures, origin, destination, access and expansion budget; stable
 * negative results are cached except `BUDGET_EXHAUSTED`. `setBlocked`,
 * `setVersions`, `setTrafficSeconds` and `invalidate` clear the cache and
 * increment invalidation counters. `createRouteTask` / `planner.createRouteTask`
 * return cooperative `{ step, dispose }` tasks that reject stale versions or
 * signatures instead of silently replanning.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock or
 * unseeded randomness; results, paths and cache entries are immutable.
 * Exports: `createRoutePlanner()`, `createRouteTask()`,
 * `resolveDestination()`, `ROUTE_COST_MODEL`, `ROUTE_PLANNER_LIMITS`,
 * `ROUTE_STATUS`, `TASK_STATUS`.
 */
import {
  ACCESS_CLASSES,
  deterministicHash,
} from './semantic-map.js';

export const ROUTE_COST_MODEL = Object.freeze({
  version: 'route-cost-v1',
  minSpeedMps: 1,
  turnPenaltyS: 0,
  continuationPenaltyS: 0,
  maxExpansions: 16384,
  maxPathLanes: 256,
  maxCacheEntries: 64,
});

export const ROUTE_PLANNER_LIMITS = Object.freeze({
  maxExpansions: 16384,
  maxCacheEntries: 64,
  maxConfigurableCacheEntries: 256,
  maxPathLanes: 256,
  taskSliceExpansions: 16,
});

export const ROUTE_STATUS = Object.freeze({
  READY: 'READY',
  BLOCKED: 'BLOCKED',
  UNREACHABLE: 'UNREACHABLE',
  ORIGIN_UNKNOWN: 'ORIGIN_UNKNOWN',
  DESTINATION_UNKNOWN: 'DESTINATION_UNKNOWN',
  SERVICE_ACCESS_MISMATCH: 'SERVICE_ACCESS_MISMATCH',
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
});

export const TASK_STATUS = Object.freeze({
  STALE_PLANNER_STATE: 'STALE_PLANNER_STATE',
  DISPOSED: 'DISPOSED',
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const STATUS_SET = new Set(Object.values(ROUTE_STATUS));
const EMPTY = Object.freeze([]);
const MAX_VERSION_LENGTH = 128;
const TASK_DEFAULT_SLICE = ROUTE_PLANNER_LIMITS.taskSliceExpansions;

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

function requireId(value, path, max = 256) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

function requireVersion(value, path) {
  return requireId(value, path, MAX_VERSION_LENGTH);
}

function requireAccess(value, path = 'access') {
  if (typeof value !== 'string' || !ACCESS_SET.has(value)) {
    throw new RangeError(`${path}: expected TAXI or CIVIL`);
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
  return value;
}

function requireInteger(value, path, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return value;
}

function normalizeOrigin(origin) {
  if (typeof origin === 'string') return requireId(origin, 'origin');
  checkKeys(origin, ['laneId'], 'origin');
  return requireId(origin.laneId, 'origin.laneId');
}

function normalizeDestination(destination) {
  if (typeof destination === 'string') {
    return Object.freeze({ kind: 'LANE', id: requireId(destination, 'destination') });
  }
  checkKeys(destination, ['laneId', 'zoneId', 'serviceZoneId'], 'destination');
  const hasLane = destination.laneId !== undefined;
  const hasZone = destination.zoneId !== undefined;
  const hasServiceZone = destination.serviceZoneId !== undefined;
  const count = Number(hasLane) + Number(hasZone) + Number(hasServiceZone);
  if (count !== 1) {
    throw new TypeError('destination: expected exactly one of laneId, zoneId or serviceZoneId');
  }
  if (hasLane) return Object.freeze({ kind: 'LANE', id: requireId(destination.laneId, 'destination.laneId') });
  if (hasZone) return Object.freeze({ kind: 'ZONE', id: requireId(destination.zoneId, 'destination.zoneId') });
  return Object.freeze({ kind: 'ZONE', id: requireId(destination.serviceZoneId, 'destination.serviceZoneId') });
}

function normalizeRequest(request) {
  checkKeys(request, ['origin', 'destination', 'access', 'maxExpansions'], 'request');
  const origin = normalizeOrigin(request.origin);
  const destination = normalizeDestination(request.destination);
  const access = requireAccess(request.access);
  let maxExpansions = null;
  if (request.maxExpansions !== undefined) {
    maxExpansions = requireInteger(request.maxExpansions, 'request.maxExpansions', {
      min: 1, max: ROUTE_PLANNER_LIMITS.maxExpansions,
    });
  }
  return Object.freeze({ origin, destination, access, maxExpansions });
}

function signedNumber(value) {
  return Object.is(value, -0) ? '0' : String(value);
}

function listSignature(prefix, sortedIds) {
  if (sortedIds.length === 0) return `${prefix}:none`;
  return `${prefix}:${deterministicHash(sortedIds.join('\n'))}`;
}

function trafficSignatureFor(map) {
  if (map.size === 0) return 'trf:none';
  const ids = [...map.keys()].sort(compareIds);
  const text = ids.map((id) => `${id}=${signedNumber(map.get(id))}`).join('\n');
  return `trf:${deterministicHash(text)}`;
}

function heapCompare(a, b) {
  if (a.f !== b.f) return a.f - b.f;
  if (a.g !== b.g) return a.g - b.g;
  return compareIds(a.laneId, b.laneId);
}

function heapPush(heap, item) {
  heap.push(item);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (heapCompare(heap[index], heap[parent]) >= 0) break;
    const temp = heap[parent];
    heap[parent] = heap[index];
    heap[index] = temp;
    index = parent;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < heap.length && heapCompare(heap[left], heap[smallest]) < 0) smallest = left;
      if (right < heap.length && heapCompare(heap[right], heap[smallest]) < 0) smallest = right;
      if (smallest === index) break;
      const temp = heap[smallest];
      heap[smallest] = heap[index];
      heap[index] = temp;
      index = smallest;
    }
  }
  return top;
}

/**
 * Create a deterministic A* route planner for a lane graph.
 */
export function createRoutePlanner(graph, options = {}) {
  if (!graph || typeof graph !== 'object'
    || typeof graph.lane !== 'function'
    || typeof graph.laneIds !== 'function'
    || typeof graph.connections !== 'function'
    || typeof graph.successors !== 'function'
    || typeof graph.serviceZone !== 'function'
    || typeof graph.graphVersion !== 'string') {
    throw new TypeError('createRoutePlanner: expected a lane graph from createLaneGraph');
  }
  checkKeys(options, [
    'graphVersion', 'costVersion', 'turnPenaltyS', 'continuationPenaltyS', 'minSpeedMps',
    'maxExpansions', 'maxCacheEntries', 'maxPathLanes',
  ], 'options');

  const turnPenaltyS = options.turnPenaltyS === undefined
    ? ROUTE_COST_MODEL.turnPenaltyS
    : requireFinite(options.turnPenaltyS, 'options.turnPenaltyS', { min: 0 });
  const continuationPenaltyS = options.continuationPenaltyS === undefined
    ? ROUTE_COST_MODEL.continuationPenaltyS
    : requireFinite(options.continuationPenaltyS, 'options.continuationPenaltyS', { min: 0 });
  const minSpeedMps = options.minSpeedMps === undefined
    ? ROUTE_COST_MODEL.minSpeedMps
    : requireFinite(options.minSpeedMps, 'options.minSpeedMps', { min: 0, exclusiveMin: true });
  const maxExpansions = options.maxExpansions === undefined
    ? ROUTE_COST_MODEL.maxExpansions
    : requireInteger(options.maxExpansions, 'options.maxExpansions', {
      min: 1, max: ROUTE_PLANNER_LIMITS.maxExpansions,
    });
  const maxCacheEntries = options.maxCacheEntries === undefined
    ? ROUTE_COST_MODEL.maxCacheEntries
    : requireInteger(options.maxCacheEntries, 'options.maxCacheEntries', {
      min: 1, max: ROUTE_PLANNER_LIMITS.maxConfigurableCacheEntries,
    });
  const maxPathLanes = options.maxPathLanes === undefined
    ? ROUTE_COST_MODEL.maxPathLanes
    : requireInteger(options.maxPathLanes, 'options.maxPathLanes', {
      min: 1, max: ROUTE_PLANNER_LIMITS.maxPathLanes,
    });
  let graphVersion = options.graphVersion === undefined
    ? graph.graphVersion
    : requireVersion(options.graphVersion, 'options.graphVersion');
  let costVersion = options.costVersion === undefined
    ? ROUTE_COST_MODEL.version
    : requireVersion(options.costVersion, 'options.costVersion');

  const laneIds = [...graph.laneIds()].sort(compareIds);
  const laneGeometry = new Map();
  const laneBaseCost = new Map();
  let maxSpeedMps = minSpeedMps;
  for (const laneId of laneIds) {
    const lane = graph.lane(laneId);
    if (!lane) throw new Error(`route planner invariant: graph listed missing lane ${laneId}`);
    if (lane.speedLimitMps > maxSpeedMps) maxSpeedMps = lane.speedLimitMps;
    laneGeometry.set(laneId, {
      start: lane.points[0],
      end: lane.points[lane.points.length - 1],
      lengthM: lane.lengthM,
    });
    laneBaseCost.set(laneId, lane.lengthM / Math.max(lane.speedLimitMps, minSpeedMps));
  }

  let blockedSet = new Set();
  let blockedSignature = listSignature('blk', []);
  let trafficMap = new Map();
  let trafficSignature = trafficSignatureFor(trafficMap);
  const cache = new Map();
  let useCounter = 0;
  const counters = {
    cacheHits: 0,
    cacheMisses: 0,
    cacheEvictions: 0,
    searches: 0,
    expansionsTotal: 0,
    tasksCreated: 0,
    tasksCompleted: 0,
    tasksRejected: 0,
    invalidations: { versions: 0, blocked: 0, traffic: 0, manual: 0, total: 0 },
  };

  function clearCache() {
    const size = cache.size;
    cache.clear();
    return size;
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    entry.lastUsed = ++useCounter;
    counters.cacheHits++;
    return entry.result;
  }

  function cachePut(key, result) {
    if (cache.has(key)) {
      const entry = cache.get(key);
      entry.result = result;
      entry.lastUsed = ++useCounter;
      return;
    }
    if (cache.size >= maxCacheEntries) {
      let victimKey = null;
      let victimLastUsed = Infinity;
      for (const [entryKey, entry] of cache) {
        if (entry.lastUsed < victimLastUsed
          || (entry.lastUsed === victimLastUsed && (victimKey === null || compareIds(entryKey, victimKey) < 0))) {
          victimKey = entryKey;
          victimLastUsed = entry.lastUsed;
        }
      }
      if (victimKey !== null) {
        cache.delete(victimKey);
        counters.cacheEvictions++;
      }
    }
    cache.set(key, { result, lastUsed: ++useCounter });
  }

  function laneCost(laneId, traffic) {
    return laneBaseCost.get(laneId) + (traffic.get(laneId) ?? 0);
  }

  function heuristic(laneId, destinationId) {
    if (laneId === destinationId) return 0;
    const current = laneGeometry.get(laneId);
    const destination = laneGeometry.get(destinationId);
    if (!current || !destination) return 0;
    const dx = current.end[0] - destination.start[0];
    const dy = current.end[1] - destination.start[1];
    const dz = current.end[2] - destination.start[2];
    return Math.hypot(dx, dy, dz) / maxSpeedMps;
  }

  function effectiveMaxExpansions(norm) {
    return norm.maxExpansions === null ? maxExpansions : Math.min(maxExpansions, norm.maxExpansions);
  }

  function cacheKey(norm) {
    return JSON.stringify([
      graphVersion,
      costVersion,
      blockedSignature,
      trafficSignature,
      norm.origin,
      norm.destination.kind,
      norm.destination.id,
      norm.access,
      effectiveMaxExpansions(norm),
    ]);
  }

  function resolveDestinationInternal(destination, access) {
    if (destination.kind === 'LANE') {
      const lane = graph.lane(destination.id);
      if (!lane) {
        return Object.freeze({
          status: ROUTE_STATUS.DESTINATION_UNKNOWN,
          kind: 'LANE',
          zoneId: null,
          laneId: null,
          candidateLaneIds: EMPTY,
        });
      }
      if (blockedSet.has(destination.id)) {
        return Object.freeze({
          status: ROUTE_STATUS.BLOCKED,
          kind: 'LANE',
          zoneId: null,
          laneId: null,
          candidateLaneIds: Object.freeze([destination.id]),
        });
      }
      return Object.freeze({
        status: ROUTE_STATUS.READY,
        kind: 'LANE',
        zoneId: null,
        laneId: destination.id,
        candidateLaneIds: Object.freeze([destination.id]),
      });
    }
    const zone = graph.serviceZone(destination.id);
    if (!zone) {
      return Object.freeze({
        status: ROUTE_STATUS.DESTINATION_UNKNOWN,
        kind: 'ZONE',
        zoneId: destination.id,
        laneId: null,
        candidateLaneIds: EMPTY,
      });
    }
    if (!zone.access.includes(access)) {
      return Object.freeze({
        status: ROUTE_STATUS.SERVICE_ACCESS_MISMATCH,
        kind: 'ZONE',
        zoneId: destination.id,
        laneId: null,
        candidateLaneIds: EMPTY,
      });
    }
    const candidates = zone.laneIds
      .filter((laneId) => {
        const lane = graph.lane(laneId);
        return lane !== null && lane.access.includes(access);
      })
      .sort(compareIds);
    if (candidates.length === 0) {
      return Object.freeze({
        status: ROUTE_STATUS.SERVICE_ACCESS_MISMATCH,
        kind: 'ZONE',
        zoneId: destination.id,
        laneId: null,
        candidateLaneIds: EMPTY,
      });
    }
    let chosen = null;
    for (const laneId of candidates) {
      if (!blockedSet.has(laneId)) {
        chosen = laneId;
        break;
      }
    }
    if (chosen === null) {
      return Object.freeze({
        status: ROUTE_STATUS.BLOCKED,
        kind: 'ZONE',
        zoneId: destination.id,
        laneId: null,
        candidateLaneIds: Object.freeze(candidates),
      });
    }
    return Object.freeze({
      status: ROUTE_STATUS.READY,
      kind: 'ZONE',
      zoneId: destination.id,
      laneId: chosen,
      candidateLaneIds: Object.freeze(candidates),
    });
  }

  function makeResult(norm, fields) {
    if (!STATUS_SET.has(fields.status)) {
      throw new Error(`route planner invariant: unknown status ${fields.status}`);
    }
    const ready = fields.status === ROUTE_STATUS.READY;
    const path = ready ? [...fields.path] : null;
    const result = {
      status: fields.status,
      path,
      costSeconds: ready ? fields.costSeconds : Infinity,
      distanceM: ready ? fields.distanceM : null,
      laneCount: ready ? path.length : 0,
      expansions: fields.expansions ?? 0,
      detail: fields.detail ?? null,
      originLaneId: norm.origin,
      destinationKind: norm.destination.kind,
      destinationId: norm.destination.id,
      destinationLaneId: ready ? path[path.length - 1] : null,
      graphVersion,
      costVersion,
      blockedSignature,
      trafficSignature,
    };
    return deepFreeze(result);
  }

  function isReachableIgnoringBlocked(origin, destination, access) {
    const visited = new Set([origin]);
    const queue = [origin];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (current === destination) return true;
      for (const next of graph.successors(current, access)) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    return false;
  }

  function createSearchState(norm, destinationId, budget) {
    const traffic = trafficMap;
    const blocked = new Set(blockedSet);
    const originCost = laneCost(norm.origin, traffic);
    const gScore = new Map([[norm.origin, originCost]]);
    const cameFrom = new Map();
    const heap = [];
    heapPush(heap, {
      laneId: norm.origin,
      g: originCost,
      f: originCost + heuristic(norm.origin, destinationId),
    });
    return {
      norm,
      destinationId,
      access: norm.access,
      maxExpansions: budget,
      blocked,
      traffic,
      gScore,
      cameFrom,
      heap,
      expansions: 0,
      status: null,
      path: null,
      costSeconds: 0,
      distanceM: 0,
      detail: null,
    };
  }

  function finishWithStatus(state, status, detail = null) {
    state.status = status;
    state.detail = detail;
  }

  function reconstructPath(state, costSeconds) {
    const path = [];
    let current = state.destinationId;
    while (current !== undefined) {
      path.push(current);
      if (current === state.norm.origin) break;
      current = state.cameFrom.get(current);
    }
    path.reverse();
    if (path.length === 0 || path[0] !== state.norm.origin) {
      throw new Error('route planner invariant: broken predecessor chain');
    }
    if (path.length > maxPathLanes) {
      finishWithStatus(state, ROUTE_STATUS.BUDGET_EXHAUSTED, 'MAX_PATH_LANES');
      return;
    }
    let distanceM = 0;
    for (const laneId of path) distanceM += laneGeometry.get(laneId).lengthM;
    state.status = ROUTE_STATUS.READY;
    state.path = path;
    state.costSeconds = costSeconds;
    state.distanceM = distanceM;
    state.detail = null;
  }

  function finishUnreachable(state) {
    if (state.blocked.size > 0
      && isReachableIgnoringBlocked(state.norm.origin, state.destinationId, state.access)) {
      finishWithStatus(state, ROUTE_STATUS.BLOCKED);
    } else {
      finishWithStatus(state, ROUTE_STATUS.UNREACHABLE);
    }
  }

  function advanceSearch(state, sliceExpansions) {
    let expandedThisCall = 0;
    while (state.status === null) {
      if (state.heap.length === 0) {
        finishUnreachable(state);
        break;
      }
      if (state.expansions >= state.maxExpansions) {
        finishWithStatus(state, ROUTE_STATUS.BUDGET_EXHAUSTED, 'MAX_EXPANSIONS');
        break;
      }
      if (expandedThisCall >= sliceExpansions) break;
      const item = heapPop(state.heap);
      const bestG = state.gScore.get(item.laneId);
      if (bestG === undefined || item.g > bestG) continue;
      state.expansions++;
      expandedThisCall++;
      if (item.laneId === state.destinationId) {
        reconstructPath(state, item.g);
        break;
      }
      const connections = graph.connections(item.laneId, state.access);
      for (const connection of connections) {
        const nextId = connection.to;
        if (state.blocked.has(nextId)) continue;
        const penalty = connection.kind === 'TURN' ? turnPenaltyS : continuationPenaltyS;
        const tentative = item.g + penalty + laneCost(nextId, state.traffic);
        const previous = state.gScore.get(nextId);
        if (previous === undefined || tentative < previous) {
          state.gScore.set(nextId, tentative);
          state.cameFrom.set(nextId, item.laneId);
          heapPush(state.heap, {
            laneId: nextId,
            g: tentative,
            f: tentative + heuristic(nextId, state.destinationId),
          });
        }
      }
    }
  }

  function prepareRoute(norm) {
    const originLane = graph.lane(norm.origin);
    if (!originLane) {
      return { immediate: makeResult(norm, { status: ROUTE_STATUS.ORIGIN_UNKNOWN }) };
    }
    const resolution = resolveDestinationInternal(norm.destination, norm.access);
    if (resolution.status !== ROUTE_STATUS.READY) {
      return { immediate: makeResult(norm, { status: resolution.status }) };
    }
    const destinationId = resolution.laneId;
    const destinationLane = graph.lane(destinationId);
    if (!originLane.access.includes(norm.access) || !destinationLane.access.includes(norm.access)) {
      return { immediate: makeResult(norm, { status: ROUTE_STATUS.UNREACHABLE }) };
    }
    if (blockedSet.has(norm.origin) || blockedSet.has(destinationId)) {
      return { immediate: makeResult(norm, { status: ROUTE_STATUS.BLOCKED }) };
    }
    if (norm.origin === destinationId) {
      return {
        immediate: makeResult(norm, {
          status: ROUTE_STATUS.READY,
          path: [norm.origin],
          costSeconds: 0,
          distanceM: 0,
          expansions: 0,
        }),
      };
    }
    return { state: createSearchState(norm, destinationId, effectiveMaxExpansions(norm)) };
  }

  function resultFromState(norm, state) {
    return makeResult(norm, {
      status: state.status,
      path: state.path,
      costSeconds: state.costSeconds,
      distanceM: state.distanceM,
      expansions: state.expansions,
      detail: state.detail,
    });
  }

  function executeRoute(norm) {
    counters.searches++;
    const prepared = prepareRoute(norm);
    if (prepared.immediate) {
      counters.expansionsTotal += prepared.immediate.expansions;
      return prepared.immediate;
    }
    const state = prepared.state;
    advanceSearch(state, state.maxExpansions);
    const result = resultFromState(norm, state);
    counters.expansionsTotal += state.expansions;
    return result;
  }

  function findRoute(request) {
    const norm = normalizeRequest(request);
    const key = cacheKey(norm);
    const cached = cacheGet(key);
    if (cached !== null) return cached;
    counters.cacheMisses++;
    const result = executeRoute(norm);
    if (result.status !== ROUTE_STATUS.BUDGET_EXHAUSTED) cachePut(key, result);
    return result;
  }

  function setBlocked(laneIds) {
    if (laneIds === null || laneIds === undefined || typeof laneIds === 'string'
      || typeof laneIds[Symbol.iterator] !== 'function') {
      throw new TypeError('setBlocked: expected an iterable of lane IDs');
    }
    const ids = [];
    for (const laneId of laneIds) {
      requireId(laneId, 'blocked lane ID');
      if (!graph.lane(laneId)) throw new RangeError(`setBlocked: unknown lane "${laneId}"`);
      ids.push(laneId);
    }
    const sorted = [...new Set(ids)].sort(compareIds);
    const nextSignature = listSignature('blk', sorted);
    if (nextSignature === blockedSignature) return false;
    blockedSet = new Set(sorted);
    blockedSignature = nextSignature;
    clearCache();
    counters.invalidations.blocked++;
    counters.invalidations.total++;
    return true;
  }

  function setVersions(versions) {
    checkKeys(versions, ['graphVersion', 'costVersion'], 'versions');
    let nextGraph = graphVersion;
    let nextCost = costVersion;
    let changed = false;
    if (versions.graphVersion !== undefined) {
      nextGraph = requireVersion(versions.graphVersion, 'versions.graphVersion');
      if (nextGraph !== graphVersion) changed = true;
    }
    if (versions.costVersion !== undefined) {
      nextCost = requireVersion(versions.costVersion, 'versions.costVersion');
      if (nextCost !== costVersion) changed = true;
    }
    if (!changed) return false;
    graphVersion = nextGraph;
    costVersion = nextCost;
    clearCache();
    counters.invalidations.versions++;
    counters.invalidations.total++;
    return true;
  }

  function setTrafficSeconds(weights) {
    let entries;
    if (weights instanceof Map) {
      entries = [...weights.entries()];
    } else if (isPlainObject(weights)) {
      if (Object.getOwnPropertySymbols(weights).length) {
        throw new TypeError('setTrafficSeconds: symbol keys are not allowed');
      }
      entries = Object.keys(weights).map((key) => [key, weights[key]]);
    } else {
      throw new TypeError('setTrafficSeconds: expected a plain object or Map');
    }
    const next = new Map();
    for (const [laneId, seconds] of entries) {
      requireId(laneId, 'traffic lane ID');
      if (!graph.lane(laneId)) throw new RangeError(`setTrafficSeconds: unknown lane "${laneId}"`);
      requireFinite(seconds, `trafficSeconds["${laneId}"]`, { min: 0 });
      next.set(laneId, seconds);
    }
    const nextSignature = trafficSignatureFor(next);
    if (nextSignature === trafficSignature) return false;
    trafficMap = next;
    trafficSignature = nextSignature;
    clearCache();
    counters.invalidations.traffic++;
    counters.invalidations.total++;
    return true;
  }

  function invalidate() {
    const cleared = clearCache();
    counters.invalidations.manual++;
    counters.invalidations.total++;
    return cleared;
  }

  function createTask(request, taskOptions = {}) {
    checkKeys(taskOptions, ['sliceExpansions'], 'options');
    const defaultSlice = taskOptions.sliceExpansions === undefined
      ? TASK_DEFAULT_SLICE
      : requireInteger(taskOptions.sliceExpansions, 'options.sliceExpansions', {
        min: 1, max: ROUTE_PLANNER_LIMITS.maxExpansions,
      });
    const norm = normalizeRequest(request);
    counters.tasksCreated++;
    const captured = {
      graphVersion,
      costVersion,
      blockedSignature,
      trafficSignature,
    };
    const prepared = prepareRoute(norm);
    let state = prepared.state || null;
    let immediate = prepared.immediate || null;
    let terminal = null;
    let disposed = false;

    const isStale = () => (
      graphVersion !== captured.graphVersion
      || costVersion !== captured.costVersion
      || blockedSignature !== captured.blockedSignature
      || trafficSignature !== captured.trafficSignature
    );

    const reject = (reason) => {
      if (state) {
        counters.expansionsTotal += state.expansions;
        state = null;
      }
      immediate = null;
      counters.tasksRejected++;
      terminal = Object.freeze({ done: true, rejected: true, reason, result: null });
      return terminal;
    };

    const complete = (result) => {
      counters.tasksCompleted++;
      terminal = Object.freeze({ done: true, rejected: false, reason: null, result });
      return terminal;
    };

    const step = (sliceExpansions = defaultSlice) => {
      if (disposed) {
        return Object.freeze({
          done: true, rejected: true, reason: TASK_STATUS.DISPOSED, result: null,
        });
      }
      const slice = requireInteger(sliceExpansions, 'sliceExpansions', {
        min: 1, max: ROUTE_PLANNER_LIMITS.maxExpansions,
      });
      if (terminal !== null) return terminal;
      if (isStale()) return reject(TASK_STATUS.STALE_PLANNER_STATE);
      if (immediate !== null) {
        const result = immediate;
        immediate = null;
        return complete(result);
      }
      advanceSearch(state, slice);
      if (state.status !== null) {
        const result = resultFromState(norm, state);
        counters.expansionsTotal += state.expansions;
        state = null;
        return complete(result);
      }
      return Object.freeze({ done: false, rejected: false, reason: null, result: null });
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      state = null;
      immediate = null;
      terminal = null;
    };

    return Object.freeze({ step, dispose });
  }

  const api = {
    findRoute,
    createRouteTask(request, taskOptions) {
      return createTask(request, taskOptions);
    },
    resolveDestination(destination, access) {
      const normalized = normalizeDestination(destination);
      const accessValue = requireAccess(access);
      return resolveDestinationInternal(normalized, accessValue);
    },
    setBlocked,
    setVersions,
    setTrafficSeconds,
    invalidate,
    signatures() {
      return Object.freeze({ graphVersion, costVersion, blockedSignature, trafficSignature });
    },
    stats() {
      return Object.freeze({
        graphVersion,
        costVersion,
        blockedSignature,
        trafficSignature,
        blockedCount: blockedSet.size,
        trafficEntryCount: trafficMap.size,
        turnPenaltyS,
        continuationPenaltyS,
        minSpeedMps,
        maxSpeedMps,
        maxExpansions,
        maxCacheEntries,
        maxPathLanes,
        cacheEntries: cache.size,
        cacheHits: counters.cacheHits,
        cacheMisses: counters.cacheMisses,
        cacheEvictions: counters.cacheEvictions,
        searches: counters.searches,
        expansionsTotal: counters.expansionsTotal,
        invalidations: Object.freeze({ ...counters.invalidations }),
        tasksCreated: counters.tasksCreated,
        tasksCompleted: counters.tasksCompleted,
        tasksRejected: counters.tasksRejected,
      });
    },
    get graphVersion() {
      return graphVersion;
    },
    get costVersion() {
      return costVersion;
    },
    get blockedSignature() {
      return blockedSignature;
    },
    get trafficSignature() {
      return trafficSignature;
    },
  };
  return Object.freeze(api);
}

/** Standalone cooperative route task factory delegating to a planner. */
export function createRouteTask(planner, request, options = {}) {
  if (!planner || typeof planner.createRouteTask !== 'function') {
    throw new TypeError('createRouteTask: expected a route planner');
  }
  return planner.createRouteTask(request, options);
}

/** Standalone destination resolver delegating to a planner. */
export function resolveDestination(planner, destination, access) {
  if (!planner || typeof planner.resolveDestination !== 'function') {
    throw new TypeError('resolveDestination: expected a route planner');
  }
  return planner.resolveDestination(destination, access);
}
