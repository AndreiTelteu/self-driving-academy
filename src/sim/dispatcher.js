/**
 * Deterministic taxi dispatcher: real planner cost to pickup, availability
 * filtering, idempotent claims and releases over the demand queue and fleet
 * registry.
 *
 * Contract: `createDispatcher(options)` links the bounded ride-demand queue
 * (`demand` port: `peek()`, `dequeue()`), the fleet registry (`registry`:
 * `list()`, `get()`, `state()`), real service zones/anchors (`serviceZones`
 * from PBI 313) and the route planner (`planner` or an internally owned
 * planner created through `serviceZones.createPlanner()`). Candidates are only
 * registry vehicles with `driverKind: 'TAXI'`, scanned in stable
 * `vehicleId` order and capped at 30 per request. Civilians are never
 * candidates and civilian IDs passed to status/normal release APIs are refused.
 * Statuses are closed: `AVAILABLE` (caller), `ASSIGNED` (dispatcher-only claim
 * overlay), `BLOCKED`, `DAMAGED`, `OFFLINE` (caller / fleet health).
 * `setTaxiStatus` refuses status changes while a taxi is claimed.
 *
 * Availability: `BLOCKED`, `DAMAGED`, `OFFLINE`, claimed or player-driven
 * taxis (`playerVehicleId`, or registry `controlMode !== 'AUTO'`) are never in
 * `availableTaxis()` and never assigned. With `keepPlayerClaims: true`
 * (default) existing player claims are kept; with `keepPlayerClaims: false`
 * player-driven claims are released at the next `step(tick)` with reason
 * `CANCELLED` and live cause `PLAYER_TAKEOVER`. `positions` is a required port
 * (function or object exposing `positionOf`/`position`/`get`) returning a real
 * lane/anchor reference for a taxi (`{ laneId }`, `{ anchorId }`, `{ zoneId }`
 * or a lane ID string); a taxi without a real `TAXI` lane position is not
 * assigned (`NO_POSITION` when no available taxi has one).
 *
 * Assignment (`step(tick)`) is strictly FIFO on the queue head: the head
 * blocks later requests until it is assigned or permanently rejected. Both
 * legs are replanned at assignment with the real planner: taxi lane -> pickup
 * zone (`pickupRoute`/`pickupCostSeconds`) and pickup anchor lane -> dropoff
 * zone (`tripRoute`/`tripCostSeconds`); a stale demand validation cost is
 * never read. A non-READY trip leg permanently rejects the request with
 * `TRIP_UNREACHABLE` and records the raw route status. Candidates are scanned
 * in stable `vehicleId` order; strictly lower pickup cost wins and equal cost
 * goes to the lexicographically smaller `vehicleId`. Candidate choice uses
 * only `pickupCostSeconds`; assignments keep both routes, `graphVersion`,
 * `costVersion`, `totalCostSeconds = pickupCostSeconds + tripCostSeconds`,
 * request identity and pickup/dropoff zones, with stable
 * `dispatchAssignmentId(namespace, requestId, taxiId)`.
 *
 * Budgets (120 Hz base): `assignmentsPerStep` default 4 (live composition 2,
 * max 16), `routeSearchesPerStep` default 128 (max 256), 30 candidates per
 * request, 128 release journal entries, 128 rejection journal entries. A
 * candidate scan is all-or-nothing against the per-step search budget
 * (candidates + 1 trip search): insufficient budget assigns nothing, spends
 * zero searches for that attempt, keeps the head queued and reports
 * `ROUTE_BUDGET_EXHAUSTED`. Closed refusal outcomes: `NO_TAXI`,
 * `NO_POSITION`, `PICKUP_UNREACHABLE`, `TRIP_UNREACHABLE`,
 * `ROUTE_BUDGET_EXHAUSTED`. Closed release reasons and next status:
 * `COMPLETED`/`CANCELLED`/`FAILED` -> `AVAILABLE`, `TAXI_BLOCKED` ->
 * `BLOCKED`, `TAXI_DAMAGED` -> `DAMAGED`, `TAXI_REMOVED` -> `OFFLINE`.
 * `release(taxiId, reason, tick)` returns the released assignment or `null`
 * when unassigned, requires `tick >= assignedTick` and monotonic dispatcher
 * tick, records a bounded journal entry, and allows releasing an active claim
 * whose taxi was removed from the registry. `reset({ tick, preserveStats })`
 * requires zero active claims, clears caller statuses, the already-dispatched
 * request set and journals, keeps the tick monotonic and zeroes cumulative
 * counters unless `preserveStats: true`.
 *
 * Integration ports for fleet-health (PBI 309): `claim(taxiId)`, `claims()`,
 * `status(taxiId)`, `setTaxiStatus(taxiId, status)`,
 * `release(taxiId, reason, tick)`, `reset({ tick, preserveStats })` and
 * `tick()`.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers or unseeded randomness; one active claim per taxi and per request;
 * repeated state and request produce identical allocations; all returned data
 * is deeply frozen; releasing an unassigned taxi is idempotent (`null`, no
 * journal entry).
 *
 * Exports: `createDispatcher()`, `dispatchAssignmentId()`,
 * `DISPATCHER_VERSION`, `DISPATCHER_SCHEMA_VERSION`, `DISPATCHER_UNITS`,
 * `DISPATCHER_TICK_HZ`, `DISPATCHER_CADENCE_TICKS`,
 * `DISPATCH_TAXI_STATUSES`, `DISPATCH_STATUS_LIST`,
 * `DISPATCH_SETTABLE_STATUSES`, `DISPATCH_REASONS`,
 * `DISPATCH_RELEASE_REASONS`, `DISPATCH_RELEASE_NEXT_STATUS`,
 * `DISPATCH_LIVE_CAUSES`, `DISPATCHER_LIMITS`, `DISPATCHER_DEFAULTS`,
 * `DISPATCHER_LIVE_DEFAULTS`, `DISPATCHER_ERROR_REASONS`, `DispatcherError`.
 */
import { deterministicHash } from './autonomy/semantic-map.js';
import { ROUTE_STATUS, createRoutePlanner } from './autonomy/route-planner.js';

export const DISPATCHER_VERSION = '315-dispatcher-v1';
export const DISPATCHER_SCHEMA_VERSION = 1;
export const DISPATCHER_UNITS = 'SI';
export const DISPATCHER_TICK_HZ = 120;
export const DISPATCHER_CADENCE_TICKS = 12;

/** Closed taxi status vocabulary; `ASSIGNED` is dispatcher-only. */
export const DISPATCH_TAXI_STATUSES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  ASSIGNED: 'ASSIGNED',
  BLOCKED: 'BLOCKED',
  DAMAGED: 'DAMAGED',
  OFFLINE: 'OFFLINE',
});
export const DISPATCH_STATUS_LIST = Object.freeze([
  'AVAILABLE',
  'ASSIGNED',
  'BLOCKED',
  'DAMAGED',
  'OFFLINE',
]);
export const DISPATCH_SETTABLE_STATUSES = Object.freeze([
  'AVAILABLE',
  'BLOCKED',
  'DAMAGED',
  'OFFLINE',
]);

/** Closed dispatcher outcome/refusal reasons. */
export const DISPATCH_REASONS = Object.freeze({
  NO_TAXI: 'NO_TAXI',
  NO_POSITION: 'NO_POSITION',
  PICKUP_UNREACHABLE: 'PICKUP_UNREACHABLE',
  TRIP_UNREACHABLE: 'TRIP_UNREACHABLE',
  ROUTE_BUDGET_EXHAUSTED: 'ROUTE_BUDGET_EXHAUSTED',
});

/** Closed release reason vocabulary. */
export const DISPATCH_RELEASE_REASONS = Object.freeze({
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
  TAXI_BLOCKED: 'TAXI_BLOCKED',
  TAXI_DAMAGED: 'TAXI_DAMAGED',
  TAXI_REMOVED: 'TAXI_REMOVED',
});

/** Documented release reason -> next taxi status table. */
export const DISPATCH_RELEASE_NEXT_STATUS = Object.freeze({
  COMPLETED: 'AVAILABLE',
  CANCELLED: 'AVAILABLE',
  FAILED: 'AVAILABLE',
  TAXI_BLOCKED: 'BLOCKED',
  TAXI_DAMAGED: 'DAMAGED',
  TAXI_REMOVED: 'OFFLINE',
});

/** Closed live causes attached to dispatcher release journal entries. */
export const DISPATCH_LIVE_CAUSES = Object.freeze({
  PLAYER_TAKEOVER: 'PLAYER_TAKEOVER',
});

/** Documented limits (TAXI.md §5.4, 120 Hz base). */
export const DISPATCHER_LIMITS = Object.freeze({
  tickRateHz: DISPATCHER_TICK_HZ,
  dispatchCadenceTicks: DISPATCHER_CADENCE_TICKS,
  assignmentsPerStepDefault: 4,
  assignmentsPerStepLive: 2,
  assignmentsPerStepMax: 16,
  taxiCandidatesPerRequest: 30,
  routeSearchesPerStepDefault: 128,
  routeSearchesPerStepMax: 256,
  releaseJournalEntries: 128,
  rejectionJournalEntries: 128,
  planCapacity: 1024,
  idCodeUnits: 256,
  namespaceCodeUnits: 256,
});

export const DISPATCHER_DEFAULTS = Object.freeze({
  assignmentsPerStep: DISPATCHER_LIMITS.assignmentsPerStepDefault,
  routeSearchesPerStep: DISPATCHER_LIMITS.routeSearchesPerStepDefault,
  keepPlayerClaims: true,
  playerVehicleId: null,
  namespace: 'dispatcher',
  tick: 0,
});

/** Live-composition defaults (10 Hz dispatch cadence, 2 assignments/step). */
export const DISPATCHER_LIVE_DEFAULTS = Object.freeze({
  dispatchCadenceTicks: DISPATCHER_CADENCE_TICKS,
  assignmentsPerStep: DISPATCHER_LIMITS.assignmentsPerStepLive,
  routeSearchesPerStep: DISPATCHER_LIMITS.routeSearchesPerStepDefault,
});

/** Closed domain error reasons carried by `DispatcherError`. */
export const DISPATCHER_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  PORT_INVALID: 'PORT_INVALID',
  TAXI_ID_INVALID: 'TAXI_ID_INVALID',
  TAXI_ID_TOO_LONG: 'TAXI_ID_TOO_LONG',
  UNKNOWN_TAXI: 'UNKNOWN_TAXI',
  NOT_TAXI: 'NOT_TAXI',
  INVALID_STATUS: 'INVALID_STATUS',
  STATUS_LOCKED_CLAIMED: 'STATUS_LOCKED_CLAIMED',
  INVALID_RELEASE_REASON: 'INVALID_RELEASE_REASON',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  RESET_ACTIVE_CLAIMS: 'RESET_ACTIVE_CLAIMS',
  REQUEST_DUPLICATE: 'REQUEST_DUPLICATE',
  QUEUE_INVALID: 'QUEUE_INVALID',
  PLANNER_INVALID: 'PLANNER_INVALID',
  PLAYER_VEHICLE_INVALID: 'PLAYER_VEHICLE_INVALID',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class DispatcherError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'DispatcherError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const EMPTY = Object.freeze([]);
const MAX_ID = DISPATCHER_LIMITS.idCodeUnits;
const STATUS_SET = new Set(DISPATCH_STATUS_LIST);
const SETTABLE_STATUS_SET = new Set(DISPATCH_SETTABLE_STATUSES);
const RELEASE_REASON_SET = new Set(Object.values(DISPATCH_RELEASE_REASONS));
const REASON_LIST = Object.freeze(Object.values(DISPATCH_REASONS));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ASSIGNMENT_PREFIX = 'dispatch-assignment:';
const OPTION_KEYS = Object.freeze([
  'registry',
  'serviceZones',
  'planner',
  'demand',
  'positions',
  'playerVehicleId',
  'keepPlayerClaims',
  'assignmentsPerStep',
  'routeSearchesPerStep',
  'namespace',
  'tick',
]);

function fail(reason, message, details) {
  throw new DispatcherError(message, reason, details);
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

function checkKeys(object, allowed, path) {
  if (!isPlainObject(object)) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, `${path}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(object).length) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, `${path}: symbol keys are not allowed`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail(DISPATCHER_ERROR_REASONS.UNKNOWN_OPTION, `${path}: unknown field "${key}"`);
    }
  }
}

function cloneFreeze(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneFreeze));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneFreeze(value[key]);
    return Object.freeze(out);
  }
  return value;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function requireIdPart(value, path) {
  if (typeof value !== 'string') {
    throw new TypeError(`${path}: expected a string`);
  }
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > MAX_ID) {
    throw new RangeError(`${path}: exceeds ${MAX_ID} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new RangeError(`${path}: control characters are not allowed`);
  }
  return value;
}

/** Stable semantic assignment identity independent of ordering and clocks. */
export function dispatchAssignmentId(namespace, requestId, taxiId) {
  const ns = requireIdPart(namespace, 'namespace');
  const request = requireIdPart(requestId, 'requestId');
  const taxi = requireIdPart(taxiId, 'taxiId');
  const readable = `${ASSIGNMENT_PREFIX}${ns}:${request}:${taxi}`;
  if (readable.length <= MAX_ID) return readable;
  const digest = deterministicHash(
    `${ASSIGNMENT_PREFIX}${ns.length}:${ns}|${request.length}:${request}|${taxi.length}:${taxi}`,
  );
  return `${ASSIGNMENT_PREFIX}${digest}`;
}

function readTaxiId(value, path = 'taxiId') {
  if (typeof value !== 'string') {
    fail(DISPATCHER_ERROR_REASONS.TAXI_ID_INVALID, `${path}: expected a non-empty string`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    fail(DISPATCHER_ERROR_REASONS.TAXI_ID_INVALID, `${path}: expected a non-empty string`);
  }
  if (value.length > MAX_ID) {
    fail(DISPATCHER_ERROR_REASONS.TAXI_ID_TOO_LONG, `${path}: exceeds length limit`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(DISPATCHER_ERROR_REASONS.TAXI_ID_INVALID, `${path}: control characters are not allowed`);
  }
  return value;
}

function readPlayerVehicleId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(
      DISPATCHER_ERROR_REASONS.PLAYER_VEHICLE_INVALID,
      'Dispatcher playerVehicleId must be null or a non-empty string',
    );
  }
  if (value.length > MAX_ID) {
    fail(DISPATCHER_ERROR_REASONS.PLAYER_VEHICLE_INVALID, 'Dispatcher playerVehicleId exceeds length limit');
  }
  if (CONTROL_CHARS.test(value)) {
    fail(
      DISPATCHER_ERROR_REASONS.PLAYER_VEHICLE_INVALID,
      'Dispatcher playerVehicleId contains control characters',
    );
  }
  return value;
}

function readTick(value, label = 'tick') {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_TICK, `${label}: expected an integer`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_TICK, `${label}: out of range, expected a non-negative safe integer`);
  }
  return value;
}

function readIntegerOption(value, path, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, `${path}: expected an integer`);
  }
  if (value < min || value > max) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, `${path}: must be within ${min}..${max}`);
  }
  return value;
}

function readRouteSnapshot(result, originLaneId, fallbackGraphVersion, fallbackCostVersion) {
  const path = Array.isArray(result.path)
    ? result.path.filter((laneId) => typeof laneId === 'string')
    : [];
  const laneCount = Number.isInteger(result.laneCount) && result.laneCount >= 0
    ? result.laneCount
    : path.length;
  const costSeconds = result.costSeconds;
  return deepFreeze({
    status: result.status,
    originLaneId: typeof result.originLaneId === 'string' ? result.originLaneId : originLaneId,
    destinationKind: typeof result.destinationKind === 'string' ? result.destinationKind : null,
    destinationId: typeof result.destinationId === 'string' ? result.destinationId : null,
    destinationLaneId: typeof result.destinationLaneId === 'string' ? result.destinationLaneId : null,
    path: [...path],
    laneCount,
    costSeconds,
    distanceM: typeof result.distanceM === 'number' && Number.isFinite(result.distanceM)
      ? result.distanceM
      : null,
    expansions: Number.isInteger(result.expansions) && result.expansions >= 0 ? result.expansions : null,
    detail: typeof result.detail === 'string' ? result.detail : null,
    graphVersion: typeof result.graphVersion === 'string'
      ? result.graphVersion
      : (typeof fallbackGraphVersion === 'string' ? fallbackGraphVersion : null),
    costVersion: typeof result.costVersion === 'string'
      ? result.costVersion
      : (typeof fallbackCostVersion === 'string' ? fallbackCostVersion : null),
    blockedSignature: typeof result.blockedSignature === 'string' ? result.blockedSignature : null,
    trafficSignature: typeof result.trafficSignature === 'string' ? result.trafficSignature : null,
  });
}

function readReadyCost(result, label) {
  if (!result || typeof result !== 'object') {
    fail(DISPATCHER_ERROR_REASONS.PLANNER_INVALID, `${label}: planner returned no route result`);
  }
  if (result.status !== ROUTE_STATUS.READY) return null;
  const cost = result.costSeconds;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    fail(
      DISPATCHER_ERROR_REASONS.PLANNER_INVALID,
      `${label}: planner returned an invalid READY costSeconds`,
    );
  }
  return cost;
}

function readPlannerCandidate(head, label) {
  if (!isPlainObject(head)) {
    fail(DISPATCHER_ERROR_REASONS.QUEUE_INVALID, `Dispatcher ${label}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(head).length) {
    fail(DISPATCHER_ERROR_REASONS.QUEUE_INVALID, `Dispatcher ${label}: symbol keys are not allowed`);
  }
  let requestId;
  let originZoneId;
  let destinationZoneId;
  try {
    requestId = requireIdPart(head.requestId, 'request.requestId');
    originZoneId = requireIdPart(head.originZoneId, 'request.originZoneId');
    destinationZoneId = requireIdPart(head.destinationZoneId, 'request.destinationZoneId');
  } catch (error) {
    fail(
      DISPATCHER_ERROR_REASONS.QUEUE_INVALID,
      `Dispatcher ${label}: ${error instanceof Error ? error.message : 'invalid request'}`,
    );
  }
  const snapshot = cloneFreeze({ ...head, requestId, originZoneId, destinationZoneId });
  const namespace = typeof head.namespace === 'string'
    && head.namespace.length > 0
    && head.namespace.length <= MAX_ID
    && !CONTROL_CHARS.test(head.namespace)
    ? head.namespace
    : null;
  return { requestId, originZoneId, destinationZoneId, namespace, snapshot };
}

function readPortMethod(port, methods, label) {
  if (port === null || typeof port !== 'object' || Array.isArray(port)) {
    fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, `Dispatcher ${label} port is invalid`);
  }
  for (const method of methods) {
    if (typeof port[method] === 'function') {
      return (id) => port[method](id);
    }
  }
  fail(
    DISPATCHER_ERROR_REASONS.PORT_INVALID,
    `Dispatcher ${label} port must expose ${methods.join('/')}()`,
  );
}

function zeroOutcomes() {
  const outcomes = {};
  for (const reason of REASON_LIST) outcomes[reason] = 0;
  return outcomes;
}

/**
 * Create the pure taxi dispatcher over explicit registry, service-zone,
 * route-planner, demand-queue and position ports.
 */
export function createDispatcher(input) {
  if (!isPlainObject(input)) {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, 'Dispatcher options must be a plain object');
  }
  checkKeys(input, OPTION_KEYS, 'options');

  const registry = input.registry;
  if (!isPlainObject(registry)
    || typeof registry.list !== 'function'
    || typeof registry.get !== 'function'
    || typeof registry.state !== 'function') {
    fail(
      DISPATCHER_ERROR_REASONS.PORT_INVALID,
      'Dispatcher registry port must expose list(), get() and state()',
    );
  }
  const serviceZones = input.serviceZones;
  if (!isPlainObject(serviceZones)
    || !serviceZones.graph
    || typeof serviceZones.graph.lane !== 'function'
    || typeof serviceZones.anchors !== 'function') {
    fail(
      DISPATCHER_ERROR_REASONS.PORT_INVALID,
      'Dispatcher serviceZones port must expose graph.lane() and anchors()',
    );
  }
  const graph = serviceZones.graph;
  const demand = input.demand;
  if (!isPlainObject(demand)
    || typeof demand.peek !== 'function'
    || typeof demand.dequeue !== 'function') {
    fail(
      DISPATCHER_ERROR_REASONS.PORT_INVALID,
      'Dispatcher demand port must expose peek() and dequeue()',
    );
  }
  let readPosition;
  if (typeof input.positions === 'function') {
    readPosition = (taxiId) => input.positions(taxiId);
  } else {
    readPosition = readPortMethod(input.positions, ['positionOf', 'position', 'get'], 'positions');
  }

  const keepPlayerClaims = input.keepPlayerClaims === undefined
    ? DISPATCHER_DEFAULTS.keepPlayerClaims
    : input.keepPlayerClaims;
  if (typeof keepPlayerClaims !== 'boolean') {
    fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, 'options.keepPlayerClaims: expected a boolean');
  }
  let playerVehicleId = readPlayerVehicleId(input.playerVehicleId);
  const assignmentsPerStep = input.assignmentsPerStep === undefined
    ? DISPATCHER_DEFAULTS.assignmentsPerStep
    : readIntegerOption(
      input.assignmentsPerStep,
      'options.assignmentsPerStep',
      1,
      DISPATCHER_LIMITS.assignmentsPerStepMax,
    );
  const routeSearchesPerStep = input.routeSearchesPerStep === undefined
    ? DISPATCHER_DEFAULTS.routeSearchesPerStep
    : readIntegerOption(
      input.routeSearchesPerStep,
      'options.routeSearchesPerStep',
      1,
      DISPATCHER_LIMITS.routeSearchesPerStepMax,
    );
  let namespace = DISPATCHER_DEFAULTS.namespace;
  if (input.namespace !== undefined) {
    if (typeof input.namespace !== 'string' || input.namespace.length === 0
      || input.namespace.length > DISPATCHER_LIMITS.namespaceCodeUnits
      || CONTROL_CHARS.test(input.namespace)) {
      fail(
        DISPATCHER_ERROR_REASONS.INVALID_INPUT,
        'options.namespace: expected a bounded non-empty string',
      );
    }
    namespace = input.namespace;
  }
  let lastTick = input.tick === undefined
    ? DISPATCHER_DEFAULTS.tick
    : readTick(input.tick, 'options.tick');

  const rawAnchors = serviceZones.anchors();
  if (!Array.isArray(rawAnchors)) {
    fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher serviceZones.anchors() must return an array');
  }
  const anchorById = new Map();
  const zoneAnchorById = new Map();
  for (let index = 0; index < rawAnchors.length; index += 1) {
    const anchor = rawAnchors[index];
    if (!isPlainObject(anchor)
      || typeof anchor.anchorId !== 'string'
      || typeof anchor.zoneId !== 'string'
      || typeof anchor.laneId !== 'string') {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, `serviceZones anchor[${index}] is invalid`);
    }
    anchorById.set(anchor.anchorId, anchor);
    zoneAnchorById.set(anchor.zoneId, anchor);
  }

  let planner = null;
  let plannerFactory = null;
  let ownsPlanner = false;
  if (input.planner !== undefined) {
    planner = input.planner;
    if (!planner || typeof planner.findRoute !== 'function') {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'options.planner: expected an object with findRoute()');
    }
  } else {
    if (typeof serviceZones.createPlanner === 'function') {
      plannerFactory = () => serviceZones.createPlanner();
    } else {
      plannerFactory = () => createRoutePlanner(graph);
    }
    planner = plannerFactory();
    if (!planner || typeof planner.findRoute !== 'function') {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher planner must expose findRoute()');
    }
    ownsPlanner = true;
  }

  let disposed = false;
  let plannerDisposed = false;
  let lastStepSummary = null;
  const taxiClaims = new Map();
  const requestClaims = new Map();
  const handledRequests = new Set();
  const statusOverrides = new Map();
  const releaseJournal = [];
  const rejectionJournal = [];
  const counters = {
    steps: 0,
    assignments: 0,
    releases: 0,
    rejections: 0,
    playerReleases: 0,
    routeSearches: 0,
    droppedReleaseJournalEntries: 0,
    droppedRejectionJournalEntries: 0,
    maxAssignmentsInStep: 0,
    maxRouteSearchesInStep: 0,
    outcomes: zeroOutcomes(),
  };

  function assertLive() {
    if (disposed) fail(DISPATCHER_ERROR_REASONS.DISPOSED, 'Dispatcher disposed');
  }

  function zeroCounters() {
    counters.steps = 0;
    counters.assignments = 0;
    counters.releases = 0;
    counters.rejections = 0;
    counters.playerReleases = 0;
    counters.routeSearches = 0;
    counters.droppedReleaseJournalEntries = 0;
    counters.droppedRejectionJournalEntries = 0;
    counters.maxAssignmentsInStep = 0;
    counters.maxRouteSearchesInStep = 0;
    counters.outcomes = zeroOutcomes();
  }

  function releasePlanner(instance) {
    if (!instance) return;
    if (typeof instance.dispose === 'function') {
      instance.dispose();
    } else if (typeof instance.invalidate === 'function') {
      instance.invalidate();
    }
  }

  function readRegistryVehicle(vehicleId, { allowMissing = false } = {}) {
    const vehicle = registry.get(vehicleId);
    if (vehicle === undefined || vehicle === null) {
      if (allowMissing) return null;
      fail(DISPATCHER_ERROR_REASONS.UNKNOWN_TAXI, 'Unknown fleet taxi');
    }
    if (!isPlainObject(vehicle) || typeof vehicle.driverKind !== 'string') {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry vehicle is invalid');
    }
    return vehicle;
  }

  function requireRegisteredTaxi(taxiId) {
    const vehicle = readRegistryVehicle(taxiId);
    if (vehicle.driverKind !== 'TAXI') {
      fail(DISPATCHER_ERROR_REASONS.NOT_TAXI, 'Dispatcher refuses civilian vehicle');
    }
    return vehicle;
  }

  function readTaxiRegistryState(taxiId) {
    const state = registry.state(taxiId);
    if (state === undefined || state === null) return null;
    if (!isPlainObject(state) || typeof state.controlMode !== 'string') {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry state is invalid');
    }
    return state;
  }

  function readRegistryTaxis() {
    const vehicles = registry.list();
    if (!Array.isArray(vehicles)) {
      fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry list() must return an array');
    }
    const taxis = [];
    const seen = new Set();
    for (let index = 0; index < vehicles.length; index += 1) {
      if (!hasOwn(vehicles, index)) {
        fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry list() must be dense');
      }
      const vehicle = vehicles[index];
      if (!isPlainObject(vehicle) || typeof vehicle.vehicleId !== 'string'
        || typeof vehicle.driverKind !== 'string') {
        fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry vehicle is invalid');
      }
      if (vehicle.driverKind !== 'TAXI') continue;
      const taxiId = readTaxiId(vehicle.vehicleId);
      if (seen.has(taxiId)) {
        fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher registry has duplicate taxi id');
      }
      seen.add(taxiId);
      taxis.push(taxiId);
    }
    taxis.sort(compareIds);
    return taxis;
  }

  function isPlayerDriven(taxiId) {
    if (playerVehicleId !== null && taxiId === playerVehicleId) return true;
    const state = readTaxiRegistryState(taxiId);
    if (state === null) return false;
    return state.controlMode !== 'AUTO';
  }

  function computeAvailableTaxis() {
    if (disposed) return EMPTY;
    const taxis = readRegistryTaxis();
    const available = [];
    for (const taxiId of taxis) {
      if (taxiClaims.has(taxiId)) continue;
      const overridden = statusOverrides.get(taxiId);
      if (overridden !== undefined && overridden !== DISPATCH_TAXI_STATUSES.AVAILABLE) continue;
      if (playerVehicleId !== null && taxiId === playerVehicleId) continue;
      const state = readTaxiRegistryState(taxiId);
      if (state === null || state.controlMode !== 'AUTO') continue;
      available.push(taxiId);
    }
    available.sort(compareIds);
    return Object.freeze(available);
  }

  function isValidTaxiLane(laneId) {
    if (typeof laneId !== 'string' || laneId.length === 0
      || laneId.length > MAX_ID || CONTROL_CHARS.test(laneId)) {
      return false;
    }
    const lane = graph.lane(laneId);
    return lane !== null
      && lane !== undefined
      && Array.isArray(lane.access)
      && lane.access.includes('TAXI');
  }

  function resolvePositionLane(taxiId) {
    const reference = readPosition(taxiId);
    if (reference === null || reference === undefined) return null;
    if (typeof reference === 'string') {
      return isValidTaxiLane(reference) ? reference : null;
    }
    if (!isPlainObject(reference)) return null;
    if (typeof reference.laneId === 'string') {
      return isValidTaxiLane(reference.laneId) ? reference.laneId : null;
    }
    if (typeof reference.anchorId === 'string') {
      const anchor = anchorById.get(reference.anchorId);
      return anchor !== undefined && isValidTaxiLane(anchor.laneId) ? anchor.laneId : null;
    }
    if (typeof reference.zoneId === 'string') {
      const anchor = zoneAnchorById.get(reference.zoneId);
      return anchor !== undefined && isValidTaxiLane(anchor.laneId) ? anchor.laneId : null;
    }
    return null;
  }

  function appendReleaseJournal(entry) {
    if (releaseJournal.length >= DISPATCHER_LIMITS.releaseJournalEntries) {
      releaseJournal.shift();
      counters.droppedReleaseJournalEntries += 1;
    }
    releaseJournal.push(entry);
  }

  function appendRejectionJournal(entry) {
    if (rejectionJournal.length >= DISPATCHER_LIMITS.rejectionJournalEntries) {
      rejectionJournal.shift();
      counters.droppedRejectionJournalEntries += 1;
    }
    rejectionJournal.push(entry);
  }

  function releaseClaimInternal(taxiId, reason, tick, cause) {
    const claim = taxiClaims.get(taxiId);
    if (claim === undefined) return null;
    taxiClaims.delete(taxiId);
    requestClaims.delete(claim.requestId);
    const nextStatus = DISPATCH_RELEASE_NEXT_STATUS[reason];
    if (nextStatus === DISPATCH_TAXI_STATUSES.AVAILABLE) {
      statusOverrides.delete(taxiId);
    } else {
      statusOverrides.set(taxiId, nextStatus);
    }
    lastTick = tick;
    const released = deepFreeze({
      ...claim,
      status: nextStatus,
      released: true,
      reason,
      releasedAtTick: tick,
      nextStatus,
      cause,
    });
    const journalEntry = deepFreeze({
      assignmentId: claim.assignmentId,
      requestId: claim.requestId,
      taxiId,
      reason,
      tick,
      assignedTick: claim.assignedTick,
      nextStatus,
      cause,
      originZoneId: claim.originZoneId,
      destinationZoneId: claim.destinationZoneId,
      pickupZoneId: claim.pickupZoneId,
      dropoffZoneId: claim.dropoffZoneId,
      pickupCostSeconds: claim.pickupCostSeconds,
      tripCostSeconds: claim.tripCostSeconds,
      totalCostSeconds: claim.totalCostSeconds,
    });
    appendReleaseJournal(journalEntry);
    counters.releases += 1;
    if (cause === DISPATCH_LIVE_CAUSES.PLAYER_TAKEOVER) {
      counters.playerReleases += 1;
    }
    return { released, journalEntry };
  }

  function release(taxiId, reason, tick) {
    assertLive();
    const id = readTaxiId(taxiId);
    if (typeof reason !== 'string' || !RELEASE_REASON_SET.has(reason)) {
      fail(
        DISPATCHER_ERROR_REASONS.INVALID_RELEASE_REASON,
        'Invalid dispatcher release reason',
      );
    }
    const t = readTick(tick, 'release tick');
    const vehicle = readRegistryVehicle(id, { allowMissing: true });
    if (vehicle !== null && vehicle.driverKind !== 'TAXI') {
      fail(DISPATCHER_ERROR_REASONS.NOT_TAXI, 'Dispatcher refuses civilian vehicle');
    }
    const claim = taxiClaims.get(id);
    if (claim === undefined) return null;
    if (t < lastTick || t < claim.assignedTick) {
      fail(DISPATCHER_ERROR_REASONS.STALE_TICK, 'Stale dispatcher release tick');
    }
    return releaseClaimInternal(id, reason, t, null).released;
  }

  function claim(taxiId) {
    const id = readTaxiId(taxiId);
    if (disposed) return null;
    return taxiClaims.get(id) ?? null;
  }

  function claims() {
    if (disposed) return EMPTY;
    const list = [...taxiClaims.values()].sort((left, right) => (
      compareIds(left.taxiId, right.taxiId) || compareIds(left.assignmentId, right.assignmentId)
    ));
    return Object.freeze(list);
  }

  function claimForRequest(requestId) {
    if (typeof requestId !== 'string' || requestId.length === 0) {
      fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, 'claimForRequest: requestId must be a non-empty string');
    }
    if (disposed) return null;
    return requestClaims.get(requestId) ?? null;
  }

  function status(taxiId) {
    const id = readTaxiId(taxiId);
    if (disposed) return null;
    requireRegisteredTaxi(id);
    if (taxiClaims.has(id)) return DISPATCH_TAXI_STATUSES.ASSIGNED;
    return statusOverrides.get(id) ?? DISPATCH_TAXI_STATUSES.AVAILABLE;
  }

  function setTaxiStatus(taxiId, nextStatus) {
    assertLive();
    const id = readTaxiId(taxiId);
    if (taxiClaims.has(id)) {
      fail(
        DISPATCHER_ERROR_REASONS.STATUS_LOCKED_CLAIMED,
        'Dispatcher refuses status change for claimed taxi',
      );
    }
    requireRegisteredTaxi(id);
    if (typeof nextStatus !== 'string' || !SETTABLE_STATUS_SET.has(nextStatus)) {
      fail(
        DISPATCHER_ERROR_REASONS.INVALID_STATUS,
        'Invalid dispatcher taxi status; expected AVAILABLE, BLOCKED, DAMAGED or OFFLINE',
      );
    }
    if (nextStatus === DISPATCH_TAXI_STATUSES.AVAILABLE) {
      statusOverrides.delete(id);
    } else {
      statusOverrides.set(id, nextStatus);
    }
    return nextStatus;
  }

  function setPlayerVehicleId(value) {
    assertLive();
    playerVehicleId = readPlayerVehicleId(value);
    return playerVehicleId;
  }

  function buildAssignmentId(request, taxiId) {
    const ns = request.namespace ?? namespace;
    return dispatchAssignmentId(ns, request.requestId, taxiId);
  }

  function rejectRequestPermanently(request, tick, routeStatus, candidateCount, attemptSearches) {
    const removed = demand.dequeue();
    if (!isPlainObject(removed) || removed.requestId !== request.requestId) {
      fail(
        DISPATCHER_ERROR_REASONS.QUEUE_INVALID,
        'Dispatcher demand.dequeue() did not return the queue head request',
      );
    }
    handledRequests.add(request.requestId);
    const entry = deepFreeze({
      requestId: request.requestId,
      request: request.snapshot,
      namespace: request.namespace ?? namespace,
      windowId: typeof request.snapshot.windowId === 'string' ? request.snapshot.windowId : null,
      spawnTick: Number.isInteger(request.snapshot.spawnTick) ? request.snapshot.spawnTick : null,
      demandLevel: typeof request.snapshot.demandLevel === 'string'
        ? request.snapshot.demandLevel
        : (typeof request.snapshot.priority === 'string' ? request.snapshot.priority : null),
      priority: typeof request.snapshot.priority === 'string'
        ? request.snapshot.priority
        : (typeof request.snapshot.demandLevel === 'string' ? request.snapshot.demandLevel : null),
      originZoneId: request.originZoneId,
      destinationZoneId: request.destinationZoneId,
      pickupZoneId: request.originZoneId,
      dropoffZoneId: request.destinationZoneId,
      reason: DISPATCH_REASONS.TRIP_UNREACHABLE,
      routeStatus,
      tick,
      candidateCount,
      routeSearches: attemptSearches,
    });
    appendRejectionJournal(entry);
    counters.rejections += 1;
    return entry;
  }

  function step(tick) {
    assertLive();
    const t = readTick(tick, 'step tick');
    if (t < lastTick) {
      fail(DISPATCHER_ERROR_REASONS.STALE_TICK, 'Stale dispatcher tick');
    }
    lastTick = t;
    counters.steps += 1;
    const stepAssignments = [];
    const stepRejections = [];
    const stepReleases = [];
    const attempts = [];
    let searchesUsed = 0;
    let finalReason = null;

    if (!keepPlayerClaims) {
      const claimedIds = [...taxiClaims.keys()].sort(compareIds);
      for (const taxiId of claimedIds) {
        if (!isPlayerDriven(taxiId)) continue;
        const released = releaseClaimInternal(
          taxiId,
          DISPATCH_RELEASE_REASONS.CANCELLED,
          t,
          DISPATCH_LIVE_CAUSES.PLAYER_TAKEOVER,
        );
        if (released !== null) stepReleases.push(released.journalEntry);
      }
    }

    while (stepAssignments.length < assignmentsPerStep) {
      const head = demand.peek();
      if (head === null || head === undefined) break;
      const request = readPlannerCandidate(head, 'queue head');
      if (handledRequests.has(request.requestId) || requestClaims.has(request.requestId)) {
        fail(
          DISPATCHER_ERROR_REASONS.REQUEST_DUPLICATE,
          `Dispatcher request already dispatched: ${request.requestId}`,
        );
      }

      const availableIds = computeAvailableTaxis();
      if (availableIds.length === 0) {
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'QUEUED',
          reason: DISPATCH_REASONS.NO_TAXI,
          candidateCount: 0,
          requiredSearches: 0,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.NO_TAXI] += 1;
        finalReason = DISPATCH_REASONS.NO_TAXI;
        break;
      }

      const positioned = [];
      for (const taxiId of availableIds) {
        const laneId = resolvePositionLane(taxiId);
        if (laneId !== null) positioned.push({ taxiId, laneId });
      }
      if (positioned.length === 0) {
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'QUEUED',
          reason: DISPATCH_REASONS.NO_POSITION,
          candidateCount: 0,
          requiredSearches: 0,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.NO_POSITION] += 1;
        finalReason = DISPATCH_REASONS.NO_POSITION;
        break;
      }

      const candidates = positioned.slice(0, DISPATCHER_LIMITS.taxiCandidatesPerRequest);
      const pickupAnchor = zoneAnchorById.get(request.originZoneId) ?? null;
      if (pickupAnchor === null) {
        const rejection = rejectRequestPermanently(
          request,
          t,
          ROUTE_STATUS.ORIGIN_UNKNOWN,
          candidates.length,
          0,
        );
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'REJECTED',
          reason: DISPATCH_REASONS.TRIP_UNREACHABLE,
          routeStatus: ROUTE_STATUS.ORIGIN_UNKNOWN,
          candidateCount: candidates.length,
          requiredSearches: 0,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.TRIP_UNREACHABLE] += 1;
        finalReason = attempt.reason;
        stepRejections.push(rejection);
        continue;
      }

      const requiredSearches = candidates.length + 1;
      if (searchesUsed + requiredSearches > routeSearchesPerStep) {
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'QUEUED',
          reason: DISPATCH_REASONS.ROUTE_BUDGET_EXHAUSTED,
          candidateCount: candidates.length,
          requiredSearches,
          remainingSearches: routeSearchesPerStep - searchesUsed,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.ROUTE_BUDGET_EXHAUSTED] += 1;
        finalReason = DISPATCH_REASONS.ROUTE_BUDGET_EXHAUSTED;
        break;
      }

      const fallbackGraphVersion = typeof planner.graphVersion === 'string' ? planner.graphVersion : null;
      const fallbackCostVersion = typeof planner.costVersion === 'string' ? planner.costVersion : null;
      const searchesBeforeAttempt = searchesUsed;

      const tripResult = planner.findRoute({
        origin: pickupAnchor.laneId,
        destination: { zoneId: request.destinationZoneId },
        access: 'TAXI',
      });
      searchesUsed += 1;
      counters.routeSearches += 1;
      const tripCost = readReadyCost(tripResult, 'trip leg');
      if (tripCost === null) {
        const rawStatus = tripResult && typeof tripResult.status === 'string'
          ? tripResult.status
          : null;
        const rejection = rejectRequestPermanently(
          request,
          t,
          rawStatus,
          candidates.length,
          searchesUsed - searchesBeforeAttempt,
        );
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'REJECTED',
          reason: DISPATCH_REASONS.TRIP_UNREACHABLE,
          routeStatus: rawStatus,
          candidateCount: candidates.length,
          requiredSearches,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.TRIP_UNREACHABLE] += 1;
        finalReason = attempt.reason;
        stepRejections.push(rejection);
        continue;
      }

      let best = null;
      for (const candidate of candidates) {
        const pickupResult = planner.findRoute({
          origin: candidate.laneId,
          destination: { zoneId: request.originZoneId },
          access: 'TAXI',
        });
        searchesUsed += 1;
        counters.routeSearches += 1;
        const pickupCost = readReadyCost(pickupResult, 'pickup leg');
        if (pickupCost === null) continue;
        if (best === null || pickupCost < best.pickupCostSeconds) {
          best = {
            taxiId: candidate.taxiId,
            laneId: candidate.laneId,
            pickupCostSeconds: pickupCost,
            pickupResult,
          };
        }
      }

      if (best === null) {
        const attempt = deepFreeze({
          requestId: request.requestId,
          outcome: 'QUEUED',
          reason: DISPATCH_REASONS.PICKUP_UNREACHABLE,
          candidateCount: candidates.length,
          requiredSearches,
        });
        attempts.push(attempt);
        counters.outcomes[DISPATCH_REASONS.PICKUP_UNREACHABLE] += 1;
        finalReason = DISPATCH_REASONS.PICKUP_UNREACHABLE;
        break;
      }

      const removed = demand.dequeue();
      if (!isPlainObject(removed) || removed.requestId !== request.requestId) {
        fail(
          DISPATCHER_ERROR_REASONS.QUEUE_INVALID,
          'Dispatcher demand.dequeue() did not return the queue head request',
        );
      }
      const assignmentId = buildAssignmentId(request, best.taxiId);
      const pickupRoute = readRouteSnapshot(
        best.pickupResult,
        best.laneId,
        fallbackGraphVersion,
        fallbackCostVersion,
      );
      const tripRoute = readRouteSnapshot(
        tripResult,
        pickupAnchor.laneId,
        fallbackGraphVersion,
        fallbackCostVersion,
      );
      const totalCostSeconds = best.pickupCostSeconds + tripCost;
      const assignment = deepFreeze({
        assignmentId,
        requestId: request.requestId,
        taxiId: best.taxiId,
        namespace: request.namespace ?? namespace,
        status: DISPATCH_TAXI_STATUSES.ASSIGNED,
        assignedTick: t,
        request: request.snapshot,
        windowId: typeof request.snapshot.windowId === 'string' ? request.snapshot.windowId : null,
        spawnTick: Number.isInteger(request.snapshot.spawnTick) ? request.snapshot.spawnTick : null,
        demandLevel: typeof request.snapshot.demandLevel === 'string'
          ? request.snapshot.demandLevel
          : (typeof request.snapshot.priority === 'string' ? request.snapshot.priority : null),
        priority: typeof request.snapshot.priority === 'string'
          ? request.snapshot.priority
          : (typeof request.snapshot.demandLevel === 'string' ? request.snapshot.demandLevel : null),
        originZoneId: request.originZoneId,
        destinationZoneId: request.destinationZoneId,
        pickupZoneId: request.originZoneId,
        dropoffZoneId: request.destinationZoneId,
        taxiLaneId: best.laneId,
        pickupAnchorId: typeof pickupAnchor.anchorId === 'string' ? pickupAnchor.anchorId : null,
        pickupAnchorLaneId: pickupAnchor.laneId,
        pickupRoute,
        tripRoute,
        pickupCostSeconds: best.pickupCostSeconds,
        tripCostSeconds: tripCost,
        totalCostSeconds,
        graphVersion: pickupRoute.graphVersion ?? tripRoute.graphVersion ?? null,
        costVersion: pickupRoute.costVersion ?? tripRoute.costVersion ?? null,
        candidateCount: candidates.length,
      });
      handledRequests.add(request.requestId);
      taxiClaims.set(best.taxiId, assignment);
      requestClaims.set(request.requestId, assignment);
      statusOverrides.delete(best.taxiId);
      stepAssignments.push(assignment);
      counters.assignments += 1;
      const attempt = deepFreeze({
        requestId: request.requestId,
        outcome: 'ASSIGNED',
        reason: null,
        assignmentId,
        taxiId: best.taxiId,
        pickupCostSeconds: best.pickupCostSeconds,
        tripCostSeconds: tripCost,
        totalCostSeconds,
        candidateCount: candidates.length,
        requiredSearches,
      });
      attempts.push(attempt);
      finalReason = null;
    }

    if (stepAssignments.length > counters.maxAssignmentsInStep) {
      counters.maxAssignmentsInStep = stepAssignments.length;
    }
    if (searchesUsed > counters.maxRouteSearchesInStep) {
      counters.maxRouteSearchesInStep = searchesUsed;
    }
    lastStepSummary = deepFreeze({
      tick: t,
      reason: finalReason,
      assignments: stepAssignments.length,
      rejections: stepRejections.length,
      releases: stepReleases.length,
      routeSearches: searchesUsed,
    });
    return deepFreeze({
      tick: t,
      reason: finalReason,
      assignments: stepAssignments,
      rejections: stepRejections,
      releases: stepReleases,
      attempts,
      routeSearches: searchesUsed,
      assignmentsCount: stepAssignments.length,
      budgets: {
        assignmentsPerStep,
        routeSearchesPerStep,
      },
    });
  }

  function stats() {
    if (disposed) {
      return Object.freeze({
        version: DISPATCHER_VERSION,
        tick: 0,
        disposed: true,
        steps: 0,
        assignments: 0,
        releases: 0,
        rejections: 0,
        playerReleases: 0,
        routeSearches: 0,
        activeClaims: 0,
        statusOverrides: 0,
        dispatchedRequests: 0,
        releaseJournalEntries: 0,
        rejectionJournalEntries: 0,
        droppedReleaseJournalEntries: 0,
        droppedRejectionJournalEntries: 0,
        maxAssignmentsInStep: 0,
        maxRouteSearchesInStep: 0,
        outcomes: Object.freeze(zeroOutcomes()),
        assignmentsPerStep,
        routeSearchesPerStep,
        keepPlayerClaims,
        plannerOwned: ownsPlanner,
        plannerDisposed: ownsPlanner ? true : plannerDisposed,
        lastStep: null,
      });
    }
    return Object.freeze({
      version: DISPATCHER_VERSION,
      tick: lastTick,
      disposed: false,
      steps: counters.steps,
      assignments: counters.assignments,
      releases: counters.releases,
      rejections: counters.rejections,
      playerReleases: counters.playerReleases,
      routeSearches: counters.routeSearches,
      activeClaims: taxiClaims.size,
      statusOverrides: statusOverrides.size,
      dispatchedRequests: handledRequests.size,
      releaseJournalEntries: releaseJournal.length,
      rejectionJournalEntries: rejectionJournal.length,
      droppedReleaseJournalEntries: counters.droppedReleaseJournalEntries,
      droppedRejectionJournalEntries: counters.droppedRejectionJournalEntries,
      maxAssignmentsInStep: counters.maxAssignmentsInStep,
      maxRouteSearchesInStep: counters.maxRouteSearchesInStep,
      outcomes: Object.freeze({ ...counters.outcomes }),
      assignmentsPerStep,
      routeSearchesPerStep,
      keepPlayerClaims,
      plannerOwned: ownsPlanner,
      plannerDisposed,
      lastStep: lastStepSummary,
    });
  }

  function releases() {
    if (disposed) return EMPTY;
    return Object.freeze(releaseJournal.slice());
  }

  function rejections() {
    if (disposed) return EMPTY;
    return Object.freeze(rejectionJournal.slice());
  }

  function snapshot() {
    if (disposed) {
      return Object.freeze({
        version: DISPATCHER_VERSION,
        schemaVersion: DISPATCHER_SCHEMA_VERSION,
        units: DISPATCHER_UNITS,
        tick: 0,
        playerVehicleId: null,
        keepPlayerClaims,
        assignmentsPerStep,
        routeSearchesPerStep,
        claims: EMPTY,
        availableTaxis: EMPTY,
        releases: EMPTY,
        rejections: EMPTY,
        stats: stats(),
        disposed: true,
      });
    }
    return Object.freeze({
      version: DISPATCHER_VERSION,
      schemaVersion: DISPATCHER_SCHEMA_VERSION,
      units: DISPATCHER_UNITS,
      tick: lastTick,
      playerVehicleId,
      keepPlayerClaims,
      assignmentsPerStep,
      routeSearchesPerStep,
      claims: claims(),
      availableTaxis: computeAvailableTaxis(),
      releases: releases(),
      rejections: rejections(),
      stats: stats(),
      disposed: false,
    });
  }

  function reset(resetOptions = {}) {
    assertLive();
    if (resetOptions === undefined) resetOptions = {};
    checkKeys(resetOptions, ['tick', 'preserveStats'], 'reset options');
    if (!hasOwn(resetOptions, 'tick')) {
      fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, 'Dispatcher reset tick is required');
    }
    const t = readTick(resetOptions.tick, 'reset tick');
    let preserveStats = false;
    if (hasOwn(resetOptions, 'preserveStats')) {
      if (typeof resetOptions.preserveStats !== 'boolean') {
        fail(DISPATCHER_ERROR_REASONS.INVALID_INPUT, 'reset options.preserveStats: expected a boolean');
      }
      preserveStats = resetOptions.preserveStats;
    }
    if (t < lastTick) {
      fail(DISPATCHER_ERROR_REASONS.STALE_TICK, 'Stale dispatcher reset tick');
    }
    if (taxiClaims.size > 0 || requestClaims.size > 0) {
      fail(
        DISPATCHER_ERROR_REASONS.RESET_ACTIVE_CLAIMS,
        'Dispatcher reset requires zero active claims',
      );
    }
    if (ownsPlanner && plannerFactory !== null) {
      const nextPlanner = plannerFactory();
      if (!nextPlanner || typeof nextPlanner.findRoute !== 'function') {
        fail(DISPATCHER_ERROR_REASONS.PORT_INVALID, 'Dispatcher planner must expose findRoute()');
      }
      releasePlanner(planner);
      planner = nextPlanner;
      plannerDisposed = false;
    }
    statusOverrides.clear();
    handledRequests.clear();
    releaseJournal.length = 0;
    rejectionJournal.length = 0;
    lastStepSummary = null;
    lastTick = t;
    if (!preserveStats) zeroCounters();
    return stats();
  }

  function dispose() {
    if (disposed) return;
    if (ownsPlanner) {
      releasePlanner(planner);
      plannerDisposed = true;
    }
    disposed = true;
    planner = null;
    plannerFactory = null;
    taxiClaims.clear();
    requestClaims.clear();
    handledRequests.clear();
    statusOverrides.clear();
    releaseJournal.length = 0;
    rejectionJournal.length = 0;
    lastStepSummary = null;
    lastTick = 0;
    playerVehicleId = null;
    zeroCounters();
  }

  function tick() {
    return disposed ? 0 : lastTick;
  }

  const api = {
    version: DISPATCHER_VERSION,
    schemaVersion: DISPATCHER_SCHEMA_VERSION,
    units: DISPATCHER_UNITS,
    keepPlayerClaims,
    assignmentsPerStep,
    routeSearchesPerStep,
    tick,
    availableTaxis: computeAvailableTaxis,
    claim,
    claims,
    claimForRequest,
    status,
    setTaxiStatus,
    setPlayerVehicleId,
    playerVehicleId: () => (disposed ? null : playerVehicleId),
    step,
    release,
    releases,
    rejections,
    stats,
    snapshot,
    reset,
    dispose,
  };
  return Object.freeze(api);
}
