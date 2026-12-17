/**
 * Pure optional lane-change policy with committed continuity and cooldown
 * (PBI 304, AUTOPILOT.md §6.4).
 *
 * Contract: `evaluateLaneChange(input)` consumes the canonical road context,
 * an explicit `OPTIONAL_OVERTAKE` intent, a lateral adjacency projection (the
 * current lane plus at most two lateral neighbors with side information and
 * their access), an explicit target lane, the published profile version and
 * the caller-held latch in `input.state`. Consumed profile keys are
 * `lane_change_front_gap` (m), `lane_change_back_gap` (m),
 * `lane_change_speed_gain` (m/s) and `lane_change_cooldown` (s), read through
 * `readLaneChangeParameters()` without hardcoded defaults.
 *
 * Start gates are evaluated in the normative order: explicit intent, COMPLETE
 * context coverage (`LOCAL_ONLY` is refused as UNKNOWN with reason
 * `INCOMPLETE_LANE_COVERAGE`, never validated), active cooldown, exposed target
 * lane with actor access, front gap `>= lane_change_front_gap`, back gap
 * `>= lane_change_back_gap`, and speed advantage
 * `targetLaneSpeedMps - min(speedMps, ownLaneLeaderSpeedMps)
 * >= lane_change_speed_gain`. The 120 Hz base convention converts cooldown to
 * `ceil(lane_change_cooldown * 120 - 1e-9)` ticks; the cooldown is inclusive at
 * the boundary and starts at the last committed change tick (eligible again at
 * `lastChangeTick + cooldownTicks + 1`). Cooldowns over 1800 ticks are rejected
 * as out-of-bounds rather than truncated.
 *
 * On validation the returned `state` is the committed latch
 * `{ targetLaneId, startTick, lastChangeTick }`; the caller supplies that latch
 * back on subsequent ticks. While committed the start gates are never re-read:
 * the decision reports `action: CHANGE` / `fact: VALIDATED` with reason
 * `COMMITTED_CONTINUITY` as long as the committed lane remains an authored
 * lateral neighbor. When the committed lane is no longer an authored lateral
 * neighbor (including the actor now occupying the target lane) the latch is
 * released explicitly with reason `COMMITTED_RELEASED`, preserving
 * `lastChangeTick` so cooldown continues to apply. Only fact `VALIDATED`
 * (status `VALIDATED`, mirrored in both `decision.fact` and
 * `decision.laneChange`) may feed `CHANGE_LANE` / `LANE_CHANGE_VALIDATED` into
 * the behavior FSM; all clean refusals report `NONE` and all missing/invalid
 * data reports `UNKNOWN`.
 *
 * Bounds: 110 actors, at most 2 lateral neighbors, 6-tick context age, gaps
 * `0..10000 m`, speeds `0..100 m/s`, cooldown at most 1800 ticks. Missing
 * profile, adjacency, target exposure/access, observations, or stale/future/
 * discontinuous context fail closed with `UNKNOWN`.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen; zero mutable module state.
 * Exports: `evaluateLaneChange()`, `readLaneChangeParameters()`,
 * `LANE_CHANGE_VERSION`, `LANE_CHANGE_PARAMETER_KEYS`, `LANE_CHANGE_LIMITS`,
 * `LANE_CHANGE_DEFAULTS`, `LANE_CHANGE_STATUS`, `LANE_CHANGE_ACTION`,
 * `LANE_CHANGE_FACT`, `LANE_CHANGE_REASON`, `LANE_CHANGE_INTENT`,
 * `LANE_CHANGE_COVERAGE`, `LANE_CHANGE_OPTIONAL_OVERTAKE_INTENT`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import { ACCESS_CLASSES } from './semantic-map.js';
import { readRequiredProfileParameters } from './policy-profile.js';

export const LANE_CHANGE_VERSION = '304-lane-change-v1';

export const LANE_CHANGE_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  cooldownTickHz: TICK_HZ,
  legacyCooldownTickHz: 60,
  cooldownRoundingTolerance: 1e-9,
  maxContextAgeTicks: 6,
  maxLateralNeighbors: 2,
  maxCooldownTicks: 1800,
});

export const LANE_CHANGE_LIMITS = Object.freeze({
  maxActors: 110,
  maxLateralNeighbors: 2,
  maxContextAgeTicks: 6,
  maxGapM: 10000,
  maxSpeedMps: 100,
  maxCooldownTicks: 1800,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxProfileParameters: 80,
});

export const LANE_CHANGE_PARAMETER_KEYS = Object.freeze([
  'lane_change_front_gap',
  'lane_change_back_gap',
  'lane_change_speed_gain',
  'lane_change_cooldown',
]);

export const LANE_CHANGE_STATUS = Object.freeze({
  OK: 'OK',
  UNKNOWN: 'UNKNOWN',
});

export const LANE_CHANGE_ACTION = Object.freeze({
  NONE: 'NONE',
  CHANGE: 'CHANGE',
  UNKNOWN: 'UNKNOWN',
});

/** Mirrors `BEHAVIOR_FACTS_STATUS.LANE_CHANGE` for direct FSM consumption. */
export const LANE_CHANGE_FACT = Object.freeze({
  NONE: 'NONE',
  VALIDATED: 'VALIDATED',
  UNKNOWN: 'UNKNOWN',
});

export const LANE_CHANGE_REASON = Object.freeze({
  LANE_CHANGE_VALIDATED: 'LANE_CHANGE_VALIDATED',
  COMMITTED_CONTINUITY: 'COMMITTED_CONTINUITY',
  COMMITTED_RELEASED: 'COMMITTED_RELEASED',
  NO_OPTIONAL_INTENT: 'NO_OPTIONAL_INTENT',
  INCOMPLETE_LANE_COVERAGE: 'INCOMPLETE_LANE_COVERAGE',
  COOLDOWN_ACTIVE: 'COOLDOWN_ACTIVE',
  FRONT_GAP_TOO_SMALL: 'FRONT_GAP_TOO_SMALL',
  BACK_GAP_TOO_SMALL: 'BACK_GAP_TOO_SMALL',
  INSUFFICIENT_SPEED_ADVANTAGE: 'INSUFFICIENT_SPEED_ADVANTAGE',
  MISSING_ADJACENCY: 'MISSING_ADJACENCY',
  TARGET_LANE_NOT_EXPOSED: 'TARGET_LANE_NOT_EXPOSED',
  TARGET_ACCESS_DENIED: 'TARGET_ACCESS_DENIED',
  MISSING_LANE_OBSERVATION: 'MISSING_LANE_OBSERVATION',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  MISSING_LANE: 'MISSING_LANE',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FUTURE_CONTEXT: 'FUTURE_CONTEXT',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  DISCONTINUOUS_CONTEXT: 'DISCONTINUOUS_CONTEXT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  COOLDOWN_LIMIT: 'COOLDOWN_LIMIT',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_STATE: 'INVALID_STATE',
});

export const LANE_CHANGE_INTENT = Object.freeze({
  OPTIONAL_OVERTAKE: 'OPTIONAL_OVERTAKE',
  NONE: 'NONE',
});

export const LANE_CHANGE_OPTIONAL_OVERTAKE_INTENT = LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE;

export const LANE_CHANGE_COVERAGE = Object.freeze({
  COMPLETE: 'COMPLETE',
  LOCAL_ONLY: 'LOCAL_ONLY',
  UNKNOWN: 'UNKNOWN',
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const INTENT_SET = new Set(Object.values(LANE_CHANGE_INTENT));
const COVERAGE_SET = new Set(Object.values(LANE_CHANGE_COVERAGE));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INPUT_KEYS = Object.freeze([
  'context', 'decisionTick', 'authority', 'intent', 'targetLaneId',
  'profileVersionId', 'profile', 'state', 'lateral', 'binding', 'discontinuity',
]);
const BINDING_KEYS = Object.freeze(['sessionId', 'worldEpoch', 'actorId', 'incarnation']);
const LATERAL_KEYS = Object.freeze([
  'coverage', 'currentLaneId', 'ownLaneLeaderSpeedMps', 'left', 'right',
]);
const NEIGHBOR_KEYS = Object.freeze(['laneId', 'access', 'frontGapM', 'backGapM', 'speedMps']);
const LATCH_KEYS = Object.freeze(['targetLaneId', 'startTick', 'lastChangeTick']);
const EMPTY_LATCH = Object.freeze({
  targetLaneId: null,
  startTick: null,
  lastChangeTick: null,
});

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

function isBoundedString(value, maxLength = LANE_CHANGE_LIMITS.maxIdLength) {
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

function emptyCooldown() {
  return Object.freeze({
    lastChangeTick: null,
    cooldownTicks: null,
    active: false,
    elapsedTicks: null,
    remainingTicks: 0,
    eligibleAtTick: null,
    inclusiveBoundary: true,
  });
}

function computeCooldown(lastChangeTick, decisionTick, cooldownTicks) {
  if (lastChangeTick === null || cooldownTicks === null) return emptyCooldown();
  const elapsedTicks = decisionTick - lastChangeTick;
  const eligibleAtTick = lastChangeTick + cooldownTicks + 1;
  const active = elapsedTicks <= cooldownTicks;
  const remainingTicks = active ? Math.max(0, eligibleAtTick - decisionTick) : 0;
  return Object.freeze({
    lastChangeTick,
    cooldownTicks,
    active,
    elapsedTicks,
    remainingTicks,
    eligibleAtTick,
    inclusiveBoundary: true,
  });
}

function normalizeState(state) {
  if (state.targetLaneId === null && state.startTick === null && state.lastChangeTick === null) {
    return EMPTY_LATCH;
  }
  return Object.freeze({
    targetLaneId: state.targetLaneId,
    startTick: state.startTick,
    lastChangeTick: state.lastChangeTick,
  });
}

function makeDecision(fields) {
  const status = fields.status ?? LANE_CHANGE_STATUS.UNKNOWN;
  const action = fields.action ?? (status === LANE_CHANGE_STATUS.UNKNOWN
    ? LANE_CHANGE_ACTION.UNKNOWN
    : LANE_CHANGE_ACTION.NONE);
  const fact = fields.fact ?? (status === LANE_CHANGE_STATUS.UNKNOWN
    ? LANE_CHANGE_FACT.UNKNOWN
    : LANE_CHANGE_FACT.NONE);
  const state = fields.state ?? EMPTY_LATCH;
  const parameters = fields.parameters ?? null;
  return deepFreeze({
    schemaVersion: LANE_CHANGE_VERSION,
    ok: status === LANE_CHANGE_STATUS.OK,
    status,
    action,
    fact,
    laneChange: fact,
    reason: fields.reason,
    committed: state.targetLaneId !== null,
    continuity: fields.continuity === true,
    released: fields.released === true,
    releasedTargetLaneId: fields.releasedTargetLaneId ?? null,
    targetLaneId: fields.targetLaneId !== undefined ? fields.targetLaneId : state.targetLaneId,
    side: fields.side ?? null,
    state,
    previousState: fields.previousState ?? null,
    cooldown: fields.cooldown ?? emptyCooldown(),
    cooldownTicks: fields.cooldownTicks ?? null,
    intent: fields.intent ?? null,
    coverage: fields.coverage ?? null,
    frontGapM: fields.frontGapM ?? null,
    backGapM: fields.backGapM ?? null,
    targetLaneSpeedMps: fields.targetLaneSpeedMps ?? null,
    ownLaneLeaderSpeedMps: fields.ownLaneLeaderSpeedMps ?? null,
    ownSpeedMps: fields.ownSpeedMps ?? null,
    speedAdvantageMps: fields.speedAdvantageMps ?? null,
    parameters,
    profileId: fields.profileId ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    decisionTick: fields.decisionTick ?? null,
    sourceTick: fields.sourceTick ?? null,
    actor: fields.actor ?? null,
    checks: fields.checks ?? null,
    diagnostic: {
      code: fields.reason,
      detail: fields.detail ?? null,
      profileReason: fields.profileReason ?? null,
    },
  });
}

function unknownDecision(reason, extras = {}) {
  return makeDecision({
    ...extras,
    status: LANE_CHANGE_STATUS.UNKNOWN,
    action: LANE_CHANGE_ACTION.UNKNOWN,
    fact: LANE_CHANGE_FACT.UNKNOWN,
    reason,
  });
}

function refusalDecision(reason, extras = {}) {
  return makeDecision({
    ...extras,
    status: LANE_CHANGE_STATUS.OK,
    action: LANE_CHANGE_ACTION.NONE,
    fact: LANE_CHANGE_FACT.NONE,
    reason,
  });
}

function readContext(context) {
  if (!ownKeysStrict(context)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context must be a plain object' };
  }
  if (!isBoundedString(context.sessionId)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.sessionId invalid' };
  }
  if (!isInteger(context.worldEpoch)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.worldEpoch invalid' };
  }
  if (!isInteger(context.tick)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.tick invalid' };
  }
  if (!ownKeysStrict(context.actor)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.actor invalid' };
  }
  if (!isBoundedString(context.actor.id) || !isInteger(context.actor.incarnation)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.actor identity invalid' };
  }
  if (typeof context.actor.access !== 'string' || !ACCESS_SET.has(context.actor.access)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.actor.access invalid' };
  }
  if (!isFiniteNumber(context.actor.speed)
    || context.actor.speed < 0
    || context.actor.speed > LANE_CHANGE_LIMITS.maxSpeedMps) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.actor.speed invalid' };
  }
  if (!ownKeysStrict(context.lane)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.lane invalid' };
  }
  if (context.lane.status !== 'ON_LANE') {
    return { ok: false, reason: LANE_CHANGE_REASON.MISSING_LANE, detail: 'context.lane is not ON_LANE' };
  }
  if (!isBoundedString(context.lane.laneId)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_CONTEXT, detail: 'context.lane.laneId invalid' };
  }
  return {
    ok: true,
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    tick: context.tick,
    actor: {
      id: context.actor.id,
      incarnation: context.actor.incarnation,
      access: context.actor.access,
      speed: cleanZero(context.actor.speed),
    },
    laneId: context.lane.laneId,
  };
}

function readBinding(binding, context) {
  if (binding === undefined) return { ok: true };
  const keys = ownKeysStrict(binding);
  if (!keys) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: 'binding must be a plain object' };
  }
  for (const key of keys) {
    if (!BINDING_KEYS.includes(key)) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: `unknown binding field "${key}"` };
    }
  }
  if (hasOwn(binding, 'sessionId')) {
    if (!isBoundedString(binding.sessionId)) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: 'binding.sessionId invalid' };
    }
    if (binding.sessionId !== context.sessionId) {
      return { ok: false, reason: LANE_CHANGE_REASON.FOREIGN_CONTEXT, detail: 'binding.sessionId mismatch' };
    }
  }
  if (hasOwn(binding, 'worldEpoch')) {
    if (!isInteger(binding.worldEpoch)) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: 'binding.worldEpoch invalid' };
    }
    if (binding.worldEpoch !== context.worldEpoch) {
      return { ok: false, reason: LANE_CHANGE_REASON.FOREIGN_CONTEXT, detail: 'binding.worldEpoch mismatch' };
    }
  }
  if (hasOwn(binding, 'actorId')) {
    if (!isBoundedString(binding.actorId)) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: 'binding.actorId invalid' };
    }
    if (binding.actorId !== context.actor.id) {
      return { ok: false, reason: LANE_CHANGE_REASON.FOREIGN_CONTEXT, detail: 'binding.actorId mismatch' };
    }
  }
  if (hasOwn(binding, 'incarnation')) {
    if (!isInteger(binding.incarnation)) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_INPUT, detail: 'binding.incarnation invalid' };
    }
    if (binding.incarnation !== context.actor.incarnation) {
      return { ok: false, reason: LANE_CHANGE_REASON.FOREIGN_CONTEXT, detail: 'binding.incarnation mismatch' };
    }
  }
  return { ok: true };
}

function readLatch(rawState, decisionTick) {
  if (rawState === undefined || rawState === null) {
    return { ok: true, state: EMPTY_LATCH, supplied: false };
  }
  const keys = ownKeysStrict(rawState);
  if (!keys) {
    return { ok: false, detail: 'state must be a plain object', state: EMPTY_LATCH };
  }
  if (keys.length !== LATCH_KEYS.length || !LATCH_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, detail: 'state must have exactly targetLaneId, startTick, lastChangeTick', state: EMPTY_LATCH };
  }
  const { targetLaneId, startTick, lastChangeTick } = rawState;
  if (targetLaneId !== null && !isBoundedString(targetLaneId)) {
    return { ok: false, detail: 'state.targetLaneId invalid', state: EMPTY_LATCH };
  }
  if (startTick !== null && !isInteger(startTick)) {
    return { ok: false, detail: 'state.startTick invalid', state: EMPTY_LATCH };
  }
  if (lastChangeTick !== null && !isInteger(lastChangeTick)) {
    return { ok: false, detail: 'state.lastChangeTick invalid', state: EMPTY_LATCH };
  }
  if (lastChangeTick !== null && lastChangeTick > decisionTick) {
    return { ok: false, detail: 'state.lastChangeTick is in the future', state: EMPTY_LATCH };
  }
  if (targetLaneId === null) {
    if (startTick !== null) {
      return { ok: false, detail: 'state.startTick must be null without a target lane', state: EMPTY_LATCH };
    }
    return { ok: true, state: normalizeState(rawState), supplied: true };
  }
  if (startTick === null || lastChangeTick === null) {
    return { ok: false, detail: 'committed state requires startTick and lastChangeTick', state: EMPTY_LATCH };
  }
  if (startTick > lastChangeTick) {
    return { ok: false, detail: 'state.startTick must not exceed lastChangeTick', state: EMPTY_LATCH };
  }
  return { ok: true, state: normalizeState(rawState), supplied: true };
}

function readAccessList(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string' || !ACCESS_SET.has(item) || seen.has(item)) return null;
    seen.add(item);
  }
  return Object.freeze([...value].sort());
}

function readNeighbor(neighbor) {
  if (neighbor === null) return { ok: true, value: null };
  const keys = ownKeysStrict(neighbor);
  if (!keys) return { ok: false, detail: 'lateral neighbor must be null or a plain object' };
  if (keys.length !== NEIGHBOR_KEYS.length || !NEIGHBOR_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, detail: 'lateral neighbor must have exactly laneId, access, frontGapM, backGapM, speedMps' };
  }
  if (!isBoundedString(neighbor.laneId)) {
    return { ok: false, detail: 'neighbor.laneId invalid' };
  }
  const access = readAccessList(neighbor.access);
  if (!access) {
    return { ok: false, detail: 'neighbor.access invalid' };
  }
  for (const [field, max] of [['frontGapM', LANE_CHANGE_LIMITS.maxGapM], ['backGapM', LANE_CHANGE_LIMITS.maxGapM]]) {
    const value = neighbor[field];
    if (value === null) continue;
    if (!isFiniteNumber(value) || value < 0 || value > max) {
      return { ok: false, detail: `neighbor.${field} outside 0..${max} m` };
    }
  }
  if (neighbor.speedMps !== null) {
    if (!isFiniteNumber(neighbor.speedMps)
      || neighbor.speedMps < 0
      || neighbor.speedMps > LANE_CHANGE_LIMITS.maxSpeedMps) {
      return { ok: false, detail: 'neighbor.speedMps outside 0..100 m/s' };
    }
  }
  return {
    ok: true,
    value: {
      laneId: neighbor.laneId,
      access,
      frontGapM: neighbor.frontGapM === null ? null : cleanZero(neighbor.frontGapM),
      backGapM: neighbor.backGapM === null ? null : cleanZero(neighbor.backGapM),
      speedMps: neighbor.speedMps === null ? null : cleanZero(neighbor.speedMps),
    },
  };
}

function readLateral(lateral) {
  if (lateral === undefined || lateral === null) {
    return { ok: false, reason: LANE_CHANGE_REASON.MISSING_ADJACENCY, detail: 'lateral projection missing' };
  }
  const keys = ownKeysStrict(lateral);
  if (!keys) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'lateral projection must be a plain object' };
  }
  if (keys.length !== LATERAL_KEYS.length || !LATERAL_KEYS.every((key) => keys.includes(key))) {
    return {
      ok: false,
      reason: LANE_CHANGE_REASON.INVALID_OBSERVATION,
      detail: 'lateral projection must have exactly coverage, currentLaneId, ownLaneLeaderSpeedMps, left, right',
    };
  }
  if (typeof lateral.coverage !== 'string' || !COVERAGE_SET.has(lateral.coverage)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'lateral.coverage invalid' };
  }
  if (!isBoundedString(lateral.currentLaneId)) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'lateral.currentLaneId invalid' };
  }
  if (!isFiniteNumber(lateral.ownLaneLeaderSpeedMps)
    || lateral.ownLaneLeaderSpeedMps < 0
    || lateral.ownLaneLeaderSpeedMps > LANE_CHANGE_LIMITS.maxSpeedMps) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'lateral.ownLaneLeaderSpeedMps invalid' };
  }
  const left = readNeighbor(lateral.left);
  if (!left.ok) return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: left.detail };
  const right = readNeighbor(lateral.right);
  if (!right.ok) return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: right.detail };
  if (left.value && right.value && left.value.laneId === right.value.laneId) {
    return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'left and right lane IDs must differ' };
  }
  for (const neighbor of [left.value, right.value]) {
    if (neighbor && neighbor.laneId === lateral.currentLaneId) {
      return { ok: false, reason: LANE_CHANGE_REASON.INVALID_OBSERVATION, detail: 'lateral neighbor cannot be the current lane' };
    }
  }
  return {
    ok: true,
    coverage: lateral.coverage,
    currentLaneId: lateral.currentLaneId,
    ownLaneLeaderSpeedMps: cleanZero(lateral.ownLaneLeaderSpeedMps),
    left: left.value,
    right: right.value,
    neighborCount: (left.value ? 1 : 0) + (right.value ? 1 : 0),
  };
}

/**
 * Read the four lane-change profile keys from a published profile version.
 */
export function readLaneChangeParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, LANE_CHANGE_PARAMETER_KEYS, options);
}

/**
 * Evaluate the optional lane-change policy for one actor at one decision tick.
 */
export function evaluateLaneChange(input) {
  const inputKeys = ownKeysStrict(input);
  if (!inputKeys) {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      detail: 'input must be a plain object',
    });
  }
  for (const key of inputKeys) {
    if (!INPUT_KEYS.includes(key)) {
      return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
        detail: `unknown input field "${key}"`,
      });
    }
  }
  const decisionTick = input.decisionTick;
  if (!isInteger(decisionTick)) {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      detail: 'decisionTick invalid',
    });
  }
  const latch = readLatch(input.state, decisionTick);
  if (!latch.ok) {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_STATE, {
      decisionTick,
      detail: latch.detail,
    });
  }
  const previousState = latch.state;
  const latchExtras = {
    decisionTick,
    state: previousState,
    previousState: latch.supplied ? previousState : null,
  };
  if (typeof input.authority !== 'string') {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      ...latchExtras,
      detail: 'authority missing',
    });
  }
  if (input.authority !== 'AUTO') {
    return unknownDecision(LANE_CHANGE_REASON.AUTHORITY_NOT_AUTO, {
      ...latchExtras,
    });
  }
  if (input.discontinuity !== undefined && typeof input.discontinuity !== 'boolean') {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      ...latchExtras,
      detail: 'discontinuity must be boolean',
    });
  }
  const context = readContext(input.context);
  if (!context.ok) {
    return unknownDecision(context.reason, {
      ...latchExtras,
      detail: context.detail,
    });
  }
  const baseExtras = {
    ...latchExtras,
    decisionTick,
    sourceTick: context.tick,
    actor: {
      id: context.actor.id,
      incarnation: context.actor.incarnation,
      access: context.actor.access,
    },
    ownSpeedMps: context.actor.speed,
    profileVersionId: typeof input.profileVersionId === 'string' ? input.profileVersionId : null,
  };
  if (context.tick > decisionTick) {
    return unknownDecision(LANE_CHANGE_REASON.FUTURE_CONTEXT, {
      ...baseExtras,
      detail: `context tick ${context.tick} is ahead of decision tick ${decisionTick}`,
    });
  }
  if (decisionTick - context.tick > LANE_CHANGE_DEFAULTS.maxContextAgeTicks) {
    return unknownDecision(LANE_CHANGE_REASON.STALE_CONTEXT, {
      ...baseExtras,
      detail: `context age ${decisionTick - context.tick} exceeds ${LANE_CHANGE_DEFAULTS.maxContextAgeTicks}`,
    });
  }
  if (input.discontinuity === true) {
    return unknownDecision(LANE_CHANGE_REASON.DISCONTINUOUS_CONTEXT, {
      ...baseExtras,
      detail: 'context continuity broken',
    });
  }
  const binding = readBinding(input.binding, context);
  if (!binding.ok) {
    return unknownDecision(binding.reason, {
      ...baseExtras,
      detail: binding.detail,
    });
  }

  if (!isBoundedString(input.profileVersionId, LANE_CHANGE_LIMITS.maxProfileVersionLength)) {
    return unknownDecision(LANE_CHANGE_REASON.PROFILE_VERSION_MISMATCH, {
      ...baseExtras,
      detail: 'profileVersionId missing or invalid',
    });
  }
  const profileResult = readRequiredProfileParameters(input.profile, LANE_CHANGE_PARAMETER_KEYS, {
    profileVersionId: input.profileVersionId,
  });
  if (!profileResult.ok) {
    return unknownDecision(profileResult.reason, {
      ...baseExtras,
      profileVersionId: profileResult.versionId ?? input.profileVersionId,
      detail: profileResult.key ?? profileResult.field ?? null,
      profileReason: profileResult.profileReason,
    });
  }
  const parameters = profileResult.parameters;
  const cooldownTicks = Math.ceil(
    parameters.lane_change_cooldown * LANE_CHANGE_DEFAULTS.cooldownTickHz
      - LANE_CHANGE_DEFAULTS.cooldownRoundingTolerance,
  );
  if (!Number.isInteger(cooldownTicks) || cooldownTicks < 0
    || cooldownTicks > LANE_CHANGE_LIMITS.maxCooldownTicks) {
    return unknownDecision(LANE_CHANGE_REASON.COOLDOWN_LIMIT, {
      ...latchExtras,
      profileVersionId: profileResult.versionId,
      profileId: profileResult.profileId,
      parameters,
      cooldownTicks,
      detail: `cooldown ${cooldownTicks} ticks exceeds ${LANE_CHANGE_LIMITS.maxCooldownTicks}`,
    });
  }
  const profileExtras = {
    ...baseExtras,
    profileVersionId: profileResult.versionId,
    profileId: profileResult.profileId,
    parameters,
    cooldownTicks,
  };

  const stateExtras = {
    ...profileExtras,
    state: previousState,
    previousState: latch.supplied ? previousState : null,
  };
  const previousStateOutput = latch.supplied ? previousState : null;

  const reportedIntent = typeof input.intent === 'string' ? input.intent : null;

  function validatedLateral(intentValue) {
    const lateral = readLateral(input.lateral);
    if (!lateral.ok) {
      return {
        ok: false,
        decision: unknownDecision(lateral.reason, {
          ...stateExtras,
          intent: intentValue,
          detail: lateral.detail,
        }),
      };
    }
    const extras = {
      ...stateExtras,
      intent: intentValue,
      coverage: lateral.coverage,
      ownLaneLeaderSpeedMps: lateral.ownLaneLeaderSpeedMps,
    };
    if (lateral.currentLaneId !== context.laneId) {
      return {
        ok: false,
        decision: unknownDecision(LANE_CHANGE_REASON.MISSING_ADJACENCY, {
          ...extras,
          detail: `lateral.currentLaneId "${lateral.currentLaneId}" != context lane "${context.laneId}"`,
        }),
      };
    }
    return { ok: true, lateral, extras };
  }

  // Committed latch: preserve controller continuity without re-reading start gates.
  if (previousState.targetLaneId !== null) {
    const checkedLateral = validatedLateral(reportedIntent);
    if (!checkedLateral.ok) return checkedLateral.decision;
    const { lateral, extras: lateralExtras } = checkedLateral;
    const leftId = lateral.left ? lateral.left.laneId : null;
    const rightId = lateral.right ? lateral.right.laneId : null;
    const sideFor = (laneId) => (laneId === leftId ? 'LEFT' : laneId === rightId ? 'RIGHT' : null);
    const neighborFor = (side) => (side === 'LEFT' ? lateral.left : side === 'RIGHT' ? lateral.right : null);
    const committedTarget = previousState.targetLaneId;
    const cooldown = computeCooldown(previousState.lastChangeTick, decisionTick, cooldownTicks);
    if (committedTarget === context.laneId) {
      const releasedState = Object.freeze({
        targetLaneId: null,
        startTick: null,
        lastChangeTick: previousState.lastChangeTick,
      });
      return refusalDecision(LANE_CHANGE_REASON.COMMITTED_RELEASED, {
        ...lateralExtras,
        state: releasedState,
        previousState,
        released: true,
        releasedTargetLaneId: committedTarget,
        targetLaneId: null,
        cooldown,
        checks: Object.freeze({
          continuity: false,
          released: true,
          cooldownActive: cooldown.active,
          cooldownElapsedTicks: cooldown.elapsedTicks,
        }),
        detail: 'actor now occupies the committed target lane',
      });
    }
    const side = sideFor(committedTarget);
    if (side !== null) {
      const neighbor = neighborFor(side);
      const ownSpeed = context.actor.speed;
      const targetSpeed = neighbor.speedMps;
      const advantage = targetSpeed === null
        ? null
        : cleanZero(targetSpeed - Math.min(ownSpeed, lateral.ownLaneLeaderSpeedMps));
      return makeDecision({
        ...lateralExtras,
        status: LANE_CHANGE_STATUS.OK,
        action: LANE_CHANGE_ACTION.CHANGE,
        fact: LANE_CHANGE_FACT.VALIDATED,
        reason: LANE_CHANGE_REASON.COMMITTED_CONTINUITY,
        continuity: true,
        side,
        targetLaneId: committedTarget,
        frontGapM: neighbor.frontGapM,
        backGapM: neighbor.backGapM,
        targetLaneSpeedMps: neighbor.speedMps,
        speedAdvantageMps: advantage,
        cooldown,
        checks: Object.freeze({
          continuity: true,
          cooldownActive: cooldown.active,
          cooldownElapsedTicks: cooldown.elapsedTicks,
        }),
        detail: null,
      });
    }
    if (lateral.coverage === LANE_CHANGE_COVERAGE.COMPLETE) {
      const releasedState = Object.freeze({
        targetLaneId: null,
        startTick: null,
        lastChangeTick: previousState.lastChangeTick,
      });
      return refusalDecision(LANE_CHANGE_REASON.COMMITTED_RELEASED, {
        ...lateralExtras,
        state: releasedState,
        previousState,
        released: true,
        releasedTargetLaneId: committedTarget,
        targetLaneId: null,
        cooldown,
        checks: Object.freeze({
          continuity: false,
          released: true,
          cooldownActive: cooldown.active,
          cooldownElapsedTicks: cooldown.elapsedTicks,
        }),
        detail: 'committed target lane is no longer an authored lateral neighbor',
      });
    }
    return unknownDecision(LANE_CHANGE_REASON.INCOMPLETE_LANE_COVERAGE, {
      ...lateralExtras,
      state: previousState,
      previousState,
      targetLaneId: committedTarget,
      cooldown,
      detail: 'cannot confirm committed lateral neighbor with incomplete coverage',
    });
  }

  if (input.intent !== undefined && typeof input.intent !== 'string') {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      ...stateExtras,
      detail: 'intent must be a string',
    });
  }
  if (input.intent !== undefined && !INTENT_SET.has(input.intent)) {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      ...stateExtras,
      detail: `unknown intent "${input.intent}"`,
    });
  }
  const intent = input.intent ?? null;
  if (input.targetLaneId !== undefined && input.targetLaneId !== null
    && !isBoundedString(input.targetLaneId)) {
    return unknownDecision(LANE_CHANGE_REASON.INVALID_INPUT, {
      ...stateExtras,
      detail: 'targetLaneId must be a bounded string or null',
    });
  }
  const requestedTargetLaneId = input.targetLaneId ?? null;

  // Gate 1: explicit OPTIONAL_OVERTAKE intent (before requiring adjacency).
  if (intent !== LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE) {
    const cooldown = computeCooldown(previousState.lastChangeTick, decisionTick, cooldownTicks);
    return refusalDecision(LANE_CHANGE_REASON.NO_OPTIONAL_INTENT, {
      ...stateExtras,
      intent,
      cooldown,
      checks: Object.freeze({ intent: false }),
      detail: intent === null ? 'intent missing' : null,
    });
  }

  const checkedLateral = validatedLateral(intent);
  if (!checkedLateral.ok) return checkedLateral.decision;
  const { lateral, extras: lateralExtras } = checkedLateral;
  const leftId = lateral.left ? lateral.left.laneId : null;
  const rightId = lateral.right ? lateral.right.laneId : null;
  const sideFor = (laneId) => (laneId === leftId ? 'LEFT' : laneId === rightId ? 'RIGHT' : null);
  const neighborFor = (side) => (side === 'LEFT' ? lateral.left : side === 'RIGHT' ? lateral.right : null);

  // Gate 2: COMPLETE lateral context coverage.
  if (lateral.coverage !== LANE_CHANGE_COVERAGE.COMPLETE) {
    return unknownDecision(LANE_CHANGE_REASON.INCOMPLETE_LANE_COVERAGE, {
      ...lateralExtras,
      detail: `context coverage is ${lateral.coverage}`,
    });
  }

  // Gate 3: cooldown (inclusive boundary, starts at last committed change tick).
  const cooldown = computeCooldown(previousState.lastChangeTick, decisionTick, cooldownTicks);
  const commonChecks = {
    intent: true,
    coverageComplete: true,
    cooldownActive: cooldown.active,
    cooldownElapsedTicks: cooldown.elapsedTicks,
    targetExposed: null,
    targetAccessPermitted: null,
    observationPresent: null,
    frontGapOk: null,
    backGapOk: null,
    speedAdvantageOk: null,
  };
  if (cooldown.active) {
    return refusalDecision(LANE_CHANGE_REASON.COOLDOWN_ACTIVE, {
      ...lateralExtras,
      cooldown,
      checks: Object.freeze({ ...commonChecks }),
    });
  }

  // Target lane exposure and actor access.
  if (requestedTargetLaneId === null) {
    return unknownDecision(LANE_CHANGE_REASON.TARGET_LANE_NOT_EXPOSED, {
      ...lateralExtras,
      cooldown,
      checks: Object.freeze({ ...commonChecks }),
      detail: 'targetLaneId required for OPTIONAL_OVERTAKE',
    });
  }
  const targetSide = sideFor(requestedTargetLaneId);
  if (targetSide === null) {
    return unknownDecision(LANE_CHANGE_REASON.TARGET_LANE_NOT_EXPOSED, {
      ...lateralExtras,
      cooldown,
      checks: Object.freeze({ ...commonChecks, targetExposed: false }),
      detail: `target lane "${requestedTargetLaneId}" is not a lateral neighbor`,
    });
  }
  const neighbor = neighborFor(targetSide);
  if (!neighbor.access.includes(context.actor.access)) {
    return unknownDecision(LANE_CHANGE_REASON.TARGET_ACCESS_DENIED, {
      ...lateralExtras,
      cooldown,
      side: targetSide,
      targetLaneId: requestedTargetLaneId,
      checks: Object.freeze({
        ...commonChecks,
        targetExposed: true,
        targetAccessPermitted: false,
      }),
      detail: `target lane does not permit ${context.actor.access} access`,
    });
  }
  if (neighbor.frontGapM === null || neighbor.backGapM === null || neighbor.speedMps === null) {
    return unknownDecision(LANE_CHANGE_REASON.MISSING_LANE_OBSERVATION, {
      ...lateralExtras,
      cooldown,
      side: targetSide,
      targetLaneId: requestedTargetLaneId,
      frontGapM: neighbor.frontGapM,
      backGapM: neighbor.backGapM,
      targetLaneSpeedMps: neighbor.speedMps,
      checks: Object.freeze({
        ...commonChecks,
        targetExposed: true,
        targetAccessPermitted: true,
        observationPresent: false,
      }),
      detail: 'target lane gaps/speed observation incomplete',
    });
  }

  const ownSpeed = context.actor.speed;
  const targetLaneSpeedMps = neighbor.speedMps;
  const frontGapM = neighbor.frontGapM;
  const backGapM = neighbor.backGapM;
  const advantage = cleanZero(
    targetLaneSpeedMps - Math.min(ownSpeed, lateral.ownLaneLeaderSpeedMps),
  );
  const frontGapOk = frontGapM >= parameters.lane_change_front_gap;
  const backGapOk = backGapM >= parameters.lane_change_back_gap;
  const speedAdvantageOk = advantage >= parameters.lane_change_speed_gain;
  const checks = {
    ...commonChecks,
    targetExposed: true,
    targetAccessPermitted: true,
    observationPresent: true,
    frontGapOk,
    backGapOk,
    speedAdvantageOk,
  };
  const gateExtras = {
    ...lateralExtras,
    cooldown,
    side: targetSide,
    targetLaneId: requestedTargetLaneId,
    frontGapM,
    backGapM,
    targetLaneSpeedMps,
    speedAdvantageMps: advantage,
  };

  if (!frontGapOk) {
    return refusalDecision(LANE_CHANGE_REASON.FRONT_GAP_TOO_SMALL, {
      ...gateExtras,
      checks: Object.freeze({ ...checks }),
    });
  }
  if (!backGapOk) {
    return refusalDecision(LANE_CHANGE_REASON.BACK_GAP_TOO_SMALL, {
      ...gateExtras,
      checks: Object.freeze({ ...checks }),
    });
  }
  if (!speedAdvantageOk) {
    return refusalDecision(LANE_CHANGE_REASON.INSUFFICIENT_SPEED_ADVANTAGE, {
      ...gateExtras,
      checks: Object.freeze({ ...checks }),
    });
  }

  const committedState = Object.freeze({
    targetLaneId: requestedTargetLaneId,
    startTick: decisionTick,
    lastChangeTick: decisionTick,
  });
  return makeDecision({
    ...gateExtras,
    status: LANE_CHANGE_STATUS.OK,
    action: LANE_CHANGE_ACTION.CHANGE,
    fact: LANE_CHANGE_FACT.VALIDATED,
    reason: LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED,
    state: committedState,
    previousState: previousStateOutput,
    continuity: false,
    released: false,
    checks: Object.freeze({ ...checks }),
    detail: null,
  });
}
