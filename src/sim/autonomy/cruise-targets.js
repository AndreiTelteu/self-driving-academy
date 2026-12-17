/**
 * Pure cruise-target reference computation (PBI 303, AUTOPILOT.md §4.1).
 *
 * Contract: `evaluateCruiseTarget(input)` turns validated road facts, the
 * active profile version and a validated behavior decision into the cruise
 * speed reference. Straight target is `postedSpeedLimit + speed_delta_urban`
 * or `+ speed_delta_residential`; curve target is
 * `sqrt(curve_lateral_accel * curveRadiusM)`; intersection-approach target is
 * `intersection_approach_speed`. The final reference is the minimum applicable
 * target capped by the 30 m/s coverage ceiling. A curve radius below the
 * vehicle's full-lock bicycle radius yields target `0` with a
 * `MECHANICALLY_INFEASIBLE_CURVE` diagnostic; an unknown category or missing
 * fact yields target `0`. Behavior zero states (`STOP`, `YIELD`, `BLOCKED`,
 * `SERVICE`) yield target `0` only when backed by a validated same-tick
 * behavior decision; `FOLLOW` and `CHANGE_LANE` preserve the reference.
 * Consumption requires `AUTO` authority, a fresh canonical context (age 0..6
 * ticks inclusive, future ticks stale), matching scope/actor/incarnation/lane
 * and source tick, matching profile version and a matching behavior tick.
 * Invalid, stale, foreign or mismatched input fails closed with target `0` and
 * a closed diagnostic. `readCruiseParameters(profile, options)` reads the four
 * cruise keys from a published profile version without hardcoded defaults.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen.
 * Exports: `CRUISE_TARGETS_VERSION`, `CRUISE_TARGETS_DEFAULTS`,
 * `CRUISE_TARGETS_LIMITS`, `CRUISE_PARAMETER_KEYS`, `CRUISE_CATEGORIES`,
 * `CRUISE_TARGET_STATUS`, `CRUISE_TARGET_REASON`, `readCruiseParameters`,
 * `evaluateCruiseTarget`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import {
  BEHAVIOR_ALLOWED_REASONS,
  BEHAVIOR_STATE,
} from './behavior-fsm.js';
import { readRequiredProfileParameters } from './policy-profile.js';

export const CRUISE_TARGETS_VERSION = '303-cruise-targets-v1';

export const CRUISE_TARGETS_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  maxContextAgeTicks: 6,
  coverageCeilingMps: 30,
  curveRadiusToleranceM: 1e-9,
});

export const CRUISE_TARGETS_LIMITS = Object.freeze({
  maxContextAgeTicks: 6,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxCoordinateM: 1_000_000,
  maxSpeedMps: 100,
  coverageCeilingMps: 30,
  maxProfileParameters: 80,
});

export const CRUISE_PARAMETER_KEYS = Object.freeze([
  'speed_delta_urban',
  'speed_delta_residential',
  'curve_lateral_accel',
  'intersection_approach_speed',
]);

export const CRUISE_CATEGORIES = Object.freeze({
  URBAN: 'urban',
  RESIDENTIAL: 'residential',
});
const CATEGORY_SET = new Set(Object.values(CRUISE_CATEGORIES));

export const CRUISE_TARGET_STATUS = Object.freeze({
  OK: 'OK',
  ZERO: 'ZERO',
  DIAGNOSTIC: 'DIAGNOSTIC',
});

export const CRUISE_TARGET_REASON = Object.freeze({
  OK: 'OK',
  ZERO_TARGET: 'ZERO_TARGET',
  BEHAVIOR_ZERO_REFERENCE: 'BEHAVIOR_ZERO_REFERENCE',
  MISSING_FACTS: 'MISSING_FACTS',
  INVALID_FACTS: 'INVALID_FACTS',
  UNKNOWN_ROAD_CATEGORY: 'UNKNOWN_ROAD_CATEGORY',
  ROAD_CATEGORY_MISMATCH: 'ROAD_CATEGORY_MISMATCH',
  STALE_ROAD_FACTS: 'STALE_ROAD_FACTS',
  MECHANICALLY_INFEASIBLE_CURVE: 'MECHANICALLY_INFEASIBLE_CURVE',
  MISSING_VEHICLE_GEOMETRY: 'MISSING_VEHICLE_GEOMETRY',
  INVALID_VEHICLE_GEOMETRY: 'INVALID_VEHICLE_GEOMETRY',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  MISSING_LANE: 'MISSING_LANE',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  STALE_CONTEXT: 'STALE_CONTEXT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  MISSING_BEHAVIOR: 'MISSING_BEHAVIOR',
  FOREIGN_OR_STALE_BEHAVIOR: 'FOREIGN_OR_STALE_BEHAVIOR',
  INVALID_INPUT: 'INVALID_INPUT',
});

const ZERO_BEHAVIOR_STATES = new Set([
  BEHAVIOR_STATE.STOP,
  BEHAVIOR_STATE.YIELD,
  BEHAVIOR_STATE.BLOCKED,
  BEHAVIOR_STATE.SERVICE,
]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INPUT_KEYS = Object.freeze([
  'context', 'decisionTick', 'authority', 'profileVersionId', 'profile',
  'behavior', 'facts', 'vehicle',
]);
const FACTS_KEYS = Object.freeze([
  'scope', 'actor', 'laneId', 'sourceTick', 'category', 'curveRadiusM',
  'intersectionApproach',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownKeysStrict(object) {
  if (!isPlainObject(object)) return null;
  if (Object.getOwnPropertySymbols(object).length) return null;
  const keys = Object.keys(object);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function isBoundedString(value, maxLength = CRUISE_TARGETS_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function makeResult(fields) {
  const status = fields.status;
  return deepFreeze({
    schemaVersion: CRUISE_TARGETS_VERSION,
    ok: status !== CRUISE_TARGET_STATUS.DIAGNOSTIC,
    status,
    reason: fields.reason,
    targetMps: cleanZero(fields.targetMps ?? 0),
    referenceMps: cleanZero(fields.referenceMps ?? 0),
    breakdown: fields.breakdown ?? null,
    curve: fields.curve ?? null,
    behavior: fields.behavior ?? null,
    zeroedByBehavior: fields.zeroedByBehavior === true,
    profileVersionId: fields.profileVersionId ?? null,
    decisionTick: fields.decisionTick ?? null,
    sourceTick: fields.sourceTick ?? null,
    actor: fields.actor ?? null,
    laneId: fields.laneId ?? null,
    category: fields.category ?? null,
    parameters: fields.parameters ?? null,
    diagnostic: {
      code: fields.reason,
      detail: fields.detail ?? null,
      profileReason: fields.profileReason ?? null,
    },
  });
}

function diagnosticResult(reason, extras = {}) {
  return makeResult({
    status: CRUISE_TARGET_STATUS.DIAGNOSTIC,
    reason,
    targetMps: 0,
    referenceMps: 0,
    profileVersionId: extras.profileVersionId ?? null,
    decisionTick: extras.decisionTick ?? null,
    sourceTick: extras.sourceTick ?? null,
    actor: extras.actor ?? null,
    laneId: extras.laneId ?? null,
    category: extras.category ?? null,
    parameters: extras.parameters ?? null,
    breakdown: extras.breakdown ?? null,
    curve: extras.curve ?? null,
    behavior: extras.behavior ?? null,
    zeroedByBehavior: extras.zeroedByBehavior === true,
    detail: extras.detail ?? null,
    profileReason: extras.profileReason ?? null,
  });
}

function readContext(context) {
  const keys = ownKeysStrict(context);
  if (!keys) return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context must be a plain object' };
  if (!isBoundedString(context.sessionId)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.sessionId invalid' };
  }
  if (!isInteger(context.worldEpoch)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.worldEpoch invalid' };
  }
  if (!isInteger(context.tick)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.tick invalid' };
  }
  const actorKeys = ownKeysStrict(context.actor);
  if (!actorKeys) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.actor must be a plain object' };
  }
  if (!isBoundedString(context.actor.id) || !isInteger(context.actor.incarnation)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.actor identity invalid' };
  }
  if (!isFiniteNumber(context.actor.speed)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.actor.speed invalid' };
  }
  const laneKeys = ownKeysStrict(context.lane);
  if (!laneKeys) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.lane must be a plain object' };
  }
  if (context.lane.status !== 'ON_LANE') {
    return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_LANE, detail: 'context.lane.status is not ON_LANE' };
  }
  if (!isBoundedString(context.lane.laneId)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_LANE, detail: 'context.lane.laneId invalid' };
  }
  if (typeof context.lane.category !== 'string' || context.lane.category.length === 0) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.lane.category invalid' };
  }
  if (!isFiniteNumber(context.lane.speedLimitMps) || context.lane.speedLimitMps <= 0) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_CONTEXT, detail: 'context.lane.speedLimitMps invalid' };
  }
  return {
    ok: true,
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    tick: context.tick,
    actor: { id: context.actor.id, incarnation: context.actor.incarnation, speed: context.actor.speed },
    lane: {
      laneId: context.lane.laneId,
      category: context.lane.category,
      speedLimitMps: context.lane.speedLimitMps,
    },
  };
}

function readBehavior(behavior, context, decisionTick, profileVersionId) {
  if (behavior === undefined || behavior === null) {
    return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_BEHAVIOR };
  }
  if (!isPlainObject(behavior) || !ownKeysStrict(behavior)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  const state = behavior.state;
  const reason = behavior.reason;
  if (typeof state !== 'string' || !hasOwn(BEHAVIOR_ALLOWED_REASONS, state)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (typeof reason !== 'string' || !BEHAVIOR_ALLOWED_REASONS[state].includes(reason)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (!isInteger(behavior.sourceTick) || behavior.sourceTick !== context.tick) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (!isBoundedString(behavior.profileVersionId, CRUISE_TARGETS_LIMITS.maxProfileVersionLength)
    || behavior.profileVersionId !== profileVersionId) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (hasOwn(behavior, 'decisionTick') && behavior.decisionTick !== decisionTick) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (hasOwn(behavior, 'authority') && behavior.authority !== 'AUTO') {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (hasOwn(behavior, 'sessionId') && behavior.sessionId !== context.sessionId) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (hasOwn(behavior, 'worldEpoch') && behavior.worldEpoch !== context.worldEpoch) {
    return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
  }
  if (hasOwn(behavior, 'actor') && behavior.actor !== null) {
    if (!isPlainObject(behavior.actor)
      || behavior.actor.id !== context.actor.id
      || behavior.actor.incarnation !== context.actor.incarnation) {
      return { ok: false, reason: CRUISE_TARGET_REASON.FOREIGN_OR_STALE_BEHAVIOR };
    }
  }
  return {
    ok: true,
    state,
    reason,
    zeroed: ZERO_BEHAVIOR_STATES.has(state),
  };
}

function readFacts(facts) {
  if (facts === undefined || facts === null) {
    return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_FACTS, detail: 'facts missing' };
  }
  const keys = ownKeysStrict(facts);
  if (!keys) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts must be a plain object' };
  }
  for (const key of keys) {
    if (!FACTS_KEYS.includes(key)) {
      return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: `unknown facts field "${key}"` };
    }
  }
  for (const field of FACTS_KEYS) {
    if (!hasOwn(facts, field)) {
      return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_FACTS, detail: `missing facts.${field}` };
    }
  }
  const scopeKeys = ownKeysStrict(facts.scope);
  if (!scopeKeys
    || !isBoundedString(facts.scope.sessionId)
    || !isInteger(facts.scope.worldEpoch)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.scope invalid' };
  }
  const actorKeys = ownKeysStrict(facts.actor);
  if (!actorKeys
    || !isBoundedString(facts.actor.id)
    || !isInteger(facts.actor.incarnation)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.actor invalid' };
  }
  if (!isBoundedString(facts.laneId)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.laneId invalid' };
  }
  if (!isInteger(facts.sourceTick)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.sourceTick invalid' };
  }
  if (typeof facts.category !== 'string' || facts.category.length === 0) {
    return { ok: false, reason: CRUISE_TARGET_REASON.UNKNOWN_ROAD_CATEGORY, detail: 'facts.category unknown' };
  }
  if (!CATEGORY_SET.has(facts.category)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.UNKNOWN_ROAD_CATEGORY, detail: `facts.category "${facts.category}"` };
  }
  let curveRadiusM = null;
  if (facts.curveRadiusM !== null) {
    if (!isFiniteNumber(facts.curveRadiusM) || facts.curveRadiusM <= 0) {
      return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.curveRadiusM invalid' };
    }
    curveRadiusM = facts.curveRadiusM;
  }
  if (typeof facts.intersectionApproach !== 'boolean') {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_FACTS, detail: 'facts.intersectionApproach invalid' };
  }
  return {
    ok: true,
    scope: { sessionId: facts.scope.sessionId, worldEpoch: facts.scope.worldEpoch },
    actor: { id: facts.actor.id, incarnation: facts.actor.incarnation },
    laneId: facts.laneId,
    sourceTick: facts.sourceTick,
    category: facts.category,
    curveRadiusM,
    intersectionApproach: facts.intersectionApproach,
  };
}

function readVehicleGeometry(vehicle) {
  if (vehicle === undefined || vehicle === null) {
    return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_VEHICLE_GEOMETRY };
  }
  if (!isPlainObject(vehicle) || !ownKeysStrict(vehicle)) {
    return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_VEHICLE_GEOMETRY };
  }
  if (hasOwn(vehicle, 'fullLockRadiusM') && vehicle.fullLockRadiusM !== undefined && vehicle.fullLockRadiusM !== null) {
    if (!isFiniteNumber(vehicle.fullLockRadiusM)
      || vehicle.fullLockRadiusM <= 0
      || vehicle.fullLockRadiusM > CRUISE_TARGETS_LIMITS.maxCoordinateM) {
      return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_VEHICLE_GEOMETRY };
    }
    return { ok: true, fullLockRadiusM: vehicle.fullLockRadiusM };
  }
  if (hasOwn(vehicle, 'wheelbaseM') && hasOwn(vehicle, 'maxSteerAngleRad')
    && vehicle.wheelbaseM !== undefined && vehicle.maxSteerAngleRad !== undefined) {
    if (!isFiniteNumber(vehicle.wheelbaseM) || vehicle.wheelbaseM <= 0
      || !isFiniteNumber(vehicle.maxSteerAngleRad)
      || vehicle.maxSteerAngleRad <= 0
      || vehicle.maxSteerAngleRad >= Math.PI / 2) {
      return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_VEHICLE_GEOMETRY };
    }
    const radius = vehicle.wheelbaseM / Math.tan(vehicle.maxSteerAngleRad);
    if (!isFiniteNumber(radius) || radius <= 0) {
      return { ok: false, reason: CRUISE_TARGET_REASON.INVALID_VEHICLE_GEOMETRY };
    }
    return { ok: true, fullLockRadiusM: radius };
  }
  return { ok: false, reason: CRUISE_TARGET_REASON.MISSING_VEHICLE_GEOMETRY };
}

/**
 * Read the four cruise profile keys from a published profile version.
 */
export function readCruiseParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, CRUISE_PARAMETER_KEYS, options);
}

/**
 * Evaluate the cruise target reference for one actor at one decision tick.
 */
export function evaluateCruiseTarget(input) {
  const inputKeys = ownKeysStrict(input);
  if (!inputKeys) {
    return diagnosticResult(CRUISE_TARGET_REASON.INVALID_INPUT, { detail: 'input must be a plain object' });
  }
  for (const key of inputKeys) {
    if (!INPUT_KEYS.includes(key)) {
      return diagnosticResult(CRUISE_TARGET_REASON.INVALID_INPUT, { detail: `unknown input field "${key}"` });
    }
  }
  const decisionTick = input.decisionTick;
  if (!isInteger(decisionTick)) {
    return diagnosticResult(CRUISE_TARGET_REASON.INVALID_INPUT, { detail: 'decisionTick invalid' });
  }
  if (typeof input.authority !== 'string') {
    return diagnosticResult(CRUISE_TARGET_REASON.INVALID_INPUT, { detail: 'authority missing' });
  }
  if (input.authority !== 'AUTO') {
    return diagnosticResult(CRUISE_TARGET_REASON.AUTHORITY_NOT_AUTO, {
      decisionTick,
      profileVersionId: typeof input.profileVersionId === 'string' ? input.profileVersionId : null,
    });
  }
  const context = readContext(input.context);
  if (!context.ok) {
    return diagnosticResult(context.reason, { decisionTick, detail: context.detail });
  }
  const contextExtras = {
    decisionTick,
    profileVersionId: typeof input.profileVersionId === 'string' ? input.profileVersionId : null,
    sourceTick: context.tick,
    actor: { id: context.actor.id, incarnation: context.actor.incarnation },
    laneId: context.lane.laneId,
  };
  if (context.tick > decisionTick
    || decisionTick - context.tick > CRUISE_TARGETS_DEFAULTS.maxContextAgeTicks) {
    return diagnosticResult(CRUISE_TARGET_REASON.STALE_CONTEXT, {
      ...contextExtras,
      detail: `context age ${decisionTick - context.tick} outside 0..${CRUISE_TARGETS_DEFAULTS.maxContextAgeTicks}`,
    });
  }
  if (!isBoundedString(input.profileVersionId, CRUISE_TARGETS_LIMITS.maxProfileVersionLength)) {
    return diagnosticResult(CRUISE_TARGET_REASON.PROFILE_VERSION_MISMATCH, {
      ...contextExtras,
      detail: 'profileVersionId missing or invalid',
    });
  }
  const profileResult = readRequiredProfileParameters(input.profile, CRUISE_PARAMETER_KEYS, {
    profileVersionId: input.profileVersionId,
  });
  if (!profileResult.ok) {
    return diagnosticResult(profileResult.reason, {
      ...contextExtras,
      profileVersionId: profileResult.versionId ?? input.profileVersionId,
      detail: profileResult.key ?? profileResult.field ?? null,
      profileReason: profileResult.profileReason,
    });
  }
  const parameters = profileResult.parameters;
  const behavior = readBehavior(input.behavior, context, decisionTick, profileResult.versionId);
  if (!behavior.ok) {
    return diagnosticResult(behavior.reason, {
      ...contextExtras,
      profileVersionId: profileResult.versionId,
      parameters,
    });
  }
  const behaviorInfo = { state: behavior.state, reason: behavior.reason, zeroed: behavior.zeroed };
  if (behavior.zeroed) {
    return makeResult({
      status: CRUISE_TARGET_STATUS.ZERO,
      reason: CRUISE_TARGET_REASON.BEHAVIOR_ZERO_REFERENCE,
      targetMps: 0,
      referenceMps: 0,
      behavior: behaviorInfo,
      zeroedByBehavior: true,
      profileVersionId: profileResult.versionId,
      decisionTick,
      sourceTick: context.tick,
      actor: contextExtras.actor,
      laneId: context.lane.laneId,
      parameters,
    });
  }

  const facts = readFacts(input.facts);
  if (!facts.ok) {
    return diagnosticResult(facts.reason, {
      ...contextExtras,
      profileVersionId: profileResult.versionId,
      parameters,
      behavior: behaviorInfo,
      detail: facts.detail,
    });
  }
  const factsExtras = {
    ...contextExtras,
    profileVersionId: profileResult.versionId,
    category: facts.category,
    parameters,
    behavior: behaviorInfo,
  };
  if (facts.scope.sessionId !== context.sessionId || facts.scope.worldEpoch !== context.worldEpoch) {
    return diagnosticResult(CRUISE_TARGET_REASON.FOREIGN_CONTEXT, {
      ...factsExtras, detail: 'facts.scope does not match context scope',
    });
  }
  if (facts.actor.id !== context.actor.id || facts.actor.incarnation !== context.actor.incarnation) {
    return diagnosticResult(CRUISE_TARGET_REASON.FOREIGN_CONTEXT, {
      ...factsExtras, detail: 'facts.actor does not match context actor',
    });
  }
  if (facts.laneId !== context.lane.laneId) {
    return diagnosticResult(CRUISE_TARGET_REASON.FOREIGN_CONTEXT, {
      ...factsExtras, detail: 'facts.laneId does not match context lane',
    });
  }
  if (facts.sourceTick !== context.tick) {
    return diagnosticResult(CRUISE_TARGET_REASON.STALE_ROAD_FACTS, {
      ...factsExtras, detail: 'facts.sourceTick does not match context.tick',
    });
  }
  if (facts.category !== context.lane.category) {
    return diagnosticResult(CRUISE_TARGET_REASON.ROAD_CATEGORY_MISMATCH, {
      ...factsExtras, detail: `facts.category "${facts.category}" != lane category "${context.lane.category}"`,
    });
  }

  let fullLockRadiusM = null;
  if (facts.curveRadiusM !== null) {
    const geometry = readVehicleGeometry(input.vehicle);
    if (!geometry.ok) {
      return diagnosticResult(geometry.reason, factsExtras);
    }
    fullLockRadiusM = geometry.fullLockRadiusM;
    if (facts.curveRadiusM + CRUISE_TARGETS_DEFAULTS.curveRadiusToleranceM < fullLockRadiusM) {
      return diagnosticResult(CRUISE_TARGET_REASON.MECHANICALLY_INFEASIBLE_CURVE, {
        ...factsExtras,
        curve: {
          present: true,
          radiusM: facts.curveRadiusM,
          fullLockRadiusM,
          feasible: false,
          targetMps: null,
        },
        detail: `curve radius ${facts.curveRadiusM} m below full-lock radius ${fullLockRadiusM} m`,
      });
    }
  }

  const delta = facts.category === CRUISE_CATEGORIES.URBAN
    ? parameters.speed_delta_urban
    : parameters.speed_delta_residential;
  const straightMps = context.lane.speedLimitMps + delta;
  const curveMps = facts.curveRadiusM !== null
    ? Math.sqrt(parameters.curve_lateral_accel * facts.curveRadiusM)
    : null;
  const intersectionApproachMps = facts.intersectionApproach
    ? parameters.intersection_approach_speed
    : null;
  const candidates = [{ source: 'STRAIGHT', value: straightMps }];
  if (curveMps !== null) candidates.push({ source: 'CURVE', value: curveMps });
  if (intersectionApproachMps !== null) {
    candidates.push({ source: 'INTERSECTION_APPROACH', value: intersectionApproachMps });
  }
  candidates.push({ source: 'COVERAGE_CEILING', value: CRUISE_TARGETS_DEFAULTS.coverageCeilingMps });
  let minEntry = candidates[0];
  for (let index = 1; index < candidates.length; index++) {
    if (candidates[index].value < minEntry.value) minEntry = candidates[index];
  }
  const targetMps = cleanZero(Math.max(0, minEntry.value));
  const breakdown = {
    straightMps: cleanZero(straightMps),
    curveMps: curveMps === null ? null : cleanZero(curveMps),
    intersectionApproachMps: intersectionApproachMps === null ? null : cleanZero(intersectionApproachMps),
    coverageCeilingMps: CRUISE_TARGETS_DEFAULTS.coverageCeilingMps,
    minimumSource: minEntry.source,
    rawMinimumMps: cleanZero(minEntry.value),
    floorApplied: minEntry.value < 0,
  };
  const curve = {
    present: facts.curveRadiusM !== null,
    radiusM: facts.curveRadiusM,
    fullLockRadiusM,
    feasible: facts.curveRadiusM !== null ? true : null,
    targetMps: curveMps === null ? null : cleanZero(curveMps),
  };
  const status = targetMps > 0 ? CRUISE_TARGET_STATUS.OK : CRUISE_TARGET_STATUS.ZERO;
  return makeResult({
    status,
    reason: targetMps > 0 ? CRUISE_TARGET_REASON.OK : CRUISE_TARGET_REASON.ZERO_TARGET,
    targetMps,
    referenceMps: targetMps,
    breakdown,
    curve,
    behavior: behaviorInfo,
    zeroedByBehavior: false,
    profileVersionId: profileResult.versionId,
    decisionTick,
    sourceTick: context.tick,
    actor: contextExtras.actor,
    laneId: context.lane.laneId,
    category: facts.category,
    parameters,
  });
}
