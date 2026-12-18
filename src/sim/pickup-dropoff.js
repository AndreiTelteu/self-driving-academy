/**
 * Physical pickup/dropoff gates over the real ride lifecycle and service zones.
 *
 * Contract: `createPickupDropoffGates({ lifecycle, serviceZones, tick? })` is a
 * pure `createX` factory. `lifecycle` is the PBI 316 ride FSM port
 * (`getRide(rideId)`, `applyEvent({ rideId, event, eventId, tick })`, optional
 * `tick()`); `serviceZones` is the PBI 313 service-zone port (`zone(zoneId)`,
 * `zones()`). `evaluate(observation)` is the single evaluation function for
 * manual and autonomous control alike; no control-mode field exists and unknown
 * observation fields are rejected.
 *
 * Observation schema: `{ rideId, taxiId, stage, tick, x, z, speedMps }` where
 * `stage` is `PICKUP` or `DROPOFF`, `tick` is the non-negative authoritative
 * 120 Hz tick and `speedMps` is compared by magnitude. One evaluation writes at
 * most one lifecycle event and returns a frozen decision. Closed decision
 * statuses are `PENDING`, `ACCEPTED` and `REJECTED`; closed reasons are
 * `STALE_TICK`, `WRONG_RIDE`, `FOREIGN_VEHICLE`, `RIDE_NOT_ON_TRIP`,
 * `WRONG_ZONE`, `NOT_AT_PICKUP`, `NOT_AT_DROPOFF`, `TOO_FAST` and
 * `NOT_STATIONARY`.
 *
 * Check order: tick freshness -> ride existence -> claimed taxi -> already
 * boarded/completed -> terminal state -> trip state -> zone -> speed -> dwell.
 * The zone test is boundary-inclusive point-in-polygon XZ over the real
 * assignment zone (`ride.pickupZoneId` for pickup, `ride.dropoffZoneId` for
 * dropoff) with no radius around a marker. A missing/malformed/incompatible
 * target zone, or a position inside another real service zone, is `WRONG_ZONE`;
 * a position outside every service zone is `NOT_AT_PICKUP`/`NOT_AT_DROPOFF`.
 * Speed is inside threshold when `|speedMps| <= 0.3` (inclusive). Proof starts
 * at 0 on the first stationary observation in the correct zone, continues only
 * for the same taxi on consecutive ticks with inclusive displacement
 * `<= 0.05 m` and completes at exactly 360 tick intervals (359 insufficient).
 * Leaving the zone, exceeding speed, moving past tolerance, a missing tick or a
 * stale tick resets the proof; a foreign taxi never consumes another ride's
 * proof. Repeating the same observation at the same tick returns the previous
 * decision with `duplicate: true` and no double counting.
 *
 * Event wiring (stable IDs derived from the ride requestId): the first valid
 * stationary observation writes `ARRIVED_PICKUP` (`TO_PICKUP -> PICKUP`) or
 * `ARRIVED_DROPOFF` (`TO_DROPOFF -> DROPOFF`) without completing the stage;
 * after 360 intervals it writes `PICKUP_COMPLETE` (`PICKUP -> TO_DROPOFF`,
 * taxi stays claimed) or `DROPOFF_COMPLETE` (`DROPOFF -> COMPLETED`, exact
 * claim released with `COMPLETED` through the lifecycle). Completion does not
 * mutate ride costs/zones/routes. Completed stages are retained boundedly so
 * later replays return the same transition with `duplicate: true`, no second
 * event/release and no second completion. Lifecycle refusal errors (for example
 * a missing claim at dropoff completion) propagate without committing local
 * proof/completion state.
 *
 * Limits: 64 active proofs, 128 retained boardings/completions for replay, 128
 * cached observations, 256 polygon vertices, 512 code units per identity. The
 * module never releases claims itself on `reset`/`dispose`; `dispose()` is
 * idempotent.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; all returned data is deeply frozen;
 * identical inputs produce identical decisions.
 *
 * Exports: `createPickupDropoffGates()`, `pickupDropoffEventId()`,
 * `PICKUP_DROPOFF_VERSION`, `PICKUP_DROPOFF_SCHEMA_VERSION`,
 * `PICKUP_DROPOFF_UNITS`, `PICKUP_DROPOFF_TICK_HZ`, `PICKUP_DROPOFF_STAGES`,
 * `PICKUP_DROPOFF_STAGE_LIST`, `PICKUP_DROPOFF_RULES`,
 * `PICKUP_DROPOFF_STATUSES`, `PICKUP_DROPOFF_REASONS`,
 * `PICKUP_DROPOFF_EVENT_KINDS`, `PICKUP_DROPOFF_EVENT_NAMES`,
 * `PICKUP_DROPOFF_LIMITS`, `PICKUP_DROPOFF_ERROR_REASONS`,
 * `PickupDropoffError`.
 */
import { deterministicHash } from './autonomy/semantic-map.js';
import { RIDE_STATES } from './ride-fsm.js';
import {
  SERVICE_ZONE_KINDS,
  pointInServiceZone,
  zoneAllowsDropoff,
  zoneAllowsPickup,
} from './service-zones.js';

export const PICKUP_DROPOFF_VERSION = '317-pickup-dropoff-v1';
export const PICKUP_DROPOFF_SCHEMA_VERSION = 1;
export const PICKUP_DROPOFF_UNITS = 'SI';
export const PICKUP_DROPOFF_TICK_HZ = 120;

/** Closed stage vocabulary. */
export const PICKUP_DROPOFF_STAGES = Object.freeze({
  PICKUP: 'PICKUP',
  DROPOFF: 'DROPOFF',
});
export const PICKUP_DROPOFF_STAGE_LIST = Object.freeze(['PICKUP', 'DROPOFF']);

/** Documented provisional service thresholds (120 Hz base, TAXI.md section 7). */
export const PICKUP_DROPOFF_RULES = Object.freeze({
  tickRateHz: PICKUP_DROPOFF_TICK_HZ,
  speedThresholdMps: 0.3,
  dwellTicks: 360,
  displacementToleranceM: 0.05,
});

/** Closed decision statuses. */
export const PICKUP_DROPOFF_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
});

/** Closed refusal/pending reason codes. */
export const PICKUP_DROPOFF_REASONS = Object.freeze({
  STALE_TICK: 'STALE_TICK',
  WRONG_RIDE: 'WRONG_RIDE',
  FOREIGN_VEHICLE: 'FOREIGN_VEHICLE',
  RIDE_NOT_ON_TRIP: 'RIDE_NOT_ON_TRIP',
  WRONG_ZONE: 'WRONG_ZONE',
  NOT_AT_PICKUP: 'NOT_AT_PICKUP',
  NOT_AT_DROPOFF: 'NOT_AT_DROPOFF',
  TOO_FAST: 'TOO_FAST',
  NOT_STATIONARY: 'NOT_STATIONARY',
});

/** Closed gate event roles and lifecycle event names. */
export const PICKUP_DROPOFF_EVENT_KINDS = Object.freeze({
  PICKUP_ARRIVED: 'PICKUP_ARRIVED',
  PICKUP_BOARDED: 'PICKUP_BOARDED',
  DROPOFF_ARRIVED: 'DROPOFF_ARRIVED',
  DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
});
export const PICKUP_DROPOFF_EVENT_NAMES = Object.freeze({
  PICKUP_ARRIVED: 'ARRIVED_PICKUP',
  PICKUP_BOARDED: 'PICKUP_COMPLETE',
  DROPOFF_ARRIVED: 'ARRIVED_DROPOFF',
  DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
});
const EVENT_PREFIX_BY_KIND = Object.freeze({
  PICKUP_ARRIVED: 'pickup-arrived',
  PICKUP_BOARDED: 'pickup-boarded',
  DROPOFF_ARRIVED: 'dropoff-arrived',
  DROPOFF_COMPLETE: 'dropoff-complete',
});

/** Documented bounds and limits. */
export const PICKUP_DROPOFF_LIMITS = Object.freeze({
  tickRateHz: PICKUP_DROPOFF_TICK_HZ,
  maxActiveAttempts: 64,
  maxRetainedCompletions: 128,
  maxObservationCache: 128,
  polygonVertices: 256,
  maxIdentityCodeUnits: 512,
  maxRequestIdCodeUnits: 256,
  maxEventIdCodeUnits: 256,
  maxCoordinateM: 1_000_000,
});

/** Closed domain error reasons carried by `PickupDropoffError`. */
export const PICKUP_DROPOFF_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  INVALID_STAGE: 'INVALID_STAGE',
  INVALID_COORDINATE: 'INVALID_COORDINATE',
  INVALID_SPEED: 'INVALID_SPEED',
  PORT_INVALID: 'PORT_INVALID',
  ACTIVE_ATTEMPT_LIMIT: 'ACTIVE_ATTEMPT_LIMIT',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class PickupDropoffError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'PickupDropoffError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = PICKUP_DROPOFF_ERROR_REASONS;
const STATUS = PICKUP_DROPOFF_STATUSES;
const REASON = PICKUP_DROPOFF_REASONS;
const RULES = PICKUP_DROPOFF_RULES;
const LIMITS = PICKUP_DROPOFF_LIMITS;
const EMPTY = Object.freeze([]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EPSILON = 1e-9;
const STAGE_SET = new Set(PICKUP_DROPOFF_STAGE_LIST);
const REASON_SET = new Set(Object.values(REASON));
const KIND_SET = new Set(SERVICE_ZONE_KINDS);
const STATE_SET = new Set(Object.values(RIDE_STATES));
const TERMINAL_STATES = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.FAILED,
  RIDE_STATES.CANCELLED,
]);
const OPTION_KEYS = Object.freeze(['lifecycle', 'serviceZones', 'tick']);
const OBSERVATION_KEYS = Object.freeze([
  'rideId', 'taxiId', 'stage', 'tick', 'x', 'z', 'speedMps',
]);
const RESET_KEYS = Object.freeze(['tick', 'preserveStats']);
const ARRIVED_STATE_BY_EVENT = Object.freeze({
  ARRIVED_PICKUP: RIDE_STATES.PICKUP,
  PICKUP_COMPLETE: RIDE_STATES.TO_DROPOFF,
  ARRIVED_DROPOFF: RIDE_STATES.DROPOFF,
  DROPOFF_COMPLETE: RIDE_STATES.COMPLETED,
});

function fail(reason, message, details) {
  throw new PickupDropoffError(message, reason, details);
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

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function inspectPlainRecord(value, path, shapeReason) {
  if (!isPlainObject(value)) {
    fail(shapeReason, `${path}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length) {
    fail(shapeReason, `${path}: symbol keys are not allowed`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      fail(shapeReason, `${path}: accessor properties are not allowed`);
    }
    if (!descriptor.enumerable) {
      fail(shapeReason, `${path}: non-enumerable properties are not allowed`);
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

function requireId(value, path, max = LIMITS.maxIdentityCodeUnits) {
  if (typeof value !== 'string') {
    fail(ERROR_REASON.INVALID_ID, `${path}: expected a string`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    fail(ERROR_REASON.INVALID_ID, `${path}: must not be empty`);
  }
  if (value.length > max) {
    fail(ERROR_REASON.INVALID_ID, `${path}: exceeds ${max} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) {
    fail(ERROR_REASON.INVALID_ID, `${path}: control characters are not allowed`);
  }
  return value;
}

function requireTick(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected an integer`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected a non-negative safe integer`);
  }
  return normalizeZero(value);
}

function requireCoordinate(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(ERROR_REASON.INVALID_COORDINATE, `${path}: expected a finite number`);
  }
  if (Math.abs(value) > LIMITS.maxCoordinateM) {
    fail(ERROR_REASON.INVALID_COORDINATE, `${path}: exceeds ${LIMITS.maxCoordinateM} m`);
  }
  return normalizeZero(value);
}

function requireSpeed(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(ERROR_REASON.INVALID_SPEED, `${path}: expected a finite number`);
  }
  return normalizeZero(value);
}

function isValidPolygon(polygon) {
  if (!Array.isArray(polygon)) return false;
  if (polygon.length < 3 || polygon.length > LIMITS.polygonVertices) return false;
  for (const point of polygon) {
    if (!Array.isArray(point) || point.length !== 2) return false;
    if (typeof point[0] !== 'number' || !Number.isFinite(point[0])) return false;
    if (typeof point[1] !== 'number' || !Number.isFinite(point[1])) return false;
  }
  return true;
}

function isWellFormedZone(zone) {
  if (!isPlainObject(zone)) return false;
  if (typeof zone.zoneId !== 'string' || zone.zoneId.length === 0
    || zone.zoneId.length > LIMITS.maxIdentityCodeUnits || CONTROL_CHARS.test(zone.zoneId)) {
    return false;
  }
  if (typeof zone.kind !== 'string' || !KIND_SET.has(zone.kind)) return false;
  if (!Array.isArray(zone.access)) return false;
  return isValidPolygon(zone.polygon);
}

function arrivedStateFor(stage, state) {
  if (state === null || typeof state !== 'string') return false;
  if (stage === PICKUP_DROPOFF_STAGES.PICKUP) {
    return state === RIDE_STATES.PICKUP
      || state === RIDE_STATES.TO_DROPOFF
      || state === RIDE_STATES.DROPOFF
      || state === RIDE_STATES.COMPLETED;
  }
  return state === RIDE_STATES.DROPOFF || state === RIDE_STATES.COMPLETED;
}

function zeroCounters() {
  return {
    observations: 0,
    pending: 0,
    rejected: 0,
    accepted: 0,
    arrivals: 0,
    completions: 0,
    events: 0,
    duplicates: 0,
    droppedRetained: 0,
    resets: 0,
  };
}

/** Stable semantic event ID derived from the ride requestId. */
export function pickupDropoffEventId(kind, requestId) {
  if (typeof kind !== 'string' || !hasOwn(EVENT_PREFIX_BY_KIND, kind)) {
    fail(ERROR_REASON.INVALID_INPUT, 'pickupDropoffEventId: unknown event kind');
  }
  const request = requireId(
    requestId,
    'pickupDropoffEventId.requestId',
    LIMITS.maxRequestIdCodeUnits,
  );
  const prefix = EVENT_PREFIX_BY_KIND[kind];
  const readable = `${prefix}:${request}`;
  if (readable.length <= LIMITS.maxEventIdCodeUnits) return readable;
  const digest = deterministicHash(`${prefix}:${request.length}:${request}`);
  return `${prefix}:${digest}`;
}

/**
 * Create the pure physical pickup/dropoff gates over the ride lifecycle and
 * service-zone ports.
 */
export function createPickupDropoffGates(input) {
  if (!isPlainObject(input)) {
    fail(ERROR_REASON.INVALID_INPUT, 'Pickup/dropoff gate options must be a plain object');
  }
  checkKeys(input, OPTION_KEYS, 'options', { unknownReason: ERROR_REASON.UNKNOWN_OPTION });

  const lifecycle = input.lifecycle;
  if (!isPlainObject(lifecycle)
    || typeof lifecycle.getRide !== 'function'
    || typeof lifecycle.applyEvent !== 'function') {
    fail(
      ERROR_REASON.PORT_INVALID,
      'Pickup/dropoff lifecycle port must expose getRide() and applyEvent()',
    );
  }
  const serviceZones = input.serviceZones;
  if (!isPlainObject(serviceZones)
    || typeof serviceZones.zone !== 'function'
    || typeof serviceZones.zones !== 'function') {
    fail(
      ERROR_REASON.PORT_INVALID,
      'Pickup/dropoff serviceZones port must expose zone() and zones()',
    );
  }

  let initialTick = 0;
  if (input.tick !== undefined) initialTick = requireTick(input.tick, 'options.tick');
  let lifecycleTick = null;
  if (typeof lifecycle.tick === 'function') {
    lifecycleTick = lifecycle.tick();
    if (typeof lifecycleTick !== 'number' || !Number.isSafeInteger(lifecycleTick)
      || lifecycleTick < 0) {
      fail(ERROR_REASON.PORT_INVALID, 'lifecycle.tick() must return a non-negative safe integer');
    }
  }
  let lastTick = Math.max(initialTick, lifecycleTick ?? 0);

  const rawZones = serviceZones.zones();
  if (!Array.isArray(rawZones)) {
    fail(ERROR_REASON.PORT_INVALID, 'serviceZones.zones() must return an array');
  }
  const allZones = [];
  for (const rawZone of rawZones) {
    if (isWellFormedZone(rawZone)) allZones.push(rawZone);
  }
  allZones.sort((left, right) => compareIds(left.zoneId, right.zoneId));
  const allZonesFrozen = Object.freeze(allZones);

  let disposed = false;
  let counters = zeroCounters();
  /** Active proof attempts keyed by `rideId\u0000stage`. */
  const proofs = new Map();
  /** Retained pickup/dropoff completion decisions for replay (FIFO). */
  const retained = new Map();
  /** Bounded last-observation replay cache keyed by `rideId\u0000stage`. */
  const observationCache = new Map();

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Pickup/dropoff gates disposed');
  }

  function keyFor(rideId, stage) {
    return `${rideId}\u0000${stage}`;
  }

  function readLifecycleTick() {
    if (lifecycleTick === null) return null;
    if (typeof lifecycle.tick !== 'function') return lifecycleTick;
    const value = lifecycle.tick();
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      fail(ERROR_REASON.PORT_INVALID, 'lifecycle.tick() must return a non-negative safe integer');
    }
    return value;
  }

  function clearProofIfTaxi(key, taxiId) {
    const proof = proofs.get(key);
    if (proof === undefined) return false;
    if (proof.taxiId !== taxiId) return false;
    proofs.delete(key);
    return true;
  }

  function clearProofFor(key) {
    return proofs.delete(key);
  }

  function makeDecision(fields) {
    const events = Object.freeze([...(fields.events ?? EMPTY)]);
    const transition = fields.transition !== undefined
      ? fields.transition
      : (events.length > 0 ? events[events.length - 1] : null);
    const dwellTicks = fields.dwellTicks ?? 0;
    const dwellRequiredTicks = RULES.dwellTicks;
    const reason = fields.reason ?? null;
    if (reason !== null && !REASON_SET.has(reason)) {
      fail(ERROR_REASON.INVALID_INPUT, `Pickup/dropoff invariant: unknown reason ${reason}`);
    }
    const release = fields.release !== undefined
      ? fields.release
      : (transition !== null && transition.release !== undefined ? transition.release : null);
    return Object.freeze({
      version: PICKUP_DROPOFF_VERSION,
      schemaVersion: PICKUP_DROPOFF_SCHEMA_VERSION,
      status: fields.status,
      reason,
      duplicate: fields.duplicate === true,
      rideId: fields.rideId,
      requestId: fields.requestId ?? null,
      taxiId: fields.taxiId,
      stage: fields.stage,
      state: fields.state ?? null,
      tick: fields.tick,
      zoneId: fields.zoneId ?? null,
      zoneMatched: fields.zoneMatched === true,
      neighborZoneId: fields.neighborZoneId ?? null,
      dwellTicks,
      dwellRequiredTicks,
      dwellRemainingTicks: Math.max(0, dwellRequiredTicks - dwellTicks),
      dwellDurationS: dwellTicks / RULES.tickRateHz,
      arrived: fields.arrived === true,
      completed: fields.completed === true,
      events,
      transition,
      release: release ?? null,
      detail: fields.detail ?? null,
    });
  }

  function storeObservation(key, tick, fingerprint, decision) {
    if (observationCache.has(key)) observationCache.delete(key);
    while (observationCache.size >= LIMITS.maxObservationCache) {
      const oldestKey = observationCache.keys().next().value;
      observationCache.delete(oldestKey);
    }
    observationCache.set(key, Object.freeze({ tick, fingerprint, decision }));
  }

  function storeRetained(key, decision) {
    if (retained.has(key)) retained.delete(key);
    while (retained.size >= LIMITS.maxRetainedCompletions) {
      const oldestKey = retained.keys().next().value;
      retained.delete(oldestKey);
      counters.droppedRetained += 1;
    }
    retained.set(key, Object.freeze({
      key,
      rideId: decision.rideId,
      stage: decision.stage,
      decision,
    }));
  }

  function duplicateDecision(decision) {
    return Object.freeze({ ...decision, duplicate: true });
  }

  function rejectDecision({
    ride = null,
    rideId,
    taxiId,
    stage,
    tick,
    reason,
    zoneId = null,
    zoneMatched = false,
    neighborZoneId = null,
    detail = null,
    advanceTick = true,
    cacheKey = null,
    fingerprint = null,
    clearProof = null,
    arrivalEvents = EMPTY,
    transition = null,
    arrived = null,
  }) {
    if (clearProof !== null) clearProofFor(clearProof);
    const state = ride !== null ? ride.state : null;
    const decision = makeDecision({
      status: STATUS.REJECTED,
      reason,
      duplicate: false,
      rideId,
      requestId: ride !== null && typeof ride.requestId === 'string' ? ride.requestId : null,
      taxiId,
      stage,
      state,
      tick,
      zoneId,
      zoneMatched,
      neighborZoneId,
      dwellTicks: 0,
      arrived: arrived !== null ? arrived : arrivedStateFor(stage, state),
      completed: false,
      events: arrivalEvents,
      transition,
      release: null,
      detail,
    });
    if (advanceTick && tick > lastTick) lastTick = tick;
    counters.observations += 1;
    counters.rejected += 1;
    if (arrivalEvents.length > 0) counters.events += arrivalEvents.length;
    if (cacheKey !== null && fingerprint !== null) {
      storeObservation(cacheKey, tick, fingerprint, decision);
    }
    return decision;
  }

  function resolveTargetZone(rawZoneId, stage) {
    if (typeof rawZoneId !== 'string' || rawZoneId.length === 0
      || rawZoneId.length > LIMITS.maxIdentityCodeUnits || CONTROL_CHARS.test(rawZoneId)) {
      return { ok: false, zoneId: typeof rawZoneId === 'string' ? rawZoneId : null, zone: null, detail: 'ZONE_MISSING' };
    }
    let zone;
    try {
      zone = serviceZones.zone(rawZoneId);
    } catch {
      return { ok: false, zoneId: rawZoneId, zone: null, detail: 'ZONE_LOOKUP_FAILED' };
    }
    if (!isWellFormedZone(zone) || zone.zoneId !== rawZoneId) {
      return { ok: false, zoneId: rawZoneId, zone: null, detail: 'ZONE_MISSING' };
    }
    let allowed = false;
    try {
      allowed = stage === PICKUP_DROPOFF_STAGES.PICKUP
        ? zoneAllowsPickup(zone)
        : zoneAllowsDropoff(zone);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return { ok: false, zoneId: rawZoneId, zone: null, detail: 'ZONE_INCOMPATIBLE' };
    }
    return { ok: true, zoneId: rawZoneId, zone, detail: null };
  }

  function findContainingNeighborZone(x, z, targetZoneId) {
    for (const zone of allZonesFrozen) {
      if (zone.zoneId === targetZoneId) continue;
      if (pointInServiceZone(zone, x, z)) return zone;
    }
    return null;
  }

  function readRide(rideId) {
    const rawRide = lifecycle.getRide(rideId);
    if (rawRide === null || rawRide === undefined) return null;
    if (!isPlainObject(rawRide)) return null;
    if (rawRide.rideId !== rideId) return null;
    if (typeof rawRide.requestId !== 'string' || rawRide.requestId.length === 0
      || rawRide.requestId.length > LIMITS.maxRequestIdCodeUnits
      || CONTROL_CHARS.test(rawRide.requestId)) {
      return null;
    }
    if (typeof rawRide.taxiId !== 'string' || rawRide.taxiId.length === 0
      || rawRide.taxiId.length > LIMITS.maxIdentityCodeUnits
      || CONTROL_CHARS.test(rawRide.taxiId)) {
      return null;
    }
    if (typeof rawRide.state !== 'string' || !STATE_SET.has(rawRide.state)) return null;
    return rawRide;
  }

  function validateObservation(rawObservation) {
    if (!isPlainObject(rawObservation)) {
      fail(ERROR_REASON.INVALID_INPUT, 'observation: expected a plain object');
    }
    checkKeys(rawObservation, OBSERVATION_KEYS, 'observation');
    for (const field of OBSERVATION_KEYS) {
      if (!hasOwn(rawObservation, field)) {
        fail(ERROR_REASON.MISSING_FIELD, `observation.${field}: is required`, { field });
      }
    }
    const rideId = requireId(rawObservation.rideId, 'observation.rideId');
    const taxiId = requireId(rawObservation.taxiId, 'observation.taxiId');
    const tick = requireTick(rawObservation.tick, 'observation.tick');
    if (typeof rawObservation.stage !== 'string' || !STAGE_SET.has(rawObservation.stage)) {
      fail(ERROR_REASON.INVALID_STAGE, 'observation.stage: expected PICKUP or DROPOFF');
    }
    const stage = rawObservation.stage;
    const x = requireCoordinate(rawObservation.x, 'observation.x');
    const z = requireCoordinate(rawObservation.z, 'observation.z');
    const speedMps = requireSpeed(rawObservation.speedMps, 'observation.speedMps');
    const fingerprint = [
      rideId, taxiId, stage, String(tick), String(x), String(z), String(speedMps),
    ].join('\u0000');
    return {
      rideId, taxiId, stage, tick, x, z, speedMps, fingerprint,
    };
  }

  function applyGateEvent(ride, eventName, eventKind, tick) {
    const eventId = pickupDropoffEventId(eventKind, ride.requestId);
    return lifecycle.applyEvent({ rideId: ride.rideId, event: eventName, eventId, tick });
  }

  function stateAfterTransition(transition, eventName, fallbackState) {
    if (transition !== null && typeof transition === 'object') {
      if (typeof transition.state === 'string' && STATE_SET.has(transition.state)) {
        return transition.state;
      }
      if (typeof transition.toState === 'string' && STATE_SET.has(transition.toState)) {
        return transition.toState;
      }
    }
    return ARRIVED_STATE_BY_EVENT[eventName] ?? fallbackState;
  }

  function evaluate(rawObservation) {
    assertLive();
    const observation = validateObservation(rawObservation);
    const {
      rideId, taxiId, stage, tick, x, z, speedMps, fingerprint,
    } = observation;
    const key = keyFor(rideId, stage);

    // 1. Tick freshness against the module's last observed tick and lifecycle.
    if (tick < lastTick) {
      clearProofIfTaxi(key, taxiId);
      return rejectDecision({
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.STALE_TICK,
        advanceTick: false,
        detail: 'MODULE_TICK',
      });
    }
    const authoritativeLifecycleTick = readLifecycleTick();
    if (authoritativeLifecycleTick !== null && tick < authoritativeLifecycleTick) {
      clearProofIfTaxi(key, taxiId);
      return rejectDecision({
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.STALE_TICK,
        advanceTick: false,
        detail: 'LIFECYCLE_TICK',
      });
    }

    // 2. Ride existence.
    const ride = readRide(rideId);
    if (ride === null) {
      return rejectDecision({
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.WRONG_RIDE,
        detail: 'RIDE_UNKNOWN',
      });
    }

    // Tick freshness against the authoritative ride record.
    if (typeof ride.updatedTick === 'number' && Number.isInteger(ride.updatedTick)
      && ride.updatedTick >= 0 && tick < ride.updatedTick) {
      clearProofIfTaxi(key, taxiId);
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.STALE_TICK,
        advanceTick: false,
        detail: 'RIDE_TICK',
      });
    }

    // 3. Claimed taxi ownership.
    if (taxiId !== ride.taxiId) {
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.FOREIGN_VEHICLE,
        detail: 'TAXI_MISMATCH',
      });
    }

    // Same-tick replay/idempotency cache for the exact claimed-taxi observation.
    const cached = observationCache.get(key);
    if (cached !== undefined && cached.tick === tick) {
      if (cached.fingerprint === fingerprint) {
        counters.duplicates += 1;
        return duplicateDecision(cached.decision);
      }
      clearProofFor(key);
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.STALE_TICK,
        advanceTick: false,
        detail: 'CONFLICTING_REPEAT',
      });
    }

    // 4. Already boarded/completed stage replay (before terminal state).
    if (stage === PICKUP_DROPOFF_STAGES.PICKUP
      && (ride.state === RIDE_STATES.TO_DROPOFF
        || ride.state === RIDE_STATES.DROPOFF
        || ride.state === RIDE_STATES.COMPLETED)) {
      const completed = retained.get(key);
      clearProofFor(key);
      if (completed !== undefined) {
        if (tick > lastTick) lastTick = tick;
        counters.duplicates += 1;
        return duplicateDecision(completed.decision);
      }
    } else if (stage === PICKUP_DROPOFF_STAGES.DROPOFF
      && ride.state === RIDE_STATES.COMPLETED) {
      const completed = retained.get(key);
      clearProofFor(key);
      if (completed !== undefined) {
        if (tick > lastTick) lastTick = tick;
        counters.duplicates += 1;
        return duplicateDecision(completed.decision);
      }
    }

    // 5. Terminal state refusal.
    if (ride.terminal === true || TERMINAL_STATES.has(ride.state)) {
      clearProofFor(key);
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.WRONG_RIDE,
        detail: 'RIDE_TERMINAL',
        cacheKey: key,
        fingerprint,
      });
    }

    // 6. Trip state / phase.
    if (stage === PICKUP_DROPOFF_STAGES.DROPOFF) {
      if (ride.state !== RIDE_STATES.TO_DROPOFF && ride.state !== RIDE_STATES.DROPOFF) {
        clearProofFor(key);
        return rejectDecision({
          ride,
          rideId,
          taxiId,
          stage,
          tick,
          reason: REASON.RIDE_NOT_ON_TRIP,
          detail: 'BEFORE_TO_DROPOFF',
          cacheKey: key,
          fingerprint,
        });
      }
    } else if (ride.state !== RIDE_STATES.TO_PICKUP && ride.state !== RIDE_STATES.PICKUP) {
      clearProofFor(key);
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.WRONG_RIDE,
        detail: 'WRONG_PHASE',
        cacheKey: key,
        fingerprint,
      });
    }

    // 7. Real assignment zone compatibility and XZ membership.
    const rawZoneId = stage === PICKUP_DROPOFF_STAGES.PICKUP
      ? ride.pickupZoneId
      : ride.dropoffZoneId;
    const target = resolveTargetZone(rawZoneId, stage);
    if (!target.ok) {
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.WRONG_ZONE,
        zoneId: target.zoneId,
        detail: target.detail,
        clearProof: key,
        cacheKey: key,
        fingerprint,
      });
    }
    if (!pointInServiceZone(target.zone, x, z)) {
      const neighbor = findContainingNeighborZone(x, z, target.zone.zoneId);
      if (neighbor !== null) {
        return rejectDecision({
          ride,
          rideId,
          taxiId,
          stage,
          tick,
          reason: REASON.WRONG_ZONE,
          zoneId: target.zoneId,
          neighborZoneId: neighbor.zoneId,
          detail: 'NEIGHBOR_ZONE',
          clearProof: key,
          cacheKey: key,
          fingerprint,
        });
      }
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: stage === PICKUP_DROPOFF_STAGES.PICKUP
          ? REASON.NOT_AT_PICKUP
          : REASON.NOT_AT_DROPOFF,
        zoneId: target.zoneId,
        detail: 'OUTSIDE_ZONE',
        clearProof: key,
        cacheKey: key,
        fingerprint,
      });
    }

    // 8. Speed threshold (inclusive, magnitude).
    if (Math.abs(speedMps) > RULES.speedThresholdMps + EPSILON) {
      return rejectDecision({
        ride,
        rideId,
        taxiId,
        stage,
        tick,
        reason: REASON.TOO_FAST,
        zoneId: target.zoneId,
        zoneMatched: true,
        detail: 'SPEED_ABOVE_THRESHOLD',
        clearProof: key,
        cacheKey: key,
        fingerprint,
      });
    }

    // 9. Dwell proof (consecutive 120 Hz ticks, same taxi, stationary).
    const previous = proofs.get(key) ?? null;
    let proof;
    let startedNow = false;
    if (previous === null
      || previous.taxiId !== taxiId
      || tick <= previous.lastTick) {
      proof = {
        rideId,
        stage,
        taxiId,
        startedTick: tick,
        lastTick: tick,
        lastX: x,
        lastZ: z,
        dwellTicks: 0,
      };
      startedNow = true;
    } else if (tick === previous.lastTick + 1) {
      const stepDisplacement = Math.hypot(x - previous.lastX, z - previous.lastZ);
      if (stepDisplacement > RULES.displacementToleranceM + EPSILON) {
        proof = {
          rideId,
          stage,
          taxiId,
          startedTick: tick,
          lastTick: tick,
          lastX: x,
          lastZ: z,
          dwellTicks: 0,
        };
        startedNow = true;
      } else {
        proof = {
          rideId,
          stage,
          taxiId,
          startedTick: previous.startedTick,
          lastTick: tick,
          lastX: x,
          lastZ: z,
          dwellTicks: previous.dwellTicks + 1,
        };
      }
    } else {
      // Missing tick(s): reset proof and start again from this observation.
      proof = {
        rideId,
        stage,
        taxiId,
        startedTick: tick,
        lastTick: tick,
        lastX: x,
        lastZ: z,
        dwellTicks: 0,
      };
      startedNow = true;
    }

    if (previous === null && proofs.size >= LIMITS.maxActiveAttempts) {
      fail(
        ERROR_REASON.ACTIVE_ATTEMPT_LIMIT,
        `Pickup/dropoff active attempt limit ${LIMITS.maxActiveAttempts} exceeded`,
      );
    }

    const events = [];
    let arrivalApplied = false;
    let state = ride.state;
    let transition = null;

    if (startedNow && stage === PICKUP_DROPOFF_STAGES.PICKUP
      && ride.state === RIDE_STATES.TO_PICKUP) {
      const applied = applyGateEvent(
        ride,
        PICKUP_DROPOFF_EVENT_NAMES.PICKUP_ARRIVED,
        PICKUP_DROPOFF_EVENT_KINDS.PICKUP_ARRIVED,
        tick,
      );
      events.push(applied);
      transition = applied;
      arrivalApplied = true;
      state = stateAfterTransition(applied, PICKUP_DROPOFF_EVENT_NAMES.PICKUP_ARRIVED, ride.state);
    } else if (startedNow && stage === PICKUP_DROPOFF_STAGES.DROPOFF
      && ride.state === RIDE_STATES.TO_DROPOFF) {
      const applied = applyGateEvent(
        ride,
        PICKUP_DROPOFF_EVENT_NAMES.DROPOFF_ARRIVED,
        PICKUP_DROPOFF_EVENT_KINDS.DROPOFF_ARRIVED,
        tick,
      );
      events.push(applied);
      transition = applied;
      arrivalApplied = true;
      state = stateAfterTransition(applied, PICKUP_DROPOFF_EVENT_NAMES.DROPOFF_ARRIVED, ride.state);
    }

    let completionApplied = false;
    if (proof.dwellTicks >= RULES.dwellTicks) {
      const eventName = stage === PICKUP_DROPOFF_STAGES.PICKUP
        ? PICKUP_DROPOFF_EVENT_NAMES.PICKUP_BOARDED
        : PICKUP_DROPOFF_EVENT_NAMES.DROPOFF_COMPLETE;
      const eventKind = stage === PICKUP_DROPOFF_STAGES.PICKUP
        ? PICKUP_DROPOFF_EVENT_KINDS.PICKUP_BOARDED
        : PICKUP_DROPOFF_EVENT_KINDS.DROPOFF_COMPLETE;
      const applied = applyGateEvent(ride, eventName, eventKind, tick);
      events.push(applied);
      transition = applied;
      completionApplied = true;
      state = stateAfterTransition(applied, eventName, state);
    }

    const decision = makeDecision({
      status: completionApplied ? STATUS.ACCEPTED : STATUS.PENDING,
      reason: completionApplied ? null : REASON.NOT_STATIONARY,
      duplicate: false,
      rideId,
      requestId: ride.requestId,
      taxiId,
      stage,
      state,
      tick,
      zoneId: target.zoneId,
      zoneMatched: true,
      neighborZoneId: null,
      dwellTicks: proof.dwellTicks,
      arrived: arrivedStateFor(stage, state),
      completed: completionApplied,
      events,
      transition,
      release: completionApplied && transition !== null && transition.release !== undefined
        ? transition.release
        : null,
      detail: null,
    });

    // Commit local state only after all lifecycle events succeeded.
    if (completionApplied) {
      proofs.delete(key);
      storeRetained(key, decision);
    } else {
      proofs.set(key, proof);
    }
    storeObservation(key, tick, fingerprint, decision);
    if (tick > lastTick) lastTick = tick;
    counters.observations += 1;
    if (completionApplied) {
      counters.accepted += 1;
      counters.completions += 1;
    } else {
      counters.pending += 1;
    }
    if (arrivalApplied) counters.arrivals += 1;
    counters.events += events.length;
    return decision;
  }

  function getProof(rideIdInput, stageInput) {
    const rideId = requireId(rideIdInput, 'getProof.rideId');
    if (typeof stageInput !== 'string' || !STAGE_SET.has(stageInput)) {
      fail(ERROR_REASON.INVALID_STAGE, 'getProof.stage: expected PICKUP or DROPOFF');
    }
    if (disposed) return null;
    const proof = proofs.get(keyFor(rideId, stageInput));
    if (proof === undefined) return null;
    return Object.freeze({
      rideId: proof.rideId,
      stage: proof.stage,
      taxiId: proof.taxiId,
      startedTick: proof.startedTick,
      lastTick: proof.lastTick,
      dwellTicks: proof.dwellTicks,
      dwellRequiredTicks: RULES.dwellTicks,
      dwellRemainingTicks: Math.max(0, RULES.dwellTicks - proof.dwellTicks),
      dwellDurationS: proof.dwellTicks / RULES.tickRateHz,
      x: proof.lastX,
      z: proof.lastZ,
    });
  }

  function stats() {
    if (disposed) {
      return Object.freeze({
        version: PICKUP_DROPOFF_VERSION,
        schemaVersion: PICKUP_DROPOFF_SCHEMA_VERSION,
        units: PICKUP_DROPOFF_UNITS,
        tickHz: RULES.tickRateHz,
        tick: 0,
        disposed: true,
        activeAttempts: 0,
        retainedCompletions: 0,
        observationCacheEntries: 0,
        maxActiveAttempts: LIMITS.maxActiveAttempts,
        maxRetainedCompletions: LIMITS.maxRetainedCompletions,
        counters: Object.freeze(zeroCounters()),
      });
    }
    return Object.freeze({
      version: PICKUP_DROPOFF_VERSION,
      schemaVersion: PICKUP_DROPOFF_SCHEMA_VERSION,
      units: PICKUP_DROPOFF_UNITS,
      tickHz: RULES.tickRateHz,
      tick: lastTick,
      disposed: false,
      activeAttempts: proofs.size,
      retainedCompletions: retained.size,
      observationCacheEntries: observationCache.size,
      maxActiveAttempts: LIMITS.maxActiveAttempts,
      maxRetainedCompletions: LIMITS.maxRetainedCompletions,
      counters: Object.freeze({ ...counters }),
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    if (resetInput === undefined) resetInput = {};
    checkKeys(resetInput, RESET_KEYS, 'reset options');
    if (!hasOwn(resetInput, 'tick')) {
      fail(ERROR_REASON.MISSING_FIELD, 'reset.tick: is required');
    }
    const tick = requireTick(resetInput.tick, 'reset.tick');
    let preserveStats = false;
    if (hasOwn(resetInput, 'preserveStats')) {
      if (typeof resetInput.preserveStats !== 'boolean') {
        fail(ERROR_REASON.INVALID_INPUT, 'reset options.preserveStats: expected a boolean');
      }
      preserveStats = resetInput.preserveStats;
    }
    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale pickup/dropoff reset tick');
    }
    const authoritativeLifecycleTick = readLifecycleTick();
    if (authoritativeLifecycleTick !== null && tick < authoritativeLifecycleTick) {
      fail(ERROR_REASON.STALE_TICK, 'Stale pickup/dropoff reset tick');
    }
    const clearedAttempts = proofs.size;
    const clearedRetained = retained.size;
    const clearedObservations = observationCache.size;
    proofs.clear();
    retained.clear();
    observationCache.clear();
    lastTick = tick;
    if (!preserveStats) counters = zeroCounters();
    counters.resets += 1;
    return Object.freeze({
      tick,
      clearedAttempts,
      clearedRetained,
      clearedObservations,
      preserveStats,
    });
  }

  function tick() {
    return disposed ? 0 : lastTick;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    proofs.clear();
    retained.clear();
    observationCache.clear();
    lastTick = 0;
    counters = zeroCounters();
  }

  const api = {
    version: PICKUP_DROPOFF_VERSION,
    schemaVersion: PICKUP_DROPOFF_SCHEMA_VERSION,
    units: PICKUP_DROPOFF_UNITS,
    tickHz: RULES.tickRateHz,
    rules: RULES,
    tick,
    evaluate,
    getProof,
    stats,
    reset,
    dispose,
  };
  return Object.freeze(api);
}
