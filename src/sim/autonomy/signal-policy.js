/**
 * Pure deterministic traffic-signal policy (PBI 305, AUTOPILOT.md §7.2).
 *
 * Contract: `createSignalPolicy(options?)` owns bounded per-vehicle
 * opportunity latches (at most 110 actors) and `evaluate(input)` consumes the
 * four learned keys `red_stop_probability` (0..1), `green_start_delay` (0..4 s),
 * `red_stop_line_offset` (0..5 m) and `late_red_brake_threshold` (0.2..6 s) via
 * `readSignalPolicyParameters(profile, options)` with no hardcoded defaults.
 * Input is `{ decisionTick, authority, profileVersionId, profile, vehicleSeed,
 * observation, stopLine, speedMps }`. The observation is the authoritative
 * own-movement snapshot `{ sourceTick, sessionId, worldEpoch, vehicleId,
 * incarnation, intersectionId, movementId, signalId?, phaseStartedTick?,
 * state, unsignalized?, reason? }`.
 *
 * `GREEN` releases with `PROCEED` / `GREEN_RELEASE`, unless effectively
 * stationary (`|speed| <= 0.1 m/s`) and `phaseElapsedS < green_start_delay`,
 * which holds with `START_DELAY` / `GREEN_START_DELAY`. `RED`/`YELLOW` samples
 * compliance once per opportunity key derived from session, epoch, vehicle,
 * incarnation, intersection, movement and `phaseStartedTick` using
 * `randomUnit(deriveOpportunitySeed(vehicleSeed, opportunityKey),
 * 'red-compliance', 0)`; the sample and its compliance decision are latched
 * and never resampled for the same opportunity (including across profile
 * changes). A compliant sample requests `STOP_LINE_APPROACH` while
 * `distanceToStopLineM - red_stop_line_offset > 0`, otherwise
 * `STOP_LINE_HOLD`. A non-compliant sample brakes (`BRAKE_LATE_RED` /
 * `LATE_RED_BRAKE`) only while `distanceToStopLineM / max(speed, 0.1) >=
 * late_red_brake_threshold`, otherwise proceeds with `PROCEED` /
 * `CROSS_RED_BY_PROFILE`. An unauthored stop line yields the explicit
 * `NO_AUTHORED_STOP_LINE` policy limitation instead of an invented line. No
 * signal observation yields `NO_SIGNAL`; unavailable signal observations and
 * missing/invalid profiles, non-AUTO authority, stale (> 6 ticks) or future
 * observations yield `UNKNOWN` / `UNAVAILABLE` with no sample and no stop
 * command. Every result is deeply frozen with closed status/action/reason and
 * diagnostic codes.
 *
 * Bounds: 110 actors, 6-tick observation age, identifiers <= 256 UTF-16 code
 * units, profile version <= 128, opportunity key <= 8192, distance
 * +/-100000 m, speed +/-100 m/s, phaseElapsedS <= 3600 s.
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated.
 * Exports: `createSignalPolicy()`, `deriveSignalOpportunityKey()`,
 * `readSignalPolicyParameters()`, `SIGNAL_POLICY_VERSION`,
 * `SIGNAL_PARAMETER_KEYS`, `SIGNAL_POLICY_DEFAULTS`, `SIGNAL_POLICY_LIMITS`,
 * `SIGNAL_POLICY_STATUS`, `SIGNAL_POLICY_ACTION`, `SIGNAL_POLICY_REASON`,
 * `SIGNAL_POLICY_DIAGNOSTIC`.
 */
import { TICK_HZ } from '../events.js';
import { readRequiredProfileParameters } from './policy-profile.js';
import { deriveOpportunitySeed, randomUnit } from './opportunity-sampling.js';

export const SIGNAL_POLICY_VERSION = '305-signal-policy-v1';

export const SIGNAL_PARAMETER_KEYS = Object.freeze([
  'red_stop_probability',
  'green_start_delay',
  'red_stop_line_offset',
  'late_red_brake_threshold',
]);

export const SIGNAL_POLICY_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  stationarySpeedMps: 0.1,
  minSpeedDivisorMps: 0.1,
  maxDistanceM: 100000,
  maxSpeedAbsMps: 100,
  maxPhaseElapsedS: 3600,
});

export const SIGNAL_POLICY_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxOpportunityKeyLength: 8192,
  maxDistanceM: 100000,
  maxSpeedAbsMps: 100,
  maxPhaseElapsedS: 3600,
});

export const SIGNAL_POLICY_STATUS = Object.freeze({
  DECIDED: 'DECIDED',
  NO_SIGNAL: 'NO_SIGNAL',
  LIMITATION: 'LIMITATION',
  UNKNOWN: 'UNKNOWN',
});

export const SIGNAL_POLICY_ACTION = Object.freeze({
  PROCEED: 'PROCEED',
  START_DELAY: 'START_DELAY',
  STOP_LINE_APPROACH: 'STOP_LINE_APPROACH',
  STOP_LINE_HOLD: 'STOP_LINE_HOLD',
  BRAKE_LATE_RED: 'BRAKE_LATE_RED',
  NONE: 'NONE',
});

export const SIGNAL_POLICY_REASON = Object.freeze({
  GREEN_RELEASE: 'GREEN_RELEASE',
  GREEN_START_DELAY: 'GREEN_START_DELAY',
  STOP_LINE_APPROACH: 'STOP_LINE_APPROACH',
  STOP_LINE_HOLD: 'STOP_LINE_HOLD',
  LATE_RED_BRAKE: 'LATE_RED_BRAKE',
  CROSS_RED_BY_PROFILE: 'CROSS_RED_BY_PROFILE',
  NO_SIGNAL: 'NO_SIGNAL',
  NO_AUTHORED_STOP_LINE: 'NO_AUTHORED_STOP_LINE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const SIGNAL_POLICY_DIAGNOSTIC = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FUTURE_TICK: 'FUTURE_TICK',
  OBSERVATION_UNAVAILABLE: 'OBSERVATION_UNAVAILABLE',
  INVALID_SIGNAL_STATE: 'INVALID_SIGNAL_STATE',
  MISSING_PHASE_START: 'MISSING_PHASE_START',
  PHASE_ELAPSED_LIMIT: 'PHASE_ELAPSED_LIMIT',
  INVALID_SPEED: 'INVALID_SPEED',
  INVALID_STOP_LINE: 'INVALID_STOP_LINE',
  INVALID_OPPORTUNITY_KEY: 'INVALID_OPPORTUNITY_KEY',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  DISCONTINUOUS_CONTEXT: 'DISCONTINUOUS_CONTEXT',
});

const INPUT_KEYS = Object.freeze([
  'decisionTick', 'authority', 'profileVersionId', 'profile', 'vehicleSeed',
  'observation', 'stopLine', 'speedMps',
]);
const OBSERVATION_KEYS = Object.freeze([
  'sourceTick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
  'intersectionId', 'movementId', 'signalId', 'phaseStartedTick', 'state',
  'unsignalized', 'reason', 'discontinuity',
]);
const STOP_LINE_KEYS = Object.freeze(['id', 'distanceToStopLineM']);
const OPTION_KEYS = Object.freeze(['maxActors']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const SIGNAL_STATE_SET = new Set(['RED', 'YELLOW', 'GREEN', 'UNKNOWN']);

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

function isBoundedString(value, maxLength = SIGNAL_POLICY_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min
    && value <= MAX_SAFE_INTEGER;
}

function encodeKeyPart(text) {
  return `${text.length}:${text}`;
}

/**
 * Derive the bounded opportunity key for one signal movement occurrence.
 */
export function deriveSignalOpportunityKey(identity) {
  if (!isPlainObject(identity)) throw new TypeError('deriveSignalOpportunityKey: expected a plain object');
  const keys = inspectPlain(identity);
  const allowed = ['sessionId', 'worldEpoch', 'vehicleId', 'incarnation', 'intersectionId', 'movementId', 'phaseStartedTick'];
  if (!keys || keys.length !== allowed.length || !allowed.every((key) => hasOwn(identity, key))) {
    throw new TypeError('deriveSignalOpportunityKey: expected the exact identity fields');
  }
  for (const field of ['sessionId', 'vehicleId', 'intersectionId', 'movementId']) {
    if (!isBoundedString(identity[field])) {
      throw new RangeError(`deriveSignalOpportunityKey.${field}: invalid identifier`);
    }
  }
  if (!isInteger(identity.worldEpoch)) throw new RangeError('deriveSignalOpportunityKey.worldEpoch: invalid');
  if (!isInteger(identity.incarnation)) throw new RangeError('deriveSignalOpportunityKey.incarnation: invalid');
  if (!isInteger(identity.phaseStartedTick)) throw new RangeError('deriveSignalOpportunityKey.phaseStartedTick: invalid');
  return [
    'sig305',
    encodeKeyPart(identity.sessionId),
    encodeKeyPart(String(identity.worldEpoch)),
    encodeKeyPart(identity.vehicleId),
    encodeKeyPart(String(identity.incarnation)),
    encodeKeyPart(identity.intersectionId),
    encodeKeyPart(identity.movementId),
    encodeKeyPart(String(identity.phaseStartedTick)),
  ].join('|');
}

/**
 * Read the four signal policy keys from a published profile version.
 */
export function readSignalPolicyParameters(profile, options = {}) {
  return readRequiredProfileParameters(profile, SIGNAL_PARAMETER_KEYS, options);
}

function makeResult(fields) {
  const status = fields.status;
  return deepFreeze({
    schemaVersion: SIGNAL_POLICY_VERSION,
    ok: status === SIGNAL_POLICY_STATUS.DECIDED || status === SIGNAL_POLICY_STATUS.NO_SIGNAL,
    status,
    action: fields.action ?? SIGNAL_POLICY_ACTION.NONE,
    reason: fields.reason,
    stopRequested: fields.stopRequested === true,
    hold: fields.hold === true,
    proceed: fields.proceed === true,
    nonCompliantByProfile: fields.nonCompliantByProfile === true,
    limitation: fields.limitation ?? null,
    sample: fields.sample ?? null,
    latched: fields.latched === true,
    sampledTick: fields.sampledTick ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    decisionTick: fields.decisionTick ?? null,
    sourceTick: fields.sourceTick ?? null,
    actor: fields.actor ?? null,
    signalId: fields.signalId ?? null,
    intersectionId: fields.intersectionId ?? null,
    movementId: fields.movementId ?? null,
    phaseStartedTick: fields.phaseStartedTick ?? null,
    phaseElapsedS: fields.phaseElapsedS ?? null,
    signalState: fields.signalState ?? null,
    opportunityKey: fields.opportunityKey ?? null,
    stopLineId: fields.stopLineId ?? null,
    stopLineAvailable: fields.stopLineAvailable === true,
    distanceToStopLineM: fields.distanceToStopLineM ?? null,
    timeToStopLineS: fields.timeToStopLineS ?? null,
    redStopLineOffsetM: fields.redStopLineOffsetM ?? null,
    parameters: fields.parameters ?? null,
    diagnostic: {
      code: fields.diagnostic?.code ?? null,
      detail: fields.diagnostic?.detail ?? null,
    },
  });
}

function diagnosticResult(code, extras = {}) {
  return makeResult({
    status: SIGNAL_POLICY_STATUS.UNKNOWN,
    action: SIGNAL_POLICY_ACTION.NONE,
    reason: SIGNAL_POLICY_REASON.UNAVAILABLE,
    profileVersionId: extras.profileVersionId ?? null,
    decisionTick: extras.decisionTick ?? null,
    sourceTick: extras.sourceTick ?? null,
    actor: extras.actor ?? null,
    signalId: extras.signalId ?? null,
    intersectionId: extras.intersectionId ?? null,
    movementId: extras.movementId ?? null,
    phaseStartedTick: extras.phaseStartedTick ?? null,
    phaseElapsedS: extras.phaseElapsedS ?? null,
    signalState: extras.signalState ?? null,
    opportunityKey: extras.opportunityKey ?? null,
    stopLineId: extras.stopLineId ?? null,
    stopLineAvailable: extras.stopLineAvailable === true,
    distanceToStopLineM: extras.distanceToStopLineM ?? null,
    redStopLineOffsetM: extras.redStopLineOffsetM ?? null,
    parameters: extras.parameters ?? null,
    diagnostic: { code, detail: extras.detail ?? null },
  });
}

/**
 * Create a pure stateful signal policy with bounded per-opportunity latches.
 */
export function createSignalPolicy(options = {}) {
  const optionKeys = inspectPlain(options);
  if (!optionKeys) throw new TypeError('createSignalPolicy options: expected a plain object');
  for (const key of optionKeys) {
    if (!OPTION_KEYS.includes(key)) throw new TypeError(`createSignalPolicy options: unknown field "${key}"`);
  }
  const maxActors = options.maxActors === undefined
    ? SIGNAL_POLICY_DEFAULTS.maxActors
    : options.maxActors;
  if (!isInteger(maxActors, 1) || maxActors > SIGNAL_POLICY_DEFAULTS.maxActors) {
    throw new RangeError(`createSignalPolicy options.maxActors: must be 1..${SIGNAL_POLICY_DEFAULTS.maxActors}`);
  }
  let disposed = false;
  let worldEpoch = null;
  const latches = new Map();
  const counters = { evaluations: 0, samples: 0, latchHits: 0, unavailable: 0, crossRedDecisions: 0 };

  function assertActive() {
    if (disposed) throw new Error('signal policy has been disposed');
  }

  function evaluate(input) {
    assertActive();
    counters.evaluations += 1;
    const inputKeys = inspectPlain(input);
    if (!inputKeys) return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'input must be a plain object' });
    for (const key of inputKeys) {
      if (!INPUT_KEYS.includes(key)) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: `unknown field "${key}"` });
      }
    }
    const decisionTick = input.decisionTick;
    if (!isInteger(decisionTick)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'decisionTick invalid' });
    }
    if (input.authority !== 'AUTO') {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.AUTHORITY_NOT_AUTO, {
        decisionTick,
        detail: typeof input.authority === 'string' ? input.authority : 'missing authority',
      });
    }
    if (!isBoundedString(input.profileVersionId, SIGNAL_POLICY_LIMITS.maxProfileVersionLength)) {
      counters.unavailable += 1;
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH, {
        decisionTick,
        detail: 'profileVersionId missing or invalid',
      });
    }
    const profileResult = readRequiredProfileParameters(input.profile, SIGNAL_PARAMETER_KEYS, {
      profileVersionId: input.profileVersionId,
    });
    if (!profileResult.ok) {
      counters.unavailable += 1;
      return diagnosticResult(
        profileResult.reason === 'PROFILE_VERSION_MISMATCH'
          ? SIGNAL_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH
          : SIGNAL_POLICY_DIAGNOSTIC.PROFILE_INVALID,
        {
          decisionTick,
          profileVersionId: input.profileVersionId,
          detail: profileResult.key ?? profileResult.field ?? profileResult.profileReason ?? null,
        },
      );
    }
    const parameters = profileResult.parameters;
    const profileVersionId = profileResult.versionId;
    const vehicleSeed = input.vehicleSeed;
    if (!isInteger(vehicleSeed, 0) || vehicleSeed > 0xffffffff) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        profileVersionId,
        parameters,
        detail: 'vehicleSeed must be a uint32',
      });
    }
    const speedMps = input.speedMps;
    if (!isFiniteNumber(speedMps) || Math.abs(speedMps) > SIGNAL_POLICY_LIMITS.maxSpeedAbsMps) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_SPEED, {
        decisionTick,
        profileVersionId,
        parameters,
        detail: 'speedMps invalid',
      });
    }
    let stopLine = null;
    if (input.stopLine !== undefined && input.stopLine !== null) {
      const lineKeys = inspectPlain(input.stopLine);
      if (!lineKeys || lineKeys.length !== STOP_LINE_KEYS.length
        || !STOP_LINE_KEYS.every((key) => hasOwn(input.stopLine, key))) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_STOP_LINE, {
          decisionTick,
          profileVersionId,
          parameters,
          detail: 'stopLine must be { id, distanceToStopLineM }',
        });
      }
      if (!isBoundedString(input.stopLine.id)) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_STOP_LINE, {
          decisionTick,
          profileVersionId,
          parameters,
          detail: 'stopLine.id invalid',
        });
      }
      const distance = input.stopLine.distanceToStopLineM;
      if (!isFiniteNumber(distance) || Math.abs(distance) > SIGNAL_POLICY_LIMITS.maxDistanceM) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_STOP_LINE, {
          decisionTick,
          profileVersionId,
          parameters,
          detail: 'stopLine.distanceToStopLineM invalid',
        });
      }
      stopLine = { id: input.stopLine.id, distanceToStopLineM: cleanZero(distance) };
    }

    const observation = input.observation;
    if (observation === undefined || observation === null) {
      return makeResult({
        status: SIGNAL_POLICY_STATUS.NO_SIGNAL,
        action: SIGNAL_POLICY_ACTION.NONE,
        reason: SIGNAL_POLICY_REASON.NO_SIGNAL,
        decisionTick,
        profileVersionId,
        parameters,
        stopLineId: stopLine ? stopLine.id : null,
        stopLineAvailable: stopLine !== null,
        distanceToStopLineM: stopLine ? stopLine.distanceToStopLineM : null,
        stopRequested: false,
        hold: false,
        proceed: false,
        redStopLineOffsetM: parameters.red_stop_line_offset,
        diagnostic: { code: null, detail: 'no signal observation' },
      });
    }
    const observationKeys = inspectPlain(observation);
    if (!observationKeys) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        profileVersionId,
        parameters,
        detail: 'observation must be a plain object or null',
      });
    }
    for (const key of observationKeys) {
      if (!OBSERVATION_KEYS.includes(key)) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
          decisionTick,
          profileVersionId,
          parameters,
          detail: `observation unknown field "${key}"`,
        });
      }
    }
    const sourceTick = observation.sourceTick;
    if (!isInteger(sourceTick)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        profileVersionId,
        parameters,
        detail: 'observation.sourceTick invalid',
      });
    }
    for (const field of ['sessionId', 'vehicleId', 'intersectionId', 'movementId']) {
      if (!isBoundedString(observation[field])) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
          decisionTick,
          sourceTick,
          profileVersionId,
          parameters,
          detail: `observation.${field} invalid`,
        });
      }
    }
    if (!isInteger(observation.worldEpoch)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.worldEpoch invalid',
      });
    }
    if (!isInteger(observation.incarnation)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.incarnation invalid',
      });
    }
    if (observation.signalId !== undefined && observation.signalId !== null
      && !isBoundedString(observation.signalId)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.signalId invalid',
      });
    }
    if (observation.reason !== undefined && observation.reason !== null
      && !isBoundedString(observation.reason)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.reason invalid',
      });
    }
    if (observation.unsignalized !== undefined && typeof observation.unsignalized !== 'boolean') {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.unsignalized invalid',
      });
    }
    if (observation.discontinuity !== undefined && typeof observation.discontinuity !== 'boolean') {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        decisionTick,
        sourceTick,
        profileVersionId,
        parameters,
        detail: 'observation.discontinuity invalid',
      });
    }
    const actor = {
      id: observation.vehicleId,
      incarnation: observation.incarnation,
    };
    const baseExtras = {
      decisionTick,
      sourceTick,
      actor,
      profileVersionId,
      parameters,
      signalId: observation.signalId ?? null,
      intersectionId: observation.intersectionId,
      movementId: observation.movementId,
      stopLineId: stopLine ? stopLine.id : null,
      stopLineAvailable: stopLine !== null,
      distanceToStopLineM: stopLine ? stopLine.distanceToStopLineM : null,
      redStopLineOffsetM: parameters.red_stop_line_offset,
    };
    if (sourceTick > decisionTick) {
      counters.unavailable += 1;
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.FUTURE_TICK, {
        ...baseExtras,
        detail: `observation tick ${sourceTick} > decision tick ${decisionTick}`,
      });
    }
    if (decisionTick - sourceTick > SIGNAL_POLICY_DEFAULTS.maxContextAgeTicks) {
      counters.unavailable += 1;
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.STALE_CONTEXT, {
        ...baseExtras,
        detail: `observation age ${decisionTick - sourceTick}`,
      });
    }
    if (observation.discontinuity === true) {
      counters.unavailable += 1;
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.DISCONTINUOUS_CONTEXT, {
        ...baseExtras,
        detail: 'observation reported a discontinuity',
      });
    }
    const signalState = observation.state;
    if (typeof signalState !== 'string' || !SIGNAL_STATE_SET.has(signalState)) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_SIGNAL_STATE, {
        ...baseExtras,
        detail: 'observation.state invalid',
      });
    }
    if (signalState === 'UNKNOWN') {
      if (observation.unsignalized === true || observation.reason === 'UNSIGNALIZED') {
        return makeResult({
          status: SIGNAL_POLICY_STATUS.NO_SIGNAL,
          action: SIGNAL_POLICY_ACTION.NONE,
          reason: SIGNAL_POLICY_REASON.NO_SIGNAL,
          decisionTick,
          sourceTick,
          actor,
          profileVersionId,
          parameters,
          signalId: observation.signalId ?? null,
          intersectionId: observation.intersectionId,
          movementId: observation.movementId,
          signalState,
          stopLineId: stopLine ? stopLine.id : null,
          stopLineAvailable: stopLine !== null,
          distanceToStopLineM: stopLine ? stopLine.distanceToStopLineM : null,
          redStopLineOffsetM: parameters.red_stop_line_offset,
          diagnostic: { code: null, detail: 'unsignalized movement' },
        });
      }
      counters.unavailable += 1;
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.OBSERVATION_UNAVAILABLE, {
        ...baseExtras,
        signalState,
        detail: observation.reason ?? 'signal state unknown',
      });
    }
    const phaseStartedTick = observation.phaseStartedTick;
    if (!isInteger(phaseStartedTick) || phaseStartedTick > sourceTick) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.MISSING_PHASE_START, {
        ...baseExtras,
        signalState,
        detail: 'phaseStartedTick invalid or in the future',
      });
    }
    const phaseElapsedS = (sourceTick - phaseStartedTick) / TICK_HZ;
    if (phaseElapsedS > SIGNAL_POLICY_LIMITS.maxPhaseElapsedS) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.PHASE_ELAPSED_LIMIT, {
        ...baseExtras,
        signalState,
        phaseStartedTick,
        phaseElapsedS,
        detail: 'phase elapsed exceeds bound',
      });
    }
    let opportunityKey;
    try {
      opportunityKey = deriveSignalOpportunityKey({
        sessionId: observation.sessionId,
        worldEpoch: observation.worldEpoch,
        vehicleId: observation.vehicleId,
        incarnation: observation.incarnation,
        intersectionId: observation.intersectionId,
        movementId: observation.movementId,
        phaseStartedTick,
      });
    } catch (error) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        signalState,
        phaseStartedTick,
        phaseElapsedS,
        detail: error instanceof Error ? error.message : 'opportunity key invalid',
      });
    }
    if (opportunityKey.length > SIGNAL_POLICY_LIMITS.maxOpportunityKeyLength) {
      return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.INVALID_OPPORTUNITY_KEY, {
        ...baseExtras,
        signalState,
        phaseStartedTick,
        phaseElapsedS,
        detail: 'opportunity key exceeds 8192 code units',
      });
    }
    const resultExtras = {
      ...baseExtras,
      signalState,
      phaseStartedTick,
      phaseElapsedS,
      opportunityKey,
    };
    if (signalState === 'GREEN') {
      const stationary = Math.abs(speedMps) <= SIGNAL_POLICY_DEFAULTS.stationarySpeedMps;
      if (stationary && phaseElapsedS < parameters.green_start_delay) {
        return makeResult({
          ...resultExtras,
          status: SIGNAL_POLICY_STATUS.DECIDED,
          action: SIGNAL_POLICY_ACTION.START_DELAY,
          reason: SIGNAL_POLICY_REASON.GREEN_START_DELAY,
          hold: true,
          proceed: false,
          stopRequested: false,
          nonCompliantByProfile: false,
        });
      }
      return makeResult({
        ...resultExtras,
        status: SIGNAL_POLICY_STATUS.DECIDED,
        action: SIGNAL_POLICY_ACTION.PROCEED,
        reason: SIGNAL_POLICY_REASON.GREEN_RELEASE,
        hold: false,
        proceed: true,
        stopRequested: false,
        nonCompliantByProfile: false,
      });
    }

    // RED or YELLOW: sample compliance once per opportunity and latch it.
    const existing = latches.get(actor.id);
    let latch;
    let latched = false;
    if (existing
      && existing.sessionId === observation.sessionId
      && existing.worldEpoch === observation.worldEpoch
      && existing.incarnation === observation.incarnation
      && existing.opportunityKey === opportunityKey) {
      latch = existing;
      latched = true;
      counters.latchHits += 1;
    } else {
      if (!existing && latches.size >= maxActors) {
        return diagnosticResult(SIGNAL_POLICY_DIAGNOSTIC.ACTOR_LIMIT, {
          ...resultExtras,
          detail: `latch actor limit ${maxActors} exceeded`,
        });
      }
      const seed = deriveOpportunitySeed(vehicleSeed, opportunityKey);
      const sample = randomUnit(seed, 'red-compliance', 0);
      const compliant = sample < parameters.red_stop_probability;
      latch = {
        sessionId: observation.sessionId,
        worldEpoch: observation.worldEpoch,
        vehicleId: actor.id,
        incarnation: actor.incarnation,
        opportunityKey,
        sample,
        compliant,
        profileVersionId,
        sampledTick: decisionTick,
      };
      latches.set(actor.id, latch);
      counters.samples += 1;
    }
    const sample = latch.sample;
    const compliant = latch.compliant;
    const nonCompliantByProfile = !compliant;
    const shared = {
      ...resultExtras,
      sample,
      latched,
      sampledTick: latch.sampledTick,
      nonCompliantByProfile,
    };
    if (compliant) {
      if (stopLine === null) {
        return makeResult({
          ...shared,
          status: SIGNAL_POLICY_STATUS.LIMITATION,
          action: SIGNAL_POLICY_ACTION.NONE,
          reason: SIGNAL_POLICY_REASON.NO_AUTHORED_STOP_LINE,
          limitation: SIGNAL_POLICY_REASON.NO_AUTHORED_STOP_LINE,
          stopRequested: false,
          hold: false,
          proceed: false,
          diagnostic: { code: null, detail: 'no authored stop line; no stop command issued' },
        });
      }
      const offsetDistance = stopLine.distanceToStopLineM - parameters.red_stop_line_offset;
      const approaching = offsetDistance > 0;
      return makeResult({
        ...shared,
        status: SIGNAL_POLICY_STATUS.DECIDED,
        action: approaching ? SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH : SIGNAL_POLICY_ACTION.STOP_LINE_HOLD,
        reason: approaching ? SIGNAL_POLICY_REASON.STOP_LINE_APPROACH : SIGNAL_POLICY_REASON.STOP_LINE_HOLD,
        stopRequested: true,
        hold: true,
        proceed: false,
        timeToStopLineS: cleanZero(stopLine.distanceToStopLineM / Math.max(speedMps, SIGNAL_POLICY_DEFAULTS.minSpeedDivisorMps)),
      });
    }
    if (stopLine === null) {
      counters.crossRedDecisions += 1;
      return makeResult({
        ...shared,
        status: SIGNAL_POLICY_STATUS.DECIDED,
        action: SIGNAL_POLICY_ACTION.PROCEED,
        reason: SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE,
        stopRequested: false,
        hold: false,
        proceed: true,
        diagnostic: { code: null, detail: 'non-compliant profile; no authored stop line' },
      });
    }
    const timeToStopLineS = cleanZero(stopLine.distanceToStopLineM / Math.max(speedMps, SIGNAL_POLICY_DEFAULTS.minSpeedDivisorMps));
    const brakeHorizon = timeToStopLineS >= parameters.late_red_brake_threshold;
    if (brakeHorizon) {
      return makeResult({
        ...shared,
        status: SIGNAL_POLICY_STATUS.DECIDED,
        action: SIGNAL_POLICY_ACTION.BRAKE_LATE_RED,
        reason: SIGNAL_POLICY_REASON.LATE_RED_BRAKE,
        stopRequested: true,
        hold: true,
        proceed: false,
        timeToStopLineS,
      });
    }
    counters.crossRedDecisions += 1;
    return makeResult({
      ...shared,
      status: SIGNAL_POLICY_STATUS.DECIDED,
      action: SIGNAL_POLICY_ACTION.PROCEED,
      reason: SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE,
      stopRequested: false,
      hold: false,
      proceed: true,
      timeToStopLineS,
    });
  }

  function advanceWorldEpoch(nextEpoch) {
    assertActive();
    if (!isInteger(nextEpoch)) throw new RangeError('advanceWorldEpoch: expected a non-negative integer');
    if (worldEpoch !== null && nextEpoch <= worldEpoch) {
      throw new RangeError('advanceWorldEpoch: epoch must be strictly increasing');
    }
    if (worldEpoch === null || nextEpoch > worldEpoch) {
      worldEpoch = nextEpoch;
      latches.clear();
    }
    return true;
  }

  function stats() {
    return deepFreeze({
      schemaVersion: SIGNAL_POLICY_VERSION,
      disposed,
      maxActors,
      actorCount: latches.size,
      worldEpoch,
      evaluations: counters.evaluations,
      samples: counters.samples,
      latchHits: counters.latchHits,
      unavailable: counters.unavailable,
      crossRedDecisions: counters.crossRedDecisions,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    latches.clear();
  }

  return Object.freeze({
    schemaVersion: SIGNAL_POLICY_VERSION,
    evaluate,
    advanceWorldEpoch,
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
  });
}
