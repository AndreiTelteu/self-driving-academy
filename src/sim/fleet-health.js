/**
 * Pure fleet health: closed external availability facts, idempotent fact
 * journal, deterministic claim/ride release coordination and scenario reset.
 *
 * Invariants: pure ES module; no DOM, renderer, Three.js, wall clock, timers,
 * network or unseeded randomness. Health owns only per-taxi health entries,
 * the bounded factId idempotency memory, the bounded fact journal and
 * counters. Registry, dispatcher, lifecycle, demand and ETA are injected and
 * stay caller-owned. Facts are explicit external truth: health never detects
 * collisions/blocks/immobilization and never infers them from speed, pose or
 * rendering.
 *
 * Ports (explicit integration contracts):
 * - `registry`: fleet registry (`get`, `list`, `state`, `updateState`,
 *   `configuration.profile.versionId` for profile reset).
 * - `dispatcher`: `claim(taxiId)` -> active claim or null, `claims()` -> all
 *   active claims (including claims whose taxi left the registry),
 *   `status(taxiId)`, `setTaxiStatus(taxiId, AVAILABLE|BLOCKED|DAMAGED|OFFLINE)`,
 *   `release(taxiId, reason, tick)` -> released assignment or null,
 *   `reset({ tick, preserveStats })`. Optional `tick()`/`tick` is validated.
 * - `lifecycle`: `tick()` (or numeric `tick` / `snapshot().tick`),
 *   `activeRides()` -> active rides `{ rideId, taxiId, assignmentId }`,
 *   `closeRide(rideId, { event, reason, tick, eventId })` -> closes the ride
 *   terminally and releases the exact claim through the dispatcher, returning
 *   `{ rideId, state: 'FAILED', reason, tick, release }`, and
 *   `reset({ tick, preserveStats })` clearing retained rides/event memory.
 * - `demand` and `eta` (optional): `reset({ preserveStats })`.
 *
 * Facts: each application needs a unique semantic `factId` (<= 200 code
 * units). Replaying the exact same `(taxiId, fact)` with the same `factId`
 * returns the original entry with `duplicate: true`, performs no release and
 * changes nothing. Reusing a `factId` for another taxi or fact throws
 * `Fleet health fact id conflict`. Unknown facts throw without changing state.
 *
 * Exports: version/schema constants, health states/facts/table, limits,
 * violation/reason codes, `FleetHealthError`, helpers `fleetHealthFactEffect`
 * and `createFleetHealth`.
 */

export const FLEET_HEALTH_VERSION = '309-fleet-health-v1';
export const FLEET_HEALTH_SCHEMA_VERSION = 1;

/** Closed availability states published for each taxi. */
export const FLEET_HEALTH_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  BLOCKED: 'BLOCKED',
  DAMAGED: 'DAMAGED',
  OFFLINE: 'OFFLINE',
});
export const FLEET_HEALTH_STATE_LIST = Object.freeze([
  'AVAILABLE',
  'BLOCKED',
  'DAMAGED',
  'OFFLINE',
]);

/** Closed external fact -> state/release/terminal reason table. */
export const FLEET_HEALTH_FACT_TABLE = Object.freeze({
  TRAFFIC_BLOCK: Object.freeze({
    fact: 'TRAFFIC_BLOCK',
    state: 'BLOCKED',
    releaseReason: 'TAXI_BLOCKED',
    terminalReason: 'TAXI_BLOCKED',
  }),
  IMMOBILIZATION: Object.freeze({
    fact: 'IMMOBILIZATION',
    state: 'BLOCKED',
    releaseReason: 'TAXI_BLOCKED',
    terminalReason: 'TAXI_BLOCKED',
  }),
  COLLISION_DAMAGE: Object.freeze({
    fact: 'COLLISION_DAMAGE',
    state: 'DAMAGED',
    releaseReason: 'TAXI_DAMAGED',
    terminalReason: 'TAXI_DAMAGED',
  }),
  RECOVERY: Object.freeze({
    fact: 'RECOVERY',
    state: 'AVAILABLE',
    releaseReason: null,
    terminalReason: null,
  }),
  SERVICE_WITHDRAWN: Object.freeze({
    fact: 'SERVICE_WITHDRAWN',
    state: 'OFFLINE',
    releaseReason: 'TAXI_REMOVED',
    terminalReason: 'TAXI_REMOVED',
  }),
  SERVICE_RETURNED: Object.freeze({
    fact: 'SERVICE_RETURNED',
    state: 'AVAILABLE',
    releaseReason: null,
    terminalReason: null,
  }),
});

export const FLEET_HEALTH_FACT_NAMES = Object.freeze(
  Object.keys(FLEET_HEALTH_FACT_TABLE),
);

/** Dispatch release reasons used by health coordination. */
export const FLEET_HEALTH_RELEASE_REASONS = Object.freeze({
  FAILED: 'FAILED',
  TAXI_BLOCKED: 'TAXI_BLOCKED',
  TAXI_DAMAGED: 'TAXI_DAMAGED',
  TAXI_REMOVED: 'TAXI_REMOVED',
});

/** Closed ride terminal reasons used by health coordination. */
export const FLEET_HEALTH_TERMINAL_REASONS = Object.freeze({
  TAXI_BLOCKED: 'TAXI_BLOCKED',
  TAXI_DAMAGED: 'TAXI_DAMAGED',
  TAXI_REMOVED: 'TAXI_REMOVED',
  SCENARIO_RESET: 'SCENARIO_RESET',
});

/** Closed dispatcher status vocabulary. */
export const FLEET_HEALTH_DISPATCH_STATUSES = Object.freeze([
  'AVAILABLE',
  'ASSIGNED',
  'BLOCKED',
  'DAMAGED',
  'OFFLINE',
]);

/** Scenario reset policy values. */
export const FLEET_HEALTH_RESET_POLICIES = Object.freeze({
  RESET: 'RESET',
  PRESERVE: 'PRESERVE',
});

/** Documented health limits (FLEET.md §8.3). */
export const FLEET_HEALTH_LIMITS = Object.freeze({
  trackedTaxis: 30,
  factJournalEntries: 256,
  retainedFactIds: 1024,
  factIdCodeUnits: 200,
  taxiIdCodeUnits: 256,
});

/** Integrity oracle violation codes returned by `report().violations`. */
export const FLEET_HEALTH_VIOLATIONS = Object.freeze({
  STATUS_MISMATCH: 'STATUS_MISMATCH',
  CLAIMED_UNHEALTHY: 'CLAIMED_UNHEALTHY',
  CLAIM_WITHOUT_VEHICLE: 'CLAIM_WITHOUT_VEHICLE',
  CLAIM_INVALID: 'CLAIM_INVALID',
  CLAIM_LIST_MISMATCH: 'CLAIM_LIST_MISMATCH',
  MULTIPLE_CLAIMS: 'MULTIPLE_CLAIMS',
  RIDE_WITHOUT_VEHICLE: 'RIDE_WITHOUT_VEHICLE',
  RIDE_WITHOUT_CLAIM: 'RIDE_WITHOUT_CLAIM',
  RIDE_INVALID: 'RIDE_INVALID',
  RIDE_UNHEALTHY: 'RIDE_UNHEALTHY',
  MULTIPLE_ACTIVE_RIDES: 'MULTIPLE_ACTIVE_RIDES',
});

/** Closed refusal/error reason codes. */
export const FLEET_HEALTH_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  PORT_INVALID: 'PORT_INVALID',
  TAXI_ID_INVALID: 'TAXI_ID_INVALID',
  TAXI_ID_TOO_LONG: 'TAXI_ID_TOO_LONG',
  UNKNOWN_TAXI: 'UNKNOWN_TAXI',
  NOT_TAXI: 'NOT_TAXI',
  UNKNOWN_FACT: 'UNKNOWN_FACT',
  FACT_ID_INVALID: 'FACT_ID_INVALID',
  FACT_ID_TOO_LONG: 'FACT_ID_TOO_LONG',
  FACT_ID_CONFLICT: 'FACT_ID_CONFLICT',
  TICK_INVALID: 'TICK_INVALID',
  STALE_TICK: 'STALE_TICK',
  HEALTH_CAPACITY: 'HEALTH_CAPACITY',
  CLAIM_INVALID: 'CLAIM_INVALID',
  CLAIM_MISSING: 'CLAIM_MISSING',
  CLAIM_MISMATCH: 'CLAIM_MISMATCH',
  MULTIPLE_ACTIVE_RIDES: 'MULTIPLE_ACTIVE_RIDES',
  RIDE_INVALID: 'RIDE_INVALID',
  LIFECYCLE_CLOSE_INVALID: 'LIFECYCLE_CLOSE_INVALID',
  CLAIM_RELEASE_FAILED: 'CLAIM_RELEASE_FAILED',
  CLAIM_RELEASE_MISSING: 'CLAIM_RELEASE_MISSING',
  PROFILE_RESET_FAILED: 'PROFILE_RESET_FAILED',
  PLAYER_VEHICLE_INVALID: 'PLAYER_VEHICLE_INVALID',
  INVALID_STATS_POLICY: 'INVALID_STATS_POLICY',
  INVALID_PROFILES_POLICY: 'INVALID_PROFILES_POLICY',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class FleetHealthError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'FleetHealthError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

function fail(reason, message, details) {
  throw new FleetHealthError(message, reason, details);
}

const STATE_SET = new Set(FLEET_HEALTH_STATE_LIST);
const FACT_NAME_SET = new Set(FLEET_HEALTH_FACT_NAMES);
const RESET_POLICY_SET = new Set(Object.values(FLEET_HEALTH_RESET_POLICIES));
const DISPATCH_STATUS_SET = new Set(FLEET_HEALTH_DISPATCH_STATUSES);
const OPTION_FIELDS = new Set(['dispatcher', 'lifecycle', 'demand', 'eta', 'registry', 'playerVehicleId']);
const RESET_FIELDS = new Set(['tick', 'stats', 'profiles']);
const FACT_OPTION_FIELDS = new Set(['factId', 'tick']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFunction(value) {
  return typeof value === 'function';
}

function readNonEmptyString(value, reason, message) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(reason, message);
  return value;
}

function readTaxiId(value) {
  const text = readNonEmptyString(
    value,
    FLEET_HEALTH_REASONS.TAXI_ID_INVALID,
    'Fleet health taxiId must be a non-empty string',
  );
  if (text.length > FLEET_HEALTH_LIMITS.taxiIdCodeUnits) {
    fail(FLEET_HEALTH_REASONS.TAXI_ID_TOO_LONG, 'Fleet health taxiId exceeds length limit');
  }
  return text;
}

function readFactId(value) {
  const text = readNonEmptyString(
    value,
    FLEET_HEALTH_REASONS.FACT_ID_INVALID,
    'Fleet health factId must be a non-empty string',
  );
  if (text.length > FLEET_HEALTH_LIMITS.factIdCodeUnits) {
    fail(FLEET_HEALTH_REASONS.FACT_ID_TOO_LONG, 'Fleet health factId exceeds length limit');
  }
  return text;
}

function readFact(value) {
  if (typeof value !== 'string' || !FACT_NAME_SET.has(value)) {
    fail(FLEET_HEALTH_REASONS.UNKNOWN_FACT, 'Unknown fleet health fact');
  }
  return value;
}

function readTickNumber(value, reason, message) {
  if (typeof value !== 'number' || !Number.isFinite(value)
    || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, message);
  }
  return value;
}

function readResetTick(value) {
  return readTickNumber(
    value,
    FLEET_HEALTH_REASONS.TICK_INVALID,
    'Fleet health tick must be a non-negative safe integer',
  );
}

function readPlayerVehicleId(value) {
  if (value === null || value === undefined) return null;
  const text = readNonEmptyString(
    value,
    FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID,
    'Fleet health playerVehicleId must be null or a non-empty string',
  );
  if (text.length > FLEET_HEALTH_LIMITS.taxiIdCodeUnits) {
    fail(FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID, 'Fleet health playerVehicleId exceeds length limit');
  }
  return text;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function readObjectFields(value, allowed, reason, message) {
  if (!isRecord(value)) fail(reason, message);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(reason, message);
  }
  return value;
}

function requirePortMethod(port, label, method) {
  if (!isRecord(port) || !isFunction(port[method])) {
    fail(
      FLEET_HEALTH_REASONS.PORT_INVALID,
      `Fleet health ${label} port must expose ${method}()`,
    );
  }
}

function validatePorts(options) {
  const registry = options.registry;
  if (!isRecord(registry)) {
    fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health requires a registry port');
  }
  for (const method of ['get', 'list', 'state', 'updateState']) {
    requirePortMethod(registry, 'registry', method);
  }
  const dispatcher = options.dispatcher;
  if (!isRecord(dispatcher)) {
    fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health requires a dispatcher port');
  }
  for (const method of ['claim', 'claims', 'status', 'setTaxiStatus', 'release', 'reset']) {
    requirePortMethod(dispatcher, 'dispatcher', method);
  }
  const lifecycle = options.lifecycle;
  if (!isRecord(lifecycle)) {
    fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health requires a lifecycle port');
  }
  for (const method of ['activeRides', 'closeRide', 'reset']) {
    requirePortMethod(lifecycle, 'lifecycle', method);
  }
  const hasTickAccessor = isFunction(lifecycle.tick)
    || (hasOwn(lifecycle, 'tick') && typeof lifecycle.tick === 'number')
    || isFunction(lifecycle.snapshot);
  if (!hasTickAccessor) {
    fail(
      FLEET_HEALTH_REASONS.PORT_INVALID,
      'Fleet health lifecycle port must expose tick() or snapshot()',
    );
  }
  let demand = null;
  if (options.demand !== undefined && options.demand !== null) {
    if (!isRecord(options.demand)) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health demand port is invalid');
    }
    requirePortMethod(options.demand, 'demand', 'reset');
    demand = options.demand;
  }
  let eta = null;
  if (options.eta !== undefined && options.eta !== null) {
    if (!isRecord(options.eta)) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health eta port is invalid');
    }
    requirePortMethod(options.eta, 'eta', 'reset');
    eta = options.eta;
  }
  return {
    registry,
    dispatcher,
    lifecycle,
    demand,
    eta,
    playerVehicleId: readPlayerVehicleId(options.playerVehicleId),
  };
}

function parseFactOptions(options) {
  readObjectFields(
    options,
    FACT_OPTION_FIELDS,
    FLEET_HEALTH_REASONS.UNKNOWN_OPTION,
    'Fleet health fact options must be { factId, tick }',
  );
  if (!hasOwn(options, 'factId')) {
    fail(FLEET_HEALTH_REASONS.FACT_ID_INVALID, 'Fleet health factId is required');
  }
  if (!hasOwn(options, 'tick')) {
    fail(FLEET_HEALTH_REASONS.TICK_INVALID, 'Fleet health tick is required');
  }
  return Object.freeze({
    factId: readFactId(options.factId),
    tick: readResetTick(options.tick),
  });
}

function parseResetOptions(options) {
  const data = readObjectFields(
    options,
    RESET_FIELDS,
    FLEET_HEALTH_REASONS.INVALID_INPUT,
    'Fleet health reset options must be { tick, stats, profiles }',
  );
  if (!hasOwn(data, 'tick')) {
    fail(FLEET_HEALTH_REASONS.TICK_INVALID, 'Fleet health reset tick is required');
  }
  const tick = readResetTick(data.tick);
  const statsPolicy = hasOwn(data, 'stats') ? data.stats : FLEET_HEALTH_RESET_POLICIES.RESET;
  if (typeof statsPolicy !== 'string' || !RESET_POLICY_SET.has(statsPolicy)) {
    fail(
      FLEET_HEALTH_REASONS.INVALID_STATS_POLICY,
      'Fleet health reset stats policy must be RESET or PRESERVE',
    );
  }
  const profilesPolicy = hasOwn(data, 'profiles') ? data.profiles : FLEET_HEALTH_RESET_POLICIES.RESET;
  if (typeof profilesPolicy !== 'string' || !RESET_POLICY_SET.has(profilesPolicy)) {
    fail(
      FLEET_HEALTH_REASONS.INVALID_PROFILES_POLICY,
      'Fleet health reset profiles policy must be RESET or PRESERVE',
    );
  }
  return Object.freeze({ tick, statsPolicy, profilesPolicy });
}

/** Return the frozen fact effect for a closed fact name or throw UNKNOWN_FACT. */
export function fleetHealthFactEffect(fact) {
  const name = readFact(fact);
  return FLEET_HEALTH_FACT_TABLE[name];
}

function stableHashHex(text) {
  // Two independent FNV-1a passes with fixed offsets (64-bit hex total).
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

function healthCloseEventId(rideId) {
  const suffix = rideId.length <= 200 ? rideId : `h-${stableHashHex(rideId)}`;
  return `health-close:${suffix}`;
}

/**
 * Create the pure fleet health coordinator over explicit ports.
 */
export function createFleetHealth(input) {
  if (!isRecord(input)) {
    fail(FLEET_HEALTH_REASONS.INVALID_INPUT, 'Fleet health options must be a plain object');
  }
  for (const key of Object.keys(input)) {
    if (!OPTION_FIELDS.has(key)) {
      fail(FLEET_HEALTH_REASONS.UNKNOWN_OPTION, 'Fleet health options must be a plain object');
    }
  }
  const options = validatePorts(input);
  const {
    registry,
    dispatcher,
    lifecycle,
    demand,
    eta,
  } = options;
  let playerVehicleId = options.playerVehicleId;
  let disposed = false;
  let lastTick = 0;
  const healthEntries = new Map();
  const factMemory = new Map();
  const journal = [];
  const counters = {
    factsApplied: 0,
    claimsReleased: 0,
    ridesClosed: 0,
    droppedFactIds: 0,
    droppedJournalEntries: 0,
  };

  function assertLive() {
    if (disposed) fail(FLEET_HEALTH_REASONS.DISPOSED, 'Fleet health disposed');
  }

  function zeroCounters() {
    counters.factsApplied = 0;
    counters.claimsReleased = 0;
    counters.ridesClosed = 0;
    counters.droppedFactIds = 0;
    counters.droppedJournalEntries = 0;
  }

  function readPortTick(port, label, required) {
    if (port === null || port === undefined) return null;
    const tickAccessor = port.tick;
    if (isFunction(tickAccessor)) {
      const value = tickAccessor.call(port);
      return readTickNumber(
        value,
        FLEET_HEALTH_REASONS.PORT_INVALID,
        `Fleet health ${label} tick is invalid`,
      );
    }
    if (hasOwn(port, 'tick') && typeof tickAccessor === 'number') {
      return readTickNumber(
        tickAccessor,
        FLEET_HEALTH_REASONS.PORT_INVALID,
        `Fleet health ${label} tick is invalid`,
      );
    }
    if (isFunction(port.snapshot)) {
      const snapshot = port.snapshot();
      if (!isRecord(snapshot)) {
        fail(FLEET_HEALTH_REASONS.PORT_INVALID, `Fleet health ${label} snapshot is invalid`);
      }
      return readTickNumber(
        snapshot.tick,
        FLEET_HEALTH_REASONS.PORT_INVALID,
        `Fleet health ${label} tick is invalid`,
      );
    }
    if (required) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, `Fleet health ${label} tick is required`);
    }
    return null;
  }

  function currentState(taxiId) {
    const record = healthEntries.get(taxiId);
    return record === undefined ? FLEET_HEALTH_STATES.AVAILABLE : record.state;
  }

  function readClaim(claim, expectedTaxiId) {
    if (claim === null || claim === undefined) return null;
    if (!isRecord(claim)) {
      fail(FLEET_HEALTH_REASONS.CLAIM_INVALID, 'Fleet health dispatch claim must be an object');
    }
    const assignmentId = readNonEmptyString(
      claim.assignmentId,
      FLEET_HEALTH_REASONS.CLAIM_INVALID,
      'Fleet health dispatch claim assignmentId must be a non-empty string',
    );
    if (hasOwn(claim, 'taxiId') && claim.taxiId !== undefined && claim.taxiId !== null) {
      const claimTaxiId = readTaxiId(claim.taxiId);
      if (claimTaxiId !== expectedTaxiId) {
        fail(FLEET_HEALTH_REASONS.CLAIM_MISMATCH, 'Fleet health dispatch claim taxiId mismatch');
      }
    }
    return Object.freeze({ assignmentId, taxiId: expectedTaxiId });
  }

  function claimForTaxi(taxiId) {
    return readClaim(dispatcher.claim(taxiId), taxiId);
  }

  function readClaimsList() {
    const raw = dispatcher.claims();
    if (!Array.isArray(raw)) {
      fail(FLEET_HEALTH_REASONS.CLAIM_INVALID, 'Fleet health dispatcher claims() must return an array');
    }
    const claims = [];
    const seenTaxi = new Set();
    for (let index = 0; index < raw.length; index += 1) {
      if (!hasOwn(raw, index)) {
        fail(FLEET_HEALTH_REASONS.CLAIM_INVALID, 'Fleet health dispatcher claims() must be dense');
      }
      const claim = raw[index];
      if (!isRecord(claim)) {
        fail(FLEET_HEALTH_REASONS.CLAIM_INVALID, 'Fleet health dispatch claim must be an object');
      }
      const taxiId = readTaxiId(claim.taxiId);
      const assignmentId = readNonEmptyString(
        claim.assignmentId,
        FLEET_HEALTH_REASONS.CLAIM_INVALID,
        'Fleet health dispatch claim assignmentId must be a non-empty string',
      );
      if (seenTaxi.has(taxiId)) {
        fail(FLEET_HEALTH_REASONS.CLAIM_INVALID, 'Fleet health dispatch has multiple claims for one taxi');
      }
      seenTaxi.add(taxiId);
      claims.push(Object.freeze({ assignmentId, taxiId }));
    }
    claims.sort((left, right) => {
      if (left.taxiId !== right.taxiId) return left.taxiId < right.taxiId ? -1 : 1;
      if (left.assignmentId !== right.assignmentId) {
        return left.assignmentId < right.assignmentId ? -1 : 1;
      }
      return 0;
    });
    return Object.freeze(claims);
  }

  function readActiveRidesList() {
    const raw = lifecycle.activeRides();
    if (!Array.isArray(raw)) {
      fail(FLEET_HEALTH_REASONS.RIDE_INVALID, 'Fleet health lifecycle activeRides() must return an array');
    }
    const rides = [];
    const seenRide = new Set();
    for (let index = 0; index < raw.length; index += 1) {
      if (!hasOwn(raw, index)) {
        fail(FLEET_HEALTH_REASONS.RIDE_INVALID, 'Fleet health lifecycle activeRides() must be dense');
      }
      const ride = raw[index];
      if (!isRecord(ride)) {
        fail(FLEET_HEALTH_REASONS.RIDE_INVALID, 'Fleet health active ride must be an object');
      }
      const rideId = readNonEmptyString(
        ride.rideId,
        FLEET_HEALTH_REASONS.RIDE_INVALID,
        'Fleet health active ride rideId must be a non-empty string',
      );
      const taxiId = readTaxiId(ride.taxiId);
      const assignmentId = readNonEmptyString(
        ride.assignmentId,
        FLEET_HEALTH_REASONS.RIDE_INVALID,
        'Fleet health active ride assignmentId must be a non-empty string',
      );
      if (seenRide.has(rideId)) {
        fail(FLEET_HEALTH_REASONS.RIDE_INVALID, 'Fleet health lifecycle has duplicate active rideId');
      }
      seenRide.add(rideId);
      rides.push(Object.freeze({ rideId, taxiId, assignmentId }));
    }
    rides.sort((left, right) => (left.rideId < right.rideId ? -1 : left.rideId > right.rideId ? 1 : 0));
    return Object.freeze(rides);
  }

  function assertRegisteredTaxi(taxiId) {
    const vehicle = registry.get(taxiId);
    if (vehicle === undefined || vehicle === null) {
      fail(FLEET_HEALTH_REASONS.UNKNOWN_TAXI, 'Unknown fleet taxi');
    }
    if (vehicle.driverKind !== 'TAXI') {
      fail(FLEET_HEALTH_REASONS.NOT_TAXI, 'Fleet vehicle is not a taxi');
    }
    return vehicle;
  }

  function publishHealthStatus(taxiId, targetState) {
    const status = dispatcher.status(taxiId);
    if (status === targetState) return;
    if (status !== null && status !== undefined
      && (typeof status !== 'string' || !DISPATCH_STATUS_SET.has(status))) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health dispatcher status is invalid');
    }
    dispatcher.setTaxiStatus(taxiId, targetState);
  }

  function releaseClaimDirect(taxiId, claim, reason, tick) {
    const released = dispatcher.release(taxiId, reason, tick);
    if (!isRecord(released)) {
      fail(FLEET_HEALTH_REASONS.CLAIM_RELEASE_FAILED, 'Fleet health dispatch claim release failed');
    }
    if (hasOwn(released, 'assignmentId')
      && released.assignmentId !== undefined
      && released.assignmentId !== claim.assignmentId) {
      fail(FLEET_HEALTH_REASONS.CLAIM_RELEASE_FAILED, 'Fleet health released assignment mismatch');
    }
    if (hasOwn(released, 'taxiId')
      && released.taxiId !== undefined
      && released.taxiId !== taxiId) {
      fail(FLEET_HEALTH_REASONS.CLAIM_RELEASE_FAILED, 'Fleet health released taxiId mismatch');
    }
    if (dispatcher.claim(taxiId) !== null && dispatcher.claim(taxiId) !== undefined) {
      fail(FLEET_HEALTH_REASONS.CLAIM_RELEASE_MISSING, 'Fleet health dispatch claim still present after release');
    }
    return isNonEmptyString(released.assignmentId) ? released.assignmentId : claim.assignmentId;
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function closeRideThroughLifecycle(taxiId, ride, claim, terminalReason, tick) {
    const eventId = healthCloseEventId(ride.rideId);
    const result = lifecycle.closeRide(ride.rideId, {
      event: 'FAILED',
      reason: terminalReason,
      tick,
      eventId,
    });
    if (!isRecord(result)) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle close returned no result');
    }
    if (hasOwn(result, 'rideId') && result.rideId !== ride.rideId) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle closed wrong ride');
    }
    if (result.state !== 'FAILED') {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle close state must be FAILED');
    }
    if (result.reason !== terminalReason) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle close reason mismatch');
    }
    if (hasOwn(result, 'tick') && result.tick !== tick) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle close tick mismatch');
    }
    const release = result.release;
    if (!isRecord(release)) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle close returned no release');
    }
    if (hasOwn(release, 'assignmentId')
      && release.assignmentId !== undefined
      && release.assignmentId !== claim.assignmentId) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle release assignment mismatch');
    }
    if (hasOwn(release, 'taxiId')
      && release.taxiId !== undefined
      && release.taxiId !== taxiId) {
      fail(FLEET_HEALTH_REASONS.LIFECYCLE_CLOSE_INVALID, 'Fleet health lifecycle release taxiId mismatch');
    }
    const remaining = dispatcher.claim(taxiId);
    if (remaining !== null && remaining !== undefined) {
      fail(FLEET_HEALTH_REASONS.CLAIM_RELEASE_MISSING, 'Fleet health dispatch claim still present after ride close');
    }
    return isNonEmptyString(release.assignmentId) ? release.assignmentId : claim.assignmentId;
  }

  function readConfiguredProfileVersion() {
    const configuration = registry.configuration;
    const profile = isRecord(configuration) ? configuration.profile : null;
    if (!isRecord(profile) || !isNonEmptyString(profile.versionId)) {
      fail(
        FLEET_HEALTH_REASONS.PROFILE_RESET_FAILED,
        'Fleet registry has no configured common profile version',
      );
    }
    return profile.versionId;
  }

  function validateTickFreshness(tick) {
    if (tick < lastTick) {
      fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
    }
    const lifecycleTick = readPortTick(lifecycle, 'lifecycle', true);
    if (tick < lifecycleTick) {
      fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
    }
    const dispatcherTick = readPortTick(dispatcher, 'dispatcher', false);
    if (dispatcherTick !== null && tick < dispatcherTick) {
      fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
    }
    if (demand !== null) {
      const demandTick = readPortTick(demand, 'demand', false);
      if (demandTick !== null && tick < demandTick) {
        fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
      }
    }
    if (eta !== null) {
      const etaTick = readPortTick(eta, 'eta', false);
      if (etaTick !== null && tick < etaTick) {
        fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
      }
    }
  }

  function rememberFact(factId, record) {
    if (factMemory.size >= FLEET_HEALTH_LIMITS.retainedFactIds) {
      const oldest = factMemory.keys().next().value;
      factMemory.delete(oldest);
      counters.droppedFactIds += 1;
    }
    factMemory.set(factId, record);
  }

  function appendJournal(entry) {
    if (journal.length >= FLEET_HEALTH_LIMITS.factJournalEntries) {
      journal.shift();
      counters.droppedJournalEntries += 1;
    }
    journal.push(entry);
  }

  function applyFact(taxiId, fact, applyOptions) {
    assertLive();
    const id = readTaxiId(taxiId);
    const factName = readFact(fact);
    const { factId, tick } = parseFactOptions(applyOptions);

    const remembered = factMemory.get(factId);
    if (remembered !== undefined) {
      if (remembered.taxiId !== id || remembered.fact !== factName) {
        fail(FLEET_HEALTH_REASONS.FACT_ID_CONFLICT, 'Fleet health fact id conflict');
      }
      return Object.freeze({ ...remembered.entry, duplicate: true });
    }

    assertRegisteredTaxi(id);
    validateTickFreshness(tick);
    const registryState = registry.state(id);
    if (!isRecord(registryState)) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health registry state is missing');
    }
    if (tick < readResetTick(registryState.tick)) {
      fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
    }
    if (!healthEntries.has(id) && healthEntries.size >= FLEET_HEALTH_LIMITS.trackedTaxis) {
      fail(FLEET_HEALTH_REASONS.HEALTH_CAPACITY, 'Fleet health tracked taxi capacity');
    }

    const effect = FLEET_HEALTH_FACT_TABLE[factName];
    const previousState = currentState(id);
    const claim = claimForTaxi(id);
    let activeRide = null;
    if (effect.terminalReason !== null) {
      const rides = readActiveRidesList().filter((ride) => ride.taxiId === id);
      if (rides.length > 1) {
        fail(FLEET_HEALTH_REASONS.MULTIPLE_ACTIVE_RIDES, 'Fleet health taxi has multiple active rides');
      }
      activeRide = rides.length === 1 ? rides[0] : null;
      if (activeRide !== null) {
        if (claim === null) {
          fail(FLEET_HEALTH_REASONS.CLAIM_MISSING, 'Fleet health active ride has no dispatch claim');
        }
        if (claim.assignmentId !== activeRide.assignmentId) {
          fail(FLEET_HEALTH_REASONS.CLAIM_MISMATCH, 'Fleet health active ride claim mismatch');
        }
      }
    }

    let rideClosed = false;
    let rideId = null;
    let claimReleased = false;
    let releaseReason = null;
    let releasedAssignmentId = null;

    if (effect.terminalReason !== null && activeRide !== null) {
      releasedAssignmentId = closeRideThroughLifecycle(
        id,
        activeRide,
        claim,
        effect.terminalReason,
        tick,
      );
      rideClosed = true;
      rideId = activeRide.rideId;
      claimReleased = true;
      releaseReason = FLEET_HEALTH_RELEASE_REASONS.FAILED;
      publishHealthStatus(id, effect.state);
    } else if (effect.terminalReason !== null && claim !== null) {
      releasedAssignmentId = releaseClaimDirect(id, claim, effect.releaseReason, tick);
      claimReleased = true;
      releaseReason = effect.releaseReason;
      publishHealthStatus(id, effect.state);
    } else if (claim === null) {
      publishHealthStatus(id, effect.state);
    }

    const entry = Object.freeze({
      duplicate: false,
      taxiId: id,
      fact: factName,
      factId,
      tick,
      previousState,
      state: effect.state,
      reason: effect.releaseReason,
      releaseReason,
      releasedAssignmentId,
      claimReleased,
      rideClosed,
      rideId,
      changed: previousState !== effect.state,
    });
    healthEntries.set(id, Object.freeze({
      taxiId: id,
      state: effect.state,
      tick,
      fact: factName,
      factId,
      reason: effect.releaseReason,
    }));
    rememberFact(factId, Object.freeze({ taxiId: id, fact: factName, entry }));
    appendJournal(entry);
    counters.factsApplied += 1;
    if (claimReleased) counters.claimsReleased += 1;
    if (rideClosed) counters.ridesClosed += 1;
    lastTick = tick;
    return entry;
  }

  function state(taxiId) {
    const id = readTaxiId(taxiId);
    if (disposed) return FLEET_HEALTH_STATES.AVAILABLE;
    return currentState(id);
  }

  function entry(taxiId) {
    const id = readTaxiId(taxiId);
    if (disposed) return null;
    return healthEntries.get(id) ?? null;
  }

  function playerVehicleIdValue() {
    return playerVehicleId;
  }

  function setPlayerVehicleId(value) {
    assertLive();
    if (value !== null && value !== undefined) {
      const id = readNonEmptyString(
        value,
        FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID,
        'Fleet health playerVehicleId must be null or a non-empty string',
      );
      if (id.length > FLEET_HEALTH_LIMITS.taxiIdCodeUnits) {
        fail(FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID, 'Fleet health playerVehicleId exceeds length limit');
      }
      playerVehicleId = id;
    } else {
      playerVehicleId = null;
    }
    return playerVehicleId;
  }

  function computeAvailableTaxis() {
    if (disposed) return Object.freeze([]);
    const vehicles = registry.list();
    if (!Array.isArray(vehicles)) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health registry list() must return an array');
    }
    const available = [];
    for (const vehicle of vehicles) {
      if (!isRecord(vehicle) || vehicle.driverKind !== 'TAXI') continue;
      const id = readTaxiId(vehicle.vehicleId);
      if (currentState(id) !== FLEET_HEALTH_STATES.AVAILABLE) continue;
      if (playerVehicleId !== null && id === playerVehicleId) continue;
      const registryState = registry.state(id);
      if (!isRecord(registryState) || registryState.controlMode !== 'AUTO') continue;
      if (claimForTaxi(id) !== null) continue;
      if (dispatcher.status(id) !== FLEET_HEALTH_STATES.AVAILABLE) continue;
      available.push(id);
    }
    available.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.freeze(available);
  }

  function stats() {
    return Object.freeze({ ...counters });
  }

  function journalEntries() {
    if (disposed) return Object.freeze([]);
    return Object.freeze(journal.slice());
  }

  function buildViolations() {
    const violations = [];
    const add = (code, taxiId = null, rideId = null, assignmentId = null) => {
      violations.push(Object.freeze({ code, taxiId, rideId, assignmentId }));
    };
    const vehicles = registry.list();
    if (!Array.isArray(vehicles)) {
      add(FLEET_HEALTH_VIOLATIONS.CLAIM_INVALID);
      return Object.freeze([]);
    }
    const registeredTaxis = new Map();
    for (const vehicle of vehicles) {
      if (isRecord(vehicle) && vehicle.driverKind === 'TAXI'
        && isNonEmptyString(vehicle.vehicleId)) {
        registeredTaxis.set(vehicle.vehicleId, vehicle);
      }
    }
    const listClaims = () => {
      const raw = dispatcher.claims;
      const result = raw.call(dispatcher);
      if (!Array.isArray(result)) {
        add(FLEET_HEALTH_VIOLATIONS.CLAIM_INVALID);
        return { claims: [], valid: false };
      }
      const claims = [];
      const seenTaxi = new Set();
      let valid = true;
      for (const claim of result) {
        if (!isRecord(claim)
          || !isNonEmptyString(claim.taxiId)
          || !isNonEmptyString(claim.assignmentId)) {
          add(FLEET_HEALTH_VIOLATIONS.CLAIM_INVALID);
          valid = false;
          continue;
        }
        const normalized = Object.freeze({ taxiId: claim.taxiId, assignmentId: claim.assignmentId });
        if (seenTaxi.has(normalized.taxiId)) {
          add(
            FLEET_HEALTH_VIOLATIONS.MULTIPLE_CLAIMS,
            normalized.taxiId,
            null,
            normalized.assignmentId,
          );
          valid = false;
          continue;
        }
        seenTaxi.add(normalized.taxiId);
        claims.push(normalized);
        if (!registeredTaxis.has(normalized.taxiId)) {
          add(
            FLEET_HEALTH_VIOLATIONS.CLAIM_WITHOUT_VEHICLE,
            normalized.taxiId,
            null,
            normalized.assignmentId,
          );
        }
      }
      claims.sort((left, right) => {
        if (left.taxiId !== right.taxiId) return left.taxiId < right.taxiId ? -1 : 1;
        if (left.assignmentId !== right.assignmentId) {
          return left.assignmentId < right.assignmentId ? -1 : 1;
        }
        return 0;
      });
      return { claims, valid };
    };

    const claimList = listClaims();
    const claimedByTaxi = new Map();
    for (const claim of claimList.claims) {
      claimedByTaxi.set(claim.taxiId, claim);
    }

    for (const taxiId of [...registeredTaxis.keys()].sort()) {
      const healthState = currentState(taxiId);
      let claim = null;
      try {
        claim = readClaim(dispatcher.claim(taxiId), taxiId);
      } catch (error) {
        if (error instanceof FleetHealthError) {
          add(FLEET_HEALTH_VIOLATIONS.CLAIM_INVALID, taxiId);
          continue;
        }
        throw error;
      }
      const listedClaim = claimedByTaxi.get(taxiId) ?? null;
      if ((claim === null) !== (listedClaim === null)
        || (claim !== null && listedClaim !== null
          && claim.assignmentId !== listedClaim.assignmentId)) {
        add(
          FLEET_HEALTH_VIOLATIONS.CLAIM_LIST_MISMATCH,
          taxiId,
          null,
          claim !== null ? claim.assignmentId : (listedClaim ? listedClaim.assignmentId : null),
        );
      }
      const status = dispatcher.status(taxiId);
      if (claim !== null) {
        if (status !== 'ASSIGNED') {
          add(FLEET_HEALTH_VIOLATIONS.STATUS_MISMATCH, taxiId, null, claim.assignmentId);
        }
        if (healthState !== FLEET_HEALTH_STATES.AVAILABLE) {
          add(FLEET_HEALTH_VIOLATIONS.CLAIMED_UNHEALTHY, taxiId, null, claim.assignmentId);
        }
      } else if (status !== healthState) {
        add(FLEET_HEALTH_VIOLATIONS.STATUS_MISMATCH, taxiId);
      }
    }

    const rawRides = lifecycle.activeRides();
    if (!Array.isArray(rawRides)) {
      add(FLEET_HEALTH_VIOLATIONS.RIDE_INVALID);
    } else {
      const ridesByTaxi = new Map();
      for (const ride of rawRides) {
        if (!isRecord(ride)
          || !isNonEmptyString(ride.rideId)
          || !isNonEmptyString(ride.taxiId)
          || !isNonEmptyString(ride.assignmentId)) {
          add(FLEET_HEALTH_VIOLATIONS.RIDE_INVALID);
          continue;
        }
        if (!registeredTaxis.has(ride.taxiId)) {
          add(
            FLEET_HEALTH_VIOLATIONS.RIDE_WITHOUT_VEHICLE,
            ride.taxiId,
            ride.rideId,
            ride.assignmentId,
          );
        }
        const claim = claimedByTaxi.get(ride.taxiId) ?? null;
        if (claim === null || claim.assignmentId !== ride.assignmentId) {
          add(
            FLEET_HEALTH_VIOLATIONS.RIDE_WITHOUT_CLAIM,
            ride.taxiId,
            ride.rideId,
            ride.assignmentId,
          );
        }
        if (currentState(ride.taxiId) !== FLEET_HEALTH_STATES.AVAILABLE) {
          add(
            FLEET_HEALTH_VIOLATIONS.RIDE_UNHEALTHY,
            ride.taxiId,
            ride.rideId,
            ride.assignmentId,
          );
        }
        const count = (ridesByTaxi.get(ride.taxiId) ?? 0) + 1;
        ridesByTaxi.set(ride.taxiId, count);
        if (count > 1) {
          add(
            FLEET_HEALTH_VIOLATIONS.MULTIPLE_ACTIVE_RIDES,
            ride.taxiId,
            ride.rideId,
            ride.assignmentId,
          );
        }
      }
    }

    violations.sort((left, right) => {
      const leftKey = `${left.code}\u0000${left.taxiId ?? ''}\u0000${left.rideId ?? ''}\u0000${left.assignmentId ?? ''}`;
      const rightKey = `${right.code}\u0000${right.taxiId ?? ''}\u0000${right.rideId ?? ''}\u0000${right.assignmentId ?? ''}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
    return Object.freeze(violations);
  }

  function report() {
    if (disposed) {
      const zeroCounts = {};
      for (const stateName of FLEET_HEALTH_STATE_LIST) zeroCounts[stateName] = 0;
      return Object.freeze({
        version: FLEET_HEALTH_VERSION,
        tick: 0,
        disposed: true,
        consistent: true,
        violations: Object.freeze([]),
        trackedTaxis: 0,
        factIds: 0,
        journalEntries: 0,
        playerVehicleId: null,
        counts: Object.freeze(zeroCounts),
        availableTaxis: Object.freeze([]),
      });
    }
    const violations = buildViolations();
    const counts = {};
    for (const stateName of FLEET_HEALTH_STATE_LIST) counts[stateName] = 0;
    const vehicles = registry.list();
    if (Array.isArray(vehicles)) {
      for (const vehicle of vehicles) {
        if (isRecord(vehicle) && vehicle.driverKind === 'TAXI'
          && isNonEmptyString(vehicle.vehicleId)) {
          const healthState = currentState(vehicle.vehicleId);
          if (STATE_SET.has(healthState)) counts[healthState] += 1;
        }
      }
    }
    return Object.freeze({
      version: FLEET_HEALTH_VERSION,
      tick: lastTick,
      disposed: false,
      consistent: violations.length === 0,
      violations,
      trackedTaxis: healthEntries.size,
      factIds: factMemory.size,
      journalEntries: journal.length,
      playerVehicleId,
      counts: Object.freeze(counts),
      availableTaxis: computeAvailableTaxis(),
    });
  }

  function reset(resetOptions) {
    assertLive();
    const { tick, statsPolicy, profilesPolicy } = parseResetOptions(resetOptions);

    // Validate tick before any mutation (health, ports, every vehicle state).
    validateTickFreshness(tick);
    const vehicles = registry.list();
    if (!Array.isArray(vehicles)) {
      fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health registry list() must return an array');
    }
    let configuredVersion = null;
    if (profilesPolicy === FLEET_HEALTH_RESET_POLICIES.RESET) {
      configuredVersion = readConfiguredProfileVersion();
    }
    const profileUpdates = [];
    for (const vehicle of vehicles) {
      if (!isRecord(vehicle) || !isNonEmptyString(vehicle.vehicleId)) {
        fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health registry vehicle is invalid');
      }
      const registryState = registry.state(vehicle.vehicleId);
      if (!isRecord(registryState)) {
        fail(FLEET_HEALTH_REASONS.PORT_INVALID, 'Fleet health registry state is missing');
      }
      const stateTick = readResetTick(registryState.tick);
      if (tick < stateTick) {
        fail(FLEET_HEALTH_REASONS.STALE_TICK, 'Stale fleet health tick');
      }
      if (profilesPolicy === FLEET_HEALTH_RESET_POLICIES.RESET
        && registryState.appliedProfileVersion !== configuredVersion) {
        profileUpdates.push(vehicle.vehicleId);
      }
    }

    const activeRides = readActiveRidesList();
    const ridesByTaxi = new Map();
    for (const ride of activeRides) {
      if (ridesByTaxi.has(ride.taxiId)) {
        fail(FLEET_HEALTH_REASONS.MULTIPLE_ACTIVE_RIDES, 'Fleet health taxi has multiple active rides');
      }
      ridesByTaxi.set(ride.taxiId, ride);
    }
    const claims = readClaimsList();
    const claimsByTaxi = new Map();
    for (const claim of claims) claimsByTaxi.set(claim.taxiId, claim);

    const planClosed = [];
    const discardedRides = [];
    const matchedClaims = new Set();
    for (const ride of activeRides) {
      const claim = claimsByTaxi.get(ride.taxiId) ?? null;
      if (claim !== null && claim.assignmentId === ride.assignmentId) {
        planClosed.push(Object.freeze({ ride, claim }));
        matchedClaims.add(claim);
      } else {
        discardedRides.push(Object.freeze({
          rideId: ride.rideId,
          taxiId: ride.taxiId,
          assignmentId: ride.assignmentId,
          reason: 'CLAIM_MISSING',
        }));
      }
    }
    const remainingClaims = claims.filter((claim) => !matchedClaims.has(claim));
    const clearedHealth = healthEntries.size;

    let closedRides = 0;
    let releasedAssignments = 0;
    let resetProfiles = 0;

    // 2. Close every active ride with a real claim through the lifecycle.
    for (const plan of planClosed) {
      closeRideThroughLifecycle(
        plan.ride.taxiId,
        plan.ride,
        plan.claim,
        FLEET_HEALTH_TERMINAL_REASONS.SCENARIO_RESET,
        tick,
      );
      closedRides += 1;
      releasedAssignments += 1;
    }

    // 3. Release remaining claims (including claims without a registry taxi).
    for (const claim of remainingClaims) {
      releaseClaimDirect(claim.taxiId, claim, FLEET_HEALTH_RELEASE_REASONS.FAILED, tick);
      releasedAssignments += 1;
    }

    // 4. Reset lifecycle, dispatcher, demand and ETA; tick stays monotonic.
    const preserveStats = statsPolicy === FLEET_HEALTH_RESET_POLICIES.PRESERVE;
    lifecycle.reset({ tick, preserveStats });
    dispatcher.reset({ tick, preserveStats });
    if (demand !== null) demand.reset({ preserveStats });
    if (eta !== null) eta.reset({ preserveStats });

    // 5. Reset profile references per policy; controlMode is never touched.
    if (profilesPolicy === FLEET_HEALTH_RESET_POLICIES.RESET) {
      for (const vehicleId of profileUpdates) {
        const nextState = registry.updateState(vehicleId, {
          tick,
          appliedProfileVersion: configuredVersion,
        });
        if (!isRecord(nextState) || nextState.appliedProfileVersion !== configuredVersion) {
          fail(FLEET_HEALTH_REASONS.PROFILE_RESET_FAILED, 'Fleet profile reset failed');
        }
        resetProfiles += 1;
      }
    }

    // 6. Clear health markers, idempotency memory, journal and, per policy, stats.
    healthEntries.clear();
    factMemory.clear();
    journal.length = 0;
    lastTick = tick;
    if (statsPolicy === FLEET_HEALTH_RESET_POLICIES.RESET) zeroCounters();

    return Object.freeze({
      closedRides,
      discardedRides: Object.freeze(discardedRides),
      releasedAssignments,
      clearedHealth,
      resetProfiles,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    healthEntries.clear();
    factMemory.clear();
    journal.length = 0;
    zeroCounters();
    lastTick = 0;
    playerVehicleId = null;
  }

  return Object.freeze({
    version: FLEET_HEALTH_VERSION,
    applyFact,
    state,
    entry,
    availableTaxis: computeAvailableTaxis,
    playerVehicleId: playerVehicleIdValue,
    setPlayerVehicleId,
    journal: journalEntries,
    stats,
    report,
    reset,
    dispose,
  });
}
