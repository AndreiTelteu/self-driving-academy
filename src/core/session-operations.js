/**
 * Separate recovery, fresh-city world reset and style-restore operations (PBI 352).
 *
 * Pure deterministic orchestration over injected real domain ports/contracts
 * from Docs/MISSIONS.md §9.2 and §9.3:
 * - `createRecoveryOperation`: `R`/recover vehicle validates a safe point
 *   through the safe-point port (zero colliders; missing/occupied ->
 *   `NO_SAFE_POINT`), moves only the controlled vehicle at the same tick
 *   boundary with zero ticks to mobility, preserves profile/XP/history/other
 *   vehicles/incident record, keeps a passenger-less ride active when its route
 *   stays feasible, and in Academy closes a passenger-carrying ride exactly
 *   once as terminal `FAILED` / `RECOVERED_WITH_PASSENGER` with zero net
 *   revenue and one application of service/review rules. A second `R` at the
 *   same tick is an idempotent no-op. Injected ports that withdraw XP are
 *   refused `XP_WITHDRAWN`; any other protected progress/profile/reward
 *   mutation is refused `PROGRESS_MUTATED` (with optional restore).
 * - `createWorldResetOperation`: prepare/stage first, write a durable
 *   `SCENARIO_RESET` checkpoint through the real PBI 340 checkpoint service
 *   port before activating the staged world, close active segments/rides/
 *   challenges once with `SCENARIO_RESET` (zero invented revenue, zero
 *   mission completion/reward grant), invalidate old-world jobs with
 *   `WORLD_RESET`, increment `worldEpoch`/`learningEpoch`/`economyEpoch`,
 *   launch paused/`AUTO`, open a new economy series while preserving prior
 *   series and mark replay discontinuity. Failed prepare/capture/commit leaves
 *   the previous checkpoint, world, epochs and jobs unchanged; repeated reset
 *   at the same tick is an idempotent no-op; preserved profile/XP/daily/
 *   rewards/missions are guarded against withdrawal or mutation.
 * - `createStyleRestoreOperation`: activates a chosen profile version only
 *   through the injected real PBI 296 learning-epoch barrier (`restore`):
 *   first call returns `PENDING` / `TICK_NOT_REACHED` with no writes, commit
 *   rotates `learningEpoch` by one, `ALREADY_ACTIVE` opens no second barrier,
 *   barrier failure writes nothing, and world/decor/vehicle/economy/progress/
 *   XP/daily/rewards remain untouched. Old-generation checks delegate to the
 *   real barrier `checkGeneration`.
 *
 * The module owns no second ledger, store, clock, queue, loop or renderer: it
 * only composes injected domain ports and returns frozen closed-code results
 * with structural side-effect counters. No wall clock, timers, DOM, renderer
 * or `Math.random` is used.
 */
import { canonicalCheckpointJSON } from './checkpoints.js';
import {
  SESSION_KINDS,
  SESSION_SWITCH_LAUNCH,
  validateSessionJobResult,
} from './sessions.js';

export const SESSION_OPERATIONS_VERSION = '352-session-operations-v1';
export const SESSION_OPERATIONS_SCHEMA_VERSION = 1;
export const SESSION_OPERATIONS_TICK_HZ = 120;

export const RECOVERY_WITH_PASSENGER_REASON = 'RECOVERED_WITH_PASSENGER';
export const WORLD_RESET_REASON = 'SCENARIO_RESET';
export const WORLD_JOB_INVALIDATION_REASON = 'WORLD_RESET';

export const SESSION_OPERATION_CODES = Object.freeze({
  OK: 'OK',
  RECOVERED: 'RECOVERED',
  RECOVERED_WITH_PASSENGER: 'RECOVERED_WITH_PASSENGER',
  IDEMPOTENT: 'IDEMPOTENT',
  COMMITTED: 'COMMITTED',
  PENDING: 'PENDING',
  TICK_NOT_REACHED: 'TICK_NOT_REACHED',
  ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  SAME_TARGET: 'SAME_TARGET',
  RESET: 'RESET',
  REJECTED: 'REJECTED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  TICK_NOT_BOUNDARY: 'TICK_NOT_BOUNDARY',
  NOT_CONTROLLED_VEHICLE: 'NOT_CONTROLLED_VEHICLE',
  NO_SAFE_POINT: 'NO_SAFE_POINT',
  RECOVERY_FAILED: 'RECOVERY_FAILED',
  RIDE_CLOSE_FAILED: 'RIDE_CLOSE_FAILED',
  REVENUE_INVENTED: 'REVENUE_INVENTED',
  SERVICE_RULES_DUPLICATED: 'SERVICE_RULES_DUPLICATED',
  XP_WITHDRAWN: 'XP_WITHDRAWN',
  PROGRESS_MUTATED: 'PROGRESS_MUTATED',
  INVALID_PROTECTED_SNAPSHOT: 'INVALID_PROTECTED_SNAPSHOT',
  PREPARE_FAILED: 'PREPARE_FAILED',
  SAVE_FAILED: 'SAVE_FAILED',
  WORLD_COMMIT_FAILED: 'WORLD_COMMIT_FAILED',
  BARRIER_FAILED: 'BARRIER_FAILED',
  BARRIER_REJECTED: 'BARRIER_REJECTED',
  OPERATION_NOT_CONFIGURED: 'OPERATION_NOT_CONFIGURED',
});

export const SESSION_OPERATION_LIMITS = Object.freeze({
  maxIdCodeUnits: 256,
  maxInvalidatedJobIds: 4096,
});

export const WORLD_RESET_LAUNCH = deepFreeze({
  paused: SESSION_SWITCH_LAUNCH.paused,
  mode: SESSION_SWITCH_LAUNCH.mode,
  inputReleased: SESSION_SWITCH_LAUNCH.inputReleased,
  manualVehicles: SESSION_SWITCH_LAUNCH.manualVehicles,
});

const SESSION_KIND_VALUES = Object.values(SESSION_KINDS);
const SESSION_KIND_SET = new Set(SESSION_KIND_VALUES);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isBoundedId(value, maxLength = SESSION_OPERATION_LIMITS.maxIdCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function canonicalOrNull(value) {
  try {
    return canonicalCheckpointJSON(value);
  } catch {
    return null;
  }
}

function clonePlainOrNull(value) {
  const canonical = canonicalOrNull(value);
  if (canonical === null) return null;
  try {
    return JSON.parse(canonical);
  } catch {
    return null;
  }
}

function rejectUnknownFields(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `${label}.${key}`;
  }
  return null;
}

function zeroSideEffects() {
  return {
    worldResets: 0,
    worldWrites: 0,
    vehicleMoves: 0,
    otherVehicleMoves: 0,
    vehicleResets: 0,
    decorWrites: 0,
    decorResets: 0,
    segmentCloses: 0,
    rideCloses: 0,
    challengeCloses: 0,
    jobInvalidations: 0,
    economyEpochOpens: 0,
    checkpointWrites: 0,
    profileWrites: 0,
    activationWrites: 0,
    progressWrites: 0,
    xpWrites: 0,
    xpWithdrawals: 0,
    dailyWrites: 0,
    rewardWrites: 0,
    rewardGrants: 0,
    missionWrites: 0,
    missionCompletions: 0,
    launchWrites: 0,
  };
}

function refusal(code, reason, extras = {}) {
  return deepFreeze({
    version: SESSION_OPERATIONS_VERSION,
    ok: false,
    status: SESSION_OPERATION_CODES.REJECTED,
    accepted: false,
    code,
    reason: reason ?? code,
    sideEffects: zeroSideEffects(),
    ...extras,
  });
}

function isOkOutcome(outcome, { requireCommitted = false, requireDurable = false } = {}) {
  if (!isPlainObject(outcome)) return false;
  if (outcome.ok !== true) return false;
  if (outcome.committed === false) return false;
  if (outcome.durable === false) return false;
  if (requireCommitted && outcome.committed !== true) return false;
  if (requireDurable && outcome.durable !== true) return false;
  return true;
}

function extractXpBalance(snapshot) {
  if (!isPlainObject(snapshot)) return null;
  if (isFiniteNumber(snapshot.xpBalance)) return snapshot.xpBalance;
  if (isFiniteNumber(snapshot.xp)) return snapshot.xp;
  if (isPlainObject(snapshot.progress) && isFiniteNumber(snapshot.progress.xpBalance)) {
    return snapshot.progress.xpBalance;
  }
  return null;
}

function readProtectedFacts(port) {
  if (!port) return { ok: true, value: null };
  let raw;
  try {
    raw = port.snapshot();
  } catch (error) {
    return {
      ok: false,
      reason: 'PROTECTED_SNAPSHOT_THREW',
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'PROTECTED_SNAPSHOT_NOT_PLAIN' };
  }
  const clone = clonePlainOrNull(raw);
  const canonical = canonicalOrNull(raw);
  if (clone === null || canonical === null) {
    return { ok: false, reason: 'PROTECTED_SNAPSHOT_NOT_JSON' };
  }
  const xpBalance = extractXpBalance(clone);
  return {
    ok: true,
    value: deepFreeze({
      snapshot: clone,
      canonical,
      xpBalance,
    }),
  };
}

function classifyProtectedMutation(before, after) {
  if (!before || !after) return null;
  if (before.xpBalance !== null && after.xpBalance !== null) {
    if (after.xpBalance < before.xpBalance) {
      return {
        code: SESSION_OPERATION_CODES.XP_WITHDRAWN,
        reason: 'XP_BALANCE_DECREASED',
        xpDelta: after.xpBalance - before.xpBalance,
      };
    }
    if (after.xpBalance > before.xpBalance) {
      return {
        code: SESSION_OPERATION_CODES.PROGRESS_MUTATED,
        reason: 'XP_BALANCE_INCREASED_BY_OPERATION',
        xpDelta: after.xpBalance - before.xpBalance,
      };
    }
  }
  if (before.canonical !== after.canonical) {
    return {
      code: SESSION_OPERATION_CODES.PROGRESS_MUTATED,
      reason: 'PROTECTED_FACTS_CHANGED',
    };
  }
  return null;
}

function restoreProtectedFacts(port, before) {
  if (!port || typeof port.restore !== 'function' || !before) {
    return { attempted: false, restored: false };
  }
  let outcome;
  try {
    outcome = port.restore(clonePlainOrNull(before.snapshot));
  } catch (error) {
    return {
      attempted: true,
      restored: false,
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    };
  }
  const restored = !(outcome === false || (isPlainObject(outcome) && outcome.ok === false));
  return { attempted: true, restored };
}

/* -------------------------------------------------------------------------- */
/* Recovery operation (R / recover vehicle)                                   */
/* -------------------------------------------------------------------------- */

function normalizeSafePointCandidate(candidate) {
  if (!isPlainObject(candidate)) {
    return { ok: false, reason: 'NO_CANDIDATE' };
  }
  if (candidate.ok === false || candidate.validated === false) {
    return { ok: false, reason: typeof candidate.reason === 'string' ? candidate.reason : 'REJECTED' };
  }
  if (candidate.mobilityRestored === false) {
    return { ok: false, reason: 'MOBILITY_NOT_RESTORED' };
  }
  const pointSource = candidate.point ?? candidate.safePoint
    ?? (candidate.x !== undefined ? candidate : null);
  if (!isPlainObject(pointSource)) {
    return { ok: false, reason: 'NO_SAFE_POINT_CANDIDATE' };
  }
  const rawColliders = hasOwn(candidate, 'colliders')
    ? candidate.colliders
    : (hasOwn(pointSource, 'colliders') ? pointSource.colliders : undefined);
  let colliderCount = null;
  if (typeof rawColliders === 'number' && isNonNegativeSafeInteger(rawColliders)) {
    colliderCount = rawColliders;
  } else if (Array.isArray(rawColliders)) {
    colliderCount = rawColliders.length;
  } else {
    return { ok: false, reason: 'COLLIDERS_UNVALIDATED' };
  }
  if (colliderCount !== 0) {
    return { ok: false, reason: 'COLLIDERS_PRESENT', colliders: colliderCount };
  }
  if (!isFiniteNumber(pointSource.x) || !isFiniteNumber(pointSource.z)) {
    return { ok: false, reason: 'INVALID_PLACEMENT_COORDINATES' };
  }
  if (!isFiniteNumber(pointSource.yaw) && !isFiniteNumber(pointSource.headingRad)) {
    return { ok: false, reason: 'INVALID_PLACEMENT_HEADING' };
  }
  if (candidate.movementTicks !== undefined
    && (!isNonNegativeSafeInteger(candidate.movementTicks) || candidate.movementTicks !== 0)) {
    return { ok: false, reason: 'MOBILITY_TICKS_NONZERO' };
  }
  const clonedPoint = clonePlainOrNull(pointSource);
  if (clonedPoint === null) {
    return { ok: false, reason: 'SAFE_POINT_NOT_JSON' };
  }
  clonedPoint.colliders = 0;
  return {
    ok: true,
    safePoint: deepFreeze(clonedPoint),
    colliders: 0,
  };
}

function ridePassengerAboard(ride) {
  if (!isPlainObject(ride)) return false;
  if (ride.passengerAboard === true || ride.hasPassenger === true
    || ride.passengerOnboard === true) return true;
  if (ride.passengerAboard === false || ride.hasPassenger === false
    || ride.passengerOnboard === false) return false;
  if (isPlainObject(ride.passenger)) {
    if (ride.passenger.aboard === true) return true;
    if (ride.passenger.aboard === false) return false;
  }
  if (ride.passenger === true) return true;
  if (typeof ride.passengers === 'number') return ride.passengers > 0;
  return ride.state === 'TO_DROPOFF' || ride.state === 'DROPOFF';
}

function rideIsTerminal(ride) {
  if (!isPlainObject(ride)) return false;
  if (ride.terminal === true) return true;
  return ride.state === 'COMPLETED' || ride.state === 'FAILED' || ride.state === 'CANCELLED';
}

function normalizeRevenueValue(value) {
  if (isFiniteNumber(value)) return value;
  if (isPlainObject(value) && isFiniteNumber(value.revenueMinorUnits)) return value.revenueMinorUnits;
  if (isPlainObject(value) && isFiniteNumber(value.netRevenueMinorUnits)) return value.netRevenueMinorUnits;
  return null;
}

function readRevenuePort(rides) {
  if (!rides || typeof rides.netRevenueMinorUnits !== 'function') {
    return { ok: true, value: null };
  }
  try {
    const raw = rides.netRevenueMinorUnits();
    return { ok: true, value: normalizeRevenueValue(raw) };
  } catch (error) {
    return {
      ok: false,
      reason: 'REVENUE_PORT_THREW',
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    };
  }
}

export function createRecoveryOperation(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createRecoveryOperation options must be a plain object');
  const unknown = rejectUnknownFields(
    options,
    ['sessionId', 'sessionKind', 'playerId', 'world', 'safePointPort', 'rides', 'protectedFacts'],
    'options',
  );
  if (unknown) throw new TypeError(`createRecoveryOperation unknown option: ${unknown}`);
  if (!isBoundedId(options.sessionId)) throw new TypeError('sessionId must be a bounded identifier');
  if (!SESSION_KIND_SET.has(options.sessionKind)) throw new TypeError('sessionKind must be ACADEMY or CHAOS');
  if (options.playerId !== undefined && !isBoundedId(options.playerId)) {
    throw new TypeError('playerId must be a bounded identifier when provided');
  }
  const sessionId = options.sessionId;
  const sessionKind = options.sessionKind;
  const playerId = options.playerId ?? null;

  const world = options.world;
  if (!isPlainObject(world) || typeof world.placeVehicle !== 'function') {
    throw new TypeError('recovery.world must provide placeVehicle()');
  }
  const hasControlPort = typeof world.isControlledVehicle === 'function'
    || typeof world.controlledVehicle === 'function'
    || typeof world.controlledVehicleId === 'function'
    || typeof world.controlledVehicleId === 'string';
  if (!hasControlPort) {
    throw new TypeError('recovery.world must provide isControlledVehicle or controlledVehicleId');
  }
  const safePointPort = options.safePointPort;
  if (!isPlainObject(safePointPort) || typeof safePointPort.findSafePoint !== 'function') {
    throw new TypeError('recovery.safePointPort must provide findSafePoint()');
  }
  const rides = options.rides;
  if (!isPlainObject(rides) || typeof rides.activeRide !== 'function'
    || typeof rides.closeWithPassenger !== 'function') {
    throw new TypeError('recovery.rides must provide activeRide() and closeWithPassenger()');
  }
  if (options.protectedFacts !== undefined) {
    if (!isPlainObject(options.protectedFacts)
      || typeof options.protectedFacts.snapshot !== 'function') {
      throw new TypeError('recovery.protectedFacts must provide snapshot()');
    }
    if (options.protectedFacts.restore !== undefined
      && typeof options.protectedFacts.restore !== 'function') {
      throw new TypeError('recovery.protectedFacts.restore must be a function when provided');
    }
  }
  const protectedFacts = options.protectedFacts ?? null;

  let lastTick = null;
  let recoveryCount = 0;
  let closedWithPassengerCount = 0;
  const lastByVehicle = new Map();
  const closedRideIds = new Set();
  let lastResult = null;

  function isControlled(vehicleId) {
    if (typeof world.isControlledVehicle === 'function') {
      return world.isControlledVehicle(vehicleId) === true;
    }
    if (typeof world.controlledVehicle === 'function') {
      return world.controlledVehicle() === vehicleId;
    }
    if (typeof world.controlledVehicleId === 'function') {
      return world.controlledVehicleId() === vehicleId;
    }
    return world.controlledVehicleId === vehicleId;
  }

  function guardFailure(phase, before, extras = {}) {
    const afterRead = readProtectedFacts(protectedFacts);
    if (!afterRead.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, afterRead.reason, {
        phase,
        detail: afterRead.detail ?? null,
        ...extras,
      });
    }
    if (!before) return null;
    const mutation = classifyProtectedMutation(before, afterRead.value);
    if (!mutation) return null;
    const restore = restoreProtectedFacts(protectedFacts, before);
    return refusal(mutation.code, mutation.reason, {
      phase,
      xpDelta: mutation.xpDelta ?? 0,
      factsRestored: restore.restored,
      restoreAttempted: restore.attempted,
      ...extras,
    });
  }

  function recoverVehicle(vehicleId, input = {}) {
    if (!isPlainObject(input)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INPUT_NOT_PLAIN', {
        sessionId,
        sessionKind,
        vehicleId: typeof vehicleId === 'string' ? vehicleId : null,
      });
    }
    const unknownInput = rejectUnknownFields(input, ['tick', 'atBoundary', 'requested'], 'input');
    if (unknownInput) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, unknownInput, {
        sessionId,
        sessionKind,
        vehicleId: typeof vehicleId === 'string' ? vehicleId : null,
      });
    }
    if (!isBoundedId(vehicleId)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INVALID_VEHICLE_ID', {
        sessionId,
        sessionKind,
        vehicleId: null,
      });
    }
    if (!isNonNegativeSafeInteger(input.tick)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_TICK, 'INVALID_TICK', {
        sessionId,
        sessionKind,
        vehicleId,
        tick: input.tick ?? null,
      });
    }
    const tick = input.tick;
    if (input.atBoundary === false) {
      return refusal(SESSION_OPERATION_CODES.TICK_NOT_BOUNDARY, 'TICK_NOT_BOUNDARY', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
      });
    }
    if (input.requested !== undefined && input.requested !== null && !isPlainObject(input.requested)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INVALID_REQUESTED_HINT', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
      });
    }
    let controlled = false;
    try {
      controlled = isControlled(vehicleId);
    } catch {
      controlled = false;
    }
    if (!controlled) {
      return refusal(SESSION_OPERATION_CODES.NOT_CONTROLLED_VEHICLE, 'NOT_CONTROLLED_VEHICLE', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        controlledVehicle: false,
      });
    }
    if (lastTick !== null && tick < lastTick) {
      return refusal(SESSION_OPERATION_CODES.STALE_TICK, 'STALE_TICK', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        lastTick,
      });
    }
    const previous = lastByVehicle.get(vehicleId) ?? null;
    if (previous !== null && previous.tick === tick) {
      recoveryCount += 1;
      const idempotent = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: SESSION_OPERATION_CODES.IDEMPOTENT,
        accepted: true,
        code: SESSION_OPERATION_CODES.IDEMPOTENT,
        reason: null,
        idempotent: true,
        duplicate: true,
        sessionId,
        sessionKind,
        playerId,
        controlledVehicle: true,
        vehicleId,
        tick,
        sameTickBoundary: true,
        movementTicks: 0,
        mobilityRestored: true,
        safePoint: previous.safePoint,
        vehicleMoved: false,
        closed: false,
        rideId: null,
        rideState: null,
        rideReason: null,
        terminal: null,
        ridePreserved: false,
        claimPreserved: false,
        routeFeasible: previous.routeFeasible ?? null,
        passengerAboard: false,
        netRevenueDeltaMinorUnits: 0,
        serviceReviewApplied: false,
        serviceReviewApplications: 0,
        worldReset: false,
        challengesReset: false,
        segmentsClosed: 0,
        preserved: true,
        sideEffects: zeroSideEffects(),
      });
      lastResult = idempotent;
      return idempotent;
    }

    const beforeFactsResult = readProtectedFacts(protectedFacts);
    if (!beforeFactsResult.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, beforeFactsResult.reason, {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        detail: beforeFactsResult.detail ?? null,
      });
    }
    const beforeFacts = beforeFactsResult.value;

    // 1. Validate safe-point placement through the injected port.
    let candidate;
    try {
      candidate = safePointPort.findSafePoint({
        vehicleId,
        tick,
        requested: input.requested === undefined ? null : clonePlainOrNull(input.requested),
        sessionId,
        sessionKind,
      });
    } catch (error) {
      return refusal(SESSION_OPERATION_CODES.NO_SAFE_POINT, 'SAFE_POINT_PORT_THREW', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    const normalizedSafePoint = normalizeSafePointCandidate(candidate);
    if (!normalizedSafePoint.ok) {
      const guardRefusal = guardFailure('SAFE_POINT', beforeFacts, {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
      });
      if (guardRefusal) return guardRefusal;
      return refusal(SESSION_OPERATION_CODES.NO_SAFE_POINT, normalizedSafePoint.reason, {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        colliders: normalizedSafePoint.colliders ?? null,
      });
    }
    const safePoint = normalizedSafePoint.safePoint;
    let guardRefusal = guardFailure('SAFE_POINT', beforeFacts, {
      sessionId,
      sessionKind,
      vehicleId,
      tick,
    });
    if (guardRefusal) return guardRefusal;

    // 2. Inspect the active ride (passenger-less rides stay active).
    let ride = null;
    try {
      ride = rides.activeRide(vehicleId);
    } catch (error) {
      return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, 'ACTIVE_RIDE_LOOKUP_FAILED', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    if (ride !== null && ride !== undefined && !isPlainObject(ride)) {
      return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, 'INVALID_ACTIVE_RIDE', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
      });
    }
    if (rideIsTerminal(ride)) ride = null;
    let rideId = null;
    let passengerAboard = false;
    let routeFeasible = null;
    let releasedPassengerLess = false;
    if (ride !== null) {
      if (!isBoundedId(ride.rideId)) {
        return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, 'INVALID_RIDE_ID', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
        });
      }
      rideId = ride.rideId;
      passengerAboard = ridePassengerAboard(ride);
      if (typeof ride.routeFeasible === 'boolean') {
        routeFeasible = ride.routeFeasible;
      } else if (typeof rides.routeFeasible === 'function') {
        try {
          const feasibility = rides.routeFeasible(clonePlainOrNull(ride));
          if (typeof feasibility === 'boolean') routeFeasible = feasibility;
          else if (isPlainObject(feasibility) && typeof feasibility.feasible === 'boolean') {
            routeFeasible = feasibility.feasible;
          }
        } catch {
          routeFeasible = null;
        }
      }
      if (!passengerAboard) releasedPassengerLess = true;
    }

    // 3. Close a passenger-carrying Academy ride exactly once, failed/zero net revenue.
    let closed = false;
    let closedRideId = null;
    let serviceReviewApplied = false;
    let serviceReviewApplications = 0;
    if (passengerAboard && sessionKind === SESSION_KINDS.ACADEMY
      && !closedRideIds.has(rideId)) {
      const revenueBefore = readRevenuePort(rides);
      if (!revenueBefore.ok) {
        return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, revenueBefore.reason, {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          detail: revenueBefore.detail ?? null,
        });
      }
      let closeOutcome;
      try {
        closeOutcome = rides.closeWithPassenger({
          sessionId,
          sessionKind,
          vehicleId,
          rideId,
          tick,
          reason: RECOVERY_WITH_PASSENGER_REASON,
          eventId: `recover-with-passenger:${rideId}`,
        });
      } catch (error) {
        const guard = guardFailure('RIDE_CLOSE', beforeFacts, {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
        });
        if (guard) return guard;
        return refusal(SESSION_OPERATION_CODES.RIDE_CLOSE_FAILED, 'RIDE_CLOSE_THREW', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
          detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
          detailReason: typeof error?.reason === 'string' ? error.reason : null,
        });
      }
      const guard = guardFailure('RIDE_CLOSE', beforeFacts, {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        rideId,
      });
      if (guard) return guard;
      if (!isPlainObject(closeOutcome) || closeOutcome.ok === false || closeOutcome.closed === false) {
        return refusal(SESSION_OPERATION_CODES.RIDE_CLOSE_FAILED, isPlainObject(closeOutcome)
          ? closeOutcome.reason ?? closeOutcome.code ?? 'RIDE_CLOSE_REFUSED'
          : 'RIDE_CLOSE_INVALID', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
        });
      }
      const transition = isPlainObject(closeOutcome.transition) ? closeOutcome.transition : null;
      const state = closeOutcome.state ?? closeOutcome.rideState ?? transition?.state ?? null;
      const reason = closeOutcome.reason ?? closeOutcome.terminalReason ?? transition?.reason ?? null;
      const terminal = closeOutcome.terminal ?? closeOutcome.rideTerminal ?? transition?.terminal;
      if (state !== 'FAILED' || reason !== RECOVERY_WITH_PASSENGER_REASON
        || terminal !== true) {
        return refusal(SESSION_OPERATION_CODES.RIDE_CLOSE_FAILED, 'RIDE_CLOSE_NOT_TERMINAL_FAILED', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
          state: typeof state === 'string' ? state : null,
          rideReason: typeof reason === 'string' ? reason : null,
          terminal: terminal === true,
        });
      }
      const revenueDelta = closeOutcome.revenueDeltaMinorUnits;
      const netRevenue = closeOutcome.netRevenueMinorUnits ?? closeOutcome.rideRevenueMinorUnits;
      const revenueAfter = readRevenuePort(rides);
      if (!revenueAfter.ok) {
        return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, revenueAfter.reason, {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
          detail: revenueAfter.detail ?? null,
        });
      }
      if ((isFiniteNumber(revenueDelta) && revenueDelta !== 0)
        || (isFiniteNumber(netRevenue) && netRevenue !== 0)
        || (revenueBefore.value !== null && revenueAfter.value !== null
          && revenueAfter.value !== revenueBefore.value)) {
        return refusal(SESSION_OPERATION_CODES.REVENUE_INVENTED, 'RECOVERY_REVENUE_NONZERO', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
          netRevenueDeltaMinorUnits: revenueDelta ?? netRevenue ?? null,
          revenueBeforeMinorUnits: revenueBefore.value,
          revenueAfterMinorUnits: revenueAfter.value,
        });
      }
      const applicationsRaw = closeOutcome.serviceReviewApplications
        ?? closeOutcome.serviceRulesApplied
        ?? closeOutcome.rulesApplied;
      const applications = isNonNegativeSafeInteger(applicationsRaw) ? applicationsRaw : 1;
      if (applications > 1) {
        return refusal(SESSION_OPERATION_CODES.SERVICE_RULES_DUPLICATED, 'SERVICE_REVIEW_RULES_APPLIED_TWICE', {
          sessionId,
          sessionKind,
          vehicleId,
          tick,
          rideId,
          serviceReviewApplications: applications,
        });
      }
      serviceReviewApplications = applications;
      serviceReviewApplied = closeOutcome.serviceReviewApplied === true
        || closeOutcome.serviceRulesApplied === true
        || closeOutcome.reviewRecorded === true
        || applications === 1;
      closed = true;
      closedRideId = rideId;
      closedRideIds.add(rideId);
      closedWithPassengerCount += 1;
    }

    guardRefusal = guardFailure('PRE_PLACE', beforeFacts, {
      sessionId,
      sessionKind,
      vehicleId,
      tick,
      rideId: closedRideId ?? rideId,
    });
    if (guardRefusal) return guardRefusal;

    // 4. Move only the controlled vehicle to the validated safe point at the same tick.
    let placeOutcome;
    try {
      placeOutcome = world.placeVehicle({
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        safePoint: clonePlainOrNull(safePoint),
        movementTicks: 0,
        mobilityRestored: true,
      });
    } catch (error) {
      const guard = guardFailure('PLACE', beforeFacts, {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        rideId: closedRideId ?? rideId,
      });
      if (guard) return guard;
      return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, 'PLACE_VEHICLE_THREW', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    if (placeOutcome === false || (isPlainObject(placeOutcome) && placeOutcome.ok === false)) {
      return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, isPlainObject(placeOutcome)
        ? placeOutcome.reason ?? placeOutcome.code ?? 'PLACE_VEHICLE_REFUSED'
        : 'PLACE_VEHICLE_REFUSED', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        rideId: closedRideId ?? rideId,
      });
    }
    guardRefusal = guardFailure('FINAL', beforeFacts, {
      sessionId,
      sessionKind,
      vehicleId,
      tick,
      rideId: closedRideId ?? rideId,
    });
    if (guardRefusal) return guardRefusal;

    const sideEffects = zeroSideEffects();
    sideEffects.vehicleMoves = 1;
    sideEffects.rideCloses = closed ? 1 : 0;
    let result;
    try {
      result = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: closed ? RECOVERY_WITH_PASSENGER_REASON : SESSION_OPERATION_CODES.RECOVERED,
        accepted: true,
        code: closed ? RECOVERY_WITH_PASSENGER_REASON : SESSION_OPERATION_CODES.RECOVERED,
        reason: closed ? RECOVERY_WITH_PASSENGER_REASON : null,
        idempotent: false,
        duplicate: false,
        sessionId,
        sessionKind,
        playerId,
        controlledVehicle: true,
        vehicleId,
        tick,
        sameTickBoundary: true,
        movementTicks: 0,
        mobilityRestored: true,
        safePoint,
        vehicleMoved: true,
        closed,
        rideId: closed ? closedRideId : (rideId ?? null),
        rideState: closed ? 'FAILED' : null,
        rideReason: closed ? RECOVERY_WITH_PASSENGER_REASON : null,
        terminal: closed ? true : null,
        ridePreserved: !closed && rideId !== null,
        claimPreserved: !closed && rideId !== null,
        passengerLessRidePreserved: releasedPassengerLess,
        routeFeasible,
        passengerAboard: Boolean(passengerAboard && !closed),
        delegatedToChallenge: passengerAboard && sessionKind !== SESSION_KINDS.ACADEMY,
        netRevenueDeltaMinorUnits: 0,
        serviceReviewApplied,
        serviceReviewApplications,
        worldReset: false,
        challengesReset: false,
        segmentsClosed: 0,
        preserved: true,
        sideEffects,
      });
    } catch (error) {
      return refusal(SESSION_OPERATION_CODES.RECOVERY_FAILED, 'RESULT_NOT_SERIALIZABLE', {
        sessionId,
        sessionKind,
        vehicleId,
        tick,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    lastTick = tick;
    recoveryCount += 1;
    lastByVehicle.set(vehicleId, deepFreeze({
      tick,
      safePoint,
      routeFeasible,
      closedRideId,
    }));
    lastResult = result;
    return result;
  }

  function readModel() {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      schemaVersion: SESSION_OPERATIONS_SCHEMA_VERSION,
      sessionId,
      sessionKind,
      playerId,
      lastTick,
      recoveryCount,
      closedWithPassengerCount,
      closedRideIds: [...closedRideIds].sort(),
      lastResultStatus: lastResult ? lastResult.status : null,
    });
  }

  function stats() {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      recoveryCount,
      closedWithPassengerCount,
      trackedVehicles: lastByVehicle.size,
      closedRideIds: closedRideIds.size,
      lastResult: lastResult ? lastResult.status : null,
    });
  }

  return Object.freeze({
    version: SESSION_OPERATIONS_VERSION,
    recoverVehicle,
    recover: recoverVehicle,
    readModel,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Style restore operation (profile version through learningEpoch barrier)    */
/* -------------------------------------------------------------------------- */

export function createStyleRestoreOperation(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createStyleRestoreOperation options must be a plain object');
  const unknown = rejectUnknownFields(
    options,
    ['sessionId', 'sessionKind', 'playerId', 'profileId', 'barrier', 'untouchedFacts'],
    'options',
  );
  if (unknown) throw new TypeError(`createStyleRestoreOperation unknown option: ${unknown}`);
  if (!isBoundedId(options.sessionId)) throw new TypeError('sessionId must be a bounded identifier');
  if (!SESSION_KIND_SET.has(options.sessionKind)) throw new TypeError('sessionKind must be ACADEMY or CHAOS');
  if (options.playerId !== undefined && !isBoundedId(options.playerId)) {
    throw new TypeError('playerId must be a bounded identifier when provided');
  }
  if (options.profileId !== undefined && !isBoundedId(options.profileId)) {
    throw new TypeError('profileId must be a bounded identifier when provided');
  }
  const barrier = options.barrier;
  if (!isPlainObject(barrier) || typeof barrier.restore !== 'function'
    || typeof barrier.getState !== 'function') {
    throw new TypeError('style.barrier must provide restore() and getState()');
  }
  if (options.untouchedFacts !== undefined) {
    if (!isPlainObject(options.untouchedFacts)
      || typeof options.untouchedFacts.snapshot !== 'function') {
      throw new TypeError('style.untouchedFacts must provide snapshot()');
    }
    if (options.untouchedFacts.restore !== undefined
      && typeof options.untouchedFacts.restore !== 'function') {
      throw new TypeError('style.untouchedFacts.restore must be a function when provided');
    }
  }
  const sessionId = options.sessionId;
  const sessionKind = options.sessionKind;
  const playerId = options.playerId ?? null;
  const barrierProfileId = options.profileId ?? null;
  const untouchedFacts = options.untouchedFacts ?? null;

  let pendingCount = 0;
  let committedCount = 0;
  let alreadyActiveCount = 0;
  let sameTargetCount = 0;
  let rejectedCount = 0;
  let lastResult = null;

  function barrierState() {
    try {
      const state = barrier.getState();
      return isPlainObject(state) ? state : null;
    } catch {
      return null;
    }
  }

  function guardFailure(phase, before, extras = {}) {
    const afterRead = readProtectedFacts(untouchedFacts);
    if (!afterRead.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, afterRead.reason, {
        sessionId,
        sessionKind,
        phase,
        detail: afterRead.detail ?? null,
        ...extras,
      });
    }
    if (!before) return null;
    const mutation = classifyProtectedMutation(before, afterRead.value);
    if (!mutation) return null;
    const restore = restoreProtectedFacts(untouchedFacts, before);
    return refusal(mutation.code, mutation.reason, {
      sessionId,
      sessionKind,
      phase,
      xpDelta: mutation.xpDelta ?? 0,
      factsRestored: restore.restored,
      restoreAttempted: restore.attempted,
      ...extras,
    });
  }

  function restoreStyle(input = {}) {
    if (!isPlainObject(input)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INPUT_NOT_PLAIN', {
        sessionId,
        sessionKind,
      });
    }
    const unknownInput = rejectUnknownFields(
      input,
      ['tick', 'versionId', 'profileId', 'atBoundary'],
      'input',
    );
    if (unknownInput) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, unknownInput, {
        sessionId,
        sessionKind,
      });
    }
    if (!isNonNegativeSafeInteger(input.tick)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_TICK, 'INVALID_TICK', {
        sessionId,
        sessionKind,
        tick: input.tick ?? null,
      });
    }
    if (input.atBoundary === false) {
      return refusal(SESSION_OPERATION_CODES.TICK_NOT_BOUNDARY, 'TICK_NOT_BOUNDARY', {
        sessionId,
        sessionKind,
        tick: input.tick,
      });
    }
    if (!isBoundedId(input.versionId)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INVALID_VERSION_ID', {
        sessionId,
        sessionKind,
        tick: input.tick,
        versionId: null,
      });
    }
    if (input.profileId !== undefined && !isBoundedId(input.profileId)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INVALID_PROFILE_ID', {
        sessionId,
        sessionKind,
        tick: input.tick,
        versionId: input.versionId,
      });
    }
    const tick = input.tick;
    const versionId = input.versionId;
    const targetProfileId = input.profileId
      ?? barrierProfileId
      ?? barrierState()?.profileId
      ?? null;

    const beforeFactsResult = readProtectedFacts(untouchedFacts);
    if (!beforeFactsResult.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, beforeFactsResult.reason, {
        sessionId,
        sessionKind,
        tick,
        versionId,
        detail: beforeFactsResult.detail ?? null,
      });
    }
    const beforeFacts = beforeFactsResult.value;
    const beforeState = barrierState();
    const previousLearningEpoch = isNonNegativeSafeInteger(beforeState?.learningEpoch)
      ? beforeState.learningEpoch : null;
    const previousActiveVersionId = typeof beforeState?.activeVersionId === 'string'
      ? beforeState.activeVersionId : null;

    const request = {
      tick,
      versionId,
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
    };
    let raw;
    try {
      raw = barrier.restore(request);
    } catch (error) {
      const guard = guardFailure('BARRIER_THROW', beforeFacts, {
        tick,
        versionId,
      });
      if (guard) return guard;
      rejectedCount += 1;
      const result = refusal(SESSION_OPERATION_CODES.BARRIER_FAILED,
        typeof error?.reason === 'string'
          ? error.reason
          : (typeof error?.message === 'string' ? error.message.slice(0, 256) : 'BARRIER_THREW'), {
          barrierCode: typeof error?.reason === 'string' ? error.reason : null,
          barrierStatus: null,
          committed: false,
          activated: false,
          pending: false,
          writesNothing: true,
          noWrites: true,
          rolledBack: false,
          rollbackExact: false,
          tick,
          profileId: targetProfileId,
          versionId,
          previousVersionId: previousActiveVersionId,
          previousLearningEpoch,
          learningEpoch: previousLearningEpoch,
          progressionCalls: 0,
        });
      lastResult = result;
      return result;
    }

    if (!isPlainObject(raw)) {
      const guard = guardFailure('BARRIER_INVALID', beforeFacts, { tick, versionId });
      if (guard) return guard;
      rejectedCount += 1;
      const result = refusal(SESSION_OPERATION_CODES.BARRIER_FAILED, 'BARRIER_EMPTY_RESULT', {
        barrierStatus: null,
        committed: false,
        activated: false,
        pending: false,
        writesNothing: true,
        noWrites: true,
        tick,
        profileId: targetProfileId,
        versionId,
        previousVersionId: previousActiveVersionId,
        previousLearningEpoch,
        learningEpoch: previousLearningEpoch,
        progressionCalls: 0,
      });
      lastResult = result;
      return result;
    }

    const isPending = raw.status === 'PENDING' || raw.pending === true;
    if (raw.ok === true && isPending) {
      const guard = guardFailure('BARRIER_PENDING', beforeFacts, { tick, versionId });
      if (guard) return guard;
      const afterState = barrierState();
      pendingCount += 1;
      const result = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: SESSION_OPERATION_CODES.PENDING,
        accepted: true,
        code: SESSION_OPERATION_CODES.TICK_NOT_REACHED,
        reason: SESSION_OPERATION_CODES.TICK_NOT_REACHED,
        pending: true,
        duplicate: raw.duplicate === true,
        committed: false,
        activated: false,
        noWrites: true,
        writesNothing: true,
        sessionId,
        sessionKind,
        playerId,
        tick,
        profileId: raw.profileId ?? afterState?.profileId ?? targetProfileId,
        versionId: raw.versionId ?? raw.targetVersionId ?? versionId,
        previousVersionId: afterState?.activeVersionId ?? previousActiveVersionId,
        previousLearningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        learningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        resolveAtTick: isNonNegativeSafeInteger(raw.resolveAtTick) ? raw.resolveAtTick : tick + 1,
        barrierId: raw.barrierId ?? raw.barrier?.barrierId ?? afterState?.pendingBarrierId ?? null,
        barrierStatus: raw.status ?? 'PENDING',
        storeEffect: raw.storeEffect ?? 'NONE',
        progressionCalls: 0,
        sideEffects: zeroSideEffects(),
      });
      lastResult = result;
      return result;
    }

    if (raw.ok === true && (raw.status === 'ALREADY_ACTIVE' || raw.alreadyActive === true)) {
      const guard = guardFailure('BARRIER_ALREADY_ACTIVE', beforeFacts, { tick, versionId });
      if (guard) return guard;
      const afterState = barrierState();
      alreadyActiveCount += 1;
      const result = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: SESSION_OPERATION_CODES.ALREADY_ACTIVE,
        accepted: false,
        code: SESSION_OPERATION_CODES.ALREADY_ACTIVE,
        reason: SESSION_OPERATION_CODES.ALREADY_ACTIVE,
        alreadyActive: true,
        noBarrier: raw.noBarrier !== false,
        noOp: true,
        pending: false,
        duplicate: raw.duplicate === true,
        committed: false,
        activated: false,
        noWrites: true,
        writesNothing: true,
        sessionId,
        sessionKind,
        playerId,
        tick,
        profileId: raw.profileId ?? afterState?.profileId ?? targetProfileId,
        versionId: raw.versionId ?? raw.targetVersionId ?? versionId,
        previousVersionId: afterState?.activeVersionId ?? previousActiveVersionId,
        previousLearningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        learningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        storeEffect: raw.storeEffect ?? 'NONE',
        progressionCalls: 0,
        sideEffects: zeroSideEffects(),
      });
      lastResult = result;
      return result;
    }

    if (raw.ok === true && raw.status === SESSION_OPERATION_CODES.SAME_TARGET) {
      const guard = guardFailure('BARRIER_SAME_TARGET', beforeFacts, { tick, versionId });
      if (guard) return guard;
      const afterState = barrierState();
      sameTargetCount += 1;
      const result = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: SESSION_OPERATION_CODES.SAME_TARGET,
        accepted: false,
        code: SESSION_OPERATION_CODES.SAME_TARGET,
        reason: SESSION_OPERATION_CODES.SAME_TARGET,
        sameTarget: true,
        noOp: true,
        noBarrier: raw.noBarrier !== false,
        pending: false,
        committed: false,
        activated: false,
        noWrites: true,
        writesNothing: true,
        sessionId,
        sessionKind,
        playerId,
        tick,
        profileId: raw.profileId ?? afterState?.profileId ?? targetProfileId,
        versionId: raw.versionId ?? raw.targetVersionId ?? versionId,
        previousVersionId: afterState?.activeVersionId ?? previousActiveVersionId,
        previousLearningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        learningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
        storeEffect: raw.storeEffect ?? 'NONE',
        progressionCalls: 0,
        sideEffects: zeroSideEffects(),
      });
      lastResult = result;
      return result;
    }

    if (raw.ok === true && (raw.status === 'COMMITTED' || raw.committed === true)) {
      const guard = guardFailure('BARRIER_COMMIT', beforeFacts, { tick, versionId });
      if (guard) return guard;
      const afterState = barrierState();
      const learningEpoch = isNonNegativeSafeInteger(raw.learningEpoch)
        ? raw.learningEpoch
        : (isNonNegativeSafeInteger(afterState?.learningEpoch) ? afterState.learningEpoch : null);
      const previousEpoch = isNonNegativeSafeInteger(raw.previousLearningEpoch)
        ? raw.previousLearningEpoch
        : previousLearningEpoch;
      const physicalStateUnchanged = raw.physicalStateUnchanged !== false;
      const versionMutationViolation = raw.versionMutationViolation ?? null;
      const activation = isPlainObject(raw.activation) ? raw.activation : null;
      const activated = activation !== null
        && (activation.accepted === true || activation.ok === true)
        && activation.duplicate !== true;
      const cancelledJobs = isNonNegativeSafeInteger(raw.cancelledJobs)
        ? raw.cancelledJobs
        : (isNonNegativeSafeInteger(raw.cancelled) ? raw.cancelled : 0);
      const sideEffects = zeroSideEffects();
      sideEffects.activationWrites = activated ? 1 : 0;
      sideEffects.segmentCloses = raw.closedSegment ? 1 : 0;
      sideEffects.jobInvalidations = cancelledJobs;
      const ok = physicalStateUnchanged && versionMutationViolation === null;
      committedCount += 1;
      const result = deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok,
        status: ok ? SESSION_OPERATION_CODES.COMMITTED : SESSION_OPERATION_CODES.REJECTED,
        accepted: ok,
        code: ok ? null : (versionMutationViolation ?? 'PHYSICAL_STATE_CHANGED'),
        reason: ok ? null : (versionMutationViolation ?? 'PHYSICAL_STATE_CHANGED'),
        pending: false,
        duplicate: false,
        committed: true,
        activated,
        writesNothing: false,
        sessionId,
        sessionKind,
        playerId,
        tick,
        committedAtTick: isNonNegativeSafeInteger(raw.committedAtTick)
          ? raw.committedAtTick : tick,
        profileId: raw.profileId ?? afterState?.profileId ?? targetProfileId,
        versionId: raw.targetVersionId ?? raw.versionId ?? versionId,
        previousVersionId: raw.previousActiveVersionId ?? previousActiveVersionId,
        baseVersionId: raw.baseVersionId ?? afterState?.baseVersionId ?? null,
        previousLearningEpoch: previousEpoch,
        learningEpoch,
        storeEffect: raw.storeEffect ?? 'NONE',
        progressionCalls: 0,
        activatedVersionId: activation?.command?.versionId
          ?? activation?.versionId
          ?? (activated ? (raw.targetVersionId ?? raw.versionId ?? versionId) : null),
        activationStatus: activation?.status ?? null,
        activationActivateAtTick: activation?.command?.activateAtTick ?? null,
        closedSegmentId: raw.closedSegment?.segmentId ?? null,
        closedSegmentReason: raw.closeReceipt?.reason
          ?? raw.closedSegment?.closeReason
          ?? raw.closedSegment?.reason
          ?? null,
        openedSegmentId: raw.openedSegment?.segmentId ?? null,
        cancelledJobs,
        jobInvalidations: cancelledJobs,
        oldGeneration: raw.oldGeneration ?? null,
        physicalStateUnchanged,
        versionMutationViolation,
        violations: Array.isArray(raw.violations) ? raw.violations : [],
        worldUntouched: physicalStateUnchanged,
        progressUntouched: true,
        sideEffects,
      });
      lastResult = result;
      return result;
    }

    const guard = guardFailure('BARRIER_REJECTED', beforeFacts, { tick, versionId });
    if (guard) return guard;
    const afterState = barrierState();
    rejectedCount += 1;
    const failedAfterPublication = raw.failedAfterPublication === true;
    const sideEffects = zeroSideEffects();
    if (failedAfterPublication) {
      sideEffects.activationWrites = isPlainObject(raw.activation) ? 1 : 0;
      sideEffects.segmentCloses = raw.closedSegment ? 1 : 0;
      sideEffects.jobInvalidations = isNonNegativeSafeInteger(raw.cancelledJobs)
        ? raw.cancelledJobs : 0;
    }
    const result = deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      ok: false,
      status: SESSION_OPERATION_CODES.REJECTED,
      accepted: false,
      code: raw.code ?? raw.reason ?? SESSION_OPERATION_CODES.BARRIER_REJECTED,
      reason: raw.code ?? raw.reason ?? SESSION_OPERATION_CODES.BARRIER_REJECTED,
      barrierCode: raw.code ?? null,
      barrierStatus: raw.status ?? null,
      pending: false,
      duplicate: false,
      committed: false,
      activated: false,
      writesNothing: !failedAfterPublication,
      noWrites: !failedAfterPublication,
      failedAfterPublication,
      rolledBack: raw.rolledBack === true,
      rollbackExact: raw.rollbackExact === true,
      physicalStateUnchanged: raw.physicalStateUnchanged ?? null,
      sessionId,
      sessionKind,
      playerId,
      tick,
      profileId: raw.profileId ?? afterState?.profileId ?? targetProfileId,
      versionId: raw.targetVersionId ?? raw.versionId ?? versionId,
      previousVersionId: afterState?.activeVersionId ?? previousActiveVersionId,
      previousLearningEpoch: raw.previousLearningEpoch ?? previousLearningEpoch,
      learningEpoch: afterState?.learningEpoch ?? previousLearningEpoch,
      progressionCalls: 0,
      sideEffects,
    });
    lastResult = result;
    return result;
  }

  function checkGeneration(identity) {
    if (typeof barrier.checkGeneration !== 'function') {
      return refusal(SESSION_OPERATION_CODES.BARRIER_FAILED, 'CHECK_GENERATION_UNAVAILABLE', {
        sessionId,
        sessionKind,
      });
    }
    try {
      return barrier.checkGeneration(identity);
    } catch (error) {
      return refusal(SESSION_OPERATION_CODES.BARRIER_FAILED,
        typeof error?.reason === 'string' ? error.reason : 'CHECK_GENERATION_THREW', {
          sessionId,
          sessionKind,
          detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
        });
    }
  }

  function readModel() {
    let barrierStats = null;
    if (typeof barrier.stats === 'function') {
      try { barrierStats = barrier.stats(); } catch { barrierStats = null; }
    }
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      schemaVersion: SESSION_OPERATIONS_SCHEMA_VERSION,
      sessionId,
      sessionKind,
      playerId,
      barrierState: barrierState(),
      pendingCount,
      committedCount,
      alreadyActiveCount,
      sameTargetCount,
      rejectedCount,
      lastResultStatus: lastResult ? lastResult.status : null,
      barrierStats,
    });
  }

  function stats() {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      pendingCount,
      committedCount,
      alreadyActiveCount,
      sameTargetCount,
      rejectedCount,
      lastResult: lastResult ? lastResult.status : null,
    });
  }

  return Object.freeze({
    version: SESSION_OPERATIONS_VERSION,
    restoreStyle,
    restore: restoreStyle,
    checkGeneration,
    getState: barrierState,
    readModel,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* World reset operation (fresh city, keep style)                             */
/* -------------------------------------------------------------------------- */

function normalizeCloseReport(raw, label) {
  if (raw === undefined || raw === null) {
    return { ok: true, count: 0, ids: [], reason: null, revenueDeltaMinorUnits: null };
  }
  if (isNonNegativeSafeInteger(raw)) {
    return { ok: true, count: raw, ids: [], reason: null, revenueDeltaMinorUnits: null };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: `INVALID_${label}_REPORT` };
  }
  const rawIds = raw.ids ?? raw.closedIds ?? [];
  if (!Array.isArray(rawIds)) return { ok: false, reason: `INVALID_${label}_IDS` };
  const ids = [];
  const seen = new Set();
  for (const id of rawIds) {
    if (!isBoundedId(id)) return { ok: false, reason: `INVALID_${label}_ID` };
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  const countRaw = raw.count ?? raw.closed ?? ids.length;
  if (!isNonNegativeSafeInteger(countRaw)) {
    return { ok: false, reason: `INVALID_${label}_COUNT` };
  }
  const reason = raw.reason ?? null;
  if (reason !== null && reason !== WORLD_RESET_REASON) {
    return { ok: false, reason: `INVALID_${label}_REASON`, actualReason: reason };
  }
  let revenueDeltaMinorUnits = null;
  if (raw.revenueDeltaMinorUnits !== undefined) {
    if (!isFiniteNumber(raw.revenueDeltaMinorUnits)) {
      return { ok: false, reason: `INVALID_${label}_REVENUE_DELTA` };
    }
    revenueDeltaMinorUnits = raw.revenueDeltaMinorUnits;
  }
  return { ok: true, count: countRaw, ids, reason, revenueDeltaMinorUnits };
}

export function createWorldResetOperation(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWorldResetOperation options must be a plain object');
  const unknown = rejectUnknownFields(
    options,
    [
      'sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId',
      'initialEpochs', 'resetPort', 'checkpointPort', 'protectedFacts', 'versions',
    ],
    'options',
  );
  if (unknown) throw new TypeError(`createWorldResetOperation unknown option: ${unknown}`);
  if (!isBoundedId(options.sessionId)) throw new TypeError('sessionId must be a bounded identifier');
  if (!SESSION_KIND_SET.has(options.sessionKind)) throw new TypeError('sessionKind must be ACADEMY or CHAOS');
  if (!isBoundedId(options.playerId)) throw new TypeError('playerId must be a bounded identifier');
  if (!isBoundedId(options.profileId)) throw new TypeError('profileId must be a bounded identifier');
  if (!isBoundedId(options.activeVersionId)) throw new TypeError('activeVersionId must be a bounded identifier');
  if (options.versions !== undefined && !isPlainObject(options.versions)) {
    throw new TypeError('versions must be a plain object when provided');
  }
  const initial = options.initialEpochs ?? {};
  if (!isPlainObject(initial)) throw new TypeError('initialEpochs must be a plain object');
  const unknownInitial = rejectUnknownFields(initial, ['worldEpoch', 'learningEpoch', 'economyEpoch'], 'initialEpochs');
  if (unknownInitial) throw new TypeError(`unknown initialEpochs field: ${unknownInitial}`);
  const initialEpochs = {
    worldEpoch: initial.worldEpoch ?? 0,
    learningEpoch: initial.learningEpoch ?? 0,
    economyEpoch: initial.economyEpoch ?? 0,
  };
  for (const key of ['worldEpoch', 'learningEpoch', 'economyEpoch']) {
    if (!isNonNegativeSafeInteger(initialEpochs[key])) {
      throw new TypeError(`initialEpochs.${key} must be a non-negative safe integer`);
    }
  }
  const resetPort = options.resetPort;
  if (!isPlainObject(resetPort) || typeof resetPort.prepare !== 'function') {
    throw new TypeError('reset.resetPort must provide prepare()');
  }
  const checkpointPort = options.checkpointPort;
  if (!isPlainObject(checkpointPort) || typeof checkpointPort.capture !== 'function'
    || typeof checkpointPort.commit !== 'function') {
    throw new TypeError('reset.checkpointPort must provide capture() and commit()');
  }
  if (options.protectedFacts !== undefined) {
    if (!isPlainObject(options.protectedFacts)
      || typeof options.protectedFacts.snapshot !== 'function') {
      throw new TypeError('reset.protectedFacts must provide snapshot()');
    }
    if (options.protectedFacts.restore !== undefined
      && typeof options.protectedFacts.restore !== 'function') {
      throw new TypeError('reset.protectedFacts.restore must be a function when provided');
    }
  }
  const protectedFacts = options.protectedFacts ?? null;
  const sessionId = options.sessionId;
  const sessionKind = options.sessionKind;
  const playerId = options.playerId;
  const profileId = options.profileId;
  const activeVersionId = options.activeVersionId;
  const versions = options.versions ? clonePlainOrNull(options.versions) : null;

  let epochs = { ...initialEpochs };
  let currentTick = 0;
  let resetsCommitted = 0;
  let lastCommitted = null;
  let lastResult = null;
  const invalidatedJobIds = new Set();
  const invalidatedJobOrder = [];

  function markInvalidatedJobIds(ids) {
    for (const id of ids) {
      if (!isBoundedId(id) || invalidatedJobIds.has(id)) continue;
      invalidatedJobIds.add(id);
      invalidatedJobOrder.push(id);
      while (invalidatedJobOrder.length > SESSION_OPERATION_LIMITS.maxInvalidatedJobIds) {
        const removed = invalidatedJobOrder.shift();
        invalidatedJobIds.delete(removed);
      }
    }
  }

  function resultEpochs() {
    return deepFreeze({ ...epochs });
  }

  function resetFailure(code, reason, extras = {}) {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      ok: false,
      status: SESSION_OPERATION_CODES.REJECTED,
      accepted: false,
      code,
      reason: reason ?? code,
      committed: false,
      checkpointCommitted: false,
      durable: false,
      worldChanged: false,
      rolledBack: true,
      sessionId,
      sessionKind,
      epochs: resultEpochs(),
      previousCheckpointPreserved: true,
      sideEffects: zeroSideEffects(),
      ...extras,
    });
  }

  function guardFailure(phase, before, extras = {}) {
    const afterRead = readProtectedFacts(protectedFacts);
    if (!afterRead.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, afterRead.reason, {
        sessionId,
        sessionKind,
        phase,
        detail: afterRead.detail ?? null,
        epochs: resultEpochs(),
        ...extras,
      });
    }
    if (!before) return null;
    const mutation = classifyProtectedMutation(before, afterRead.value);
    if (!mutation) return null;
    const restore = restoreProtectedFacts(protectedFacts, before);
    return refusal(mutation.code, mutation.reason, {
      sessionId,
      sessionKind,
      phase,
      xpDelta: mutation.xpDelta ?? 0,
      factsRestored: restore.restored,
      restoreAttempted: restore.attempted,
      epochs: resultEpochs(),
      ...extras,
    });
  }

  function checkpointSummary(capture, commitResult, tick) {
    const record = isPlainObject(capture?.record) ? capture.record : null;
    return {
      checkpointId: commitResult?.checkpointId
        ?? capture?.checkpointId
        ?? record?.checkpointId
        ?? null,
      checksum: commitResult?.checksum
        ?? capture?.checksum
        ?? record?.checksum
        ?? null,
      generation: commitResult?.generation
        ?? capture?.generation
        ?? record?.generation
        ?? null,
      tick: commitResult?.tick ?? capture?.tick ?? record?.tick ?? tick,
      sessionId,
      sessionKind,
      worldEpoch: record?.worldEpoch ?? record?.snapshot?.session?.worldEpoch ?? null,
      learningEpoch: record?.learningEpoch ?? record?.snapshot?.session?.learningEpoch ?? null,
      economyEpoch: record?.economyEpoch ?? record?.snapshot?.session?.economyEpoch ?? null,
      durable: commitResult?.durable === true,
      committed: commitResult?.committed === true,
      reason: WORLD_RESET_REASON,
      writtenBeforeWorldCommit: true,
    };
  }

  function validateCapture(capture, tick, nextEpochs) {
    if (!isPlainObject(capture) || capture.ok !== true) {
      return { ok: false, reason: isPlainObject(capture) ? capture.reason ?? capture.code ?? 'CAPTURE_REFUSED' : 'CAPTURE_INVALID' };
    }
    const record = capture.record;
    if (!isPlainObject(record)) {
      return { ok: false, reason: 'CAPTURE_RECORD_MISSING' };
    }
    if (record.sessionId !== sessionId || record.sessionKind !== sessionKind) {
      return { ok: false, reason: 'CAPTURE_SESSION_MISMATCH' };
    }
    if (record.profileId !== profileId || record.activeVersionId !== activeVersionId) {
      return { ok: false, reason: 'CAPTURE_PROFILE_MISMATCH' };
    }
    if (record.tick !== tick) return { ok: false, reason: 'CAPTURE_TICK_MISMATCH' };
    if (record.worldEpoch !== nextEpochs.worldEpoch
      || record.learningEpoch !== nextEpochs.learningEpoch
      || record.economyEpoch !== nextEpochs.economyEpoch) {
      return { ok: false, reason: 'CAPTURE_EPOCH_MISMATCH' };
    }
    if (isPlainObject(capture.context)) {
      const context = capture.context;
      if (context.sessionId !== sessionId || context.sessionKind !== sessionKind
        || context.worldEpoch !== nextEpochs.worldEpoch
        || context.learningEpoch !== nextEpochs.learningEpoch
        || context.economyEpoch !== nextEpochs.economyEpoch) {
        return { ok: false, reason: 'CAPTURE_CONTEXT_MISMATCH' };
      }
    }
    return { ok: true, record };
  }

  async function resetWorld(input = {}) {
    if (!isPlainObject(input)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, 'INPUT_NOT_PLAIN', {
        sessionId,
        sessionKind,
        epochs: resultEpochs(),
      });
    }
    const unknownInput = rejectUnknownFields(input, ['tick', 'atBoundary', 'crashAt'], 'input');
    if (unknownInput) {
      return refusal(SESSION_OPERATION_CODES.INVALID_INPUT, unknownInput, {
        sessionId,
        sessionKind,
        epochs: resultEpochs(),
      });
    }
    if (!isNonNegativeSafeInteger(input.tick)) {
      return refusal(SESSION_OPERATION_CODES.INVALID_TICK, 'INVALID_TICK', {
        sessionId,
        sessionKind,
        tick: input.tick ?? null,
        epochs: resultEpochs(),
      });
    }
    const tick = input.tick;
    if (input.atBoundary === false) {
      return refusal(SESSION_OPERATION_CODES.TICK_NOT_BOUNDARY, 'TICK_NOT_BOUNDARY', {
        sessionId,
        sessionKind,
        tick,
        epochs: resultEpochs(),
      });
    }
    if (lastCommitted !== null && tick < lastCommitted.tick) {
      return refusal(SESSION_OPERATION_CODES.STALE_TICK, 'STALE_TICK', {
        sessionId,
        sessionKind,
        tick,
        lastCommittedTick: lastCommitted.tick,
        epochs: resultEpochs(),
      });
    }
    if (lastCommitted !== null && lastCommitted.tick === tick) {
      return deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: true,
        status: SESSION_OPERATION_CODES.IDEMPOTENT,
        accepted: true,
        code: SESSION_OPERATION_CODES.IDEMPOTENT,
        reason: 'RESET_ALREADY_COMMITTED',
        idempotent: true,
        duplicate: true,
        changed: false,
        sessionId,
        sessionKind,
        tick,
        worldReset: false,
        freshCity: false,
        epochs: resultEpochs(),
        previousEpochs: lastCommitted.previousEpochs,
        epochIncrements: { world: 0, learning: 0, economy: 0 },
        checkpoint: lastCommitted.checkpoint,
        checkpointCommittedBeforeWorldCommit: false,
        closed: deepFreeze({
          segments: { count: 0, ids: [], reason: WORLD_RESET_REASON },
          rides: { count: 0, ids: [], reason: WORLD_RESET_REASON, revenueDeltaMinorUnits: 0 },
          challenges: { count: 0, ids: [], reason: WORLD_RESET_REASON },
        }),
        jobs: deepFreeze({ reason: WORLD_JOB_INVALIDATION_REASON, cancelled: 0, invalidatedJobIds: [] }),
        launch: WORLD_RESET_LAUNCH,
        replayDiscontinuity: lastCommitted.replayDiscontinuity,
        economySeries: lastCommitted.economySeries,
        preserved: lastCommitted.preserved,
        inventedRevenueMinorUnits: 0,
        missionCompletions: 0,
        rewardGrants: 0,
        profileWrites: 0,
        xpWrites: 0,
        rewardWrites: 0,
        missionWrites: 0,
        sideEffects: zeroSideEffects(),
      });
    }

    const beforeFactsResult = readProtectedFacts(protectedFacts);
    if (!beforeFactsResult.ok) {
      return refusal(SESSION_OPERATION_CODES.INVALID_PROTECTED_SNAPSHOT, beforeFactsResult.reason, {
        sessionId,
        sessionKind,
        tick,
        epochs: resultEpochs(),
        detail: beforeFactsResult.detail ?? null,
      });
    }
    const beforeFacts = beforeFactsResult.value;

    const previousEpochs = { ...epochs };
    const nextEpochs = {
      worldEpoch: previousEpochs.worldEpoch + 1,
      learningEpoch: previousEpochs.learningEpoch + 1,
      economyEpoch: previousEpochs.economyEpoch + 1,
    };
    if (!isNonNegativeSafeInteger(nextEpochs.worldEpoch)
      || !isNonNegativeSafeInteger(nextEpochs.learningEpoch)
      || !isNonNegativeSafeInteger(nextEpochs.economyEpoch)) {
      return resetFailure(SESSION_OPERATION_CODES.INVALID_INPUT, 'EPOCH_OVERFLOW', { tick });
    }
    const replayDiscontinuity = deepFreeze({
      marked: true,
      reason: WORLD_RESET_REASON,
      sessionId,
      sessionKind,
      tick,
      previousWorldEpoch: previousEpochs.worldEpoch,
      worldEpoch: nextEpochs.worldEpoch,
      previousLearningEpoch: previousEpochs.learningEpoch,
      learningEpoch: nextEpochs.learningEpoch,
      previousEconomyEpoch: previousEpochs.economyEpoch,
      economyEpoch: nextEpochs.economyEpoch,
      jobInvalidationReason: WORLD_JOB_INVALIDATION_REASON,
      economySeriesReason: 'EXPLICIT_RESET',
    });
    const nextContext = deepFreeze({
      sessionId,
      sessionKind,
      playerId,
      profileId,
      activeVersionId,
      worldEpoch: nextEpochs.worldEpoch,
      learningEpoch: nextEpochs.learningEpoch,
      economyEpoch: nextEpochs.economyEpoch,
      ...(versions !== null ? { versions: versions } : {}),
    });
    const prepareRequest = deepFreeze({
      tick,
      reason: WORLD_RESET_REASON,
      sessionId,
      sessionKind,
      playerId,
      profileId,
      activeVersionId,
      currentEpochs: deepFreeze({ ...previousEpochs }),
      nextEpochs: deepFreeze({ ...nextEpochs }),
      launch: WORLD_RESET_LAUNCH,
      jobInvalidationReason: WORLD_JOB_INVALIDATION_REASON,
      economyEpochReason: 'EXPLICIT_RESET',
      replayDiscontinuity,
      context: nextContext,
    });

    let stage = null;
    const abortPrepared = (prepared) => {
      let aborted = false;
      try {
        if (stage && typeof stage.abort === 'function') {
          stage.abort();
          aborted = true;
        } else if (isPlainObject(prepared) && typeof prepared.abort === 'function') {
          prepared.abort();
          aborted = true;
        }
      } catch {
        aborted = false;
      }
      return aborted;
    };

    let prepared;
    try {
      prepared = await resetPort.prepare(prepareRequest);
    } catch (error) {
      const guard = guardFailure('PREPARE_THROW', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.PREPARE_FAILED, 'PREPARE_THREW', {
        tick,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    if (prepared === null || prepared === undefined || prepared === false) {
      const guard = guardFailure('PREPARE', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.PREPARE_FAILED, 'PREPARE_EMPTY', { tick });
    }
    if (isPlainObject(prepared) && prepared.ok === false) {
      const guard = guardFailure('PREPARE', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.PREPARE_FAILED,
        prepared.reason ?? prepared.code ?? 'PREPARE_REJECTED', { tick });
    }
    if (isPlainObject(prepared) && prepared.stage !== undefined) {
      stage = prepared.stage;
    } else if (isPlainObject(prepared) && typeof prepared.activate === 'function') {
      stage = prepared;
    }
    if (!isPlainObject(stage) || typeof stage.activate !== 'function') {
      const aborted = abortPrepared(prepared);
      const guard = guardFailure('PREPARE', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.PREPARE_FAILED, 'INVALID_STAGE', {
        tick,
        stageAborted: aborted,
      });
    }
    let guard = guardFailure('PREPARE', beforeFacts, { tick });
    if (guard) {
      abortPrepared(prepared);
      return { ...guard, stageAborted: true, checkpointCommitted: false };
    }

    // Durable SCENARIO_RESET checkpoint (staged state) BEFORE world activation.
    let capture;
    try {
      capture = await checkpointPort.capture({
        tick,
        context: nextContext,
        stage,
        reason: WORLD_RESET_REASON,
        request: prepareRequest,
      });
    } catch (error) {
      const aborted = abortPrepared(prepared);
      guard = guardFailure('CAPTURE_THROW', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.SAVE_FAILED, 'CHECKPOINT_CAPTURE_THREW', {
        tick,
        stage: 'CAPTURE',
        stageAborted: aborted,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    guard = guardFailure('CAPTURE', beforeFacts, { tick });
    if (guard) {
      abortPrepared(prepared);
      return { ...guard, stageAborted: true, checkpointCommitted: false };
    }
    const captureCheck = validateCapture(capture, tick, nextEpochs);
    if (!captureCheck.ok) {
      const aborted = abortPrepared(prepared);
      return resetFailure(SESSION_OPERATION_CODES.SAVE_FAILED, captureCheck.reason, {
        tick,
        stage: 'CAPTURE',
        stageAborted: aborted,
        captureCause: captureCheck.reason,
      });
    }

    let commitResult;
    try {
      commitResult = await checkpointPort.commit({
        capture,
        tick,
        crashAt: input.crashAt ?? null,
        progressRows: [],
        reason: WORLD_RESET_REASON,
        sessionId,
        sessionKind,
        context: nextContext,
      });
    } catch (error) {
      const aborted = abortPrepared(prepared);
      guard = guardFailure('COMMIT_THROW', beforeFacts, { tick });
      if (guard) return guard;
      return resetFailure(SESSION_OPERATION_CODES.SAVE_FAILED, 'CHECKPOINT_COMMIT_THREW', {
        tick,
        stage: 'COMMIT',
        stageAborted: aborted,
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    guard = guardFailure('COMMIT', beforeFacts, { tick });
    if (guard) {
      abortPrepared(prepared);
      return { ...guard, stageAborted: true, checkpointCommitted: false };
    }
    if (!isOkOutcome(commitResult, { requireCommitted: true, requireDurable: true })) {
      const aborted = abortPrepared(prepared);
      return resetFailure(SESSION_OPERATION_CODES.SAVE_FAILED,
        isPlainObject(commitResult)
          ? commitResult.reason ?? commitResult.code ?? 'CHECKPOINT_COMMIT_FAILED'
          : 'CHECKPOINT_COMMIT_FAILED', {
          tick,
          stage: 'COMMIT',
          stageAborted: aborted,
          commitCause: isPlainObject(commitResult) ? commitResult.code ?? null : null,
          generation: captureCheck.record.generation ?? null,
          checkpointId: captureCheck.record.checkpointId ?? null,
        });
    }

    let activation;
    try {
      activation = await stage.activate({
        tick,
        nextEpochs: deepFreeze({ ...nextEpochs }),
        launch: WORLD_RESET_LAUNCH,
        replayDiscontinuity,
        context: nextContext,
      });
    } catch (error) {
      activation = {
        ok: false,
        reason: 'ACTIVATION_THREW',
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      };
    }
    if (!isPlainObject(activation) || activation.ok === false) {
      return deepFreeze({
        version: SESSION_OPERATIONS_VERSION,
        ok: false,
        status: SESSION_OPERATION_CODES.REJECTED,
        accepted: false,
        code: SESSION_OPERATION_CODES.WORLD_COMMIT_FAILED,
        reason: isPlainObject(activation) ? activation.reason ?? 'ACTIVATION_REFUSED' : 'ACTIVATION_INVALID',
        committed: false,
        checkpointCommitted: true,
        durable: commitResult?.durable === true,
        worldChanged: false,
        rolledBack: false,
        activationFailed: true,
        sessionId,
        sessionKind,
        tick,
        epochs: resultEpochs(),
        previousEpochs: deepFreeze(previousEpochs),
        checkpoint: deepFreeze(checkpointSummary(capture, commitResult, tick)),
        sideEffects: zeroSideEffects(),
      });
    }

    const invalidActivation = (reason, extras = {}) => deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      ok: false,
      status: SESSION_OPERATION_CODES.REJECTED,
      accepted: false,
      code: SESSION_OPERATION_CODES.WORLD_COMMIT_FAILED,
      reason,
      committed: false,
      checkpointCommitted: true,
      durable: commitResult?.durable === true,
      worldChanged: false,
      rolledBack: false,
      activationReportInvalid: true,
      sessionId,
      sessionKind,
      tick,
      epochs: resultEpochs(),
      previousEpochs: deepFreeze(previousEpochs),
      checkpoint: deepFreeze(checkpointSummary(capture, commitResult, tick)),
      sideEffects: zeroSideEffects(),
      ...extras,
    });
    if (!isPlainObject(activation.closed)) {
      return invalidActivation('ACTIVATION_CLOSED_REPORT_MISSING');
    }
    const closedSegments = normalizeCloseReport(activation.closed.segments, 'SEGMENTS');
    const closedRides = normalizeCloseReport(activation.closed.rides, 'RIDES');
    const closedChallenges = normalizeCloseReport(activation.closed.challenges, 'CHALLENGES');
    if (!closedSegments.ok || !closedRides.ok || !closedChallenges.ok) {
      return invalidActivation(!closedSegments.ok ? closedSegments.reason
        : (!closedRides.ok ? closedRides.reason : closedChallenges.reason));
    }
    const forbiddenNonZero = [
      ['revenueDeltaMinorUnits', activation.revenueDeltaMinorUnits],
      ['inventedRevenueMinorUnits', activation.inventedRevenueMinorUnits],
      ['missionCompletions', activation.missionCompletions],
      ['rewardGrants', activation.rewardGrants],
      ['xpWrites', activation.xpWrites],
      ['profileWrites', activation.profileWrites],
      ['rewardWrites', activation.rewardWrites],
      ['rideRevenueDeltaMinorUnits', closedRides.revenueDeltaMinorUnits],
    ];
    for (const [label, value] of forbiddenNonZero) {
      if (value === undefined || value === null) continue;
      if (!isFiniteNumber(value)) return invalidActivation(`ACTIVATION_${label.toUpperCase()}_INVALID`);
      if (value !== 0) return invalidActivation(`ACTIVATION_${label.toUpperCase()}_NONZERO`, { [label]: value });
    }
    if (!isPlainObject(activation.jobs)) {
      return invalidActivation('ACTIVATION_JOBS_REPORT_MISSING');
    }
    if (activation.jobs.reason !== WORLD_JOB_INVALIDATION_REASON) {
      return invalidActivation('ACTIVATION_JOBS_REASON_INVALID', {
        jobsReason: typeof activation.jobs.reason === 'string' ? activation.jobs.reason : null,
      });
    }
    const rawInvalidatedIds = activation.jobs.invalidatedJobIds ?? [];
    if (!Array.isArray(rawInvalidatedIds)) return invalidActivation('ACTIVATION_JOB_IDS_INVALID');
    const jobIds = [];
    const jobIdSet = new Set();
    for (const id of rawInvalidatedIds) {
      if (!isBoundedId(id)) return invalidActivation('ACTIVATION_JOB_ID_INVALID');
      if (!jobIdSet.has(id)) {
        jobIdSet.add(id);
        jobIds.push(id);
      }
    }
    const cancelledJobs = activation.jobs.cancelled === undefined
      ? jobIds.length
      : activation.jobs.cancelled;
    if (!isNonNegativeSafeInteger(cancelledJobs)) return invalidActivation('ACTIVATION_JOBS_COUNT_INVALID');
    if (!isPlainObject(activation.economy)) {
      return invalidActivation('ACTIVATION_ECONOMY_REPORT_MISSING');
    }
    if (activation.economy.reason !== 'EXPLICIT_RESET') {
      return invalidActivation('ACTIVATION_ECONOMY_REASON_INVALID', {
        economyReason: typeof activation.economy.reason === 'string' ? activation.economy.reason : null,
      });
    }
    const previousEconomyIndex = activation.economy.previousEpochIndex;
    const economyEpochIndex = activation.economy.epochIndex;
    if (!isNonNegativeSafeInteger(previousEconomyIndex) || !isNonNegativeSafeInteger(economyEpochIndex)
      || economyEpochIndex !== previousEconomyIndex + 1) {
      return invalidActivation('ACTIVATION_ECONOMY_SERIES_INVALID');
    }
    if (activation.economy.historyPreserved === false
      || activation.economy.priorSeriesPreserved === false) {
      return invalidActivation('ACTIVATION_ECONOMY_HISTORY_LOST');
    }
    if (!isPlainObject(activation.launch)
      || activation.launch.paused !== true
      || activation.launch.mode !== 'AUTO') {
      return invalidActivation('ACTIVATION_LAUNCH_INVALID');
    }
    if (activation.launch.inputReleased !== undefined && activation.launch.inputReleased !== true) {
      return invalidActivation('ACTIVATION_INPUT_NOT_RELEASED');
    }
    if (activation.launch.manualVehicles !== undefined && activation.launch.manualVehicles !== 0) {
      return invalidActivation('ACTIVATION_MANUAL_VEHICLES_REMAIN');
    }
    if (activation.replayDiscontinuity !== undefined) {
      if (!isPlainObject(activation.replayDiscontinuity)
        || activation.replayDiscontinuity.marked === false) {
        return invalidActivation('ACTIVATION_REPLAY_DISCONTINUITY_INVALID');
      }
    }

    guard = guardFailure('ACTIVATION', beforeFacts, { tick });
    if (guard) {
      return {
        ...guard,
        committed: true,
        checkpointCommitted: true,
        durable: commitResult?.durable === true,
        worldChanged: false,
        rolledBack: false,
        checkpoint: deepFreeze(checkpointSummary(capture, commitResult, tick)),
      };
    }

    const closed = deepFreeze({
      segments: {
        count: closedSegments.count,
        ids: closedSegments.ids,
        reason: WORLD_RESET_REASON,
      },
      rides: {
        count: closedRides.count,
        ids: closedRides.ids,
        reason: WORLD_RESET_REASON,
        revenueDeltaMinorUnits: 0,
        inventedRevenueMinorUnits: 0,
      },
      challenges: {
        count: closedChallenges.count,
        ids: closedChallenges.ids,
        reason: WORLD_RESET_REASON,
      },
    });
    const jobs = deepFreeze({
      reason: WORLD_JOB_INVALIDATION_REASON,
      cancelled: cancelledJobs,
      invalidatedJobIds: jobIds,
    });
    const economySeries = deepFreeze({
      reason: 'EXPLICIT_RESET',
      previousEpochIndex: previousEconomyIndex,
      epochIndex: economyEpochIndex,
      historyPreserved: true,
      priorSeriesPreserved: true,
      epochCount: isNonNegativeSafeInteger(activation.economy.epochCount)
        ? activation.economy.epochCount : null,
    });
    const replayState = deepFreeze({
      ...replayDiscontinuity,
      activationRecorded: activation.replayDiscontinuity?.marked === true,
    });
    const preserved = deepFreeze({
      activeProfile: true,
      profileEvidence: true,
      preferences: true,
      xp: true,
      level: true,
      dailySet: true,
      rewards: true,
      missionProgress: true,
      history: true,
      priorEconomySeries: true,
    });
    const sideEffects = zeroSideEffects();
    sideEffects.worldResets = 1;
    sideEffects.worldWrites = 1;
    sideEffects.vehicleResets = isNonNegativeSafeInteger(activation.vehicleResets)
      ? activation.vehicleResets : 1;
    sideEffects.decorResets = 1;
    sideEffects.decorWrites = 1;
    sideEffects.segmentCloses = closed.segments.count;
    sideEffects.rideCloses = closed.rides.count;
    sideEffects.challengeCloses = closed.challenges.count;
    sideEffects.jobInvalidations = cancelledJobs;
    sideEffects.economyEpochOpens = 1;
    sideEffects.checkpointWrites = 1;
    sideEffects.launchWrites = 1;

    epochs = { ...nextEpochs };
    currentTick = tick;
    resetsCommitted += 1;
    markInvalidatedJobIds(jobIds);
    const checkpoint = deepFreeze(checkpointSummary(capture, commitResult, tick));
    const result = deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      ok: true,
      status: SESSION_OPERATION_CODES.RESET,
      accepted: true,
      code: null,
      reason: WORLD_RESET_REASON,
      idempotent: false,
      duplicate: false,
      changed: true,
      sessionId,
      sessionKind,
      tick,
      worldReset: true,
      freshCity: true,
      epochs: resultEpochs(),
      previousEpochs: deepFreeze(previousEpochs),
      epochIncrements: { world: 1, learning: 1, economy: 1 },
      checkpoint,
      checkpointCommittedBeforeWorldCommit: true,
      closed,
      jobs,
      launch: WORLD_RESET_LAUNCH,
      replayDiscontinuity: replayState,
      economySeries,
      preserved,
      inventedRevenueMinorUnits: 0,
      missionCompletions: 0,
      rewardGrants: 0,
      profileWrites: 0,
      xpWrites: 0,
      rewardWrites: 0,
      missionWrites: 0,
      sideEffects,
    });
    lastCommitted = deepFreeze({
      tick,
      previousEpochs: { ...previousEpochs },
      checkpoint,
      launch: WORLD_RESET_LAUNCH,
      replayDiscontinuity: replayState,
      economySeries,
      preserved,
    });
    lastResult = result;
    return result;
  }

  function readModel() {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      schemaVersion: SESSION_OPERATIONS_SCHEMA_VERSION,
      sessionId,
      sessionKind,
      playerId,
      profileId,
      activeVersionId,
      tick: currentTick,
      epochs: { ...epochs },
      resetsCommitted,
      lastCommittedReset: lastCommitted === null
        ? null
        : {
          tick: lastCommitted.tick,
          checkpoint: lastCommitted.checkpoint,
          epochs: { ...epochs },
          economySeries: lastCommitted.economySeries,
        },
      invalidatedJobCount: invalidatedJobIds.size,
      lastResultStatus: lastResult ? lastResult.status : null,
    });
  }

  function stats() {
    return deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      resetsCommitted,
      invalidatedJobIds: invalidatedJobIds.size,
      currentEpochs: { ...epochs },
      lastResult: lastResult ? lastResult.status : null,
    });
  }

  function validateJobResult(jobInput) {
    return validateSessionJobResult(jobInput, {
      sessionId,
      sessionKind,
      playerId,
      profileId,
      activeVersionId,
      worldEpoch: epochs.worldEpoch,
      learningEpoch: epochs.learningEpoch,
      economyEpoch: epochs.economyEpoch,
      tick: currentTick,
    }, invalidatedJobIds);
  }

  function getEpochs() {
    return resultEpochs();
  }

  return Object.freeze({
    version: SESSION_OPERATIONS_VERSION,
    resetWorld,
    reset: resetWorld,
    validateJobResult,
    validateJob: validateJobResult,
    getEpochs,
    readModel,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Combined composition (three distinct methods)                              */
/* -------------------------------------------------------------------------- */

export function createSessionOperations(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createSessionOperations options must be a plain object');
  const unknown = rejectUnknownFields(
    options,
    ['sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId', 'versions', 'recovery', 'reset', 'style'],
    'options',
  );
  if (unknown) throw new TypeError(`createSessionOperations unknown option: ${unknown}`);
  if (!isBoundedId(options.sessionId)) throw new TypeError('sessionId must be a bounded identifier');
  if (!SESSION_KIND_SET.has(options.sessionKind)) throw new TypeError('sessionKind must be ACADEMY or CHAOS');
  const shared = {
    sessionId: options.sessionId,
    sessionKind: options.sessionKind,
    ...(options.playerId !== undefined ? { playerId: options.playerId } : {}),
  };
  const recovery = options.recovery !== undefined
    ? createRecoveryOperation({ ...shared, ...(options.recovery ?? {}) })
    : null;
  const reset = options.reset !== undefined
    ? createWorldResetOperation({
      ...shared,
      ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
      ...(options.activeVersionId !== undefined ? { activeVersionId: options.activeVersionId } : {}),
      ...(options.versions !== undefined ? { versions: options.versions } : {}),
      ...(options.reset ?? {}),
    })
    : null;
  const style = options.style !== undefined
    ? createStyleRestoreOperation({ ...shared, ...(options.style ?? {}) })
    : null;
  const notConfigured = (operation) => () => refusal(
    SESSION_OPERATION_CODES.OPERATION_NOT_CONFIGURED,
    `${operation}_NOT_CONFIGURED`,
    { sessionId: options.sessionId, sessionKind: options.sessionKind },
  );
  return Object.freeze({
    version: SESSION_OPERATIONS_VERSION,
    sessionId: options.sessionId,
    sessionKind: options.sessionKind,
    recoverVehicle: recovery ? recovery.recoverVehicle : notConfigured('RECOVERY'),
    resetWorld: reset ? reset.resetWorld : async () => refusal(
      SESSION_OPERATION_CODES.OPERATION_NOT_CONFIGURED,
      'RESET_NOT_CONFIGURED',
      { sessionId: options.sessionId, sessionKind: options.sessionKind },
    ),
    restoreStyle: style ? style.restoreStyle : notConfigured('STYLE_RESTORE'),
    recovery,
    reset,
    style,
    readModel: () => deepFreeze({
      version: SESSION_OPERATIONS_VERSION,
      sessionId: options.sessionId,
      sessionKind: options.sessionKind,
      recovery: recovery ? recovery.readModel() : null,
      reset: reset ? reset.readModel() : null,
      style: style ? style.readModel() : null,
    }),
  });
}
