/**
 * Deterministic ride demand: request plan, pre-allocation validation and
 * bounded FIFO queue over real taxi service zones and the route planner.
 *
 * Contract: `createRideDemand(plan, options?)` normalizes a validated
 * `RideDemandPlan` (`schemaVersion: 1`, `units: 'SI'`, `scenarioId`,
 * `domainId`, uint32 `seed`, `namespace`, up to 256 windows), expands each
 * window into requests sorted canonically by `(spawnTick, requestId)`, resolves
 * automatic origin/destination zones deterministically from the real service
 * zones using a seed derived from `(seed, scenarioId)` addressed by
 * `(windowId, ordinal)`, validates every request before any allocation and
 * advances a bounded FIFO pending queue (`queueLimit` 1..64, default 64,
 * overflow policy `REJECT_NEWEST`). It never chooses taxis and never creates
 * rides.
 *
 * Spawn distribution: with `span = endTick - startTick`, `q = floor(span /
 * requestCount)`, `r = span % requestCount`, `spawnTick = startTick +
 * min(span - 1, q * ordinal + min(ordinal, r))` for zero-based ordinal
 * `0..requestCount-1`. Request IDs are semantic and seed-independent:
 * `ride-request:<namespace>:<windowId>:r<ordinal padded 4>` (max 256 code
 * units; `windowId` max 64). Windows are sorted by `(startTick, windowId)`;
 * input array order never affects requests or ordering.
 *
 * Queue order is strictly FIFO by `(spawnTick, requestId)`. The window
 * `demandLevel` (`LOW` | `NORMAL` | `HIGH`, also exposed on every request as
 * `priority`) is closed metadata for HUD/dispatch reporting and never reorders
 * the queue. Validation statuses are closed: `READY`, `UNKNOWN_ORIGIN`,
 * `UNKNOWN_DESTINATION`, `NOT_PICKUP_ZONE`, `NOT_DROPOFF_ZONE`,
 * `ACCESS_MISMATCH`, `SAME_ZONE` and `NO_ROUTE`; non-READY requests never
 * enter `pending()` and appear in `rejections()` with reason
 * `INVALID_REQUEST`. Valid requests admitted while the queue is full are
 * rejected with `QUEUE_OVERFLOW`, counted in overflow stats and never
 * resurrected by a later dequeue. Validation is a snapshot at creation; the
 * dispatcher must replan at assignment because blocks/versions may change.
 *
 * Options: `serviceZones` (injected PBI 313 domain, caller-owned) or zone
 * creation options (`zoneOptions` or direct `map`/`mapConfig`/`zones`/
 * `exclusions`/`worldBounds`/`generation`); optional injected `planner`
 * (`findRoute`, caller-owned) else an internally owned planner is built through
 * `serviceZones.createPlanner()`; `queueLimit` (1..64); optional initial
 * `tick` (default 0). `advance(tick)` requires a non-negative safe integer,
 * non-decreasing tick and throws `Stale ride demand tick` when decreasing.
 * `dispose()` is idempotent and releases only an internally owned planner.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers or unseeded randomness; no taxi selection and no ride creation; all
 * returned data is deeply frozen; same plan/map/seed and tick sequence produce
 * identical requests, validations, rejections, queue and stats.
 *
 * Exports: `createRideDemand()`, `createDefaultRideDemandPlan()`,
 * `parseRideDemandPlan()`, `rideRequestId()`, `rideRequestSpawnTick()`,
 * `DEFAULT_RIDE_DEMAND_PLAN`, `demandLevels`, `RIDE_DEMAND_VERSION`,
 * `RIDE_DEMAND_SCHEMA_VERSION`, `RIDE_DEMAND_UNITS`, `RIDE_DEMAND_LEVELS`,
 * `RIDE_DEMAND_DEFAULT_LEVELS`, `RIDE_DEMAND_OVERFLOW_POLICY`,
 * `RIDE_DEMAND_VALIDATION_STATUSES`, `RIDE_REQUEST_VALIDATION_STATUSES`,
 * `RIDE_DEMAND_VALIDATION_STATUS_LIST`, `RIDE_DEMAND_REJECTION_REASONS`,
 * `RIDE_DEMAND_REQUEST_STATES`, `RIDE_DEMAND_LIMITS`, `RIDE_DEMAND_DEFAULTS`.
 */
import { createServiceZones } from './service-zones.js';
import { createRoutePlanner, ROUTE_STATUS } from './autonomy/route-planner.js';
import { deriveScenarioSeed, randomUint32 } from './fleet-registry.js';

export const RIDE_DEMAND_VERSION = '314-ride-demand-v1';
export const RIDE_DEMAND_SCHEMA_VERSION = 1;
export const RIDE_DEMAND_UNITS = 'SI';
export const RIDE_DEMAND_LEVELS = Object.freeze(['LOW', 'NORMAL', 'HIGH']);
export const RIDE_DEMAND_DEFAULT_LEVELS = Object.freeze([
  'LOW', 'NORMAL', 'HIGH', 'NORMAL',
]);
export const RIDE_DEMAND_OVERFLOW_POLICY = 'REJECT_NEWEST';

export const RIDE_DEMAND_VALIDATION_STATUS_LIST = Object.freeze([
  'READY',
  'UNKNOWN_ORIGIN',
  'UNKNOWN_DESTINATION',
  'NOT_PICKUP_ZONE',
  'NOT_DROPOFF_ZONE',
  'ACCESS_MISMATCH',
  'SAME_ZONE',
  'NO_ROUTE',
]);
/** Legacy alias kept as the closed validation status list. */
export const RIDE_REQUEST_VALIDATION_STATUSES = RIDE_DEMAND_VALIDATION_STATUS_LIST;

export const RIDE_DEMAND_VALIDATION_STATUSES = Object.freeze({
  READY: 'READY',
  UNKNOWN_ORIGIN: 'UNKNOWN_ORIGIN',
  UNKNOWN_DESTINATION: 'UNKNOWN_DESTINATION',
  NOT_PICKUP_ZONE: 'NOT_PICKUP_ZONE',
  NOT_DROPOFF_ZONE: 'NOT_DROPOFF_ZONE',
  ACCESS_MISMATCH: 'ACCESS_MISMATCH',
  SAME_ZONE: 'SAME_ZONE',
  NO_ROUTE: 'NO_ROUTE',
});

export const RIDE_DEMAND_REJECTION_REASONS = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  QUEUE_OVERFLOW: 'QUEUE_OVERFLOW',
});

/** Closed vocabulary for live request states; `CONSUMED` is never emitted. */
export const RIDE_DEMAND_REQUEST_STATES = Object.freeze({
  SCHEDULED: 'SCHEDULED',
  PENDING: 'PENDING',
  ASSIGNED: 'ASSIGNED',
  RELEASED: 'RELEASED',
  REJECTED_INVALID: 'REJECTED_INVALID',
  REJECTED_QUEUE: 'REJECTED_QUEUE',
  REJECTED_NO_ROUTE: 'REJECTED_NO_ROUTE',
});

export const RIDE_DEMAND_LIMITS = Object.freeze({
  version: RIDE_DEMAND_VERSION,
  windows: 256,
  requests: 1024,
  requestsPerWindow: 256,
  pendingRequests: 64,
  idCodeUnits: 256,
  windowIdCodeUnits: 64,
  maxWindows: 256,
  maxRequestsPerPlan: 1024,
  maxRequestsPerWindow: 256,
  maxQueued: 64,
  queueLimitMinimum: 1,
  queueLimitMaximum: 64,
  maxRequestIdCodeUnits: 256,
  maxWindowIdCodeUnits: 64,
  maxOrdinal: 9999,
});

export const RIDE_DEMAND_DEFAULTS = Object.freeze({
  scenarioId: 'shuto-live',
  domainId: 'service-zones:shuto-grid-120',
  seed: 0,
  namespace: 'shuto',
  windowCount: 8,
  requestsPerWindow: 8,
  firstSpawnTick: 120,
  windowSpanTicks: 120,
  queueLimit: 64,
  dispatchCadenceTicks: 12,
  assignmentsPerStep: 2,
  routeSearchesPerStep: 128,
  demandLevels: RIDE_DEMAND_DEFAULT_LEVELS,
});

const EMPTY = Object.freeze([]);
const LEVEL_SET = new Set(RIDE_DEMAND_LEVELS);
const VALIDATION_STATUS = RIDE_DEMAND_VALIDATION_STATUSES;
const REJECTION_REASON = RIDE_DEMAND_REJECTION_REASONS;
const REQUEST_STATE = RIDE_DEMAND_REQUEST_STATES;
const OUTER_OPTION_KEYS = Object.freeze([
  'serviceZones',
  'planner',
  'queueLimit',
  'zoneOptions',
  'map',
  'mapConfig',
  'zones',
  'exclusions',
  'worldBounds',
  'generation',
  'tick',
]);
const DIRECT_ZONE_KEYS = Object.freeze([
  'map', 'mapConfig', 'zones', 'exclusions', 'worldBounds', 'generation',
]);
const PLAN_KEYS = Object.freeze([
  'schemaVersion', 'units', 'scenarioId', 'domainId', 'seed', 'namespace', 'windows',
]);
const WINDOW_KEYS = Object.freeze([
  'windowId',
  'startTick',
  'endTick',
  'demandLevel',
  'requestCount',
  'originZoneId',
  'destinationZoneId',
]);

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

function checkKeys(object, allowed, path) {
  if (!isPlainObject(object)) throw new TypeError(`${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    throw new TypeError(`${path}: symbol keys are not allowed`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
}

function requireString(value, path, max = RIDE_DEMAND_LIMITS.maxRequestIdCodeUnits) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

function requireInteger(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${path}: must be within ${min}..${max} (out of range)`);
  }
  return value;
}

function requireSeed(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected a uint32 seed`);
  }
  if (value < 0 || value > 0xffffffff) throw new RangeError(`${path}: expected a uint32 seed`);
  return value;
}

function zoneAllowsPickupZone(zone) {
  return Array.isArray(zone.access)
    && zone.access.includes('TAXI')
    && (zone.kind === 'PICKUP' || zone.kind === 'BOTH');
}

function zoneAllowsDropoffZone(zone) {
  return Array.isArray(zone.access)
    && zone.access.includes('TAXI')
    && (zone.kind === 'DROPOFF' || zone.kind === 'BOTH');
}

function zoneAllowsTaxiAccess(zone) {
  return Array.isArray(zone.access) && zone.access.includes('TAXI');
}

function anchorLaneIdOf(zone) {
  if (zone && zone.anchor && typeof zone.anchor.laneId === 'string'
    && zone.anchor.laneId.length > 0) {
    return zone.anchor.laneId;
  }
  if (Array.isArray(zone?.laneIds) && typeof zone.laneIds[0] === 'string'
    && zone.laneIds[0].length > 0) {
    return zone.laneIds[0];
  }
  return null;
}

/** Canonical semantic request ID; independent of seed, arrival order and counters. */
export function rideRequestId(namespace, windowId, ordinal) {
  const ns = requireString(namespace, 'namespace', RIDE_DEMAND_LIMITS.maxRequestIdCodeUnits);
  const wid = requireString(
    windowId,
    'windowId',
    RIDE_DEMAND_LIMITS.maxWindowIdCodeUnits,
  );
  const ord = requireInteger(ordinal, 'ordinal', {
    min: 0, max: RIDE_DEMAND_LIMITS.maxOrdinal,
  });
  const id = `ride-request:${ns}:${wid}:r${String(ord).padStart(4, '0')}`;
  if (id.length > RIDE_DEMAND_LIMITS.maxRequestIdCodeUnits) {
    throw new RangeError(
      `requestId: exceeds ${RIDE_DEMAND_LIMITS.maxRequestIdCodeUnits} UTF-16 code units`,
    );
  }
  return id;
}

/** Legacy alias for the closed LOW/NORMAL/HIGH demand level list. */
export const demandLevels = RIDE_DEMAND_LEVELS;

/** Deterministic spawn tick distribution for one window ordinal (0-based). */
export function rideRequestSpawnTick(scheduleOrStart, endOrOrdinal, requestCountArg, ordinalArg) {
  let startTick;
  let endTick;
  let requestCount;
  let ordinal;
  if (isPlainObject(scheduleOrStart)) {
    startTick = scheduleOrStart.startTick;
    endTick = scheduleOrStart.endTick;
    requestCount = scheduleOrStart.requestCount;
    ordinal = endOrOrdinal;
  } else {
    startTick = scheduleOrStart;
    endTick = endOrOrdinal;
    requestCount = requestCountArg;
    ordinal = ordinalArg;
  }
  const start = requireInteger(startTick, 'startTick', { min: 0 });
  const end = requireInteger(endTick, 'endTick', { min: 0 });
  if (!(end > start)) {
    throw new RangeError(
      'Ride demand schedule entry must have a positive span and endTick must be greater than startTick',
    );
  }
  const count = requireInteger(requestCount, 'requestCount', {
    min: 1, max: RIDE_DEMAND_LIMITS.maxRequestsPerWindow,
  });
  const ord = requireInteger(ordinal, 'ordinal', { min: 0, max: count - 1 });
  const span = end - start;
  const q = Math.floor(span / count);
  const r = span % count;
  return start + Math.min(span - 1, q * ord + Math.min(ord, r));
}

function normalizePlan(input) {
  checkKeys(input, PLAN_KEYS, 'plan');
  if (input.schemaVersion !== RIDE_DEMAND_SCHEMA_VERSION) {
    throw new RangeError(`plan.schemaVersion: expected ${RIDE_DEMAND_SCHEMA_VERSION}`);
  }
  if (input.units !== RIDE_DEMAND_UNITS) {
    throw new RangeError(`plan.units: expected "${RIDE_DEMAND_UNITS}"`);
  }
  const scenarioId = requireString(input.scenarioId, 'plan.scenarioId');
  const domainId = requireString(input.domainId, 'plan.domainId');
  const seed = requireSeed(input.seed, 'plan.seed');
  const namespace = requireString(input.namespace, 'plan.namespace');
  if (!Array.isArray(input.windows)) throw new TypeError('plan.windows: expected an array');
  if (input.windows.length > RIDE_DEMAND_LIMITS.maxWindows) {
    throw new RangeError(
      `plan.windows: exceeds ${RIDE_DEMAND_LIMITS.maxWindows} entries`,
    );
  }
  const seenWindowIds = new Set();
  const windows = [];
  let totalRequests = 0;
  for (let index = 0; index < input.windows.length; index += 1) {
    const path = `plan.windows[${index}]`;
    const raw = input.windows[index];
    checkKeys(raw, WINDOW_KEYS, path);
    for (const required of ['windowId', 'startTick', 'endTick', 'demandLevel', 'requestCount']) {
      if (!hasOwn(raw, required) || raw[required] === undefined) {
        throw new TypeError(`${path}.${required}: is required`);
      }
    }
    const windowId = requireString(
      raw.windowId,
      `${path}.windowId`,
      RIDE_DEMAND_LIMITS.maxWindowIdCodeUnits,
    );
    if (seenWindowIds.has(windowId)) {
      throw new RangeError(`${path}.windowId: Duplicate windowId "${windowId}"`);
    }
    seenWindowIds.add(windowId);
    const startTick = requireInteger(raw.startTick, `${path}.startTick`, { min: 0 });
    const endTick = requireInteger(raw.endTick, `${path}.endTick`, { min: 0 });
    if (!(endTick > startTick)) {
      throw new RangeError(
        `${path}: Ride demand schedule entry must have a positive span and endTick must be greater than startTick`,
      );
    }
    if (typeof raw.demandLevel !== 'string' || !LEVEL_SET.has(raw.demandLevel)) {
      throw new RangeError(`${path}.demandLevel: expected LOW, NORMAL or HIGH`);
    }
    const demandLevel = raw.demandLevel;
    const requestCount = requireInteger(raw.requestCount, `${path}.requestCount`, {
      min: 1, max: RIDE_DEMAND_LIMITS.maxRequestsPerWindow,
    });
    const originZoneId = hasOwn(raw, 'originZoneId') && raw.originZoneId !== undefined
      && raw.originZoneId !== null
      ? requireString(raw.originZoneId, `${path}.originZoneId`)
      : null;
    const destinationZoneId = hasOwn(raw, 'destinationZoneId')
      && raw.destinationZoneId !== undefined && raw.destinationZoneId !== null
      ? requireString(raw.destinationZoneId, `${path}.destinationZoneId`)
      : null;
    totalRequests += requestCount;
    if (totalRequests > RIDE_DEMAND_LIMITS.maxRequestsPerPlan) {
      throw new RangeError(
        `plan.windows: total requests exceeds ${RIDE_DEMAND_LIMITS.maxRequestsPerPlan}`,
      );
    }
    // Validate request ID bound for the longest ordinal of this window.
    rideRequestId(namespace, windowId, requestCount - 1);
    windows.push(Object.freeze({
      windowId,
      startTick,
      endTick,
      demandLevel,
      requestCount,
      originZoneId,
      destinationZoneId,
    }));
  }
  windows.sort((a, b) => (a.startTick - b.startTick) || compareIds(a.windowId, b.windowId));
  return Object.freeze({
    schemaVersion: RIDE_DEMAND_SCHEMA_VERSION,
    units: RIDE_DEMAND_UNITS,
    scenarioId,
    domainId,
    seed,
    namespace,
    windows: Object.freeze(windows),
  });
}

/**
 * Build the documented live schedule defaults: 8 windows x 8 requests = 64
 * requests, first spawn tick 120, one window per 120-tick second, deterministic
 * LOW/NORMAL/HIGH cycle over the default demand levels.
 */
export function createDefaultRideDemandPlan(overrides = {}) {
  checkKeys(overrides, [
    'scenarioId',
    'domainId',
    'seed',
    'namespace',
    'windowCount',
    'requestsPerWindow',
    'firstSpawnTick',
    'windowSpanTicks',
    'demandLevels',
  ], 'options');
  const scenarioId = overrides.scenarioId === undefined
    ? RIDE_DEMAND_DEFAULTS.scenarioId : overrides.scenarioId;
  const domainId = overrides.domainId === undefined
    ? RIDE_DEMAND_DEFAULTS.domainId : overrides.domainId;
  const seed = overrides.seed === undefined
    ? RIDE_DEMAND_DEFAULTS.seed : overrides.seed;
  const namespace = overrides.namespace === undefined
    ? RIDE_DEMAND_DEFAULTS.namespace : overrides.namespace;
  const windowCount = overrides.windowCount === undefined
    ? RIDE_DEMAND_DEFAULTS.windowCount
    : requireInteger(overrides.windowCount, 'options.windowCount', {
      min: 1, max: RIDE_DEMAND_LIMITS.maxWindows,
    });
  const requestsPerWindow = overrides.requestsPerWindow === undefined
    ? RIDE_DEMAND_DEFAULTS.requestsPerWindow
    : requireInteger(overrides.requestsPerWindow, 'options.requestsPerWindow', {
      min: 1, max: RIDE_DEMAND_LIMITS.maxRequestsPerWindow,
    });
  if (windowCount * requestsPerWindow > RIDE_DEMAND_LIMITS.maxRequestsPerPlan) {
    throw new RangeError(
      `options: total requests exceeds ${RIDE_DEMAND_LIMITS.maxRequestsPerPlan}`,
    );
  }
  const firstSpawnTick = overrides.firstSpawnTick === undefined
    ? RIDE_DEMAND_DEFAULTS.firstSpawnTick
    : requireInteger(overrides.firstSpawnTick, 'options.firstSpawnTick', { min: 0 });
  const windowSpanTicks = overrides.windowSpanTicks === undefined
    ? RIDE_DEMAND_DEFAULTS.windowSpanTicks
    : requireInteger(overrides.windowSpanTicks, 'options.windowSpanTicks', { min: 1 });
  let levels = RIDE_DEMAND_DEFAULTS.demandLevels;
  if (overrides.demandLevels !== undefined) {
    if (!Array.isArray(overrides.demandLevels) || overrides.demandLevels.length === 0) {
      throw new TypeError('options.demandLevels: expected a non-empty array');
    }
    for (let index = 0; index < overrides.demandLevels.length; index += 1) {
      const level = overrides.demandLevels[index];
      if (typeof level !== 'string' || !LEVEL_SET.has(level)) {
        throw new RangeError(
          `options.demandLevels[${index}]: expected LOW, NORMAL or HIGH`,
        );
      }
    }
    levels = overrides.demandLevels;
  }
  const windows = [];
  for (let index = 0; index < windowCount; index += 1) {
    const startTick = firstSpawnTick + index * windowSpanTicks;
    const endTick = startTick + windowSpanTicks;
    if (!Number.isSafeInteger(startTick) || !Number.isSafeInteger(endTick)) {
      throw new RangeError('options: schedule ticks exceed safe integer range');
    }
    const demandLevel = levels[index % levels.length];
    windows.push({
      windowId: `live:demand:${startTick}:${demandLevel}`,
      startTick,
      endTick,
      demandLevel,
      requestCount: requestsPerWindow,
      originZoneId: null,
      destinationZoneId: null,
    });
  }
  return normalizePlan({
    schemaVersion: RIDE_DEMAND_SCHEMA_VERSION,
    units: RIDE_DEMAND_UNITS,
    scenarioId,
    domainId,
    seed,
    namespace,
    windows,
  });
}

/** Immutable default live scenario plan (8 windows x 8 requests = 64). */
export const DEFAULT_RIDE_DEMAND_PLAN = createDefaultRideDemandPlan();

function collectZoneDomain(serviceZones) {
  if (!serviceZones || typeof serviceZones !== 'object'
    || typeof serviceZones.zones !== 'function') {
    throw new TypeError('options.serviceZones: expected a service zones domain with zones()');
  }
  const rawZones = serviceZones.zones();
  if (!Array.isArray(rawZones)) {
    throw new TypeError('serviceZones.zones(): expected an array');
  }
  const zoneById = new Map();
  for (let index = 0; index < rawZones.length; index += 1) {
    const zone = rawZones[index];
    if (!isPlainObject(zone) || typeof zone.zoneId !== 'string' || zone.zoneId.length === 0) {
      throw new TypeError(`serviceZones.zones()[${index}]: expected a service zone record`);
    }
    if (zoneById.has(zone.zoneId)) {
      throw new RangeError(`serviceZones.zones(): duplicate zone id "${zone.zoneId}"`);
    }
    zoneById.set(zone.zoneId, zone);
  }
  const sortedZones = [...zoneById.values()].sort((a, b) => compareIds(a.zoneId, b.zoneId));
  const pickupZones = sortedZones.filter((zone) => zoneAllowsPickupZone(zone));
  const dropoffZones = sortedZones.filter((zone) => zoneAllowsDropoffZone(zone));
  return {
    zoneById,
    zones: Object.freeze(sortedZones),
    pickupZones: Object.freeze(pickupZones),
    dropoffZones: Object.freeze(dropoffZones),
  };
}

/** Parse, validate and freeze a RideDemandPlan into canonical window order. */
export function parseRideDemandPlan(input) {
  return normalizePlan(input);
}

function buildPlannedRequests(plan, zoneDomain) {
  const scenarioSeed = deriveScenarioSeed(plan.seed, plan.scenarioId);
  const planned = [];
  for (const windowDef of plan.windows) {
    for (let ordinal = 0; ordinal < windowDef.requestCount; ordinal += 1) {
      const spawnTick = rideRequestSpawnTick(
        windowDef.startTick,
        windowDef.endTick,
        windowDef.requestCount,
        ordinal,
      );
      const requestId = rideRequestId(plan.namespace, windowDef.windowId, ordinal);
      let originZoneId;
      if (windowDef.originZoneId !== null) {
        originZoneId = windowDef.originZoneId;
      } else if (zoneDomain.pickupZones.length > 0) {
        const pickIndex = randomUint32(
          scenarioSeed,
          `ride-demand:origin:${windowDef.windowId}`,
          ordinal,
        ) % zoneDomain.pickupZones.length;
        originZoneId = zoneDomain.pickupZones[pickIndex].zoneId;
      } else {
        originZoneId = null;
      }
      let destinationZoneId;
      if (windowDef.destinationZoneId !== null) {
        destinationZoneId = windowDef.destinationZoneId;
      } else {
        let candidates = zoneDomain.dropoffZones;
        if (originZoneId !== null && candidates.length > 1) {
          const filtered = candidates.filter((zone) => zone.zoneId !== originZoneId);
          if (filtered.length > 0) candidates = filtered;
        }
        if (candidates.length > 0) {
          const pickIndex = randomUint32(
            scenarioSeed,
            `ride-demand:destination:${windowDef.windowId}`,
            ordinal,
          ) % candidates.length;
          destinationZoneId = candidates[pickIndex].zoneId;
        } else {
          destinationZoneId = null;
        }
      }
      planned.push(Object.freeze({
        requestId,
        namespace: plan.namespace,
        scenarioId: plan.scenarioId,
        domainId: plan.domainId,
        windowId: windowDef.windowId,
        ordinal,
        spawnTick,
        demandLevel: windowDef.demandLevel,
        priority: windowDef.demandLevel,
        access: 'TAXI',
        originZoneId,
        destinationZoneId,
      }));
    }
  }
  planned.sort((a, b) => (a.spawnTick - b.spawnTick) || compareIds(a.requestId, b.requestId));
  return Object.freeze(planned);
}

function resolveCreateArguments(planInput, optionsInput) {
  if (planInput === undefined) {
    const rawOptions = optionsInput === undefined ? {} : optionsInput;
    checkKeys(rawOptions, OUTER_OPTION_KEYS, 'options');
    return { rawPlan: createDefaultRideDemandPlan(), rawOptions };
  }
  if (isPlainObject(planInput) && hasOwn(planInput, 'plan')) {
    checkKeys(planInput, ['plan', ...OUTER_OPTION_KEYS], 'options');
    const { plan, ...wrapperOptions } = planInput;
    let rawOptions = wrapperOptions;
    if (optionsInput !== undefined) {
      checkKeys(optionsInput, OUTER_OPTION_KEYS, 'options');
      rawOptions = { ...wrapperOptions, ...optionsInput };
    }
    return {
      rawPlan: plan === undefined ? createDefaultRideDemandPlan() : plan,
      rawOptions,
    };
  }
  const rawOptions = optionsInput === undefined ? {} : optionsInput;
  checkKeys(rawOptions, OUTER_OPTION_KEYS, 'options');
  return { rawPlan: planInput, rawOptions };
}

/**
 * Create a deterministic ride-demand domain: request plan, validation
 * snapshots, bounded FIFO pending queue and explicit rejection/overflow stats.
 */
export function createRideDemand(planInput, optionsInput) {
  const { rawPlan, rawOptions } = resolveCreateArguments(planInput, optionsInput);
  const plan = normalizePlan(rawPlan);
  const queueLimit = rawOptions.queueLimit === undefined
    ? RIDE_DEMAND_DEFAULTS.queueLimit
    : requireInteger(rawOptions.queueLimit, 'options.queueLimit', {
      min: RIDE_DEMAND_LIMITS.queueLimitMinimum,
      max: RIDE_DEMAND_LIMITS.queueLimitMaximum,
    });
  const initialTick = rawOptions.tick === undefined
    ? 0
    : requireInteger(rawOptions.tick, 'options.tick', { min: 0 });

  let zoneOptions = {};
  if (rawOptions.zoneOptions !== undefined) {
    if (!isPlainObject(rawOptions.zoneOptions)) {
      throw new TypeError('options.zoneOptions: expected a plain object');
    }
    zoneOptions = { ...rawOptions.zoneOptions };
  }
  for (const key of DIRECT_ZONE_KEYS) {
    if (rawOptions[key] !== undefined) {
      if (hasOwn(zoneOptions, key)) {
        throw new TypeError(`options: duplicate zone option "${key}"`);
      }
      zoneOptions[key] = rawOptions[key];
    }
  }
  if (rawOptions.serviceZones !== undefined && Object.keys(zoneOptions).length > 0) {
    throw new TypeError(
      'options: supply only one of serviceZones or zone creation options',
    );
  }

  let serviceZones;
  if (rawOptions.serviceZones !== undefined) {
    serviceZones = rawOptions.serviceZones;
  } else {
    const serviceOptions = { ...zoneOptions };
    if (serviceOptions.seed === undefined) serviceOptions.seed = plan.seed;
    if (serviceOptions.domainId === undefined) serviceOptions.domainId = plan.domainId;
    serviceZones = createServiceZones(serviceOptions);
  }
  let zoneDomain = collectZoneDomain(serviceZones);
  const plannedRequests = buildPlannedRequests(plan, zoneDomain);

  let planner = null;
  let plannerFactory = null;
  let ownsPlanner = false;
  if (rawOptions.planner !== undefined) {
    planner = rawOptions.planner;
    if (!planner || typeof planner.findRoute !== 'function') {
      throw new TypeError('options.planner: expected an object with findRoute()');
    }
  } else {
    if (typeof serviceZones.createPlanner === 'function') {
      plannerFactory = () => serviceZones.createPlanner();
    } else if (serviceZones.graph !== undefined && serviceZones.graph !== null) {
      plannerFactory = () => createRoutePlanner(serviceZones.graph);
    } else {
      throw new TypeError(
        'Ride demand requires options.planner or serviceZones.createPlanner()',
      );
    }
    planner = plannerFactory();
    if (!planner || typeof planner.findRoute !== 'function') {
      throw new TypeError('Ride demand planner must expose findRoute()');
    }
    ownsPlanner = true;
  }

  let disposed = false;
  let lastTick = initialTick;
  let cursor = 0;
  let validCount = 0;
  let invalidCount = 0;
  let plannerDisposed = false;
  const pendingQueue = [];
  const entries = new Map();
  const rejectionByRequestId = new Map();
  const counters = {
    admitted: 0,
    dequeued: 0,
    invalidRejected: 0,
    overflowRejected: 0,
    maxPending: 0,
    routeSearches: 0,
  };

  function zeroCounters() {
    counters.admitted = 0;
    counters.dequeued = 0;
    counters.invalidRejected = 0;
    counters.overflowRejected = 0;
    counters.maxPending = 0;
    counters.routeSearches = 0;
  }

  function assertLive() {
    if (disposed) throw new Error('Ride demand disposed');
  }

  function releaseOwnedPlanner(instance) {
    if (!instance) return;
    if (typeof instance.dispose === 'function') {
      instance.dispose();
    } else if (typeof instance.invalidate === 'function') {
      instance.invalidate();
    }
  }

  function validateRequest(request) {
    const base = {
      requestId: request.requestId,
      windowId: request.windowId,
      spawnTick: request.spawnTick,
      demandLevel: request.demandLevel,
      originZoneId: request.originZoneId,
      destinationZoneId: request.destinationZoneId,
    };
    const origin = request.originZoneId === null
      ? undefined
      : zoneDomain.zoneById.get(request.originZoneId);
    const destination = request.destinationZoneId === null
      ? undefined
      : zoneDomain.zoneById.get(request.destinationZoneId);
    let status;
    let plannerResult = null;
    if (origin === undefined) {
      status = VALIDATION_STATUS.UNKNOWN_ORIGIN;
    } else if (destination === undefined) {
      status = VALIDATION_STATUS.UNKNOWN_DESTINATION;
    } else if (!zoneAllowsTaxiAccess(origin) || !zoneAllowsTaxiAccess(destination)) {
      status = VALIDATION_STATUS.ACCESS_MISMATCH;
    } else if (origin.kind !== 'PICKUP' && origin.kind !== 'BOTH') {
      status = VALIDATION_STATUS.NOT_PICKUP_ZONE;
    } else if (destination.kind !== 'DROPOFF' && destination.kind !== 'BOTH') {
      status = VALIDATION_STATUS.NOT_DROPOFF_ZONE;
    } else if (request.originZoneId === request.destinationZoneId) {
      status = VALIDATION_STATUS.SAME_ZONE;
    } else {
      const originLaneId = anchorLaneIdOf(origin);
      if (originLaneId === null) {
        status = VALIDATION_STATUS.NO_ROUTE;
      } else {
        counters.routeSearches += 1;
        plannerResult = planner.findRoute({
          origin: originLaneId,
          destination: { zoneId: request.destinationZoneId },
          access: 'TAXI',
        });
        status = plannerResult !== null
          && plannerResult !== undefined
          && plannerResult.status === ROUTE_STATUS.READY
          ? VALIDATION_STATUS.READY
          : VALIDATION_STATUS.NO_ROUTE;
      }
    }
    let routeStatus = null;
    if (status === VALIDATION_STATUS.READY) {
      routeStatus = plannerResult.status;
    } else if (status === VALIDATION_STATUS.NO_ROUTE && plannerResult) {
      routeStatus = plannerResult.status;
    }
    const laneCount = status === VALIDATION_STATUS.READY
      ? (Array.isArray(plannerResult.path)
        ? plannerResult.path.length
        : (Number.isInteger(plannerResult.laneCount) ? plannerResult.laneCount : 0))
      : null;
    return Object.freeze({
      ...base,
      status,
      routeStatus,
      costSeconds: status === VALIDATION_STATUS.READY
        ? plannerResult.costSeconds
        : null,
      laneCount,
    });
  }

  function invalidRejection(request, validation) {
    return Object.freeze({
      requestId: request.requestId,
      reason: REJECTION_REASON.INVALID_REQUEST,
      status: validation.status,
      validationStatus: validation.status,
      windowId: request.windowId,
      spawnTick: request.spawnTick,
      demandLevel: request.demandLevel,
      originZoneId: request.originZoneId,
      destinationZoneId: request.destinationZoneId,
      routeStatus: validation.routeStatus,
    });
  }

  function overflowRejection(request) {
    return Object.freeze({
      requestId: request.requestId,
      reason: REJECTION_REASON.QUEUE_OVERFLOW,
      status: REJECTION_REASON.QUEUE_OVERFLOW,
      validationStatus: VALIDATION_STATUS.READY,
      windowId: request.windowId,
      spawnTick: request.spawnTick,
      demandLevel: request.demandLevel,
      originZoneId: request.originZoneId,
      destinationZoneId: request.destinationZoneId,
      routeStatus: ROUTE_STATUS.READY,
    });
  }

  function rebuildScenario() {
    pendingQueue.length = 0;
    entries.clear();
    rejectionByRequestId.clear();
    cursor = 0;
    validCount = 0;
    invalidCount = 0;
    for (const request of plannedRequests) {
      const validation = validateRequest(request);
      let state;
      if (validation.status === VALIDATION_STATUS.READY) {
        state = REQUEST_STATE.SCHEDULED;
        validCount += 1;
      } else {
        state = validation.status === VALIDATION_STATUS.NO_ROUTE
          ? REQUEST_STATE.REJECTED_NO_ROUTE
          : REQUEST_STATE.REJECTED_INVALID;
        invalidCount += 1;
        rejectionByRequestId.set(
          request.requestId,
          invalidRejection(request, validation),
        );
        counters.invalidRejected += 1;
      }
      entries.set(request.requestId, { request, validation, state });
    }
  }

  function requestView(request) {
    const entry = entries.get(request.requestId);
    return Object.freeze({
      ...request,
      state: entry === undefined ? REQUEST_STATE.SCHEDULED : entry.state,
    });
  }

  function requests() {
    if (disposed) return EMPTY;
    return Object.freeze(plannedRequests.map(requestView));
  }

  function validations() {
    if (disposed) return EMPTY;
    return Object.freeze(plannedRequests.map(
      (request) => entries.get(request.requestId).validation,
    ));
  }

  function validation(requestId) {
    if (disposed) return null;
    if (typeof requestId !== 'string' || requestId.length === 0) {
      throw new TypeError('validation: requestId must be a non-empty string');
    }
    return entries.get(requestId)?.validation ?? null;
  }

  function rejections() {
    if (disposed) return EMPTY;
    const list = [];
    for (const request of plannedRequests) {
      const rejection = rejectionByRequestId.get(request.requestId);
      if (rejection !== undefined) list.push(rejection);
    }
    return Object.freeze(list);
  }

  function pending() {
    if (disposed) return EMPTY;
    return Object.freeze(pendingQueue.map(requestView));
  }

  function peek() {
    if (disposed || pendingQueue.length === 0) return null;
    return requestView(pendingQueue[0]);
  }

  /**
   * Advance the deterministic schedule through `tick`: every due request is
   * admitted in canonical `(spawnTick, requestId)` order, rejected on invalid
   * validation snapshot, or rejected with `QUEUE_OVERFLOW` when full. Returns
   * the frozen step summary `{ tick, admitted, pending, overflowed }`.
   */
  function advance(tick) {
    assertLive();
    if (typeof tick !== 'number' || !Number.isInteger(tick)) {
      throw new TypeError('Invalid ride demand tick: expected an integer');
    }
    if (!Number.isSafeInteger(tick) || tick < 0) {
      throw new RangeError('Invalid ride demand tick: out of range, expected a non-negative safe integer');
    }
    if (tick < lastTick) throw new RangeError('Stale ride demand tick');
    lastTick = tick;
    const admittedNow = [];
    const overflowedNow = [];
    while (cursor < plannedRequests.length && plannedRequests[cursor].spawnTick <= tick) {
      const request = plannedRequests[cursor];
      cursor += 1;
      const entry = entries.get(request.requestId);
      if (entry.validation.status !== VALIDATION_STATUS.READY) continue;
      if (pendingQueue.length < queueLimit) {
        entry.state = REQUEST_STATE.PENDING;
        pendingQueue.push(request);
        counters.admitted += 1;
        if (pendingQueue.length > counters.maxPending) {
          counters.maxPending = pendingQueue.length;
        }
        admittedNow.push(requestView(request));
      } else {
        entry.state = REQUEST_STATE.REJECTED_QUEUE;
        if (!rejectionByRequestId.has(request.requestId)) {
          rejectionByRequestId.set(request.requestId, overflowRejection(request));
        }
        counters.overflowRejected += 1;
        overflowedNow.push(requestView(request));
      }
    }
    return Object.freeze({
      tick,
      admitted: Object.freeze(admittedNow),
      pending: pending(),
      overflowed: Object.freeze(overflowedNow),
    });
  }

  /** Remove and return the FIFO head request (queue handoff; no taxi chosen). */
  function dequeue() {
    assertLive();
    if (pendingQueue.length === 0) return null;
    const request = pendingQueue.shift();
    const entry = entries.get(request.requestId);
    entry.state = REQUEST_STATE.ASSIGNED;
    counters.dequeued += 1;
    return requestView(request);
  }

  function stats() {
    if (disposed) {
      return Object.freeze({
        version: RIDE_DEMAND_VERSION,
        windows: 0,
        requests: 0,
        valid: 0,
        invalid: 0,
        planned: 0,
        tick: 0,
        queueLimit,
        scheduled: 0,
        pending: 0,
        maxPending: 0,
        admitted: 0,
        dequeued: 0,
        overflow: 0,
        routeSearches: 0,
        invalidRejected: 0,
        overflowRejected: 0,
        rejected: 0,
        consumed: 0,
        plannerOwned: ownsPlanner,
        plannerDisposed: ownsPlanner ? true : plannerDisposed,
        disposed: true,
      });
    }
    let scheduled = 0;
    for (const entry of entries.values()) {
      if (entry.state === REQUEST_STATE.SCHEDULED) scheduled += 1;
    }
    return Object.freeze({
      version: RIDE_DEMAND_VERSION,
      windows: plan.windows.length,
      requests: plannedRequests.length,
      valid: validCount,
      invalid: invalidCount,
      planned: plannedRequests.length,
      tick: lastTick,
      queueLimit,
      scheduled,
      pending: pendingQueue.length,
      maxPending: counters.maxPending,
      admitted: counters.admitted,
      dequeued: counters.dequeued,
      overflow: counters.overflowRejected,
      routeSearches: counters.routeSearches,
      invalidRejected: counters.invalidRejected,
      overflowRejected: counters.overflowRejected,
      rejected: counters.invalidRejected + counters.overflowRejected,
      consumed: 0,
      plannerOwned: ownsPlanner,
      plannerDisposed,
      disposed: false,
    });
  }

  function snapshot() {
    if (disposed) {
      return Object.freeze({
        version: RIDE_DEMAND_VERSION,
        schemaVersion: RIDE_DEMAND_SCHEMA_VERSION,
        units: RIDE_DEMAND_UNITS,
        scenarioId: plan.scenarioId,
        domainId: plan.domainId,
        seed: plan.seed,
        namespace: plan.namespace,
        tick: 0,
        queueLimit,
        overflowPolicy: RIDE_DEMAND_OVERFLOW_POLICY,
        windows: EMPTY,
        requests: EMPTY,
        validations: EMPTY,
        pending: EMPTY,
        rejections: EMPTY,
        stats: stats(),
        consumed: 0,
        disposed: true,
      });
    }
    return Object.freeze({
      version: RIDE_DEMAND_VERSION,
      schemaVersion: RIDE_DEMAND_SCHEMA_VERSION,
      units: RIDE_DEMAND_UNITS,
      scenarioId: plan.scenarioId,
      domainId: plan.domainId,
      seed: plan.seed,
      namespace: plan.namespace,
      tick: lastTick,
      queueLimit,
      overflowPolicy: RIDE_DEMAND_OVERFLOW_POLICY,
      windows: plan.windows,
      requests: requests(),
      validations: validations(),
      pending: pending(),
      rejections: rejections(),
      stats: stats(),
      consumed: 0,
      disposed: false,
    });
  }

  function reset(resetOptions = {}) {
    assertLive();
    if (resetOptions === undefined) resetOptions = {};
    checkKeys(resetOptions, ['preserveStats'], 'reset options');
    let preserveStats = false;
    if (hasOwn(resetOptions, 'preserveStats')) {
      if (typeof resetOptions.preserveStats !== 'boolean') {
        throw new TypeError('reset options.preserveStats: expected a boolean');
      }
      preserveStats = resetOptions.preserveStats;
    }
    if (!preserveStats) zeroCounters();
    if (ownsPlanner && plannerFactory !== null) {
      const nextPlanner = plannerFactory();
      if (!nextPlanner || typeof nextPlanner.findRoute !== 'function') {
        throw new TypeError('Ride demand planner must expose findRoute()');
      }
      releaseOwnedPlanner(planner);
      planner = nextPlanner;
      plannerDisposed = false;
    }
    rebuildScenario();
    return stats();
  }

  function dispose() {
    if (disposed) return;
    if (ownsPlanner) {
      releaseOwnedPlanner(planner);
      plannerDisposed = true;
    }
    disposed = true;
    planner = null;
    plannerFactory = null;
    pendingQueue.length = 0;
    entries.clear();
    rejectionByRequestId.clear();
    zeroCounters();
    cursor = 0;
    lastTick = 0;
    validCount = 0;
    invalidCount = 0;
    serviceZones = null;
    zoneDomain = null;
  }

  function tick() {
    return disposed ? 0 : lastTick;
  }

  rebuildScenario();

  const api = {
    version: RIDE_DEMAND_VERSION,
    schemaVersion: RIDE_DEMAND_SCHEMA_VERSION,
    units: RIDE_DEMAND_UNITS,
    scenarioId: plan.scenarioId,
    domainId: plan.domainId,
    seed: plan.seed,
    namespace: plan.namespace,
    queueLimit,
    overflowPolicy: RIDE_DEMAND_OVERFLOW_POLICY,
    plan,
    tick,
    requests,
    validations,
    validation,
    rejections,
    pending,
    peek,
    advance,
    dequeue,
    stats,
    snapshot,
    reset,
    dispose,
  };
  return Object.freeze(api);
}
