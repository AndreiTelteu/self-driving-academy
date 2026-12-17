/**
 * Pure leader-following and queue target policy (PBI 303, AUTOPILOT.md §6.1).
 *
 * Contract: `evaluateFollowing(input)` computes the preferred following speed
 * and longitudinal target from the current canonical road-context snapshot,
 * an explicit cruise target and the active profile version. Consumed keys are
 * `following_min_gap` (m), `following_time_headway` (s),
 * `queue_standstill_gap` (m) and `following_speed_gain` (1/s), read through
 * `readFollowingParameters(profile, options)` with no hardcoded defaults.
 * A leader with `speedMps <= 0.1` is stationary and uses desired gap
 * `queue_standstill_gap`; otherwise desired gap is
 * `following_min_gap + following_time_headway * ownSpeed`. Preferred speed is
 * `max(0, v + k * (u - v) * H + k * (gap - desiredGap))` with `k =
 * following_speed_gain` and horizon `H = 1 s`; the longitudinal target is
 * `min(cruiseTarget, preferredSpeed)`. Headway distance and minimum gap are
 * reported separately. There is no hysteresis or retained state: a changed
 * leader is always evaluated from the current snapshot and an explicit leader
 * `NONE` resumes the unchanged cruise target. Missing/unknown leaders, missing
 * context gaps, stale/foreign context, non-AUTO authority, profile loss or
 * profile-version mismatch fail closed with target `0` and a closed diagnostic.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen.
 * Exports: `FOLLOWING_VERSION`, `FOLLOWING_DEFAULTS`, `FOLLOWING_LIMITS`,
 * `FOLLOWING_PARAMETER_KEYS`, `FOLLOWING_STATUS`, `FOLLOWING_REASON`,
 * `readFollowingParameters`, `evaluateFollowing`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import { readRequiredProfileParameters } from './policy-profile.js';

export const FOLLOWING_VERSION = '303-following-v1';

export const FOLLOWING_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  maxContextAgeTicks: 6,
  standstillLeaderSpeedMps: 0.1,
  headwayHorizonS: 1,
});

export const FOLLOWING_LIMITS = Object.freeze({
  maxContextAgeTicks: 6,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxSpeedMps: 100,
  maxProfileParameters: 80,
});

export const FOLLOWING_PARAMETER_KEYS = Object.freeze([
  'following_min_gap',
  'following_time_headway',
  'queue_standstill_gap',
  'following_speed_gain',
]);

export const FOLLOWING_STATUS = Object.freeze({
  OK: 'OK',
  DIAGNOSTIC: 'DIAGNOSTIC',
});

export const FOLLOWING_REASON = Object.freeze({
  OK_HEADWAY: 'OK_HEADWAY',
  OK_QUEUE_STANDSTILL: 'OK_QUEUE_STANDSTILL',
  NO_LEADER_CRUISE_TARGET: 'NO_LEADER_CRUISE_TARGET',
  NO_LEADER: 'NO_LEADER',
  MISSING_LEADER_GAP: 'MISSING_LEADER_GAP',
  INVALID_LEADER: 'INVALID_LEADER',
  MISSING_CRUISE_TARGET: 'MISSING_CRUISE_TARGET',
  INVALID_CRUISE_TARGET: 'INVALID_CRUISE_TARGET',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
});

const INPUT_KEYS = Object.freeze([
  'context', 'decisionTick', 'authority', 'profileVersionId', 'profile',
  'cruiseTargetMps', 'binding',
]);
const BINDING_KEYS = Object.freeze(['sessionId', 'worldEpoch', 'actorId', 'incarnation']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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

function isBoundedString(value, maxLength = FOLLOWING_LIMITS.maxIdLength) {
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
    schemaVersion: FOLLOWING_VERSION,
    ok: status !== FOLLOWING_STATUS.DIAGNOSTIC,
    status,
    reason: fields.reason,
    targetMps: cleanZero(fields.targetMps ?? 0),
    cruiseTargetMps: fields.cruiseTargetMps ?? null,
    preferredSpeedMps: fields.preferredSpeedMps ?? null,
    ownSpeedMps: fields.ownSpeedMps ?? null,
    leaderStatus: fields.leaderStatus ?? null,
    leaderId: fields.leaderId ?? null,
    leaderIncarnation: fields.leaderIncarnation ?? null,
    leaderGapM: fields.leaderGapM ?? null,
    leaderSpeedMps: fields.leaderSpeedMps ?? null,
    stationaryLeader: fields.stationaryLeader === true,
    desiredGapM: fields.desiredGapM ?? null,
    minimumGapM: fields.minimumGapM ?? null,
    timeHeadwayS: fields.timeHeadwayS ?? null,
    headwayDistanceM: fields.headwayDistanceM ?? null,
    queueStandstillGapM: fields.queueStandstillGapM ?? null,
    speedGainPerS: fields.speedGainPerS ?? null,
    headwayHorizonS: FOLLOWING_DEFAULTS.headwayHorizonS,
    gapErrorM: fields.gapErrorM ?? null,
    speedErrorMps: fields.speedErrorMps ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    decisionTick: fields.decisionTick ?? null,
    sourceTick: fields.sourceTick ?? null,
    actor: fields.actor ?? null,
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
    status: FOLLOWING_STATUS.DIAGNOSTIC,
    reason,
    targetMps: 0,
    cruiseTargetMps: extras.cruiseTargetMps ?? null,
    ownSpeedMps: extras.ownSpeedMps ?? null,
    profileVersionId: extras.profileVersionId ?? null,
    decisionTick: extras.decisionTick ?? null,
    sourceTick: extras.sourceTick ?? null,
    actor: extras.actor ?? null,
    parameters: extras.parameters ?? null,
    detail: extras.detail ?? null,
    profileReason: extras.profileReason ?? null,
  });
}

function readContext(context) {
  const keys = ownKeysStrict(context);
  if (!keys) return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context must be a plain object' };
  if (!isBoundedString(context.sessionId)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.sessionId invalid' };
  }
  if (!isInteger(context.worldEpoch)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.worldEpoch invalid' };
  }
  if (!isInteger(context.tick)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.tick invalid' };
  }
  const actorKeys = ownKeysStrict(context.actor);
  if (!actorKeys) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.actor must be a plain object' };
  }
  if (!isBoundedString(context.actor.id) || !isInteger(context.actor.incarnation)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.actor identity invalid' };
  }
  if (!isFiniteNumber(context.actor.speed)
    || Math.abs(context.actor.speed) > FOLLOWING_LIMITS.maxSpeedMps) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_CONTEXT, detail: 'context.actor.speed invalid' };
  }
  return {
    ok: true,
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    tick: context.tick,
    actor: {
      id: context.actor.id,
      incarnation: context.actor.incarnation,
      speed: context.actor.speed,
    },
    leader: context.leader,
  };
}

function readBinding(binding, context) {
  if (binding === undefined) return { ok: true };
  const keys = ownKeysStrict(binding);
  if (!keys) return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: 'binding must be a plain object' };
  for (const key of keys) {
    if (!BINDING_KEYS.includes(key)) {
      return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: `unknown binding field "${key}"` };
    }
  }
  if (hasOwn(binding, 'sessionId')) {
    if (!isBoundedString(binding.sessionId)) {
      return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: 'binding.sessionId invalid' };
    }
    if (binding.sessionId !== context.sessionId) {
      return { ok: false, reason: FOLLOWING_REASON.FOREIGN_CONTEXT, detail: 'binding.sessionId mismatch' };
    }
  }
  if (hasOwn(binding, 'worldEpoch')) {
    if (!isInteger(binding.worldEpoch)) {
      return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: 'binding.worldEpoch invalid' };
    }
    if (binding.worldEpoch !== context.worldEpoch) {
      return { ok: false, reason: FOLLOWING_REASON.FOREIGN_CONTEXT, detail: 'binding.worldEpoch mismatch' };
    }
  }
  if (hasOwn(binding, 'actorId')) {
    if (!isBoundedString(binding.actorId)) {
      return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: 'binding.actorId invalid' };
    }
    if (binding.actorId !== context.actor.id) {
      return { ok: false, reason: FOLLOWING_REASON.FOREIGN_CONTEXT, detail: 'binding.actorId mismatch' };
    }
  }
  if (hasOwn(binding, 'incarnation')) {
    if (!isInteger(binding.incarnation)) {
      return { ok: false, reason: FOLLOWING_REASON.INVALID_INPUT, detail: 'binding.incarnation invalid' };
    }
    if (binding.incarnation !== context.actor.incarnation) {
      return { ok: false, reason: FOLLOWING_REASON.FOREIGN_CONTEXT, detail: 'binding.incarnation mismatch' };
    }
  }
  return { ok: true };
}

function readLeader(leader) {
  if (leader === undefined || leader === null) {
    return { ok: false, reason: FOLLOWING_REASON.NO_LEADER, detail: 'leader missing from context' };
  }
  const keys = ownKeysStrict(leader);
  if (!keys) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_LEADER, detail: 'leader must be a plain object' };
  }
  if (leader.status === 'NONE') {
    return { ok: true, status: 'NONE' };
  }
  if (leader.status === 'UNKNOWN') {
    return { ok: false, reason: FOLLOWING_REASON.NO_LEADER, detail: 'leader status UNKNOWN' };
  }
  if (leader.status !== 'FOUND') {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_LEADER, detail: `leader status "${String(leader.status)}"` };
  }
  if (!isBoundedString(leader.leaderId)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_LEADER, detail: 'leader.leaderId invalid' };
  }
  if (!isInteger(leader.leaderIncarnation)) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_LEADER, detail: 'leader.leaderIncarnation invalid' };
  }
  if (!hasOwn(leader, 'gapM') || leader.gapM === null || leader.gapM === undefined) {
    return { ok: false, reason: FOLLOWING_REASON.MISSING_LEADER_GAP, detail: 'leader.gapM missing' };
  }
  if (!isFiniteNumber(leader.gapM)) {
    return { ok: false, reason: FOLLOWING_REASON.MISSING_LEADER_GAP, detail: 'leader.gapM invalid' };
  }
  if (!hasOwn(leader, 'speedMps') || !isFiniteNumber(leader.speedMps)
    || Math.abs(leader.speedMps) > FOLLOWING_LIMITS.maxSpeedMps) {
    return { ok: false, reason: FOLLOWING_REASON.INVALID_LEADER, detail: 'leader.speedMps invalid' };
  }
  return {
    ok: true,
    status: 'FOUND',
    leaderId: leader.leaderId,
    leaderIncarnation: leader.leaderIncarnation,
    gapM: cleanZero(Math.max(0, leader.gapM)),
    speedMps: cleanZero(leader.speedMps),
  };
}

/**
 * Read the four following profile keys from a published profile version.
 */
export function readFollowingParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, FOLLOWING_PARAMETER_KEYS, options);
}

/**
 * Evaluate the following policy for one actor at one decision tick.
 */
export function evaluateFollowing(input) {
  const inputKeys = ownKeysStrict(input);
  if (!inputKeys) {
    return diagnosticResult(FOLLOWING_REASON.INVALID_INPUT, { detail: 'input must be a plain object' });
  }
  for (const key of inputKeys) {
    if (!INPUT_KEYS.includes(key)) {
      return diagnosticResult(FOLLOWING_REASON.INVALID_INPUT, { detail: `unknown input field "${key}"` });
    }
  }
  const decisionTick = input.decisionTick;
  if (!isInteger(decisionTick)) {
    return diagnosticResult(FOLLOWING_REASON.INVALID_INPUT, { detail: 'decisionTick invalid' });
  }
  if (typeof input.authority !== 'string') {
    return diagnosticResult(FOLLOWING_REASON.INVALID_INPUT, { decisionTick, detail: 'authority missing' });
  }
  if (input.authority !== 'AUTO') {
    return diagnosticResult(FOLLOWING_REASON.AUTHORITY_NOT_AUTO, { decisionTick });
  }
  const context = readContext(input.context);
  if (!context.ok) {
    return diagnosticResult(context.reason, { decisionTick, detail: context.detail });
  }
  const contextExtras = {
    decisionTick,
    sourceTick: context.tick,
    actor: { id: context.actor.id, incarnation: context.actor.incarnation },
    ownSpeedMps: context.actor.speed,
    profileVersionId: typeof input.profileVersionId === 'string' ? input.profileVersionId : null,
  };
  if (context.tick > decisionTick
    || decisionTick - context.tick > FOLLOWING_DEFAULTS.maxContextAgeTicks) {
    return diagnosticResult(FOLLOWING_REASON.STALE_CONTEXT, {
      ...contextExtras,
      detail: `context age ${decisionTick - context.tick} outside 0..${FOLLOWING_DEFAULTS.maxContextAgeTicks}`,
    });
  }
  const binding = readBinding(input.binding, context);
  if (!binding.ok) {
    return diagnosticResult(binding.reason, { ...contextExtras, detail: binding.detail });
  }
  if (!isBoundedString(input.profileVersionId, FOLLOWING_LIMITS.maxProfileVersionLength)) {
    return diagnosticResult(FOLLOWING_REASON.PROFILE_VERSION_MISMATCH, {
      ...contextExtras,
      detail: 'profileVersionId missing or invalid',
    });
  }
  const profileResult = readRequiredProfileParameters(input.profile, FOLLOWING_PARAMETER_KEYS, {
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
  const profileExtras = { ...contextExtras, profileVersionId: profileResult.versionId, parameters };
  if (!hasOwn(input, 'cruiseTargetMps') || input.cruiseTargetMps === undefined || input.cruiseTargetMps === null) {
    return diagnosticResult(FOLLOWING_REASON.MISSING_CRUISE_TARGET, profileExtras);
  }
  if (!isFiniteNumber(input.cruiseTargetMps)
    || input.cruiseTargetMps < 0
    || input.cruiseTargetMps > FOLLOWING_LIMITS.maxSpeedMps) {
    return diagnosticResult(FOLLOWING_REASON.INVALID_CRUISE_TARGET, profileExtras);
  }
  const cruiseTargetMps = cleanZero(input.cruiseTargetMps);
  const leader = readLeader(context.leader);
  if (!leader.ok) {
    return diagnosticResult(leader.reason, {
      ...profileExtras,
      cruiseTargetMps,
      detail: leader.detail,
    });
  }
  const baseFields = {
    cruiseTargetMps,
    ownSpeedMps: context.actor.speed,
    minimumGapM: parameters.following_min_gap,
    timeHeadwayS: parameters.following_time_headway,
    queueStandstillGapM: parameters.queue_standstill_gap,
    speedGainPerS: parameters.following_speed_gain,
    profileVersionId: profileResult.versionId,
    decisionTick,
    sourceTick: context.tick,
    actor: contextExtras.actor,
    parameters,
  };
  if (leader.status === 'NONE') {
    return makeResult({
      ...baseFields,
      status: FOLLOWING_STATUS.OK,
      reason: FOLLOWING_REASON.NO_LEADER_CRUISE_TARGET,
      targetMps: cruiseTargetMps,
      preferredSpeedMps: null,
      leaderStatus: 'NONE',
      stationaryLeader: false,
    });
  }
  const v = context.actor.speed;
  const u = leader.speedMps;
  const gap = leader.gapM;
  const stationary = u <= FOLLOWING_DEFAULTS.standstillLeaderSpeedMps;
  let desiredGapM;
  let headwayDistanceM = null;
  let reason;
  if (stationary) {
    desiredGapM = parameters.queue_standstill_gap;
    reason = FOLLOWING_REASON.OK_QUEUE_STANDSTILL;
  } else {
    headwayDistanceM = parameters.following_time_headway * v;
    desiredGapM = parameters.following_min_gap + headwayDistanceM;
    reason = FOLLOWING_REASON.OK_HEADWAY;
  }
  const speedErrorMps = u - v;
  const gapErrorM = gap - desiredGapM;
  const k = parameters.following_speed_gain;
  const H = FOLLOWING_DEFAULTS.headwayHorizonS;
  const preferredSpeedMps = cleanZero(Math.max(0, v + k * (u - v) * H + k * (gap - desiredGapM)));
  const targetMps = cleanZero(Math.min(cruiseTargetMps, preferredSpeedMps));
  return makeResult({
    ...baseFields,
    status: FOLLOWING_STATUS.OK,
    reason,
    targetMps,
    preferredSpeedMps,
    leaderStatus: 'FOUND',
    leaderId: leader.leaderId,
    leaderIncarnation: leader.leaderIncarnation,
    leaderGapM: gap,
    leaderSpeedMps: u,
    stationaryLeader: stationary,
    desiredGapM: cleanZero(desiredGapM),
    headwayDistanceM: headwayDistanceM === null ? null : cleanZero(headwayDistanceM),
    gapErrorM: cleanZero(gapErrorM),
    speedErrorMps: cleanZero(speedErrorMps),
  });
}
