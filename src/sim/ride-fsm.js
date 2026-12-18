/**
 * Deterministic ride lifecycle FSM: closed ride states/transitions, terminal
 * reason vocabularies, stable ride/transition identities, eventId idempotency,
 * monotonic authoritative ticks, claim ownership through the dispatcher and
 * verified atomic snapshot/restore.
 *
 * Contract: `createRideFsm({ dispatcher, namespace?, tick? })` is a pure
 * `createX` factory over the PBI 315 dispatcher claim/release port. A ride
 * exists only after dispatch claims a taxi for a request and begins in
 * `TO_PICKUP` through the `ASSIGNED` creation event. States and edges are
 * closed (`TO_PICKUP -> PICKUP -> TO_DROPOFF -> DROPOFF -> COMPLETED` plus
 * `FAILED`/`CANCELLED`; terminal states have no outgoing edges). A ride copies
 * `taxiId`, `assignmentId`, `requestId`, pickup/dropoff zone IDs, both real
 * routes and both cost values from the assignment; there is no retarget API
 * and an event carrying `taxiId` is rejected as an unknown field.
 *
 * Events are applied through `applyEvent({ rideId, event, reason?, eventId,
 * tick })`; `closeRide(rideId, { event, reason, tick, eventId })` satisfies the
 * fleet-health lifecycle port for `FAILED`/`CANCELLED` closes. Event IDs are
 * semantic caller-supplied strings. Replaying the same `eventId` with the same
 * ride/event/reason returns the original transition with `duplicate: true`, no
 * state change and no second release; reusing an `eventId` for a different
 * ride/event/reason throws `Ride event id conflict`. Replaying `begin` with
 * the same `eventId` is idempotent; a second `begin` for the same request with
 * another `eventId` is refused. Idempotent replays are recognized before tick
 * freshness checking. New events need `tick >=` the authoritative tick and the
 * ride's `updatedTick`; smaller ticks are rejected as `STALE_TICK`.
 * `FAILED` reasons are `TAXI_BLOCKED`, `TAXI_DAMAGED`, `TAXI_REMOVED`,
 * `ROUTE_UNAVAILABLE`, `SERVICE_TIMEOUT`, `PLAYER_ABANDONED`, `SCENARIO_RESET`;
 * `CANCELLED` reasons are `PLAYER_CANCELLED`, `PASSENGER_CANCELLED`,
 * `DISPATCH_WITHDRAWN`; other events reject any reason and cancelled rides are
 * refused from `DROPOFF`.
 *
 * Claim invariants: every ride keeps one exact dispatch claim (one active ride
 * per taxi/request/assignment). A missing or mismatched claim refuses progress
 * and terminal closes with `Ride taxi claim is missing` / `Ride taxi claim
 * mismatch` without changing state and without dropping the ride from active
 * reads. Terminal transitions validate state/edge/reason/tick/history, read
 * the exact claim, call `dispatcher.release(taxiId, COMPLETED|CANCELLED|FAILED,
 * tick)`, require the exact released assignment, and only then record the
 * transition and frozen `RideRelease`; a terminal state without a real release
 * is impossible.
 *
 * Limits: 64 active rides, 128 retained terminal rides (oldest terminal rides
 * evicted FIFO and counted in `droppedTerminal`), 16 events per ride, 256 code
 * units per requestId/eventId/namespace and 512 per rideId/transitionId.
 * `snapshot()` contains only active rides in stable `rideId` order plus the
 * authoritative tick. `restore(snapshot)` requires an empty lifecycle and
 * atomically verifies version/schema/units, tick monotonicity, non-terminal
 * rides, canonical active ride records, continuous transition chains starting
 * with `ASSIGNED`, exact `updatedTick`/`appliedEventIds`, transitionId
 * derivation, identity uniqueness, and the dispatcher still holding every exact
 * claim; terminal rides, corrupt snapshots or missing claims are refused
 * without mutating the lifecycle. `reset({ tick, preserveStats })` clears
 * retained/active rides and event memory, keeps tick monotonic, reports
 * `discardedActive` and never releases claims by itself.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers or unseeded randomness; all returned data is deeply frozen; identical
 * event/tick sequences produce identical transitions and snapshots.
 *
 * Exports: `createRideFsm()`, `rideFsmId()`, `rideTransitionId()`,
 * `RIDE_FSM_VERSION`, `RIDE_FSM_SCHEMA_VERSION`, `RIDE_FSM_UNITS`,
 * `RIDE_FSM_TICK_HZ`, `RIDE_STATES`, `RIDE_STATE_LIST`,
 * `RIDE_ACTIVE_STATES`, `RIDE_TERMINAL_STATES`, `RIDE_EVENTS`, `RIDE_EVENT_LIST`,
 * `RIDE_PROGRESS_TRANSITIONS`, `RIDE_TRANSITION_TABLE`, `RIDE_FAILURE_REASONS`,
 * `RIDE_CANCELLATION_REASONS`, `RIDE_RELEASE_REASONS`, `RIDE_FSM_LIMITS`,
 * `RIDE_FSM_DEFAULTS`, `RIDE_FSM_ERROR_REASONS`, `RideFsmError`.
 */
import { deterministicHash } from './autonomy/semantic-map.js';

export const RIDE_FSM_VERSION = '316-ride-fsm-v1';
export const RIDE_FSM_SCHEMA_VERSION = 1;
export const RIDE_FSM_UNITS = 'SI';
export const RIDE_FSM_TICK_HZ = 120;

/** Closed ride states; active states have outgoing edges, terminal do not. */
export const RIDE_STATES = Object.freeze({
  TO_PICKUP: 'TO_PICKUP',
  PICKUP: 'PICKUP',
  TO_DROPOFF: 'TO_DROPOFF',
  DROPOFF: 'DROPOFF',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});
export const RIDE_STATE_LIST = Object.freeze(Object.values(RIDE_STATES));
export const RIDE_ACTIVE_STATES = Object.freeze([
  'TO_PICKUP',
  'PICKUP',
  'TO_DROPOFF',
  'DROPOFF',
]);
export const RIDE_TERMINAL_STATES = Object.freeze([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
const ACTIVE_STATE_SET = new Set(RIDE_ACTIVE_STATES);
const TERMINAL_STATE_SET = new Set(RIDE_TERMINAL_STATES);
const STATE_SET = new Set(RIDE_STATE_LIST);

/** Closed event vocabulary; `ASSIGNED` is creation-only. */
export const RIDE_EVENTS = Object.freeze({
  ASSIGNED: 'ASSIGNED',
  ARRIVED_PICKUP: 'ARRIVED_PICKUP',
  PICKUP_COMPLETE: 'PICKUP_COMPLETE',
  ARRIVED_DROPOFF: 'ARRIVED_DROPOFF',
  DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
});
export const RIDE_EVENT_LIST = Object.freeze(Object.values(RIDE_EVENTS));
const APPLY_EVENTS = Object.freeze([
  'ARRIVED_PICKUP',
  'PICKUP_COMPLETE',
  'ARRIVED_DROPOFF',
  'DROPOFF_COMPLETE',
  'CANCELLED',
  'FAILED',
]);
const APPLY_EVENT_SET = new Set(APPLY_EVENTS);
const EVENT_SET = new Set(RIDE_EVENT_LIST);

/** Progress event edges (single from -> to). */
export const RIDE_PROGRESS_TRANSITIONS = Object.freeze({
  ARRIVED_PICKUP: Object.freeze({ from: 'TO_PICKUP', to: 'PICKUP' }),
  PICKUP_COMPLETE: Object.freeze({ from: 'PICKUP', to: 'TO_DROPOFF' }),
  ARRIVED_DROPOFF: Object.freeze({ from: 'TO_DROPOFF', to: 'DROPOFF' }),
  DROPOFF_COMPLETE: Object.freeze({ from: 'DROPOFF', to: 'COMPLETED' }),
});

/** Closed state -> event -> next state transition table (empty terminal rows). */
export const RIDE_TRANSITION_TABLE = Object.freeze({
  TO_PICKUP: Object.freeze({
    ARRIVED_PICKUP: 'PICKUP',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  }),
  PICKUP: Object.freeze({
    PICKUP_COMPLETE: 'TO_DROPOFF',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  }),
  TO_DROPOFF: Object.freeze({
    ARRIVED_DROPOFF: 'DROPOFF',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  }),
  DROPOFF: Object.freeze({
    DROPOFF_COMPLETE: 'COMPLETED',
    FAILED: 'FAILED',
  }),
  COMPLETED: Object.freeze({}),
  FAILED: Object.freeze({}),
  CANCELLED: Object.freeze({}),
});

export const RIDE_FAILURE_REASONS = Object.freeze({
  TAXI_BLOCKED: 'TAXI_BLOCKED',
  TAXI_DAMAGED: 'TAXI_DAMAGED',
  TAXI_REMOVED: 'TAXI_REMOVED',
  ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
  SERVICE_TIMEOUT: 'SERVICE_TIMEOUT',
  PLAYER_ABANDONED: 'PLAYER_ABANDONED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  RECOVERED_WITH_PASSENGER: 'RECOVERED_WITH_PASSENGER',
});
export const RIDE_CANCELLATION_REASONS = Object.freeze({
  PLAYER_CANCELLED: 'PLAYER_CANCELLED',
  PASSENGER_CANCELLED: 'PASSENGER_CANCELLED',
  DISPATCH_WITHDRAWN: 'DISPATCH_WITHDRAWN',
});
export const RIDE_RELEASE_REASONS = Object.freeze({
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});
const FAILURE_REASON_SET = new Set(Object.values(RIDE_FAILURE_REASONS));
const CANCELLATION_REASON_SET = new Set(Object.values(RIDE_CANCELLATION_REASONS));
const RELEASE_REASON_BY_TERMINAL = Object.freeze({
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

/** Documented limits (TAXI.md section 6.4, 120 Hz base). */
export const RIDE_FSM_LIMITS = Object.freeze({
  tickRateHz: RIDE_FSM_TICK_HZ,
  activeRides: 64,
  retainedTerminalRides: 128,
  eventsPerRide: 16,
  requestIdCodeUnits: 256,
  eventIdCodeUnits: 256,
  namespaceCodeUnits: 256,
  idCodeUnits: 256,
  rideIdCodeUnits: 512,
  transitionIdCodeUnits: 512,
  routeLanes: 256,
  routePathTextCodeUnits: 512,
  snapshotRides: 64,
  snapshotMaxDepth: 16,
  snapshotMaxNodes: 8192,
  snapshotMaxArrayLength: 2048,
  snapshotMaxObjectKeys: 512,
});

export const RIDE_FSM_DEFAULTS = Object.freeze({
  namespace: 'shuto',
  tick: 0,
});

/** Closed domain error reasons carried by `RideFsmError`. */
export const RIDE_FSM_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  PORT_INVALID: 'PORT_INVALID',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_EVENT_ID: 'INVALID_EVENT_ID',
  INVALID_EVENT: 'INVALID_EVENT',
  INVALID_REASON: 'INVALID_REASON',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  INVALID_ASSIGNMENT: 'INVALID_ASSIGNMENT',
  INVALID_ROUTE: 'INVALID_ROUTE',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
  RIDE_ALREADY_EXISTS: 'RIDE_ALREADY_EXISTS',
  UNKNOWN_RIDE: 'UNKNOWN_RIDE',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  CLAIM_MISSING: 'CLAIM_MISSING',
  CLAIM_MISMATCH: 'CLAIM_MISMATCH',
  ACTIVE_CAPACITY: 'ACTIVE_CAPACITY',
  EVENT_LIMIT: 'EVENT_LIMIT',
  LIFECYCLE_NOT_EMPTY: 'LIFECYCLE_NOT_EMPTY',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_VERSION: 'SNAPSHOT_VERSION',
  SNAPSHOT_TERMINAL_RIDE: 'SNAPSHOT_TERMINAL_RIDE',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class RideFsmError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'RideFsmError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const EMPTY = Object.freeze([]);
const MAX_ID = RIDE_FSM_LIMITS.idCodeUnits;
const MAX_RIDE_ID = RIDE_FSM_LIMITS.rideIdCodeUnits;
const MAX_EVENT_ID = RIDE_FSM_LIMITS.eventIdCodeUnits;
const MAX_REQUEST_ID = RIDE_FSM_LIMITS.requestIdCodeUnits;
const MAX_NAMESPACE = RIDE_FSM_LIMITS.namespaceCodeUnits;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ERROR_REASON = RIDE_FSM_ERROR_REASONS;
const OPTION_KEYS = Object.freeze(['dispatcher', 'namespace', 'tick']);
const BEGIN_KEYS = Object.freeze(['assignment', 'eventId', 'tick']);
const EVENT_KEYS = Object.freeze(['rideId', 'event', 'reason', 'eventId', 'tick']);
const CLOSE_KEYS = Object.freeze(['event', 'reason', 'tick', 'eventId']);
const RESET_KEYS = Object.freeze(['tick', 'preserveStats']);
const SNAPSHOT_KEYS = Object.freeze(['version', 'schemaVersion', 'units', 'tick', 'rides']);
const RIDE_RECORD_KEYS = Object.freeze([
  'rideId',
  'namespace',
  'requestId',
  'assignmentId',
  'taxiId',
  'state',
  'terminal',
  'startedTick',
  'updatedTick',
  'terminalReason',
  'releaseReason',
  'release',
  'releasedAtTick',
  'originZoneId',
  'destinationZoneId',
  'pickupZoneId',
  'dropoffZoneId',
  'pickupRoute',
  'tripRoute',
  'pickupCostSeconds',
  'tripCostSeconds',
  'totalCostSeconds',
  'graphVersion',
  'costVersion',
  'assignment',
  'appliedEventIds',
  'history',
]);
const TRANSITION_KEYS = Object.freeze([
  'rideId',
  'transitionId',
  'eventId',
  'event',
  'fromState',
  'toState',
  'reason',
  'tick',
  'release',
]);
const ROUTE_KEYS = Object.freeze([
  'status',
  'originLaneId',
  'destinationKind',
  'destinationId',
  'destinationLaneId',
  'path',
  'laneCount',
  'costSeconds',
  'distanceM',
  'expansions',
  'detail',
  'graphVersion',
  'costVersion',
  'blockedSignature',
  'trafficSignature',
]);
const COUNTER_KEYS = Object.freeze([
  'begins',
  'transitions',
  'duplicates',
  'claimReleases',
  'droppedTerminal',
  'completed',
  'failed',
  'cancelled',
  'resets',
  'discardedActive',
]);

function fail(reason, message, details) {
  throw new RideFsmError(message, reason, details);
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

function requestKey(namespace, requestId) {
  return `${namespace}\u0000${requestId}`;
}

function inspectPlainRecord(value, path, reason = ERROR_REASON.INVALID_INPUT) {
  if (!isPlainObject(value)) {
    fail(reason, `${path}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length) {
    fail(reason, `${path}: symbol keys are not allowed`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      fail(reason, `${path}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(reason, `${path}: non-enumerable properties are not allowed`);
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

function requireBoundedString(value, path, max, reason) {
  if (typeof value !== 'string') {
    fail(reason, `${path}: expected a string`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    fail(reason, `${path}: must not be empty`);
  }
  if (value.length > max) {
    fail(reason, `${path}: exceeds ${max} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(reason, `${path}: control characters are not allowed`);
  }
  return value;
}

function readTick(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(ERROR_REASON.INVALID_TICK, `${label}: expected an integer`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_REASON.INVALID_TICK, `${label}: out of range, expected a non-negative safe integer`);
  }
  return value;
}

function readNonNegativeNumber(value, path, reason) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(reason, `${path}: expected a finite non-negative number`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function readOptionalText(value, path, max, reason) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    fail(reason, `${path}: expected a string or null`);
  }
  if (value.length > max) {
    fail(reason, `${path}: exceeds ${max} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(reason, `${path}: control characters are not allowed`);
  }
  return value;
}

function readDenseArray(value, path, maxLength, reason) {
  if (!Array.isArray(value)) {
    fail(reason, `${path}: expected an array`);
  }
  if (Object.getOwnPropertySymbols(value).length) {
    fail(reason, `${path}: symbol keys are not allowed`);
  }
  if (value.length > maxLength) {
    fail(reason, `${path}: exceeds ${maxLength} entries`);
  }
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== value.length + 1) {
    fail(reason, `${path}: sparse or extra array properties are not allowed`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      fail(reason, `${path}[${index}]: invalid array entry`);
    }
  }
  return value;
}

function clonePlain(value, path, reason, context = { nodes: 0 }, depth = 0, stack = new Set()) {
  if (depth > RIDE_FSM_LIMITS.snapshotMaxDepth) {
    fail(reason, `${path}: exceeds maximum depth`);
  }
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') {
    if (type === 'string' && value.length > 32768) {
      fail(reason, `${path}: string exceeds maximum length`);
    }
    return value;
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      fail(reason, `${path}: non-finite numbers are not allowed`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (type !== 'object') {
    fail(reason, `${path}: unsupported value type ${type}`);
  }
  context.nodes += 1;
  if (context.nodes > RIDE_FSM_LIMITS.snapshotMaxNodes) {
    fail(reason, `${path}: exceeds maximum size`);
  }
  if (stack.has(value)) {
    fail(reason, `${path}: cyclic structure is not allowed`);
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const dense = readDenseArray(value, path, RIDE_FSM_LIMITS.snapshotMaxArrayLength, reason);
      const out = [];
      for (let index = 0; index < dense.length; index += 1) {
        out.push(clonePlain(dense[index], `${path}[${index}]`, reason, context, depth + 1, stack));
      }
      return Object.freeze(out);
    }
    inspectPlainRecord(value, path, reason);
    const keys = Object.keys(value);
    if (keys.length > RIDE_FSM_LIMITS.snapshotMaxObjectKeys) {
      fail(reason, `${path}: exceeds maximum object keys`);
    }
    const out = {};
    for (const key of keys) {
      out[key] = clonePlain(value[key], `${path}.${key}`, reason, context, depth + 1, stack);
    }
    return Object.freeze(out);
  } finally {
    stack.delete(value);
  }
}

function deepEqualPlain(left, right) {
  if (Object.is(left, right)) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (typeof left !== 'object') return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!deepEqualPlain(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!hasOwn(right, key)) return false;
    if (!deepEqualPlain(left[key], right[key])) return false;
  }
  return true;
}

/** Stable semantic ride identity derived from `(namespace, requestId)`. */
export function rideFsmId(namespace, requestId) {
  const ns = requireBoundedString(namespace, 'namespace', MAX_NAMESPACE, ERROR_REASON.INVALID_ID);
  const request = requireBoundedString(requestId, 'requestId', MAX_REQUEST_ID, ERROR_REASON.INVALID_ID);
  const readable = `ride:${ns.length}:${ns}:${request}`;
  if (readable.length <= MAX_RIDE_ID) return readable;
  const digest = deterministicHash(`ride:${ns.length}:${ns}|${request.length}:${request}`);
  return `ride:${digest}`;
}

/** Stable transition identity derived from `(rideId, eventId)`. */
export function rideTransitionId(rideId, eventId) {
  const ride = requireBoundedString(rideId, 'rideId', MAX_RIDE_ID, ERROR_REASON.INVALID_ID);
  const event = requireBoundedString(eventId, 'eventId', MAX_EVENT_ID, ERROR_REASON.INVALID_EVENT_ID);
  const readable = `ride-transition:${ride.length}:${ride}:${event}`;
  if (readable.length <= RIDE_FSM_LIMITS.transitionIdCodeUnits) return readable;
  const digest = deterministicHash(
    `ride-transition:${ride.length}:${ride}|${event.length}:${event}`,
  );
  return `ride-transition:${digest}`;
}

function normalizeRoute(raw, path) {
  if (!isPlainObject(raw)) fail(ERROR_REASON.INVALID_ROUTE, `${path}: expected a plain object`);
  inspectPlainRecord(raw, path, ERROR_REASON.INVALID_ROUTE);
  for (const key of Object.keys(raw)) {
    if (!ROUTE_KEYS.includes(key)) {
      fail(ERROR_REASON.INVALID_ROUTE, `${path}: unknown route field "${key}"`);
    }
  }
  if (raw.status !== 'READY') {
    fail(ERROR_REASON.INVALID_ROUTE, `${path}.status: expected READY`);
  }
  if (!hasOwn(raw, 'path')) {
    fail(ERROR_REASON.INVALID_ROUTE, `${path}.path: is required`);
  }
  const rawPath = readDenseArray(
    raw.path,
    `${path}.path`,
    RIDE_FSM_LIMITS.routeLanes,
    ERROR_REASON.INVALID_ROUTE,
  );
  const lanes = [];
  for (let index = 0; index < rawPath.length; index += 1) {
    lanes.push(requireBoundedString(
      rawPath[index],
      `${path}.path[${index}]`,
      RIDE_FSM_LIMITS.routePathTextCodeUnits,
      ERROR_REASON.INVALID_ROUTE,
    ));
  }
  let laneCount = lanes.length;
  if (hasOwn(raw, 'laneCount')) {
    const value = raw.laneCount;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0
      || value > RIDE_FSM_LIMITS.routeLanes) {
      fail(ERROR_REASON.INVALID_ROUTE, `${path}.laneCount: expected an integer in 0..${RIDE_FSM_LIMITS.routeLanes}`);
    }
    if (value !== lanes.length) {
      fail(ERROR_REASON.INVALID_ROUTE, `${path}.laneCount: must equal the path length`);
    }
    laneCount = value;
  }
  if (!hasOwn(raw, 'costSeconds')) {
    fail(ERROR_REASON.INVALID_ROUTE, `${path}.costSeconds: is required`);
  }
  const costSeconds = readNonNegativeNumber(raw.costSeconds, `${path}.costSeconds`, ERROR_REASON.INVALID_ROUTE);
  let distanceM = null;
  if (hasOwn(raw, 'distanceM') && raw.distanceM !== null && raw.distanceM !== undefined) {
    distanceM = readNonNegativeNumber(raw.distanceM, `${path}.distanceM`, ERROR_REASON.INVALID_ROUTE);
  }
  let expansions = null;
  if (hasOwn(raw, 'expansions') && raw.expansions !== null && raw.expansions !== undefined) {
    const value = raw.expansions;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail(ERROR_REASON.INVALID_ROUTE, `${path}.expansions: expected a non-negative integer or null`);
    }
    expansions = value;
  }
  const originLaneId = hasOwn(raw, 'originLaneId')
    ? (raw.originLaneId === null || raw.originLaneId === undefined
      ? null
      : requireBoundedString(raw.originLaneId, `${path}.originLaneId`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE))
    : null;
  const destinationKind = hasOwn(raw, 'destinationKind')
    ? readOptionalText(raw.destinationKind, `${path}.destinationKind`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const destinationId = hasOwn(raw, 'destinationId')
    ? readOptionalText(raw.destinationId, `${path}.destinationId`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const destinationLaneId = hasOwn(raw, 'destinationLaneId')
    ? readOptionalText(raw.destinationLaneId, `${path}.destinationLaneId`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const detail = hasOwn(raw, 'detail')
    ? readOptionalText(raw.detail, `${path}.detail`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const graphVersion = hasOwn(raw, 'graphVersion')
    ? readOptionalText(raw.graphVersion, `${path}.graphVersion`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const costVersion = hasOwn(raw, 'costVersion')
    ? readOptionalText(raw.costVersion, `${path}.costVersion`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const blockedSignature = hasOwn(raw, 'blockedSignature')
    ? readOptionalText(raw.blockedSignature, `${path}.blockedSignature`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  const trafficSignature = hasOwn(raw, 'trafficSignature')
    ? readOptionalText(raw.trafficSignature, `${path}.trafficSignature`, RIDE_FSM_LIMITS.routePathTextCodeUnits, ERROR_REASON.INVALID_ROUTE)
    : null;
  return Object.freeze({
    status: 'READY',
    originLaneId,
    destinationKind,
    destinationId,
    destinationLaneId,
    path: Object.freeze(lanes),
    laneCount,
    costSeconds,
    distanceM,
    expansions,
    detail,
    graphVersion,
    costVersion,
    blockedSignature,
    trafficSignature,
  });
}

function normalizeAssignment(input, defaultNamespace) {
  const assignment = clonePlain(input, 'assignment', ERROR_REASON.INVALID_ASSIGNMENT);
  if (!isPlainObject(assignment)) {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment: expected a plain object');
  }
  const assignmentId = requireBoundedString(
    assignment.assignmentId,
    'assignment.assignmentId',
    MAX_ID,
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  const requestId = requireBoundedString(
    assignment.requestId,
    'assignment.requestId',
    MAX_REQUEST_ID,
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  const taxiId = requireBoundedString(
    assignment.taxiId,
    'assignment.taxiId',
    MAX_ID,
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  let namespace = defaultNamespace;
  if (hasOwn(assignment, 'namespace') && assignment.namespace !== undefined && assignment.namespace !== null) {
    namespace = requireBoundedString(
      assignment.namespace,
      'assignment.namespace',
      MAX_NAMESPACE,
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
  }
  if (hasOwn(assignment, 'status') && assignment.status !== undefined && assignment.status !== 'ASSIGNED') {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.status: expected ASSIGNED');
  }
  const rawPickup = hasOwn(assignment, 'pickupZoneId') && assignment.pickupZoneId !== undefined
    ? assignment.pickupZoneId
    : assignment.originZoneId;
  const pickupZoneId = requireBoundedString(
    rawPickup,
    'assignment.pickupZoneId',
    MAX_ID,
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  const rawDropoff = hasOwn(assignment, 'dropoffZoneId') && assignment.dropoffZoneId !== undefined
    ? assignment.dropoffZoneId
    : assignment.destinationZoneId;
  const dropoffZoneId = requireBoundedString(
    rawDropoff,
    'assignment.dropoffZoneId',
    MAX_ID,
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  let originZoneId = pickupZoneId;
  if (hasOwn(assignment, 'originZoneId') && assignment.originZoneId !== undefined) {
    originZoneId = requireBoundedString(
      assignment.originZoneId,
      'assignment.originZoneId',
      MAX_ID,
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
    if (originZoneId !== pickupZoneId) {
      fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.originZoneId must match pickupZoneId');
    }
  }
  let destinationZoneId = dropoffZoneId;
  if (hasOwn(assignment, 'destinationZoneId') && assignment.destinationZoneId !== undefined) {
    destinationZoneId = requireBoundedString(
      assignment.destinationZoneId,
      'assignment.destinationZoneId',
      MAX_ID,
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
    if (destinationZoneId !== dropoffZoneId) {
      fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.destinationZoneId must match dropoffZoneId');
    }
  }
  if (!hasOwn(assignment, 'pickupRoute') || !hasOwn(assignment, 'tripRoute')) {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment requires pickupRoute and tripRoute');
  }
  const pickupRoute = normalizeRoute(assignment.pickupRoute, 'assignment.pickupRoute');
  const tripRoute = normalizeRoute(assignment.tripRoute, 'assignment.tripRoute');
  if (!hasOwn(assignment, 'pickupCostSeconds') || !hasOwn(assignment, 'tripCostSeconds')) {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment requires pickupCostSeconds and tripCostSeconds');
  }
  const pickupCostSeconds = readNonNegativeNumber(
    assignment.pickupCostSeconds,
    'assignment.pickupCostSeconds',
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  const tripCostSeconds = readNonNegativeNumber(
    assignment.tripCostSeconds,
    'assignment.tripCostSeconds',
    ERROR_REASON.INVALID_ASSIGNMENT,
  );
  if (pickupCostSeconds !== pickupRoute.costSeconds) {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.pickupCostSeconds must match pickupRoute.costSeconds');
  }
  if (tripCostSeconds !== tripRoute.costSeconds) {
    fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.tripCostSeconds must match tripRoute.costSeconds');
  }
  const totalCostSeconds = pickupCostSeconds + tripCostSeconds;
  if (hasOwn(assignment, 'totalCostSeconds') && assignment.totalCostSeconds !== undefined) {
    const declaredTotal = readNonNegativeNumber(
      assignment.totalCostSeconds,
      'assignment.totalCostSeconds',
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
    if (declaredTotal !== totalCostSeconds) {
      fail(ERROR_REASON.INVALID_ASSIGNMENT, 'assignment.totalCostSeconds must equal pickup + trip cost');
    }
  }
  let graphVersion = null;
  if (hasOwn(assignment, 'graphVersion')) {
    graphVersion = readOptionalText(
      assignment.graphVersion,
      'assignment.graphVersion',
      RIDE_FSM_LIMITS.routePathTextCodeUnits,
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
  }
  if (graphVersion === null) {
    graphVersion = pickupRoute.graphVersion ?? tripRoute.graphVersion ?? null;
  }
  let costVersion = null;
  if (hasOwn(assignment, 'costVersion')) {
    costVersion = readOptionalText(
      assignment.costVersion,
      'assignment.costVersion',
      RIDE_FSM_LIMITS.routePathTextCodeUnits,
      ERROR_REASON.INVALID_ASSIGNMENT,
    );
  }
  if (costVersion === null) {
    costVersion = pickupRoute.costVersion ?? tripRoute.costVersion ?? null;
  }
  let assignedTick = null;
  if (hasOwn(assignment, 'assignedTick') && assignment.assignedTick !== undefined && assignment.assignedTick !== null) {
    assignedTick = readTick(assignment.assignedTick, 'assignment.assignedTick');
  }
  return Object.freeze({
    assignment,
    namespace,
    requestId,
    assignmentId,
    taxiId,
    originZoneId,
    destinationZoneId,
    pickupZoneId,
    dropoffZoneId,
    pickupRoute,
    tripRoute,
    pickupCostSeconds,
    tripCostSeconds,
    totalCostSeconds,
    graphVersion,
    costVersion,
    assignedTick,
  });
}

function buildActiveRideRecord(norm, startedTick, updatedTick, state, history, appliedEventIds) {
  return Object.freeze({
    rideId: rideFsmId(norm.namespace, norm.requestId),
    namespace: norm.namespace,
    requestId: norm.requestId,
    assignmentId: norm.assignmentId,
    taxiId: norm.taxiId,
    state,
    terminal: false,
    startedTick,
    updatedTick,
    terminalReason: null,
    releaseReason: null,
    release: null,
    releasedAtTick: null,
    originZoneId: norm.originZoneId,
    destinationZoneId: norm.destinationZoneId,
    pickupZoneId: norm.pickupZoneId,
    dropoffZoneId: norm.dropoffZoneId,
    pickupRoute: norm.pickupRoute,
    tripRoute: norm.tripRoute,
    pickupCostSeconds: norm.pickupCostSeconds,
    tripCostSeconds: norm.tripCostSeconds,
    totalCostSeconds: norm.totalCostSeconds,
    graphVersion: norm.graphVersion,
    costVersion: norm.costVersion,
    assignment: norm.assignment,
    appliedEventIds: Object.freeze([...appliedEventIds]),
    history: Object.freeze([...history]),
  });
}

function buildTransitionResult(ride, transition, duplicate) {
  return Object.freeze({
    rideId: ride.rideId,
    transitionId: transition.transitionId,
    eventId: transition.eventId,
    event: transition.event,
    fromState: transition.fromState,
    toState: transition.toState,
    state: transition.toState,
    reason: transition.reason,
    tick: transition.tick,
    duplicate,
    terminal: TERMINAL_STATE_SET.has(transition.toState),
    release: transition.release,
    taxiId: ride.taxiId,
    assignmentId: ride.assignmentId,
    requestId: ride.requestId,
  });
}

function duplicateTransitionResult(result) {
  return Object.freeze({ ...result, duplicate: true });
}

function zeroCountersObject() {
  return {
    begins: 0,
    transitions: 0,
    duplicates: 0,
    claimReleases: 0,
    droppedTerminal: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    resets: 0,
    discardedActive: 0,
  };
}

function normalizeEventReason(event, rawReason) {
  if (event === RIDE_EVENTS.FAILED) {
    if (typeof rawReason !== 'string' || !FAILURE_REASON_SET.has(rawReason)) {
      fail(ERROR_REASON.INVALID_REASON, 'Invalid ride failure reason', { event });
    }
    return rawReason;
  }
  if (event === RIDE_EVENTS.CANCELLED) {
    if (typeof rawReason !== 'string' || !CANCELLATION_REASON_SET.has(rawReason)) {
      fail(ERROR_REASON.INVALID_REASON, 'Invalid ride cancellation reason', { event });
    }
    return rawReason;
  }
  if (rawReason !== undefined && rawReason !== null) {
    fail(ERROR_REASON.INVALID_REASON, 'Ride event does not accept a reason', { event });
  }
  return null;
}

function releaseReasonForEvent(event) {
  if (event === RIDE_EVENTS.DROPOFF_COMPLETE) return RIDE_RELEASE_REASONS.COMPLETED;
  if (event === RIDE_EVENTS.FAILED) return RIDE_RELEASE_REASONS.FAILED;
  if (event === RIDE_EVENTS.CANCELLED) return RIDE_RELEASE_REASONS.CANCELLED;
  return null;
}

/**
 * Create the pure ride lifecycle FSM over an injected dispatcher claim/release
 * port.
 */
export function createRideFsm(input) {
  if (!isPlainObject(input)) {
    fail(ERROR_REASON.INVALID_INPUT, 'Ride FSM options must be a plain object');
  }
  checkKeys(input, OPTION_KEYS, 'options', { unknownReason: ERROR_REASON.UNKNOWN_OPTION });
  const dispatcher = input.dispatcher;
  if (!isPlainObject(dispatcher)
    || typeof dispatcher.claim !== 'function'
    || typeof dispatcher.release !== 'function') {
    fail(
      ERROR_REASON.PORT_INVALID,
      'Ride FSM dispatcher port must expose claim() and release()',
    );
  }
  let defaultNamespace = RIDE_FSM_DEFAULTS.namespace;
  if (input.namespace !== undefined) {
    defaultNamespace = requireBoundedString(
      input.namespace,
      'options.namespace',
      MAX_NAMESPACE,
      ERROR_REASON.INVALID_INPUT,
    );
  }
  let lastTick = input.tick === undefined
    ? RIDE_FSM_DEFAULTS.tick
    : readTick(input.tick, 'options.tick');

  let disposed = false;
  const counters = zeroCountersObject();
  const activeByRideId = new Map();
  const activeByTaxiId = new Map();
  const activeByRequestId = new Map();
  const activeByAssignmentId = new Map();
  const terminalById = new Map();
  const terminalQueue = [];
  const rideIndex = new Map();
  const rideIdByRequest = new Map();
  const rideIdByAssignment = new Map();
  const eventMemory = new Map();

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Ride FSM disposed');
  }

  function zeroCounters() {
    for (const key of COUNTER_KEYS) counters[key] = 0;
  }

  function clearStateStructures() {
    activeByRideId.clear();
    activeByTaxiId.clear();
    activeByRequestId.clear();
    activeByAssignmentId.clear();
    terminalById.clear();
    terminalQueue.length = 0;
    rideIndex.clear();
    rideIdByRequest.clear();
    rideIdByAssignment.clear();
    eventMemory.clear();
  }

  function readExactClaim(rideLike) {
    const claim = dispatcher.claim(rideLike.taxiId);
    if (claim === null || claim === undefined) {
      fail(ERROR_REASON.CLAIM_MISSING, 'Ride taxi claim is missing');
    }
    if (!isPlainObject(claim)) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (claim.assignmentId !== rideLike.assignmentId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (hasOwn(claim, 'taxiId') && claim.taxiId !== undefined && claim.taxiId !== null
      && claim.taxiId !== rideLike.taxiId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (hasOwn(claim, 'requestId') && claim.requestId !== undefined && claim.requestId !== null
      && claim.requestId !== rideLike.requestId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    return claim;
  }

  function releaseExactClaim(ride, releaseReason, tick) {
    const released = dispatcher.release(ride.taxiId, releaseReason, tick);
    if (released === null || released === undefined) {
      fail(ERROR_REASON.CLAIM_MISSING, 'Ride taxi claim is missing');
    }
    if (!isPlainObject(released)) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    let releasedClone;
    try {
      releasedClone = clonePlain(released, 'release', ERROR_REASON.CLAIM_MISMATCH);
    } catch (error) {
      if (error instanceof RideFsmError) throw error;
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (releasedClone.assignmentId !== ride.assignmentId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (hasOwn(releasedClone, 'taxiId') && releasedClone.taxiId !== undefined && releasedClone.taxiId !== null
      && releasedClone.taxiId !== ride.taxiId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (hasOwn(releasedClone, 'requestId') && releasedClone.requestId !== undefined && releasedClone.requestId !== null
      && releasedClone.requestId !== ride.requestId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    if (hasOwn(releasedClone, 'reason') && releasedClone.reason !== undefined && releasedClone.reason !== null
      && releasedClone.reason !== releaseReason) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi release reason mismatch');
    }
    if (hasOwn(releasedClone, 'rideId') && releasedClone.rideId !== undefined && releasedClone.rideId !== null
      && releasedClone.rideId !== ride.rideId) {
      fail(ERROR_REASON.CLAIM_MISMATCH, 'Ride taxi claim mismatch');
    }
    return Object.freeze({ ...releasedClone, rideId: ride.rideId });
  }

  function begin(beginInput) {
    assertLive();
    checkKeys(beginInput, BEGIN_KEYS, 'begin');
    if (!hasOwn(beginInput, 'eventId')) {
      fail(ERROR_REASON.INVALID_INPUT, 'begin.eventId is required');
    }
    if (!hasOwn(beginInput, 'tick')) {
      fail(ERROR_REASON.INVALID_INPUT, 'begin.tick is required');
    }
    if (!hasOwn(beginInput, 'assignment')) {
      fail(ERROR_REASON.INVALID_INPUT, 'begin.assignment is required');
    }
    const eventId = requireBoundedString(
      beginInput.eventId,
      'begin.eventId',
      MAX_EVENT_ID,
      ERROR_REASON.INVALID_EVENT_ID,
    );
    const tick = readTick(beginInput.tick, 'begin.tick');
    const norm = normalizeAssignment(beginInput.assignment, defaultNamespace);
    const rideId = rideFsmId(norm.namespace, norm.requestId);

    const remembered = eventMemory.get(eventId);
    if (remembered !== undefined) {
      if (remembered.rideId !== rideId
        || remembered.event !== RIDE_EVENTS.ASSIGNED
        || remembered.reason !== null) {
        fail(ERROR_REASON.EVENT_ID_CONFLICT, 'Ride event id conflict');
      }
      const existingRide = rideIndex.get(rideId);
      if (existingRide === undefined
        || existingRide.namespace !== norm.namespace
        || existingRide.assignmentId !== norm.assignmentId
        || existingRide.taxiId !== norm.taxiId
        || existingRide.requestId !== norm.requestId
        || !deepEqualPlain(existingRide.assignment, norm.assignment)) {
        fail(ERROR_REASON.EVENT_ID_CONFLICT, 'Ride event id conflict');
      }
      counters.duplicates += 1;
      return duplicateTransitionResult(remembered.result);
    }
    const requestMapKey = requestKey(norm.namespace, norm.requestId);
    if (rideIdByRequest.has(requestMapKey) || rideIdByAssignment.has(norm.assignmentId)) {
      fail(ERROR_REASON.RIDE_ALREADY_EXISTS, 'Ride already exists for request', {
        requestId: norm.requestId,
      });
    }
    if (activeByTaxiId.has(norm.taxiId)) {
      fail(ERROR_REASON.RIDE_ALREADY_EXISTS, 'Ride taxi already has an active ride', {
        taxiId: norm.taxiId,
      });
    }
    if (activeByRideId.size >= RIDE_FSM_LIMITS.activeRides) {
      fail(ERROR_REASON.ACTIVE_CAPACITY, 'Ride active capacity reached');
    }
    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale ride tick');
    }
    if (norm.assignedTick !== null && tick < norm.assignedTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale ride tick');
    }
    readExactClaim(norm);

    const transitionId = rideTransitionId(rideId, eventId);
    const transition = Object.freeze({
      rideId,
      transitionId,
      eventId,
      event: RIDE_EVENTS.ASSIGNED,
      fromState: null,
      toState: RIDE_STATES.TO_PICKUP,
      reason: null,
      tick,
      release: null,
    });
    const ride = buildActiveRideRecord(
      norm,
      tick,
      tick,
      RIDE_STATES.TO_PICKUP,
      [transition],
      [eventId],
    );
    const result = buildTransitionResult(ride, transition, false);

    activeByRideId.set(rideId, ride);
    activeByTaxiId.set(norm.taxiId, rideId);
    activeByRequestId.set(requestMapKey, rideId);
    activeByAssignmentId.set(norm.assignmentId, rideId);
    rideIndex.set(rideId, ride);
    rideIdByRequest.set(requestMapKey, rideId);
    rideIdByAssignment.set(norm.assignmentId, rideId);
    eventMemory.set(eventId, Object.freeze({
      rideId,
      event: RIDE_EVENTS.ASSIGNED,
      reason: null,
      eventId,
      transitionId,
      result,
    }));
    lastTick = tick;
    counters.begins += 1;
    counters.transitions += 1;
    return result;
  }

  function applyEvent(eventInput) {
    assertLive();
    checkKeys(eventInput, EVENT_KEYS, 'event');
    if (!hasOwn(eventInput, 'rideId')) {
      fail(ERROR_REASON.INVALID_INPUT, 'event.rideId is required');
    }
    if (!hasOwn(eventInput, 'event')) {
      fail(ERROR_REASON.INVALID_INPUT, 'event.event is required');
    }
    if (!hasOwn(eventInput, 'eventId')) {
      fail(ERROR_REASON.INVALID_INPUT, 'event.eventId is required');
    }
    if (!hasOwn(eventInput, 'tick')) {
      fail(ERROR_REASON.INVALID_INPUT, 'event.tick is required');
    }
    const rideId = requireBoundedString(
      eventInput.rideId,
      'event.rideId',
      MAX_RIDE_ID,
      ERROR_REASON.INVALID_ID,
    );
    const eventId = requireBoundedString(
      eventInput.eventId,
      'event.eventId',
      MAX_EVENT_ID,
      ERROR_REASON.INVALID_EVENT_ID,
    );
    const tick = readTick(eventInput.tick, 'event.tick');
    const rawEvent = eventInput.event;
    if (typeof rawEvent !== 'string') {
      fail(ERROR_REASON.INVALID_EVENT, 'event.event: expected a string');
    }
    const rawReason = hasOwn(eventInput, 'reason') ? eventInput.reason : undefined;
    const comparableReason = rawReason === undefined ? null : rawReason;

    const remembered = eventMemory.get(eventId);
    if (remembered !== undefined) {
      if (remembered.rideId !== rideId
        || remembered.event !== rawEvent
        || remembered.reason !== comparableReason) {
        fail(ERROR_REASON.EVENT_ID_CONFLICT, 'Ride event id conflict');
      }
      counters.duplicates += 1;
      return duplicateTransitionResult(remembered.result);
    }
    if (rawEvent === RIDE_EVENTS.ASSIGNED) {
      fail(ERROR_REASON.INVALID_EVENT, 'ASSIGNED is only valid for begin');
    }
    if (!APPLY_EVENT_SET.has(rawEvent)) {
      fail(ERROR_REASON.INVALID_EVENT, 'Invalid ride event');
    }
    const reason = normalizeEventReason(rawEvent, rawReason);
    const ride = rideIndex.get(rideId);
    if (ride === undefined) {
      fail(ERROR_REASON.UNKNOWN_RIDE, 'Unknown ride', { rideId });
    }
    if (ride.terminal || TERMINAL_STATE_SET.has(ride.state)) {
      fail(ERROR_REASON.RIDE_TERMINAL, 'Ride is terminal', { rideId });
    }
    const allowed = RIDE_TRANSITION_TABLE[ride.state];
    const toState = allowed !== undefined ? allowed[rawEvent] : undefined;
    if (toState === undefined) {
      fail(ERROR_REASON.INVALID_TRANSITION, 'Invalid ride transition', {
        rideId,
        fromState: ride.state,
        event: rawEvent,
      });
    }
    if (tick < lastTick || tick < ride.updatedTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale ride tick');
    }
    if (ride.history.length >= RIDE_FSM_LIMITS.eventsPerRide) {
      fail(ERROR_REASON.EVENT_LIMIT, 'Ride event limit reached');
    }
    readExactClaim(ride);

    const terminal = TERMINAL_STATE_SET.has(toState);
    let release = null;
    let releaseReason = null;
    let terminalReason = null;
    if (terminal) {
      releaseReason = releaseReasonForEvent(rawEvent);
      release = releaseExactClaim(ride, releaseReason, tick);
      terminalReason = (toState === RIDE_STATES.FAILED || toState === RIDE_STATES.CANCELLED)
        ? reason
        : null;
    }
    const transitionId = rideTransitionId(rideId, eventId);
    const transition = Object.freeze({
      rideId,
      transitionId,
      eventId,
      event: rawEvent,
      fromState: ride.state,
      toState,
      reason: terminalReason,
      tick,
      release,
    });
    const history = Object.freeze([...ride.history, transition]);
    const appliedEventIds = Object.freeze([...ride.appliedEventIds, eventId]);
    let nextRide;
    if (terminal) {
      nextRide = Object.freeze({
        ...ride,
        state: toState,
        terminal: true,
        updatedTick: tick,
        terminalReason,
        releaseReason,
        release,
        releasedAtTick: tick,
        history,
        appliedEventIds,
      });
    } else {
      nextRide = Object.freeze({
        ...ride,
        state: toState,
        updatedTick: tick,
        history,
        appliedEventIds,
      });
    }
    const result = buildTransitionResult(nextRide, transition, false);

    if (terminal) {
      const terminalRequestKey = requestKey(ride.namespace, ride.requestId);
      activeByRideId.delete(rideId);
      if (activeByTaxiId.get(ride.taxiId) === rideId) activeByTaxiId.delete(ride.taxiId);
      if (activeByRequestId.get(terminalRequestKey) === rideId) activeByRequestId.delete(terminalRequestKey);
      if (activeByAssignmentId.get(ride.assignmentId) === rideId) activeByAssignmentId.delete(ride.assignmentId);
      terminalById.set(rideId, nextRide);
      terminalQueue.push(rideId);
      rideIndex.set(rideId, nextRide);
      while (terminalQueue.length > RIDE_FSM_LIMITS.retainedTerminalRides) {
        const droppedId = terminalQueue.shift();
        const dropped = terminalById.get(droppedId);
        if (dropped !== undefined) {
          const droppedRequestKey = requestKey(dropped.namespace, dropped.requestId);
          for (const id of dropped.appliedEventIds) eventMemory.delete(id);
          terminalById.delete(droppedId);
          rideIndex.delete(droppedId);
          if (rideIdByRequest.get(droppedRequestKey) === droppedId) {
            rideIdByRequest.delete(droppedRequestKey);
          }
          if (rideIdByAssignment.get(dropped.assignmentId) === droppedId) {
            rideIdByAssignment.delete(dropped.assignmentId);
          }
        }
        counters.droppedTerminal += 1;
      }
      counters.claimReleases += 1;
      if (toState === RIDE_STATES.COMPLETED) counters.completed += 1;
      else if (toState === RIDE_STATES.FAILED) counters.failed += 1;
      else if (toState === RIDE_STATES.CANCELLED) counters.cancelled += 1;
    } else {
      activeByRideId.set(rideId, nextRide);
      rideIndex.set(rideId, nextRide);
    }
    eventMemory.set(eventId, Object.freeze({
      rideId,
      event: rawEvent,
      reason: terminalReason,
      eventId,
      transitionId,
      result,
    }));
    lastTick = tick;
    counters.transitions += 1;
    return result;
  }

  function closeRide(rideIdInput, closeInput) {
    assertLive();
    const rideId = requireBoundedString(
      rideIdInput,
      'closeRide.rideId',
      MAX_RIDE_ID,
      ERROR_REASON.INVALID_ID,
    );
    checkKeys(closeInput, CLOSE_KEYS, 'closeRide options');
    if (!hasOwn(closeInput, 'event')) {
      fail(ERROR_REASON.INVALID_INPUT, 'closeRide options.event is required');
    }
    if (closeInput.event !== RIDE_EVENTS.FAILED && closeInput.event !== RIDE_EVENTS.CANCELLED) {
      fail(ERROR_REASON.INVALID_EVENT, 'Ride close requires FAILED or CANCELLED');
    }
    if (!hasOwn(closeInput, 'eventId')) {
      fail(ERROR_REASON.INVALID_INPUT, 'closeRide options.eventId is required');
    }
    if (!hasOwn(closeInput, 'tick')) {
      fail(ERROR_REASON.INVALID_INPUT, 'closeRide options.tick is required');
    }
    const request = {
      rideId,
      event: closeInput.event,
      eventId: closeInput.eventId,
      tick: closeInput.tick,
    };
    if (hasOwn(closeInput, 'reason')) request.reason = closeInput.reason;
    return applyEvent(request);
  }

  function validateSnapshotRide(raw, path, snapshotTick, seen, tempEventMemory) {
    inspectPlainRecord(raw, path, ERROR_REASON.SNAPSHOT_INVALID);
    for (const key of RIDE_RECORD_KEYS) {
      if (!hasOwn(raw, key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.${key}: is required`);
      }
    }
    for (const key of Object.keys(raw)) {
      if (!RIDE_RECORD_KEYS.includes(key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: unknown field "${key}"`);
      }
    }
    const rideId = requireBoundedString(raw.rideId, `${path}.rideId`, MAX_RIDE_ID, ERROR_REASON.SNAPSHOT_INVALID);
    const namespace = requireBoundedString(
      raw.namespace,
      `${path}.namespace`,
      MAX_NAMESPACE,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const requestId = requireBoundedString(
      raw.requestId,
      `${path}.requestId`,
      MAX_REQUEST_ID,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const assignmentId = requireBoundedString(
      raw.assignmentId,
      `${path}.assignmentId`,
      MAX_ID,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const taxiId = requireBoundedString(raw.taxiId, `${path}.taxiId`, MAX_ID, ERROR_REASON.SNAPSHOT_INVALID);
    requireBoundedString(raw.originZoneId, `${path}.originZoneId`, MAX_ID, ERROR_REASON.SNAPSHOT_INVALID);
    requireBoundedString(raw.destinationZoneId, `${path}.destinationZoneId`, MAX_ID, ERROR_REASON.SNAPSHOT_INVALID);
    requireBoundedString(raw.pickupZoneId, `${path}.pickupZoneId`, MAX_ID, ERROR_REASON.SNAPSHOT_INVALID);
    requireBoundedString(raw.dropoffZoneId, `${path}.dropoffZoneId`, MAX_ID, ERROR_REASON.SNAPSHOT_INVALID);

    let norm;
    try {
      norm = normalizeAssignment(raw.assignment, defaultNamespace);
    } catch (error) {
      if (error instanceof RideFsmError) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.assignment: ${error.message}`);
      }
      throw error;
    }
    if (rideId !== rideFsmId(namespace, requestId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.rideId: does not match namespace/requestId derivation`);
    }
    if (raw.namespace !== norm.namespace
      || raw.requestId !== norm.requestId
      || raw.assignmentId !== norm.assignmentId
      || raw.taxiId !== norm.taxiId
      || raw.originZoneId !== norm.originZoneId
      || raw.destinationZoneId !== norm.destinationZoneId
      || raw.pickupZoneId !== norm.pickupZoneId
      || raw.dropoffZoneId !== norm.dropoffZoneId
      || raw.pickupCostSeconds !== norm.pickupCostSeconds
      || raw.tripCostSeconds !== norm.tripCostSeconds
      || raw.totalCostSeconds !== norm.totalCostSeconds
      || raw.graphVersion !== norm.graphVersion
      || raw.costVersion !== norm.costVersion
      || !deepEqualPlain(raw.pickupRoute, norm.pickupRoute)
      || !deepEqualPlain(raw.tripRoute, norm.tripRoute)
      || !deepEqualPlain(raw.assignment, norm.assignment)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: summary fields do not match the assignment`);
    }

    if (typeof raw.state !== 'string' || !STATE_SET.has(raw.state)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.state: invalid ride state`);
    }
    if (TERMINAL_STATE_SET.has(raw.state)) {
      fail(ERROR_REASON.SNAPSHOT_TERMINAL_RIDE, 'Snapshot contains a terminal ride');
    }
    if (!ACTIVE_STATE_SET.has(raw.state)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.state: expected an active ride state`);
    }
    if (raw.terminal !== false) {
      if (raw.terminal === true) {
        fail(ERROR_REASON.SNAPSHOT_TERMINAL_RIDE, 'Snapshot contains a terminal ride');
      }
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.terminal: expected false`);
    }
    if (raw.terminalReason !== null || raw.releaseReason !== null
      || raw.release !== null || raw.releasedAtTick !== null) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: active ride must not carry terminal release fields`);
    }
    const startedTick = readSnapshotTick(raw.startedTick, `${path}.startedTick`);
    const updatedTick = readSnapshotTick(raw.updatedTick, `${path}.updatedTick`);
    if (startedTick > updatedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.updatedTick: must not precede startedTick`);
    }
    if (updatedTick > snapshotTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.updatedTick: must not exceed snapshot tick`);
    }
    if (norm.assignedTick !== null && startedTick < norm.assignedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.startedTick: must not precede assignment tick`);
    }

    const appliedEventIdsRaw = readDenseArray(
      raw.appliedEventIds,
      `${path}.appliedEventIds`,
      RIDE_FSM_LIMITS.eventsPerRide,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (appliedEventIdsRaw.length === 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.appliedEventIds: must not be empty`);
    }
    const appliedEventIds = [];
    const localEventIds = new Set();
    for (let index = 0; index < appliedEventIdsRaw.length; index += 1) {
      const id = requireBoundedString(
        appliedEventIdsRaw[index],
        `${path}.appliedEventIds[${index}]`,
        MAX_EVENT_ID,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (localEventIds.has(id)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.appliedEventIds: duplicate eventId`);
      }
      localEventIds.add(id);
      appliedEventIds.push(id);
    }
    const historyRaw = readDenseArray(
      raw.history,
      `${path}.history`,
      RIDE_FSM_LIMITS.eventsPerRide,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    if (historyRaw.length !== appliedEventIds.length) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.history: length must match appliedEventIds`);
    }
    if (historyRaw.length === 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.history: must contain the ASSIGNED transition`);
    }
    const history = [];
    let previousState = null;
    let previousTick = null;
    for (let index = 0; index < historyRaw.length; index += 1) {
      const entry = historyRaw[index];
      const entryPath = `${path}.history[${index}]`;
      inspectPlainRecord(entry, entryPath, ERROR_REASON.SNAPSHOT_INVALID);
      for (const key of TRANSITION_KEYS) {
        if (!hasOwn(entry, key)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.${key}: is required`);
        }
      }
      for (const key of Object.keys(entry)) {
        if (!TRANSITION_KEYS.includes(key)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}: unknown field "${key}"`);
        }
      }
      if (entry.rideId !== rideId) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.rideId: mismatch`);
      }
      const eventId = requireBoundedString(
        entry.eventId,
        `${entryPath}.eventId`,
        MAX_EVENT_ID,
        ERROR_REASON.SNAPSHOT_INVALID,
      );
      if (eventId !== appliedEventIds[index]) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.eventId: must match appliedEventIds[${index}]`);
      }
      if (typeof entry.event !== 'string' || !EVENT_SET.has(entry.event)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.event: invalid event`);
      }
      const event = entry.event;
      const entryTick = readSnapshotTick(entry.tick, `${entryPath}.tick`);
      if (entryTick > snapshotTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.tick: must not exceed snapshot tick`);
      }
      if (previousTick !== null && entryTick < previousTick) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.tick: ticks must be non-decreasing`);
      }
      if (entry.release !== null) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.release: active history must not contain a release`);
      }
      const expectedTransitionId = rideTransitionId(rideId, eventId);
      if (entry.transitionId !== expectedTransitionId) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.transitionId: does not match rideId/eventId derivation`);
      }
      let expectedToState;
      let expectedFromState;
      let reason = null;
      if (index === 0) {
        if (event !== RIDE_EVENTS.ASSIGNED) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.event: history must start with ASSIGNED`);
        }
        if (entry.fromState !== null) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.fromState: ASSIGNED must start from null`);
        }
        expectedFromState = null;
        expectedToState = RIDE_STATES.TO_PICKUP;
        if (entry.toState !== expectedToState) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.toState: ASSIGNED must enter TO_PICKUP`);
        }
        if (entry.reason !== null) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.reason: ASSIGNED has no reason`);
        }
        if (entryTick !== startedTick) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.tick: must match startedTick`);
        }
      } else {
        if (event === RIDE_EVENTS.ASSIGNED) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.event: ASSIGNED is creation-only`);
        }
        if (!APPLY_EVENT_SET.has(event)) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.event: invalid transition event`);
        }
        if (entry.fromState !== previousState) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.fromState: broken transition chain`);
        }
        const allowed = RIDE_TRANSITION_TABLE[previousState];
        expectedToState = allowed !== undefined ? allowed[event] : undefined;
        if (expectedToState === undefined) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.event: illegal transition`);
        }
        if (entry.toState !== expectedToState) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.toState: does not match event`);
        }
        expectedFromState = previousState;
        if (event === RIDE_EVENTS.FAILED) {
          if (typeof entry.reason !== 'string' || !FAILURE_REASON_SET.has(entry.reason)) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.reason: invalid failure reason`);
          }
          reason = entry.reason;
        } else if (event === RIDE_EVENTS.CANCELLED) {
          if (typeof entry.reason !== 'string' || !CANCELLATION_REASON_SET.has(entry.reason)) {
            fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.reason: invalid cancellation reason`);
          }
          reason = entry.reason;
        } else if (entry.reason !== null) {
          fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.reason: event does not accept a reason`);
        }
      }
      if (TERMINAL_STATE_SET.has(expectedToState)) {
        fail(ERROR_REASON.SNAPSHOT_TERMINAL_RIDE, 'Snapshot contains a terminal ride');
      }
      if (!ACTIVE_STATE_SET.has(entry.toState)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.toState: not an active state`);
      }
      if (seen.eventIds.has(eventId)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `${entryPath}.eventId: duplicate eventId across snapshot`);
      }
      seen.eventIds.add(eventId);
      const transition = Object.freeze({
        rideId,
        transitionId: expectedTransitionId,
        eventId,
        event,
        fromState: expectedFromState,
        toState: expectedToState,
        reason,
        tick: entryTick,
        release: null,
      });
      history.push(transition);
      previousState = expectedToState;
      previousTick = entryTick;
    }
    if (previousState !== raw.state) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.state: does not match history`);
    }
    if (history.length < 1 || history[0].tick !== startedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.startedTick: mismatch`);
    }
    if (history[history.length - 1].tick !== updatedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.updatedTick: mismatch`);
    }
    if (raw.updatedTick !== updatedTick) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.updatedTick: mismatch`);
    }

    if (seen.rideIds.has(rideId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.rideId: duplicate rideId`);
    }
    const rideRequestKey = requestKey(namespace, requestId);
    if (seen.requestIds.has(rideRequestKey)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.requestId: duplicate requestId`);
    }
    if (seen.assignmentIds.has(assignmentId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.assignmentId: duplicate assignmentId`);
    }
    if (seen.taxiIds.has(taxiId)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}.taxiId: duplicate active taxi ride`);
    }
    seen.rideIds.add(rideId);
    seen.requestIds.add(rideRequestKey);
    seen.assignmentIds.add(assignmentId);
    seen.taxiIds.add(taxiId);

    const built = buildActiveRideRecord(
      norm,
      startedTick,
      updatedTick,
      raw.state,
      history,
      appliedEventIds,
    );
    if (!deepEqualPlain(raw, built)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: ride record is not canonical`);
    }
    for (const transition of built.history) {
      const result = buildTransitionResult(built, transition, false);
      tempEventMemory.set(transition.eventId, Object.freeze({
        rideId: built.rideId,
        event: transition.event,
        reason: transition.reason,
        eventId: transition.eventId,
        transitionId: transition.transitionId,
        result,
      }));
    }
    return built;
  }

  function readSnapshotTick(value, path) {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: expected an integer`);
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(ERROR_REASON.SNAPSHOT_INVALID, `${path}: out of range, expected a non-negative safe integer`);
    }
    return value;
  }

  function restore(snapshotInput) {
    assertLive();
    checkKeys(snapshotInput, SNAPSHOT_KEYS, 'snapshot', {
      unknownReason: ERROR_REASON.SNAPSHOT_INVALID,
      shapeReason: ERROR_REASON.SNAPSHOT_INVALID,
    });
    for (const key of SNAPSHOT_KEYS) {
      if (!hasOwn(snapshotInput, key)) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, `snapshot.${key}: is required`);
      }
    }
    if (snapshotInput.version !== RIDE_FSM_VERSION
      || snapshotInput.schemaVersion !== RIDE_FSM_SCHEMA_VERSION
      || snapshotInput.units !== RIDE_FSM_UNITS) {
      fail(ERROR_REASON.SNAPSHOT_VERSION, 'Unsupported ride snapshot version');
    }
    const snapshotTick = readSnapshotTick(snapshotInput.tick, 'snapshot.tick');
    if (snapshotTick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale ride snapshot tick');
    }
    if (activeByRideId.size > 0 || terminalQueue.length > 0 || rideIndex.size > 0 || eventMemory.size > 0) {
      fail(ERROR_REASON.LIFECYCLE_NOT_EMPTY, 'Ride lifecycle is not empty');
    }
    const rawRides = readDenseArray(
      snapshotInput.rides,
      'snapshot.rides',
      RIDE_FSM_LIMITS.snapshotRides,
      ERROR_REASON.SNAPSHOT_INVALID,
    );
    const tempRides = [];
    const tempEventMemory = new Map();
    const seen = {
      rideIds: new Set(),
      requestIds: new Set(),
      assignmentIds: new Set(),
      taxiIds: new Set(),
      eventIds: new Set(),
    };
    let previousRideId = null;
    for (let index = 0; index < rawRides.length; index += 1) {
      const built = validateSnapshotRide(
        rawRides[index],
        `snapshot.rides[${index}]`,
        snapshotTick,
        seen,
        tempEventMemory,
      );
      if (previousRideId !== null && compareIds(previousRideId, built.rideId) >= 0) {
        fail(ERROR_REASON.SNAPSHOT_INVALID, 'snapshot.rides: must be sorted by rideId without duplicates');
      }
      previousRideId = built.rideId;
      readExactClaim(built);
      tempRides.push(built);
    }

    clearStateStructures();
    for (const ride of tempRides) {
      const rideRequestKey = requestKey(ride.namespace, ride.requestId);
      activeByRideId.set(ride.rideId, ride);
      activeByTaxiId.set(ride.taxiId, ride.rideId);
      activeByRequestId.set(rideRequestKey, ride.rideId);
      activeByAssignmentId.set(ride.assignmentId, ride.rideId);
      rideIndex.set(ride.rideId, ride);
      rideIdByRequest.set(rideRequestKey, ride.rideId);
      rideIdByAssignment.set(ride.assignmentId, ride.rideId);
    }
    for (const [eventId, entry] of tempEventMemory) eventMemory.set(eventId, entry);
    lastTick = snapshotTick;
    zeroCounters();
    return Object.freeze({
      restored: true,
      tick: snapshotTick,
      rides: tempRides.length,
    });
  }

  function snapshot() {
    if (disposed) {
      return Object.freeze({
        version: RIDE_FSM_VERSION,
        schemaVersion: RIDE_FSM_SCHEMA_VERSION,
        units: RIDE_FSM_UNITS,
        tick: 0,
        rides: EMPTY,
      });
    }
    const rides = [...activeByRideId.values()].sort((left, right) => compareIds(left.rideId, right.rideId));
    return Object.freeze({
      version: RIDE_FSM_VERSION,
      schemaVersion: RIDE_FSM_SCHEMA_VERSION,
      units: RIDE_FSM_UNITS,
      tick: lastTick,
      rides: Object.freeze(rides),
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    if (resetInput === undefined) resetInput = {};
    checkKeys(resetInput, RESET_KEYS, 'reset options');
    if (!hasOwn(resetInput, 'tick')) {
      fail(ERROR_REASON.INVALID_INPUT, 'Ride reset tick is required');
    }
    const tick = readTick(resetInput.tick, 'reset tick');
    let preserveStats = false;
    if (hasOwn(resetInput, 'preserveStats')) {
      if (typeof resetInput.preserveStats !== 'boolean') {
        fail(ERROR_REASON.INVALID_INPUT, 'reset options.preserveStats: expected a boolean');
      }
      preserveStats = resetInput.preserveStats;
    }
    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale ride tick');
    }
    const discardedActive = activeByRideId.size;
    const clearedTerminal = terminalQueue.length;
    const clearedEvents = eventMemory.size;
    clearStateStructures();
    lastTick = tick;
    if (!preserveStats) zeroCounters();
    counters.resets += 1;
    counters.discardedActive += discardedActive;
    return Object.freeze({
      tick,
      discardedActive,
      clearedTerminal,
      clearedEvents,
      preserveStats,
    });
  }

  function getRide(rideIdInput) {
    const rideId = requireBoundedString(rideIdInput, 'rideId', MAX_RIDE_ID, ERROR_REASON.INVALID_ID);
    if (disposed) return null;
    return rideIndex.get(rideId) ?? null;
  }

  function activeRides() {
    if (disposed) return EMPTY;
    const rides = [...activeByRideId.values()].sort((left, right) => compareIds(left.rideId, right.rideId));
    return Object.freeze(rides);
  }

  function terminalRides() {
    if (disposed) return EMPTY;
    const rides = [...terminalById.values()].sort((left, right) => compareIds(left.rideId, right.rideId));
    return Object.freeze(rides);
  }

  function listRides() {
    if (disposed) return EMPTY;
    const rides = [...rideIndex.values()].sort((left, right) => compareIds(left.rideId, right.rideId));
    return Object.freeze(rides);
  }

  function rideForTaxi(taxiIdInput) {
    const taxiId = requireBoundedString(taxiIdInput, 'taxiId', MAX_ID, ERROR_REASON.INVALID_ID);
    if (disposed) return null;
    const rideId = activeByTaxiId.get(taxiId);
    if (rideId === undefined) return null;
    return activeByRideId.get(rideId) ?? null;
  }

  function rideForRequest(requestIdInput, namespaceInput) {
    const requestId = requireBoundedString(
      requestIdInput,
      'requestId',
      MAX_REQUEST_ID,
      ERROR_REASON.INVALID_ID,
    );
    if (disposed) return null;
    if (namespaceInput !== undefined) {
      const namespace = requireBoundedString(
        namespaceInput,
        'namespace',
        MAX_NAMESPACE,
        ERROR_REASON.INVALID_ID,
      );
      const rideId = rideIdByRequest.get(requestKey(namespace, requestId));
      return rideId === undefined ? null : (rideIndex.get(rideId) ?? null);
    }
    let match = null;
    for (const ride of rideIndex.values()) {
      if (ride.requestId !== requestId) continue;
      if (match === null || compareIds(ride.rideId, match.rideId) < 0) match = ride;
    }
    return match;
  }

  function history(rideIdInput) {
    const ride = getRide(rideIdInput);
    return ride === null ? null : ride.history;
  }

  function explain(rideIdInput) {
    const ride = getRide(rideIdInput);
    if (ride === null) return null;
    return Object.freeze({
      rideId: ride.rideId,
      state: ride.state,
      terminal: ride.terminal,
      terminalReason: ride.terminalReason,
      releaseReason: ride.releaseReason,
      updatedTick: ride.updatedTick,
      appliedEventIds: ride.appliedEventIds,
      transitions: ride.history,
      release: ride.release,
      assignmentId: ride.assignmentId,
      requestId: ride.requestId,
      taxiId: ride.taxiId,
      pickupZoneId: ride.pickupZoneId,
      dropoffZoneId: ride.dropoffZoneId,
    });
  }

  function stats() {
    if (disposed) {
      return Object.freeze({
        version: RIDE_FSM_VERSION,
        schemaVersion: RIDE_FSM_SCHEMA_VERSION,
        units: RIDE_FSM_UNITS,
        tickHz: RIDE_FSM_TICK_HZ,
        tick: 0,
        disposed: true,
        activeRides: 0,
        retainedTerminalRides: 0,
        knownRides: 0,
        eventMemoryEntries: 0,
        activeCapacity: RIDE_FSM_LIMITS.activeRides,
        retainedTerminalCapacity: RIDE_FSM_LIMITS.retainedTerminalRides,
        eventsPerRideLimit: RIDE_FSM_LIMITS.eventsPerRide,
        droppedTerminal: 0,
        counters: Object.freeze(zeroCountersObject()),
      });
    }
    return Object.freeze({
      version: RIDE_FSM_VERSION,
      schemaVersion: RIDE_FSM_SCHEMA_VERSION,
      units: RIDE_FSM_UNITS,
      tickHz: RIDE_FSM_TICK_HZ,
      tick: lastTick,
      disposed: false,
      activeRides: activeByRideId.size,
      retainedTerminalRides: terminalQueue.length,
      knownRides: rideIndex.size,
      eventMemoryEntries: eventMemory.size,
      activeCapacity: RIDE_FSM_LIMITS.activeRides,
      retainedTerminalCapacity: RIDE_FSM_LIMITS.retainedTerminalRides,
      eventsPerRideLimit: RIDE_FSM_LIMITS.eventsPerRide,
      droppedTerminal: counters.droppedTerminal,
      counters: Object.freeze({ ...counters }),
    });
  }

  function tick() {
    return disposed ? 0 : lastTick;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearStateStructures();
    zeroCounters();
    lastTick = 0;
  }

  const api = {
    version: RIDE_FSM_VERSION,
    schemaVersion: RIDE_FSM_SCHEMA_VERSION,
    units: RIDE_FSM_UNITS,
    tick,
    begin,
    applyEvent,
    closeRide,
    getRide,
    activeRides,
    terminalRides,
    listRides,
    rideForTaxi,
    rideForRequest,
    history,
    explain,
    stats,
    snapshot,
    restore,
    reset,
    dispose,
  };
  return Object.freeze(api);
}
