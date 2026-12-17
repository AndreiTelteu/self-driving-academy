/**
 * Pure longitudinal controller at the fixed 120 Hz tick (PBI 303,
 * AUTOPILOT.md §6.2).
 *
 * Contract: `createLongitudinalController({ bodyToken, incarnation?,
 * sessionId?, worldEpoch? })` owns one bounded body controller with no hidden
 * style clamps. `step({ tick, context, authority, profileVersionId, profile,
 * vehicle, target?, suspended?, dt? })` consumes the same published profile
 * version keys `desired_acceleration`, `comfort_deceleration`,
 * `acceleration_jerk`, `brake_reaction_delay` plus the four cruise keys (all
 * validated together through `readLongitudinalParameters(profile, options)`),
 * the current canonical context and caller-supplied vehicle technical limits
 * (`classId`, `forceCapMps2`, `powerMps3`, optional `serviceBrakeMps2`).
 *
 * Control law: `e = target - v`; desired acceleration starts at `2 * e`,
 * clamped to `[-comfort_deceleration, desired_acceleration]`; a `0.1 m/s`
 * deadband yields neutral desired acceleration. A braking episode starts on
 * the first negative speed error; `brake_reaction_delay` is rounded UP to
 * whole 120 Hz ticks (`ceil(seconds * 120 - 1e-9)`) and is not restarted by a
 * 10 Hz target refresh while the episode continues; during the delay the
 * prior non-negative acceleration is held. Positive acceleration changes and
 * recovery from braking are jerk-limited by `acceleration_jerk * dt`; negative
 * comfort braking may step immediately after the reaction delay. The adopted
 * decision window is the 120 Hz 10 Hz cadence: a target decided at
 * `decisionTick` is held for control ticks `decisionTick .. decisionTick+11`
 * inclusive (12 fixed ticks) and expires at `decisionTick+12`. Positive
 * acceleration is limited by `min(forceCap, power / |v|)`; service brake
 * nominal deceleration is `8 m/s²` for `sedan` and `9 m/s²` for `compact`
 * (caller override allowed). Negative longitudinal speed inhibits forward
 * throttle and `AUTO` has no reverse maneuver. Any invalid/stale context,
 * authority change, suspension, non-consecutive tick, profile loss or
 * profile-version mismatch returns neutral control (zero acceleration,
 * throttle and brake) with an explicit closed diagnostic.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; outputs are deeply frozen; inputs
 * are never mutated; consecutive physical ticks are required and the caller
 * owns the body token and controller lifecycle.
 * Exports: `LONGITUDINAL_VERSION`, `LONGITUDINAL_DEFAULTS`,
 * `LONGITUDINAL_LIMITS`, `LONGITUDINAL_CONTROL_PARAMETER_KEYS`,
 * `LONGITUDINAL_PARAMETER_KEYS`, `LONGITUDINAL_VEHICLE_CLASSES`,
 * `LONGITUDINAL_SERVICE_BRAKE_MPS2`, `LONGITUDINAL_REASON`,
 * `LONGITUDINAL_DIAGNOSTIC`, `readLongitudinalParameters`,
 * `createLongitudinalController`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import { CRUISE_PARAMETER_KEYS } from './cruise-targets.js';
import { readRequiredProfileParameters } from './policy-profile.js';

export const LONGITUDINAL_VERSION = '303-longitudinal-v1';

export const LONGITUDINAL_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  maxContextAgeTicks: 6,
  decisionWindowTicks: 12,
  legacyDecisionWindowTicks: 6,
  deadbandMps: 0.1,
  speedErrorGain: 2,
  brakeDelayRoundingTolerance: 1e-9,
});

export const LONGITUDINAL_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  decisionWindowTicks: 12,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxSpeedAbsMps: 100,
  maxForceCapMps2: 100,
  maxPowerMps3: 100000,
  maxServiceBrakeMps2: 100,
  maxTargetMps: 100,
});

export const LONGITUDINAL_CONTROL_PARAMETER_KEYS = Object.freeze([
  'desired_acceleration',
  'comfort_deceleration',
  'acceleration_jerk',
  'brake_reaction_delay',
]);

export const LONGITUDINAL_PARAMETER_KEYS = Object.freeze([
  ...LONGITUDINAL_CONTROL_PARAMETER_KEYS,
  ...CRUISE_PARAMETER_KEYS,
]);

export const LONGITUDINAL_VEHICLE_CLASSES = Object.freeze({
  SEDAN: 'sedan',
  COMPACT: 'compact',
});

export const LONGITUDINAL_SERVICE_BRAKE_MPS2 = Object.freeze({
  sedan: 8,
  compact: 9,
});

export const LONGITUDINAL_REASON = Object.freeze({
  OK: 'OK',
  ACCELERATING: 'ACCELERATING',
  BRAKING: 'BRAKING',
  COASTING: 'COASTING',
  DEADBAND: 'DEADBAND',
  BRAKING_REACTION_DELAY: 'BRAKING_REACTION_DELAY',
  NEUTRAL: 'NEUTRAL',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  SUSPENDED: 'SUSPENDED',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  INVALID_VEHICLE: 'INVALID_VEHICLE',
  INVALID_TARGET: 'INVALID_TARGET',
  MISSING_TARGET: 'MISSING_TARGET',
  TARGET_EXPIRED: 'TARGET_EXPIRED',
  STALE_TARGET: 'STALE_TARGET',
  FUTURE_TARGET: 'FUTURE_TARGET',
  CONFLICTING_TARGET: 'CONFLICTING_TARGET',
  TICK_NOT_CONSECUTIVE: 'TICK_NOT_CONSECUTIVE',
  FOREIGN_BODY: 'FOREIGN_BODY',
  INCARNATION_CHANGED: 'INCARNATION_CHANGED',
});

export const LONGITUDINAL_DIAGNOSTIC = Object.freeze({
  JERK_LIMITED: 'JERK_LIMITED',
  TECHNICAL_LIMIT: 'TECHNICAL_LIMIT',
  REVERSE_INHIBITED: 'REVERSE_INHIBITED',
  PROFILE_CHANGED: 'PROFILE_CHANGED',
});

const INPUT_KEYS = Object.freeze([
  'tick', 'context', 'authority', 'profileVersionId', 'profile', 'vehicle',
  'target', 'suspended', 'dt',
]);
const TARGET_KEYS = Object.freeze(['targetMps', 'decisionTick', 'profileVersionId']);
const VEHICLE_KEYS = Object.freeze([
  'classId', 'forceCapMps2', 'powerMps3', 'serviceBrakeMps2', 'wheelbaseM',
  'maxSteerAngleRad', 'fullLockRadiusM',
]);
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

function isBoundedString(value, maxLength = LONGITUDINAL_LIMITS.maxIdLength) {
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
    schemaVersion: LONGITUDINAL_VERSION,
    ok: status === 'OK',
    status,
    reason: fields.reason,
    neutral: fields.neutral === true,
    tick: fields.tick ?? null,
    bodyToken: fields.bodyToken ?? null,
    authority: fields.authority ?? null,
    accelerationMps2: cleanZero(fields.accelerationMps2 ?? 0),
    throttle: cleanZero(fields.throttle ?? 0),
    brake: cleanZero(fields.brake ?? 0),
    requestedAccelerationMps2: fields.requestedAccelerationMps2 === undefined || fields.requestedAccelerationMps2 === null
      ? null
      : cleanZero(fields.requestedAccelerationMps2),
    desiredAccelerationMps2: fields.desiredAccelerationMps2 === undefined || fields.desiredAccelerationMps2 === null
      ? null
      : cleanZero(fields.desiredAccelerationMps2),
    speedErrorMps: fields.speedErrorMps === undefined || fields.speedErrorMps === null
      ? null
      : cleanZero(fields.speedErrorMps),
    ownSpeedMps: fields.ownSpeedMps === undefined || fields.ownSpeedMps === null
      ? null
      : cleanZero(fields.ownSpeedMps),
    target: fields.target ?? null,
    brakingEpisode: fields.brakingEpisode ?? null,
    jerkLimit: fields.jerkLimit ?? null,
    technicalLimits: fields.technicalLimits ?? null,
    parameters: fields.parameters ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    contextTick: fields.contextTick ?? null,
    vehicleClassId: fields.vehicleClassId ?? null,
    diagnostics: fields.diagnostics ?? [],
    diagnostic: {
      code: fields.reason,
      detail: fields.detail ?? null,
      profileReason: fields.profileReason ?? null,
    },
  });
}

function readContext(context) {
  const keys = ownKeysStrict(context);
  if (!keys) return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context must be a plain object' };
  if (!isBoundedString(context.sessionId)) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.sessionId invalid' };
  }
  if (!isInteger(context.worldEpoch)) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.worldEpoch invalid' };
  }
  if (!isInteger(context.tick)) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.tick invalid' };
  }
  const actorKeys = ownKeysStrict(context.actor);
  if (!actorKeys) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.actor must be a plain object' };
  }
  if (!isBoundedString(context.actor.id) || !isInteger(context.actor.incarnation)) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.actor identity invalid' };
  }
  if (!isFiniteNumber(context.actor.speed)
    || Math.abs(context.actor.speed) > LONGITUDINAL_LIMITS.maxSpeedAbsMps) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_CONTEXT, detail: 'context.actor.speed invalid' };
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
  };
}

function readVehicle(vehicle) {
  if (!isPlainObject(vehicle)) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle must be a plain object' };
  }
  const keys = ownKeysStrict(vehicle);
  if (!keys) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle fields invalid' };
  }
  for (const key of keys) {
    if (!VEHICLE_KEYS.includes(key)) {
      return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: `unknown vehicle field "${key}"` };
    }
  }
  const classId = vehicle.classId;
  if (classId !== LONGITUDINAL_VEHICLE_CLASSES.SEDAN && classId !== LONGITUDINAL_VEHICLE_CLASSES.COMPACT) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.classId must be sedan or compact' };
  }
  if (!isFiniteNumber(vehicle.forceCapMps2)
    || vehicle.forceCapMps2 <= 0
    || vehicle.forceCapMps2 > LONGITUDINAL_LIMITS.maxForceCapMps2) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.forceCapMps2 invalid' };
  }
  if (!isFiniteNumber(vehicle.powerMps3)
    || vehicle.powerMps3 <= 0
    || vehicle.powerMps3 > LONGITUDINAL_LIMITS.maxPowerMps3) {
    return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.powerMps3 invalid' };
  }
  let serviceBrakeMps2 = LONGITUDINAL_SERVICE_BRAKE_MPS2[classId];
  let serviceBrakeExplicit = false;
  if (hasOwn(vehicle, 'serviceBrakeMps2') && vehicle.serviceBrakeMps2 !== undefined && vehicle.serviceBrakeMps2 !== null) {
    if (!isFiniteNumber(vehicle.serviceBrakeMps2)
      || vehicle.serviceBrakeMps2 <= 0
      || vehicle.serviceBrakeMps2 > LONGITUDINAL_LIMITS.maxServiceBrakeMps2) {
      return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.serviceBrakeMps2 invalid' };
    }
    serviceBrakeMps2 = vehicle.serviceBrakeMps2;
    serviceBrakeExplicit = true;
  }
  if (hasOwn(vehicle, 'wheelbaseM') && vehicle.wheelbaseM !== undefined && vehicle.wheelbaseM !== null) {
    if (!isFiniteNumber(vehicle.wheelbaseM) || vehicle.wheelbaseM <= 0) {
      return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.wheelbaseM invalid' };
    }
  }
  if (hasOwn(vehicle, 'maxSteerAngleRad') && vehicle.maxSteerAngleRad !== undefined && vehicle.maxSteerAngleRad !== null) {
    if (!isFiniteNumber(vehicle.maxSteerAngleRad)
      || vehicle.maxSteerAngleRad <= 0
      || vehicle.maxSteerAngleRad >= Math.PI / 2) {
      return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.maxSteerAngleRad invalid' };
    }
  }
  if (hasOwn(vehicle, 'fullLockRadiusM') && vehicle.fullLockRadiusM !== undefined && vehicle.fullLockRadiusM !== null) {
    if (!isFiniteNumber(vehicle.fullLockRadiusM) || vehicle.fullLockRadiusM <= 0) {
      return { ok: false, reason: LONGITUDINAL_REASON.INVALID_VEHICLE, detail: 'vehicle.fullLockRadiusM invalid' };
    }
  }
  return {
    ok: true,
    classId,
    forceCapMps2: vehicle.forceCapMps2,
    powerMps3: vehicle.powerMps3,
    serviceBrakeMps2,
    serviceBrakeExplicit,
  };
}

/**
 * Read all eight longitudinal + cruise keys from a published profile version.
 */
export function readLongitudinalParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, LONGITUDINAL_PARAMETER_KEYS, options);
}

/**
 * Create one pure longitudinal controller bound to a body token.
 */
export function createLongitudinalController(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLongitudinalController options: expected a plain object');
  const optionKeys = Object.keys(options);
  for (const key of optionKeys) {
    if (!['bodyToken', 'incarnation', 'sessionId', 'worldEpoch'].includes(key)) {
      throw new TypeError(`createLongitudinalController options: unknown field "${key}"`);
    }
  }
  if (!isBoundedString(options.bodyToken)) {
    throw new RangeError('createLongitudinalController options.bodyToken: expected a bounded non-empty string');
  }
  const bodyToken = options.bodyToken;
  let fixedIncarnation = null;
  if (options.incarnation !== undefined) {
    if (!isInteger(options.incarnation)) {
      throw new RangeError('createLongitudinalController options.incarnation: expected a non-negative integer');
    }
    fixedIncarnation = options.incarnation;
  }
  let fixedSessionId = null;
  if (options.sessionId !== undefined) {
    if (!isBoundedString(options.sessionId)) {
      throw new RangeError('createLongitudinalController options.sessionId: invalid');
    }
    fixedSessionId = options.sessionId;
  }
  let fixedWorldEpoch = null;
  if (options.worldEpoch !== undefined) {
    if (!isInteger(options.worldEpoch)) {
      throw new RangeError('createLongitudinalController options.worldEpoch: expected a non-negative integer');
    }
    fixedWorldEpoch = options.worldEpoch;
  }

  let disposed = false;
  let boundIncarnation = fixedIncarnation;
  let lastTick = null;
  let lastAccelerationMps2 = 0;
  let brakingEpisodeStartTick = null;
  let heldTarget = null;
  let lastProfileVersionId = null;
  const counters = {
    steps: 0,
    okSteps: 0,
    neutralSteps: 0,
    diagnosticCounts: {},
  };

  function assertActive() {
    if (disposed) throw new Error('longitudinal controller has been disposed');
  }

  function clearControlState() {
    lastAccelerationMps2 = 0;
    brakingEpisodeStartTick = null;
    heldTarget = null;
    lastProfileVersionId = null;
  }

  function resetAllState() {
    clearControlState();
    lastTick = null;
  }

  function neutral(reason, extras = {}) {
    resetAllState();
    counters.neutralSteps++;
    counters.diagnosticCounts[reason] = (counters.diagnosticCounts[reason] ?? 0) + 1;
    return makeResult({
      status: 'DIAGNOSTIC',
      reason,
      neutral: true,
      tick: extras.tick ?? null,
      bodyToken,
      authority: extras.authority ?? null,
      accelerationMps2: 0,
      throttle: 0,
      brake: 0,
      target: extras.target ?? null,
      parameters: extras.parameters ?? null,
      profileVersionId: extras.profileVersionId ?? null,
      contextTick: extras.contextTick ?? null,
      vehicleClassId: extras.vehicleClassId ?? null,
      detail: extras.detail ?? null,
      profileReason: extras.profileReason ?? null,
    });
  }

  function step(input) {
    assertActive();
    counters.steps++;
    const inputKeys = ownKeysStrict(input);
    if (!inputKeys) return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { detail: 'input must be a plain object' });
    for (const key of inputKeys) {
      if (!INPUT_KEYS.includes(key)) {
        return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { detail: `unknown input field "${key}"` });
      }
    }
    const tick = input.tick;
    if (!isInteger(tick)) return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { detail: 'tick invalid' });
    if (input.dt !== undefined) {
      if (!isFiniteNumber(input.dt) || Math.abs(input.dt - FIXED_DT) > 1e-12) {
        return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { tick, detail: 'dt must be 1/120 s' });
      }
    }
    if (lastTick !== null && tick !== lastTick + 1) {
      return neutral(LONGITUDINAL_REASON.TICK_NOT_CONSECUTIVE, {
        tick,
        detail: `tick ${tick} is not consecutive after ${lastTick}`,
      });
    }
    if (input.suspended !== undefined) {
      if (typeof input.suspended !== 'boolean') {
        return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { tick, detail: 'suspended must be a boolean' });
      }
      if (input.suspended) return neutral(LONGITUDINAL_REASON.SUSPENDED, { tick });
    }
    const authority = input.authority;
    if (typeof authority !== 'string') {
      return neutral(LONGITUDINAL_REASON.INVALID_INPUT, { tick, detail: 'authority missing' });
    }
    if (authority !== 'AUTO') {
      return neutral(LONGITUDINAL_REASON.AUTHORITY_NOT_AUTO, { tick, authority });
    }
    const context = readContext(input.context);
    if (!context.ok) {
      return neutral(context.reason, { tick, authority, detail: context.detail });
    }
    if (fixedSessionId !== null && context.sessionId !== fixedSessionId) {
      return neutral(LONGITUDINAL_REASON.FOREIGN_CONTEXT, {
        tick, authority, contextTick: context.tick, detail: 'sessionId mismatch',
      });
    }
    if (fixedWorldEpoch !== null && context.worldEpoch !== fixedWorldEpoch) {
      return neutral(LONGITUDINAL_REASON.FOREIGN_CONTEXT, {
        tick, authority, contextTick: context.tick, detail: 'worldEpoch mismatch',
      });
    }
    if (context.actor.id !== bodyToken) {
      return neutral(LONGITUDINAL_REASON.FOREIGN_BODY, {
        tick, authority, contextTick: context.tick, detail: 'context.actor.id does not match bodyToken',
      });
    }
    if (context.tick > tick || tick - context.tick > LONGITUDINAL_DEFAULTS.maxContextAgeTicks) {
      return neutral(LONGITUDINAL_REASON.STALE_CONTEXT, {
        tick, authority, contextTick: context.tick,
        detail: `context age ${tick - context.tick} outside 0..${LONGITUDINAL_DEFAULTS.maxContextAgeTicks}`,
      });
    }
    if (boundIncarnation === null) {
      boundIncarnation = context.actor.incarnation;
    } else if (context.actor.incarnation !== boundIncarnation) {
      return neutral(LONGITUDINAL_REASON.INCARNATION_CHANGED, {
        tick, authority, contextTick: context.tick,
        detail: `incarnation ${context.actor.incarnation} != ${boundIncarnation}`,
      });
    }
    if (!isBoundedString(input.profileVersionId, LONGITUDINAL_LIMITS.maxProfileVersionLength)) {
      return neutral(LONGITUDINAL_REASON.PROFILE_VERSION_MISMATCH, {
        tick, authority, contextTick: context.tick, detail: 'profileVersionId missing or invalid',
      });
    }
    const profileResult = readRequiredProfileParameters(input.profile, LONGITUDINAL_PARAMETER_KEYS, {
      profileVersionId: input.profileVersionId,
    });
    if (!profileResult.ok) {
      return neutral(profileResult.reason, {
        tick,
        authority,
        contextTick: context.tick,
        profileVersionId: profileResult.versionId ?? input.profileVersionId,
        detail: profileResult.key ?? profileResult.field ?? null,
        profileReason: profileResult.profileReason,
      });
    }
    const parameters = {
      desired_acceleration: profileResult.parameters.desired_acceleration,
      comfort_deceleration: profileResult.parameters.comfort_deceleration,
      acceleration_jerk: profileResult.parameters.acceleration_jerk,
      brake_reaction_delay: profileResult.parameters.brake_reaction_delay,
    };
    const diagnostics = [];
    if (lastProfileVersionId !== null && lastProfileVersionId !== profileResult.versionId) {
      clearControlState();
      diagnostics.push(LONGITUDINAL_DIAGNOSTIC.PROFILE_CHANGED);
    }
    const vehicle = readVehicle(input.vehicle);
    if (!vehicle.ok) {
      return neutral(vehicle.reason, {
        tick, authority, contextTick: context.tick, profileVersionId: profileResult.versionId,
        parameters, detail: vehicle.detail,
      });
    }
    const profileExtras = {
      tick,
      authority,
      contextTick: context.tick,
      profileVersionId: profileResult.versionId,
      parameters,
      vehicleClassId: vehicle.classId,
    };

    let targetInput = null;
    let reusedHeldTarget = false;
    if (hasOwn(input, 'target') && input.target !== undefined && input.target !== null) {
      const targetKeys = ownKeysStrict(input.target);
      if (!targetKeys) {
        return neutral(LONGITUDINAL_REASON.INVALID_TARGET, { ...profileExtras, detail: 'target must be a plain object' });
      }
      for (const key of targetKeys) {
        if (!TARGET_KEYS.includes(key)) {
          return neutral(LONGITUDINAL_REASON.INVALID_TARGET, { ...profileExtras, detail: `unknown target field "${key}"` });
        }
      }
      if (!hasOwn(input.target, 'targetMps') || !isFiniteNumber(input.target.targetMps)
        || input.target.targetMps < 0 || input.target.targetMps > LONGITUDINAL_LIMITS.maxTargetMps) {
        return neutral(LONGITUDINAL_REASON.INVALID_TARGET, { ...profileExtras, detail: 'target.targetMps invalid' });
      }
      if (!hasOwn(input.target, 'decisionTick') || !isInteger(input.target.decisionTick)) {
        return neutral(LONGITUDINAL_REASON.INVALID_TARGET, { ...profileExtras, detail: 'target.decisionTick invalid' });
      }
      if (hasOwn(input.target, 'profileVersionId')
        && input.target.profileVersionId !== undefined
        && input.target.profileVersionId !== null
        && input.target.profileVersionId !== profileResult.versionId) {
        return neutral(LONGITUDINAL_REASON.PROFILE_VERSION_MISMATCH, {
          ...profileExtras, detail: 'target.profileVersionId mismatch',
        });
      }
      targetInput = {
        targetMps: cleanZero(input.target.targetMps),
        decisionTick: input.target.decisionTick,
        profileVersionId: profileResult.versionId,
      };
    } else if (heldTarget !== null) {
      targetInput = heldTarget;
      reusedHeldTarget = true;
    } else {
      return neutral(LONGITUDINAL_REASON.MISSING_TARGET, profileExtras);
    }

    if (targetInput.decisionTick > tick) {
      return neutral(LONGITUDINAL_REASON.FUTURE_TARGET, {
        ...profileExtras, detail: `target decisionTick ${targetInput.decisionTick} > tick ${tick}`,
      });
    }
    if (tick - targetInput.decisionTick >= LONGITUDINAL_DEFAULTS.decisionWindowTicks) {
      return neutral(LONGITUDINAL_REASON.TARGET_EXPIRED, {
        ...profileExtras,
        target: { ...targetInput, ageTicks: tick - targetInput.decisionTick, held: reusedHeldTarget },
        detail: `target age ${tick - targetInput.decisionTick} >= ${LONGITUDINAL_DEFAULTS.decisionWindowTicks}`,
      });
    }
    if (heldTarget !== null && !reusedHeldTarget) {
      if (targetInput.decisionTick < heldTarget.decisionTick) {
        return neutral(LONGITUDINAL_REASON.STALE_TARGET, { ...profileExtras });
      }
      if (targetInput.decisionTick === heldTarget.decisionTick
        && targetInput.targetMps !== heldTarget.targetMps) {
        return neutral(LONGITUDINAL_REASON.CONFLICTING_TARGET, { ...profileExtras });
      }
    }
    heldTarget = deepFreeze(targetInput);
    const targetInfo = deepFreeze({
      targetMps: targetInput.targetMps,
      decisionTick: targetInput.decisionTick,
      ageTicks: tick - targetInput.decisionTick,
      held: reusedHeldTarget,
    });

    const v = context.actor.speed;
    const targetMps = targetInput.targetMps;
    const speedError = targetMps - v;
    const inDeadband = Math.abs(speedError) <= LONGITUDINAL_DEFAULTS.deadbandMps;
    let desiredAccelerationMps2 = 0;
    if (!inDeadband) {
      const raw = LONGITUDINAL_DEFAULTS.speedErrorGain * speedError;
      desiredAccelerationMps2 = Math.max(
        -parameters.comfort_deceleration,
        Math.min(parameters.desired_acceleration, raw),
      );
    }
    const brakingDemand = speedError < 0;
    if (brakingDemand) {
      if (brakingEpisodeStartTick === null) brakingEpisodeStartTick = tick;
    } else {
      brakingEpisodeStartTick = null;
    }
    const delayTicks = Math.max(
      0,
      Math.ceil(parameters.brake_reaction_delay * TICK_HZ - LONGITUDINAL_DEFAULTS.brakeDelayRoundingTolerance),
    );
    const elapsedTicks = brakingEpisodeStartTick === null ? null : tick - brakingEpisodeStartTick;
    const inDelay = brakingDemand
      && desiredAccelerationMps2 < 0
      && elapsedTicks !== null
      && elapsedTicks < delayTicks;
    const maxIncrease = parameters.acceleration_jerk * FIXED_DT;
    let candidate;
    let jerkLimited = false;
    if (inDelay) {
      if (lastAccelerationMps2 >= 0) {
        candidate = lastAccelerationMps2;
      } else {
        candidate = Math.min(0, lastAccelerationMps2 + maxIncrease);
        if (candidate > lastAccelerationMps2 + 1e-12) jerkLimited = true;
      }
    } else if (desiredAccelerationMps2 > lastAccelerationMps2) {
      const capped = lastAccelerationMps2 + maxIncrease;
      if (desiredAccelerationMps2 > capped + 1e-12) {
        candidate = capped;
        jerkLimited = true;
      } else {
        candidate = desiredAccelerationMps2;
      }
    } else {
      candidate = desiredAccelerationMps2;
    }
    const requestedAccelerationMps2 = cleanZero(candidate);
    const absV = Math.abs(v);
    const powerLimitMps2 = absV > 0 ? vehicle.powerMps3 / absV : null;
    const positiveLimitMps2 = powerLimitMps2 === null
      ? vehicle.forceCapMps2
      : Math.min(vehicle.forceCapMps2, powerLimitMps2);
    const negativeLimitMps2 = Math.min(parameters.comfort_deceleration, vehicle.serviceBrakeMps2);
    let finalAcceleration = candidate;
    let technicalApplied = false;
    if (finalAcceleration > positiveLimitMps2) {
      finalAcceleration = positiveLimitMps2;
      technicalApplied = true;
    } else if (finalAcceleration < -negativeLimitMps2) {
      finalAcceleration = -negativeLimitMps2;
      technicalApplied = true;
    }
    let reverseInhibited = false;
    if (v < 0 && finalAcceleration > 0) {
      finalAcceleration = 0;
      reverseInhibited = true;
    }
    finalAcceleration = cleanZero(finalAcceleration);
    if (jerkLimited) diagnostics.push(LONGITUDINAL_DIAGNOSTIC.JERK_LIMITED);
    if (technicalApplied) diagnostics.push(LONGITUDINAL_DIAGNOSTIC.TECHNICAL_LIMIT);
    if (reverseInhibited) diagnostics.push(LONGITUDINAL_DIAGNOSTIC.REVERSE_INHIBITED);

    let reason;
    if (inDelay) reason = LONGITUDINAL_REASON.BRAKING_REACTION_DELAY;
    else if (inDeadband) reason = LONGITUDINAL_REASON.DEADBAND;
    else if (finalAcceleration > 0) reason = LONGITUDINAL_REASON.ACCELERATING;
    else if (finalAcceleration < 0) reason = LONGITUDINAL_REASON.BRAKING;
    else reason = LONGITUDINAL_REASON.COASTING;

    const throttle = finalAcceleration > 0 && positiveLimitMps2 > 0
      ? Math.min(1, finalAcceleration / positiveLimitMps2)
      : 0;
    const brake = finalAcceleration < 0
      ? Math.min(1, -finalAcceleration / vehicle.serviceBrakeMps2)
      : 0;
    const brakingEpisode = deepFreeze({
      active: brakingEpisodeStartTick !== null,
      startTick: brakingEpisodeStartTick,
      delayTicks,
      elapsedTicks,
      inDelay,
    });
    const jerkLimit = deepFreeze({
      maxIncreaseMps2PerTick: cleanZero(maxIncrease),
      applied: jerkLimited,
      previousAccelerationMps2: cleanZero(lastAccelerationMps2),
    });
    const technicalLimits = deepFreeze({
      classId: vehicle.classId,
      forceCapMps2: vehicle.forceCapMps2,
      powerMps3: vehicle.powerMps3,
      serviceBrakeMps2: vehicle.serviceBrakeMps2,
      serviceBrakeExplicit: vehicle.serviceBrakeExplicit,
      powerLimitMps2: powerLimitMps2 === null ? null : cleanZero(powerLimitMps2),
      positiveLimitMps2: cleanZero(positiveLimitMps2),
      negativeLimitMps2: cleanZero(negativeLimitMps2),
      applied: technicalApplied,
    });

    lastTick = tick;
    lastAccelerationMps2 = finalAcceleration;
    lastProfileVersionId = profileResult.versionId;
    counters.okSteps++;

    return makeResult({
      status: 'OK',
      reason,
      neutral: false,
      tick,
      bodyToken,
      authority,
      accelerationMps2: finalAcceleration,
      throttle,
      brake,
      requestedAccelerationMps2,
      desiredAccelerationMps2,
      speedErrorMps: speedError,
      ownSpeedMps: v,
      target: targetInfo,
      brakingEpisode,
      jerkLimit,
      technicalLimits,
      parameters,
      profileVersionId: profileResult.versionId,
      contextTick: context.tick,
      vehicleClassId: vehicle.classId,
      diagnostics,
    });
  }

  function reset() {
    assertActive();
    resetAllState();
    if (fixedIncarnation === null) boundIncarnation = null;
    counters.steps = 0;
    counters.okSteps = 0;
    counters.neutralSteps = 0;
    counters.diagnosticCounts = {};
    return true;
  }

  function stats() {
    return deepFreeze({
      schemaVersion: LONGITUDINAL_VERSION,
      disposed,
      bodyToken,
      incarnation: boundIncarnation,
      fixedIncarnation,
      sessionId: fixedSessionId,
      worldEpoch: fixedWorldEpoch,
      lastTick,
      lastAccelerationMps2: cleanZero(lastAccelerationMps2),
      brakingEpisodeStartTick,
      heldTargetDecisionTick: heldTarget === null ? null : heldTarget.decisionTick,
      heldTargetMps: heldTarget === null ? null : heldTarget.targetMps,
      decisionWindowTicks: LONGITUDINAL_DEFAULTS.decisionWindowTicks,
      steps: counters.steps,
      okSteps: counters.okSteps,
      neutralSteps: counters.neutralSteps,
      diagnosticCounts: { ...counters.diagnosticCounts },
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    resetAllState();
  }

  const api = {
    step,
    reset,
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
    get bodyToken() {
      return bodyToken;
    },
  };
  return Object.freeze(api);
}
