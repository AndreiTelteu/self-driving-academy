/**
 * Pure deterministic STOP-line policy and behavior-fact helper (PBI 305,
 * AUTOPILOT.md §7.4).
 *
 * Contract: `createStopPolicy(options?)` owns bounded per-vehicle opportunity
 * latches (at most 110 actors) and `evaluate(input)` consumes the three learned
 * keys `stop_full_probability` (0..1), `stop_dwell_time` (0..4 s) and
 * `stop_line_offset` (0..5 m) through `readStopPolicyParameters(profile,
 * options)` with no hardcoded defaults. Input is `{ decisionTick, authority,
 * profileVersionId, profile, vehicleSeed, actor, observation, leaderStop? }`
 * where `actor` is `{ id, incarnation }` and `leaderStop` is `NONE` (default)
 * or `LEADER_OR_QUEUE`. A real STOP observation is `{ schemaVersion?, units?,
 * tick, opportunityId, stopLineId, distanceToStopLineM, speedMps,
 * stationaryDurationS, crossed, profileVersionId? }` supplied by the stop
 * rules producer (this policy never runs its own dwell proof).
 *
 * Full-stop compliance is sampled once per opportunity using
 * `randomUnit(deriveOpportunitySeed(vehicleSeed, opportunityId), 'full-stop',
 * 0)`; the sample and profile role are latched for the opportunity and never
 * resampled (including across profile changes). A sample below
 * `stop_full_probability` selects the `FULL` role: `STOP_APPROACH` while
 * `distanceToStopLineM - stop_line_offset > 0`, `STOP_HOLD` without proven
 * stationarity, `DWELL_IN_PROGRESS` while `stationaryDurationS <
 * stop_dwell_time`, and release only at `DWELL_SATISFIED` with inclusive
 * `stationaryDurationS >= stop_dwell_time`. A sample at or above the
 * probability selects the `ROLLING` role and declares `ROLL_THROUGH` /
 * `ROLLING_STOP_BY_PROFILE` without waiting for proof. Once `crossed` is true
 * the result reports `STOP_LINE_CROSSED`. Without a STOP observation,
 * `leaderStop: 'LEADER_OR_QUEUE'` reports `NO_STOP` /
 * `LEADER_STOP_NOT_STOP_INTENT` with `leaderInduced: true` and requests no
 * stop; a real STOP observation with a leader hold still reports the driver's
 * own stop intention. Missing/invalid profiles, non-AUTO authority, stale
 * (> 6 ticks) or future observations fail closed as `UNKNOWN` / `UNAVAILABLE`
 * without sampling or issuing a stop command.
 *
 * `stopBehaviorFacts({ facts, result, profileVersionId, sourceTick })` returns
 * frozen policy facts for the behavior FSM: it raises `stopRule: STOP` only
 * for an active FULL stop request whose result/profile version matches,
 * clears its own stopRule fact to `NONE` on release/when not requesting, and
 * preserves every other fact (including any red-signal fact). Facts are fenced
 * by profile version and stamped with the target version and source tick.
 *
 * Bounds: 110 actors, 6-tick age, IDs <= 256 UTF-16 code units, profile
 * version <= 128, distance +/-1000 m, speed 0..100 m/s, duration 0..60 s.
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen. Exports: `createStopPolicy()`,
 * `stopBehaviorFacts()`, `readStopPolicyParameters()`, `STOP_POLICY_VERSION`,
 * `STOP_POLICY_PARAMETER_KEYS`, `STOP_POLICY_DEFAULTS`, `STOP_POLICY_LIMITS`,
 * `STOP_POLICY_STATUS`, `STOP_POLICY_ACTION`, `STOP_POLICY_REASON`,
 * `STOP_POLICY_ROLE`, `STOP_POLICY_LEADER_STOP`, `STOP_POLICY_DIAGNOSTIC`.
 */
import { TICK_HZ } from '../events.js';
import { BEHAVIOR_FACTS_STATUS } from './behavior-fsm.js';
import { readRequiredProfileParameters } from './policy-profile.js';
import { deriveOpportunitySeed, randomUnit } from './opportunity-sampling.js';

export const STOP_POLICY_VERSION = '305-stop-policy-v1';

export const STOP_POLICY_PARAMETER_KEYS = Object.freeze([
  'stop_full_probability',
  'stop_dwell_time',
  'stop_line_offset',
]);

export const STOP_POLICY_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  maxDistanceAbsM: 1000,
  maxSpeedMps: 100,
  maxDurationS: 60,
});

export const STOP_POLICY_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxDistanceAbsM: 1000,
  maxSpeedMps: 100,
  maxDurationS: 60,
});

export const STOP_POLICY_STATUS = Object.freeze({
  DECIDED: 'DECIDED',
  NO_STOP: 'NO_STOP',
  UNKNOWN: 'UNKNOWN',
});

export const STOP_POLICY_ACTION = Object.freeze({
  STOP_APPROACH: 'STOP_APPROACH',
  STOP_HOLD: 'STOP_HOLD',
  DWELL_IN_PROGRESS: 'DWELL_IN_PROGRESS',
  DWELL_SATISFIED: 'DWELL_SATISFIED',
  ROLL_THROUGH: 'ROLL_THROUGH',
  STOP_LINE_CROSSED: 'STOP_LINE_CROSSED',
  NO_STOP: 'NO_STOP',
  NONE: 'NONE',
});

export const STOP_POLICY_REASON = Object.freeze({
  STOP_APPROACH: 'STOP_APPROACH',
  STOP_HOLD: 'STOP_HOLD',
  DWELL_IN_PROGRESS: 'DWELL_IN_PROGRESS',
  DWELL_SATISFIED: 'DWELL_SATISFIED',
  ROLLING_STOP_BY_PROFILE: 'ROLLING_STOP_BY_PROFILE',
  STOP_LINE_CROSSED: 'STOP_LINE_CROSSED',
  LEADER_STOP_NOT_STOP_INTENT: 'LEADER_STOP_NOT_STOP_INTENT',
  NO_STOP: 'NO_STOP',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const STOP_POLICY_ROLE = Object.freeze({
  FULL: 'FULL',
  ROLLING: 'ROLLING',
});

export const STOP_POLICY_LEADER_STOP = Object.freeze({
  NONE: 'NONE',
  LEADER_OR_QUEUE: 'LEADER_OR_QUEUE',
});

export const STOP_POLICY_DIAGNOSTIC = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FUTURE_TICK: 'FUTURE_TICK',
  OBSERVATION_UNAVAILABLE: 'OBSERVATION_UNAVAILABLE',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  INVALID_LEADER_STOP: 'INVALID_LEADER_STOP',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
});

const INPUT_KEYS = Object.freeze([
  'decisionTick', 'authority', 'profileVersionId', 'profile', 'vehicleSeed',
  'actor', 'observation', 'leaderStop',
]);
const ACTOR_KEYS = Object.freeze(['id', 'incarnation']);
const OBSERVATION_KEYS = Object.freeze([
  'schemaVersion', 'version', 'units', 'tick', 'opportunityId', 'stopLineId',
  'distanceToStopLineM', 'speedMps', 'stationaryDurationS', 'crossed',
  'profileVersionId',
]);
const OBSERVATION_REQUIRED = Object.freeze([
  'tick', 'opportunityId', 'stopLineId', 'distanceToStopLineM', 'speedMps',
  'stationaryDurationS', 'crossed',
]);
const OPTION_KEYS = Object.freeze(['maxActors']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const LEADER_STOP_SET = new Set(Object.values(STOP_POLICY_LEADER_STOP));

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlain(value) {
  if (!isPlainObject(value)) return null;
  if (Object.getOwnPropertySymbols(value).length) return null;
  const keys = Object.keys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function ownKeysStrict(object, path) {
  const keys = inspectPlain(object);
  if (keys === null) throw new TypeError(`${path}: expected a plain data object`);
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

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isBoundedString(value, maxLength = STOP_POLICY_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= min && value <= MAX_SAFE_INTEGER;
}

/**
 * Read the three STOP policy keys from a published profile version.
 */
export function readStopPolicyParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, STOP_POLICY_PARAMETER_KEYS, options);
}

function makeResult(fields) {
  const status = fields.status;
  return deepFreeze({
    schemaVersion: STOP_POLICY_VERSION,
    ok: status === STOP_POLICY_STATUS.DECIDED || status === STOP_POLICY_STATUS.NO_STOP,
    status,
    action: fields.action ?? STOP_POLICY_ACTION.NONE,
    reason: fields.reason,
    role: fields.role ?? null,
    stopRequested: fields.stopRequested === true,
    stopIntent: fields.stopIntent === true,
    released: fields.released === true,
    nonCompliantByProfile: fields.nonCompliantByProfile === true,
    leaderInduced: fields.leaderInduced === true,
    leaderStopInput: fields.leaderStopInput === true,
    sample: fields.sample ?? null,
    latched: fields.latched === true,
    sampledTick: fields.sampledTick ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    decisionTick: fields.decisionTick ?? null,
    observationTick: fields.observationTick ?? null,
    actor: fields.actor ?? null,
    opportunityId: fields.opportunityId ?? null,
    stopLineId: fields.stopLineId ?? null,
    distanceToStopLineM: fields.distanceToStopLineM ?? null,
    speedMps: fields.speedMps ?? null,
    stationaryDurationS: fields.stationaryDurationS ?? null,
    crossed: fields.crossed === true,
    stopLineOffsetM: fields.stopLineOffsetM ?? null,
    stopDwellTimeS: fields.stopDwellTimeS ?? null,
    stopFullProbability: fields.stopFullProbability ?? null,
    parameters: fields.parameters ?? null,
    diagnostic: {
      code: fields.diagnostic?.code ?? null,
      detail: fields.diagnostic?.detail ?? null,
    },
  });
}

function diagnosticResult(code, extras = {}) {
  return makeResult({
    status: STOP_POLICY_STATUS.UNKNOWN,
    action: STOP_POLICY_ACTION.NONE,
    reason: STOP_POLICY_REASON.UNAVAILABLE,
    profileVersionId: extras.profileVersionId ?? null,
    decisionTick: extras.decisionTick ?? null,
    observationTick: extras.observationTick ?? null,
    actor: extras.actor ?? null,
    opportunityId: extras.opportunityId ?? null,
    stopLineId: extras.stopLineId ?? null,
    distanceToStopLineM: extras.distanceToStopLineM ?? null,
    speedMps: extras.speedMps ?? null,
    stationaryDurationS: extras.stationaryDurationS ?? null,
    crossed: extras.crossed === true,
    leaderStopInput: extras.leaderStopInput === true,
    stopLineOffsetM: extras.stopLineOffsetM ?? null,
    stopDwellTimeS: extras.stopDwellTimeS ?? null,
    stopFullProbability: extras.stopFullProbability ?? null,
    parameters: extras.parameters ?? null,
    diagnostic: { code, detail: extras.detail ?? null },
  });
}

function validateLeaderStop(value) {
  if (value === undefined) return STOP_POLICY_LEADER_STOP.NONE;
  if (typeof value !== 'string' || !LEADER_STOP_SET.has(value)) return null;
  return value;
}

/**
 * Create a pure stateful STOP policy with bounded per-opportunity latches.
 */
export function createStopPolicy(options = {}) {
  const optionKeys = inspectPlain(options);
  if (!optionKeys) throw new TypeError('createStopPolicy options: expected a plain object');
  for (const key of optionKeys) {
    if (!OPTION_KEYS.includes(key)) throw new TypeError(`createStopPolicy options: unknown field "${key}"`);
  }
  const maxActors = options.maxActors === undefined
    ? STOP_POLICY_DEFAULTS.maxActors
    : options.maxActors;
  if (!isInteger(maxActors, 1) || maxActors > STOP_POLICY_DEFAULTS.maxActors) {
    throw new RangeError(`createStopPolicy options.maxActors: must be 1..${STOP_POLICY_DEFAULTS.maxActors}`);
  }
  let disposed = false;
  let worldEpoch = null;
  const latches = new Map();
  const counters = {
    evaluations: 0,
    samples: 0,
    latchHits: 0,
    unavailable: 0,
    leaderStops: 0,
    rollingStops: 0,
  };

  function assertActive() {
    if (disposed) throw new Error('stop policy has been disposed');
  }

  function evaluate(input) {
    assertActive();
    counters.evaluations += 1;
    const inputKeys = inspectPlain(input);
    if (!inputKeys) return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'input must be a plain object' });
    for (const key of inputKeys) {
      if (!INPUT_KEYS.includes(key)) {
        return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: `unknown field "${key}"` });
      }
    }
    const decisionTick = input.decisionTick;
    if (!isInteger(decisionTick)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'decisionTick invalid' });
    }
    const leaderStop = validateLeaderStop(input.leaderStop);
    if (leaderStop === null) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_LEADER_STOP, {
        decisionTick,
        detail: 'leaderStop expected NONE or LEADER_OR_QUEUE',
      });
    }
    const leaderStopInput = leaderStop === STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE;
    if (input.authority !== 'AUTO') {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.AUTHORITY_NOT_AUTO, {
        decisionTick,
        leaderStopInput,
        detail: typeof input.authority === 'string' ? input.authority : 'missing authority',
      });
    }
    if (!isBoundedString(input.profileVersionId, STOP_POLICY_LIMITS.maxProfileVersionLength)) {
      counters.unavailable += 1;
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH, {
        decisionTick,
        leaderStopInput,
        detail: 'profileVersionId missing or invalid',
      });
    }
    const profileResult = readRequiredProfileParameters(input.profile, STOP_POLICY_PARAMETER_KEYS, {
      profileVersionId: input.profileVersionId,
    });
    if (!profileResult.ok) {
      counters.unavailable += 1;
      return diagnosticResult(
        profileResult.reason === 'PROFILE_VERSION_MISMATCH'
          ? STOP_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH
          : STOP_POLICY_DIAGNOSTIC.PROFILE_INVALID,
        {
          decisionTick,
          leaderStopInput,
          profileVersionId: input.profileVersionId,
          detail: profileResult.key ?? profileResult.field ?? profileResult.profileReason ?? null,
        },
      );
    }
    const parameters = profileResult.parameters;
    const profileVersionId = profileResult.versionId;
    const actorKeys = inspectPlain(input.actor);
    if (!actorKeys || actorKeys.length !== ACTOR_KEYS.length
      || !ACTOR_KEYS.every((key) => hasOwn(input.actor, key))
      || !isBoundedString(input.actor.id)
      || !isInteger(input.actor.incarnation)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        profileVersionId,
        parameters,
        leaderStopInput,
        detail: 'actor must be { id, incarnation }',
      });
    }
    const actor = { id: input.actor.id, incarnation: input.actor.incarnation };
    const vehicleSeed = input.vehicleSeed;
    if (!isInteger(vehicleSeed, 0) || vehicleSeed > 0xffffffff) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'vehicleSeed must be a uint32',
      });
    }
    const observation = input.observation;
    if (observation === undefined || observation === null) {
      if (leaderStopInput) counters.leaderStops += 1;
      return makeResult({
        status: STOP_POLICY_STATUS.NO_STOP,
        action: STOP_POLICY_ACTION.NO_STOP,
        reason: leaderStopInput ? STOP_POLICY_REASON.LEADER_STOP_NOT_STOP_INTENT : STOP_POLICY_REASON.NO_STOP,
        leaderInduced: leaderStopInput,
        leaderStopInput,
        profileVersionId,
        decisionTick,
        actor,
        stopLineOffsetM: parameters.stop_line_offset,
        stopDwellTimeS: parameters.stop_dwell_time,
        stopFullProbability: parameters.stop_full_probability,
        parameters,
        diagnostic: {
          code: null,
          detail: leaderStopInput ? 'leader/queue stop is not a STOP-line intent' : 'no STOP opportunity',
        },
      });
    }
    const observationKeys = inspectPlain(observation);
    if (!observationKeys) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation must be a plain object or null',
      });
    }
    for (const key of observationKeys) {
      if (!OBSERVATION_KEYS.includes(key)) {
        return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
          decisionTick,
          profileVersionId,
          parameters,
          actor,
          leaderStopInput,
          detail: `observation unknown field "${key}"`,
        });
      }
    }
    for (const field of OBSERVATION_REQUIRED) {
      if (!hasOwn(observation, field)) {
        return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
          decisionTick,
          profileVersionId,
          parameters,
          actor,
          leaderStopInput,
          detail: `observation.${field} missing`,
        });
      }
    }
    if (observation.schemaVersion !== undefined && observation.schemaVersion !== 1) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.schemaVersion must be 1',
      });
    }
    if (observation.version !== undefined && observation.version !== 1) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.version must be 1',
      });
    }
    if (observation.units !== undefined && observation.units !== 'SI') {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.units must be SI',
      });
    }
    if (observation.profileVersionId !== undefined
      && (!isBoundedString(observation.profileVersionId, STOP_POLICY_LIMITS.maxProfileVersionLength)
        || observation.profileVersionId !== profileVersionId)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation profile metadata does not match profileVersionId',
      });
    }
    const observationTick = observation.tick;
    if (!isInteger(observationTick)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.tick invalid',
      });
    }
    if (!isBoundedString(observation.opportunityId) || !isBoundedString(observation.stopLineId)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation opportunityId/stopLineId invalid',
      });
    }
    const distanceToStopLineM = observation.distanceToStopLineM;
    if (!isFiniteNumber(distanceToStopLineM)
      || Math.abs(distanceToStopLineM) > STOP_POLICY_LIMITS.maxDistanceAbsM) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.distanceToStopLineM invalid',
      });
    }
    const speedMps = observation.speedMps;
    if (!isFiniteNumber(speedMps) || speedMps < 0 || speedMps > STOP_POLICY_LIMITS.maxSpeedMps) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.speedMps invalid',
      });
    }
    const stationaryDurationS = observation.stationaryDurationS;
    if (stationaryDurationS !== null
      && (!isFiniteNumber(stationaryDurationS)
        || stationaryDurationS < 0
        || stationaryDurationS > STOP_POLICY_LIMITS.maxDurationS)) {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.stationaryDurationS invalid',
      });
    }
    if (typeof observation.crossed !== 'boolean') {
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION, {
        decisionTick,
        profileVersionId,
        parameters,
        actor,
        leaderStopInput,
        detail: 'observation.crossed must be a boolean',
      });
    }
    const observationExtras = {
      decisionTick,
      observationTick,
      profileVersionId,
      parameters,
      actor,
      opportunityId: observation.opportunityId,
      stopLineId: observation.stopLineId,
      distanceToStopLineM: cleanZero(distanceToStopLineM),
      speedMps: cleanZero(speedMps),
      stationaryDurationS: stationaryDurationS === null ? null : cleanZero(stationaryDurationS),
      crossed: observation.crossed,
      stopLineOffsetM: parameters.stop_line_offset,
      stopDwellTimeS: parameters.stop_dwell_time,
      stopFullProbability: parameters.stop_full_probability,
      leaderStopInput,
    };
    if (observationTick > decisionTick) {
      counters.unavailable += 1;
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.FUTURE_TICK, {
        ...observationExtras,
        detail: `observation tick ${observationTick} > decision tick ${decisionTick}`,
      });
    }
    if (decisionTick - observationTick > STOP_POLICY_DEFAULTS.maxContextAgeTicks) {
      counters.unavailable += 1;
      return diagnosticResult(STOP_POLICY_DIAGNOSTIC.STALE_CONTEXT, {
        ...observationExtras,
        detail: `observation age ${decisionTick - observationTick}`,
      });
    }
    const existing = latches.get(actor.id);
    const matchLatch = existing
      && existing.actorId === actor.id
      && existing.incarnation === actor.incarnation
      && existing.opportunityId === observation.opportunityId;
    const latchRole = matchLatch ? existing.role : null;
    const latchSample = matchLatch ? existing.sample : null;
    if (observation.crossed === true) {
      return makeResult({
        ...observationExtras,
        status: STOP_POLICY_STATUS.DECIDED,
        action: STOP_POLICY_ACTION.STOP_LINE_CROSSED,
        reason: STOP_POLICY_REASON.STOP_LINE_CROSSED,
        role: latchRole,
        sample: latchSample,
        latched: Boolean(matchLatch),
        sampledTick: matchLatch ? existing.sampledTick : null,
        nonCompliantByProfile: latchRole === STOP_POLICY_ROLE.ROLLING,
        released: true,
        stopRequested: false,
        stopIntent: false,
        leaderInduced: false,
      });
    }
    let latch;
    let latched = false;
    if (matchLatch) {
      latch = existing;
      latched = true;
      counters.latchHits += 1;
    } else {
      if (!existing && latches.size >= maxActors) {
        counters.unavailable += 1;
        return diagnosticResult(STOP_POLICY_DIAGNOSTIC.ACTOR_LIMIT, {
          ...observationExtras,
          detail: `latch actor limit ${maxActors} exceeded`,
        });
      }
      const seed = deriveOpportunitySeed(vehicleSeed, observation.opportunityId);
      const sample = randomUnit(seed, 'full-stop', 0);
      const role = sample < parameters.stop_full_probability
        ? STOP_POLICY_ROLE.FULL
        : STOP_POLICY_ROLE.ROLLING;
      latch = {
        actorId: actor.id,
        incarnation: actor.incarnation,
        opportunityId: observation.opportunityId,
        sample,
        role,
        profileVersionId,
        sampledTick: decisionTick,
      };
      latches.set(actor.id, latch);
      counters.samples += 1;
    }
    const shared = {
      ...observationExtras,
      sample: latch.sample,
      latched,
      sampledTick: latch.sampledTick,
      role: latch.role,
      nonCompliantByProfile: latch.role === STOP_POLICY_ROLE.ROLLING,
      leaderInduced: false,
    };
    if (latch.role === STOP_POLICY_ROLE.ROLLING) {
      counters.rollingStops += 1;
      return makeResult({
        ...shared,
        status: STOP_POLICY_STATUS.DECIDED,
        action: STOP_POLICY_ACTION.ROLL_THROUGH,
        reason: STOP_POLICY_REASON.ROLLING_STOP_BY_PROFILE,
        stopRequested: false,
        stopIntent: false,
        released: true,
      });
    }
    const offsetDistance = distanceToStopLineM - parameters.stop_line_offset;
    if (offsetDistance > 0) {
      return makeResult({
        ...shared,
        status: STOP_POLICY_STATUS.DECIDED,
        action: STOP_POLICY_ACTION.STOP_APPROACH,
        reason: STOP_POLICY_REASON.STOP_APPROACH,
        stopRequested: true,
        stopIntent: true,
        released: false,
      });
    }
    if (stationaryDurationS === null) {
      return makeResult({
        ...shared,
        status: STOP_POLICY_STATUS.DECIDED,
        action: STOP_POLICY_ACTION.STOP_HOLD,
        reason: STOP_POLICY_REASON.STOP_HOLD,
        stopRequested: true,
        stopIntent: true,
        released: false,
      });
    }
    if (stationaryDurationS >= parameters.stop_dwell_time) {
      return makeResult({
        ...shared,
        status: STOP_POLICY_STATUS.DECIDED,
        action: STOP_POLICY_ACTION.DWELL_SATISFIED,
        reason: STOP_POLICY_REASON.DWELL_SATISFIED,
        stopRequested: false,
        stopIntent: false,
        released: true,
      });
    }
    return makeResult({
      ...shared,
      status: STOP_POLICY_STATUS.DECIDED,
      action: STOP_POLICY_ACTION.DWELL_IN_PROGRESS,
      reason: STOP_POLICY_REASON.DWELL_IN_PROGRESS,
      stopRequested: true,
      stopIntent: true,
      released: false,
    });
  }

  function advanceWorldEpoch(nextEpoch) {
    assertActive();
    if (!isInteger(nextEpoch)) throw new RangeError('advanceWorldEpoch: expected a non-negative integer');
    if (worldEpoch !== null && nextEpoch <= worldEpoch) {
      throw new RangeError('advanceWorldEpoch: epoch must be strictly increasing');
    }
    worldEpoch = nextEpoch;
    latches.clear();
    return true;
  }

  function stats() {
    return deepFreeze({
      schemaVersion: STOP_POLICY_VERSION,
      disposed,
      maxActors,
      actorCount: latches.size,
      worldEpoch,
      evaluations: counters.evaluations,
      samples: counters.samples,
      latchHits: counters.latchHits,
      unavailable: counters.unavailable,
      leaderStops: counters.leaderStops,
      rollingStops: counters.rollingStops,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    latches.clear();
  }

  return Object.freeze({
    schemaVersion: STOP_POLICY_VERSION,
    evaluate,
    advanceWorldEpoch,
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
  });
}

/**
 * Compose policy facts for the behavior FSM, raising/clearing only the STOP
 * rule fact and preserving all other facts (including red signal intent).
 */
export function stopBehaviorFacts(input) {
  const keys = ownKeysStrict(input, 'stopBehaviorFacts input');
  const allowed = ['facts', 'result', 'profileVersionId', 'sourceTick'];
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`stopBehaviorFacts input: unknown field "${key}"`);
  }
  for (const key of allowed) {
    if (!hasOwn(input, key)) throw new TypeError(`stopBehaviorFacts input.${key}: missing required field`);
  }
  const factKeys = ownKeysStrict(input.facts, 'stopBehaviorFacts facts');
  if (!isBoundedString(input.profileVersionId, STOP_POLICY_LIMITS.maxProfileVersionLength)) {
    throw new RangeError('stopBehaviorFacts.profileVersionId: invalid');
  }
  if (!isInteger(input.sourceTick)) {
    throw new RangeError('stopBehaviorFacts.sourceTick: expected a non-negative integer');
  }
  const resultKeys = ownKeysStrict(input.result, 'stopBehaviorFacts result');
  if (!resultKeys.includes('reason') || !resultKeys.includes('action')) {
    throw new TypeError('stopBehaviorFacts.result: expected a stop policy result');
  }
  const next = {};
  for (const key of factKeys) {
    if (key === 'stopRule' || key === 'versionId' || key === 'sourceTick') continue;
    next[key] = input.facts[key];
  }
  const result = input.result;
  const versionMatches = result.profileVersionId === input.profileVersionId;
  const blockingAction = result.action === STOP_POLICY_ACTION.STOP_APPROACH
    || result.action === STOP_POLICY_ACTION.STOP_HOLD
    || result.action === STOP_POLICY_ACTION.DWELL_IN_PROGRESS;
  const active = versionMatches
    && result.status === STOP_POLICY_STATUS.DECIDED
    && result.role === STOP_POLICY_ROLE.FULL
    && result.stopRequested === true
    && result.crossed !== true
    && blockingAction;
  next.versionId = input.profileVersionId;
  next.sourceTick = input.sourceTick;
  next.stopRule = active
    ? BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP
    : BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE;
  return deepFreeze(next);
}
