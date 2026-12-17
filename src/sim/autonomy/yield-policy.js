/**
 * Pure deterministic yield accept/refuse policy, all-way queue rules and
 * deadlock/stagnation detection for recovery (PBI 306, AUTOPILOT.md §7.5,
 * TRAFFIC.md §3.3–§3.7).
 *
 * Contract:
 * - `readYieldPolicyParameters(profile, options?)` reads the single learned key
 *   `yield_time_gap` (validated seconds `0.2..8`, catalog default `3`) through
 *   the shared policy-profile compiler. `TAXI`/`CIVIL` driver kind never
 *   changes the threshold.
 * - `evaluateYieldPolicy(packet)` consumes a strict versioned schema-1 SI
 *   packet `{ schemaVersion: 1, units: 'SI', sessionId, worldEpoch,
 *   observationTick, decisionTick, authority, profileVersionId, profile,
 *   discontinuity, subject, traffic, coverage }`. `subject` is `{ vehicleId,
 *   incarnation, driverKind?, speedMps, intersectionId, movementId, intervals
 *   }` with explicit owner-predicted candidate conflict occupation intervals
 *   `{ relationId, enterS, exitS }` (times `0..60 s` from the observation
 *   tick). Each traffic actor is `{ vehicleId, incarnation, driverKind?,
 *   speedMps, observable, active, status, intersectionId, movementId,
 *   relationId, relation, priorityMovementId, interval }` where `status` is
 *   `ACTIVE`, `STATIONARY`, `CLEARED` or `UNKNOWN`, `relation` comes from the
 *   explicit map-derived priority sidecar (`PRIORITY`, `EQUAL`, `NONE`,
 *   `UNKNOWN`) and `interval` is `null` or `{ enterS, exitS }` (nullable
 *   times). `coverage` is `{ kind: 'COMPLETE_REGISTRY'|'LOCAL_QUERY'|'UNKNOWN',
 *   complete, tick, horizonS }`; only a same-tick complete authoritative
 *   traffic-registry coverage is accepted, independent of local query radius.
 *   The coverage horizon must cover every candidate exit plus
 *   `yield_time_gap`.
 * - Signed separation is `g = max(oEnter - cExit, cEnter - oExit)` (negative
 *   overlaps, zero touches). The decision is `ACCEPT` only when every relevant
 *   priority gap satisfies `g >= yield_time_gap` (inclusive); any smaller gap
 *   gives `REFUSE` (`INSUFFICIENT_GAP`); a complete empty/conflict-free
 *   registry gives `ACCEPT` with `NO_CONFLICTS`. Missing coverage, route,
 *   datum, candidate or horizon; stale/future/discontinuous observation;
 *   `EQUAL`/unknown/unobservable/inactive/unknown actors; or indefinite
 *   intervals produce `UNKNOWN` (`UNAVAILABLE` + closed diagnostic), never
 *   `ACCEPT`. `CLEARED` actors are excluded. A complete empty registry proves
 *   absence inside its declared horizon; an empty local query cannot.
 * - `yieldBehaviorFacts({ facts, result, profileVersionId, sourceTick })`
 *   composes FSM facts: `REFUSE` maps to `yield: REFUSE` (`YIELD_CONFLICT`),
 *   `ACCEPT` to `yield: ACCEPT`, and `UNKNOWN` or a profile-version mismatch to
 *   `yield: UNKNOWN` (which the FSM treats as missing policy facts ->
 *   `BLOCKED`). All other facts are preserved; output is fenced by profile
 *   version and source tick.
 * - `evaluateAllWayQueue(input)` preserves real arrival order `(startedTick,
 *   vehicleId, incarnation)` with no array-order or invented conflict: a
 *   vehicle behind an earlier waiting arrival cannot starve it, and the
 *   explicit 8 s queue breaker releases only the first arrival when complete
 *   conflict facts prove no conflicting actor near entry is moving. It never
 *   overrides a signal hold and never invents conflicts (incomplete facts are
 *   `UNKNOWN`).
 * - `evaluateYieldStagnation(input)` detects deadlock dependency cycles and
 *   reports recovery: a `STOP`/`YIELD`/`BLOCKED` stationary hold with no leader
 *   lasting 45 s is a blocked-network condition (`BLOCKED_NETWORK_RELEASE`);
 *   yield deadlock cycles use the explicit 8 s queue-breaker threshold for one
 *   designated arrival; signal holds are detected/reported but never released
 *   by a breaker. It owns no physics, transforms, timers or retained history;
 *   the caller supplies explicit 120 Hz tick facts and applies releases.
 * - Bounds: 110 actors per packet, 128 candidate conflict intervals per
 *   subject, 4096 pair comparisons, identity <= 256 UTF-16 code units, profile
 *   version <= 128, interval times `0..60 s`, horizon `0..120 s`, context age
 *   at most 6 fixed ticks inclusive.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated; results
 * and reports are deeply frozen. Exports: `evaluateYieldPolicy()`,
 * `readYieldPolicyParameters()`, `yieldBehaviorFacts()`,
 * `evaluateAllWayQueue()`, `evaluateYieldStagnation()`,
 * `YIELD_POLICY_VERSION`, `YIELD_POLICY_PARAMETER_KEYS`,
 * `YIELD_POLICY_DEFAULTS`, `YIELD_POLICY_LIMITS`, `YIELD_POLICY_STATUS`,
 * `YIELD_POLICY_REASON`, `YIELD_POLICY_DIAGNOSTIC`, `YIELD_ACTOR_STATUS`,
 * `YIELD_PRIORITY_RELATION`, `YIELD_COVERAGE_KIND`, `YIELD_QUEUE_STATUS`,
 * `YIELD_QUEUE_ACTION`, `YIELD_QUEUE_REASON`, `YIELD_RECOVERY_STATE`,
 * `YIELD_RECOVERY_ACTION`, `YIELD_RECOVERY_REASON`, `YIELD_HOLD_KIND`.
 */
import { TICK_HZ } from '../events.js';
import { BEHAVIOR_FACTS_STATUS } from './behavior-fsm.js';
import { deterministicHash } from './semantic-map.js';
import { readRequiredProfileParameters } from './policy-profile.js';

export const YIELD_POLICY_VERSION = '306-yield-policy-v1';

export const YIELD_POLICY_PARAMETER_KEYS = Object.freeze(['yield_time_gap']);

export const YIELD_POLICY_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  maxCandidateIntervals: 128,
  maxPairComparisons: 4096,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxIntervalTimeS: 60,
  maxHorizonS: 120,
  yieldTimeGapMinS: 0.2,
  yieldTimeGapMaxS: 8,
  yieldTimeGapDefaultS: 3,
  comparisonToleranceS: 1e-9,
  queueBreakerS: 8,
  blockedNetworkHoldS: 45,
  stationarySpeedMps: 0.01,
});

export const YIELD_POLICY_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxContextAgeTicks: 6,
  maxActors: 110,
  maxCandidateIntervals: 128,
  maxPairComparisons: 4096,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxIntervalTimeS: 60,
  maxHorizonS: 120,
  yieldTimeGapMinS: 0.2,
  yieldTimeGapMaxS: 8,
});

export const YIELD_POLICY_STATUS = Object.freeze({
  ACCEPT: 'ACCEPT',
  REFUSE: 'REFUSE',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_POLICY_REASON = Object.freeze({
  GAP_ACCEPTED: 'GAP_ACCEPTED',
  INSUFFICIENT_GAP: 'INSUFFICIENT_GAP',
  NO_CONFLICTS: 'NO_CONFLICTS',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const YIELD_POLICY_DIAGNOSTIC = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  STALE_CONTEXT: 'STALE_CONTEXT',
  FUTURE_TICK: 'FUTURE_TICK',
  DISCONTINUOUS_CONTEXT: 'DISCONTINUOUS_CONTEXT',
  LOCAL_ONLY: 'LOCAL_ONLY',
  INCOMPLETE_COVERAGE: 'INCOMPLETE_COVERAGE',
  COVERAGE_TICK_MISMATCH: 'COVERAGE_TICK_MISMATCH',
  MISSING_ROUTE: 'MISSING_ROUTE',
  UNKNOWN_ROUTE: 'UNKNOWN_ROUTE',
  MISSING_CANDIDATE: 'MISSING_CANDIDATE',
  MISSING_CANDIDATE_INTERVAL: 'MISSING_CANDIDATE_INTERVAL',
  MISSING_DATUM: 'MISSING_DATUM',
  EQUAL_PRIORITY: 'EQUAL_PRIORITY',
  UNKNOWN_PRIORITY: 'UNKNOWN_PRIORITY',
  INVALID_PRIORITY: 'INVALID_PRIORITY',
  INDEFINITE_INTERVAL: 'INDEFINITE_INTERVAL',
  INVALID_INTERVAL: 'INVALID_INTERVAL',
  HORIZON_INSUFFICIENT: 'HORIZON_INSUFFICIENT',
  UNOBSERVABLE_ACTOR: 'UNOBSERVABLE_ACTOR',
  INACTIVE_ACTOR: 'INACTIVE_ACTOR',
  UNKNOWN_ACTOR: 'UNKNOWN_ACTOR',
  INVALID_ACTOR: 'INVALID_ACTOR',
  INTERVAL_LIMIT: 'INTERVAL_LIMIT',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  PAIR_LIMIT: 'PAIR_LIMIT',
  SCHEMA_UNSUPPORTED: 'SCHEMA_UNSUPPORTED',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
});

export const YIELD_ACTOR_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  STATIONARY: 'STATIONARY',
  CLEARED: 'CLEARED',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_PRIORITY_RELATION = Object.freeze({
  PRIORITY: 'PRIORITY',
  EQUAL: 'EQUAL',
  NONE: 'NONE',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_COVERAGE_KIND = Object.freeze({
  COMPLETE_REGISTRY: 'COMPLETE_REGISTRY',
  LOCAL_QUERY: 'LOCAL_QUERY',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_QUEUE_STATUS = Object.freeze({
  PROCEED: 'PROCEED',
  WAIT: 'WAIT',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_QUEUE_ACTION = Object.freeze({
  GRANT: 'GRANT',
  HOLD: 'HOLD',
  QUEUE_BREAKER_RELEASE: 'QUEUE_BREAKER_RELEASE',
});

export const YIELD_QUEUE_REASON = Object.freeze({
  QUEUE_HEAD_CLEAR: 'QUEUE_HEAD_CLEAR',
  QUEUE_EARLIER_ARRIVAL_WAITING: 'QUEUE_EARLIER_ARRIVAL_WAITING',
  CONFLICTING_ACTOR_MOVING: 'CONFLICTING_ACTOR_MOVING',
  CONFLICTING_ACTOR_OCCUPYING: 'CONFLICTING_ACTOR_OCCUPYING',
  QUEUE_BREAKER_8S: 'QUEUE_BREAKER_8S',
  SIGNAL_HOLD: 'SIGNAL_HOLD',
  INCOMPLETE_CONFLICT_FACTS: 'INCOMPLETE_CONFLICT_FACTS',
  INVALID_INPUT: 'INVALID_INPUT',
});

export const YIELD_RECOVERY_STATE = Object.freeze({
  CLEAR: 'CLEAR',
  WAITING: 'WAITING',
  STAGNATION: 'STAGNATION',
  DEADLOCK: 'DEADLOCK',
  UNKNOWN: 'UNKNOWN',
});

export const YIELD_RECOVERY_ACTION = Object.freeze({
  NONE: 'NONE',
  WAIT: 'WAIT',
  QUEUE_BREAKER: 'QUEUE_BREAKER',
  BLOCKED_NETWORK_RELEASE: 'BLOCKED_NETWORK_RELEASE',
});

export const YIELD_RECOVERY_REASON = Object.freeze({
  OK: 'OK',
  MOVING: 'MOVING',
  NOT_WAITING: 'NOT_WAITING',
  WAITING_FOR_PRIORITY: 'WAITING_FOR_PRIORITY',
  UNKNOWN_WAIT_DURATION: 'UNKNOWN_WAIT_DURATION',
  LEADER_HOLD: 'LEADER_HOLD',
  SIGNAL_HOLD: 'SIGNAL_HOLD',
  BLOCKED_NETWORK_TIMEOUT_45S: 'BLOCKED_NETWORK_TIMEOUT_45S',
  DEADLOCK_CYCLE: 'DEADLOCK_CYCLE',
  DEADLOCK_CYCLE_BREAK_READY: 'DEADLOCK_CYCLE_BREAK_READY',
  DEADLOCK_CYCLE_WAITING_BREAK: 'DEADLOCK_CYCLE_WAITING_BREAK',
  DEADLOCK_CYCLE_BREAKER_NOT_DUE: 'DEADLOCK_CYCLE_BREAKER_NOT_DUE',
  DEADLOCK_SIGNAL_PROTECTED: 'DEADLOCK_SIGNAL_PROTECTED',
  INVALID_INPUT: 'INVALID_INPUT',
});

export const YIELD_HOLD_KIND = Object.freeze({
  NONE: 'NONE',
  STOP: 'STOP',
  YIELD: 'YIELD',
  BLOCKED: 'BLOCKED',
  SIGNAL: 'SIGNAL',
});

const PACKET_KEYS = Object.freeze([
  'schemaVersion', 'units', 'sessionId', 'worldEpoch', 'observationTick', 'decisionTick',
  'authority', 'profileVersionId', 'profile', 'discontinuity', 'subject', 'traffic', 'coverage',
]);
const SUBJECT_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'driverKind', 'speedMps', 'intersectionId', 'movementId', 'intervals',
]);
const SUBJECT_REQUIRED_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'speedMps', 'intersectionId', 'movementId', 'intervals',
]);
const SUBJECT_INTERVAL_KEYS = Object.freeze(['relationId', 'enterS', 'exitS']);
const TRAFFIC_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'driverKind', 'speedMps', 'observable', 'active', 'status',
  'intersectionId', 'movementId', 'relationId', 'relation', 'priorityMovementId', 'interval',
]);
const TRAFFIC_REQUIRED_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'speedMps', 'observable', 'active', 'status', 'intersectionId',
  'movementId', 'relationId', 'relation', 'priorityMovementId', 'interval',
]);
const INTERVAL_KEYS = Object.freeze(['enterS', 'exitS']);
const COVERAGE_KEYS = Object.freeze(['kind', 'complete', 'tick', 'horizonS']);
const QUEUE_KEYS = Object.freeze([
  'schemaVersion', 'units', 'tick', 'subject', 'queue', 'conflictingNearEntry',
  'conflictFactsComplete',
]);
const QUEUE_SUBJECT_KEYS = Object.freeze(['vehicleId', 'incarnation', 'startedTick', 'signalHold']);
const QUEUE_ENTRY_KEYS = Object.freeze(['vehicleId', 'incarnation', 'startedTick']);
const QUEUE_CONFLICT_KEYS = Object.freeze(['vehicleId', 'moving', 'occupying']);
const STAGNATION_KEYS = Object.freeze(['schemaVersion', 'units', 'tick', 'actors']);
const STAGNATION_ACTOR_KEYS = Object.freeze([
  'vehicleId', 'incarnation', 'hold', 'speedMps', 'hasLeader', 'signalHold',
  'waitingSinceTick', 'waitingFor',
]);
const DRIVER_KINDS = new Set(['TAXI', 'CIVIL']);
const ACTOR_STATUS_SET = new Set(Object.values(YIELD_ACTOR_STATUS));
const RELATION_SET = new Set(Object.values(YIELD_PRIORITY_RELATION));
const COVERAGE_KIND_SET = new Set(Object.values(YIELD_COVERAGE_KIND));
const HOLD_KIND_SET = new Set(Object.values(YIELD_HOLD_KIND));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const EPS = 1e-9;
const EMPTY = Object.freeze([]);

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

function checkKeys(object, allowed, path) {
  const keys = ownKeysStrict(object, path);
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireKeys(object, required, path) {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      throw new TypeError(`${path}.${key}: missing required field`);
    }
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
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

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBoundedString(value, maxLength = YIELD_POLICY_LIMITS.maxIdLength) {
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

function checkDriverKind(value, path) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !DRIVER_KINDS.has(value)) {
    throw new RangeError(`${path}: expected TAXI or CIVIL`);
  }
  return value;
}

function readParameterResult(profile, options) {
  const result = readRequiredProfileParameters(profile, YIELD_POLICY_PARAMETER_KEYS, options);
  if (result.ok) {
    const value = result.parameters.yield_time_gap;
    if (!isFiniteNumber(value)
      || value < YIELD_POLICY_DEFAULTS.yieldTimeGapMinS - EPS
      || value > YIELD_POLICY_DEFAULTS.yieldTimeGapMaxS + EPS) {
      return deepFreeze({
        ...result,
        ok: false,
        status: 'INVALID',
        reason: 'VALUE_OUT_OF_RANGE',
        profileReason: 'VALUE_OUT_OF_RANGE',
        parameters: null,
        key: 'yield_time_gap',
      });
    }
  }
  return result;
}

/**
 * Read the `yield_time_gap` policy key from a published profile version.
 */
export function readYieldPolicyParameters(profile, options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('readYieldPolicyParameters options: expected a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!['profileVersionId', 'profileId', 'verifyChecksum'].includes(key)) {
      throw new TypeError(`readYieldPolicyParameters options: unknown field "${key}"`);
    }
  }
  return readParameterResult(profile, options);
}

function makeResult(fields) {
  const status = fields.status;
  return deepFreeze({
    schemaVersion: YIELD_POLICY_VERSION,
    ok: status === YIELD_POLICY_STATUS.ACCEPT || status === YIELD_POLICY_STATUS.REFUSE,
    status,
    decision: status,
    reason: fields.reason,
    yields: status === YIELD_POLICY_STATUS.REFUSE,
    requiredGapS: fields.requiredGapS ?? null,
    minimumGapS: fields.minimumGapS ?? null,
    pairs: fields.pairs ?? EMPTY,
    excluded: fields.excluded ?? EMPTY,
    comparisons: fields.comparisons ?? 0,
    profileVersionId: fields.profileVersionId ?? null,
    observationTick: fields.observationTick ?? null,
    decisionTick: fields.decisionTick ?? null,
    actor: fields.actor ?? null,
    route: fields.route ?? null,
    parameters: fields.parameters ?? null,
    coverage: fields.coverage ?? null,
    diagnostic: {
      code: fields.diagnostic?.code ?? null,
      detail: fields.diagnostic?.detail ?? null,
    },
  });
}

function unavailableResult(code, extras = {}) {
  return makeResult({
    status: YIELD_POLICY_STATUS.UNKNOWN,
    reason: YIELD_POLICY_REASON.UNAVAILABLE,
    requiredGapS: extras.requiredGapS ?? null,
    minimumGapS: null,
    pairs: EMPTY,
    excluded: extras.excluded ?? EMPTY,
    comparisons: 0,
    profileVersionId: extras.profileVersionId ?? null,
    observationTick: extras.observationTick ?? null,
    decisionTick: extras.decisionTick ?? null,
    actor: extras.actor ?? null,
    route: extras.route ?? null,
    parameters: extras.parameters ?? null,
    coverage: extras.coverage ?? null,
    diagnostic: { code, detail: extras.detail ?? null },
  });
}

function normalizeBoundInterval(raw, path, checkDiagnostic) {
  if (raw === null) return { ok: true, interval: null };
  const keys = inspectPlain(raw);
  if (!keys || keys.length !== INTERVAL_KEYS.length || !INTERVAL_KEYS.every((key) => hasOwn(raw, key))) {
    return { ok: false, code: checkDiagnostic, detail: `${path}: expected null or { enterS, exitS }` };
  }
  const enterS = raw.enterS;
  const exitS = raw.exitS;
  if (enterS !== null && (!isFiniteNumber(enterS) || enterS < 0 || enterS > YIELD_POLICY_LIMITS.maxIntervalTimeS)) {
    return { ok: false, code: checkDiagnostic, detail: `${path}.enterS: invalid time` };
  }
  if (exitS !== null && (!isFiniteNumber(exitS) || exitS < 0 || exitS > YIELD_POLICY_LIMITS.maxIntervalTimeS)) {
    return { ok: false, code: checkDiagnostic, detail: `${path}.exitS: invalid time` };
  }
  if (enterS !== null && exitS !== null && enterS > exitS + EPS) {
    return { ok: false, code: checkDiagnostic, detail: `${path}: enterS must be <= exitS` };
  }
  return {
    ok: true,
    interval: Object.freeze({
      enterS: enterS === null ? null : cleanZero(enterS),
      exitS: exitS === null ? null : cleanZero(exitS),
    }),
  };
}

function normalizeRoute(rawIntersection, rawMovement, path) {
  if (rawIntersection === null && rawMovement === null) {
    return { ok: true, known: false, intersectionId: null, movementId: null };
  }
  if (typeof rawIntersection !== 'string' || typeof rawMovement !== 'string') {
    return { ok: false, detail: `${path}: intersectionId and movementId must both be known or both null` };
  }
  if (!isBoundedString(rawIntersection) || !isBoundedString(rawMovement)) {
    return { ok: false, detail: `${path}: invalid route identifier` };
  }
  return {
    ok: true,
    known: true,
    intersectionId: rawIntersection,
    movementId: rawMovement,
  };
}

/**
 * Evaluate the deterministic yield accept/refuse policy over explicit
 * occupation intervals and a complete authoritative traffic registry packet.
 */
export function evaluateYieldPolicy(packet) {
  let keys;
  try {
    keys = ownKeysStrict(packet, 'yield packet');
  } catch {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'packet must be a plain object' });
  }
  for (const key of keys) {
    if (!PACKET_KEYS.includes(key)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: `unknown field "${key}"` });
    }
  }
  for (const key of PACKET_KEYS) {
    if (!hasOwn(packet, key)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: `missing field "${key}"` });
    }
  }
  if (packet.schemaVersion !== 1) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.SCHEMA_UNSUPPORTED, { detail: 'schemaVersion must be 1' });
  }
  if (packet.units !== 'SI') {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.UNIT_MISMATCH, { detail: 'units must be SI' });
  }
  if (!isInteger(packet.observationTick)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'observationTick invalid' });
  }
  if (!isInteger(packet.decisionTick)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, { detail: 'decisionTick invalid' });
  }
  const observationTick = packet.observationTick;
  const decisionTick = packet.decisionTick;
  if (packet.authority !== 'AUTO') {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.AUTHORITY_NOT_AUTO, {
      observationTick,
      decisionTick,
      detail: typeof packet.authority === 'string' ? packet.authority : 'missing authority',
    });
  }
  if (!isBoundedString(packet.sessionId)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      observationTick,
      decisionTick,
      detail: 'sessionId invalid',
    });
  }
  if (!isInteger(packet.worldEpoch)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      observationTick,
      decisionTick,
      detail: 'worldEpoch invalid',
    });
  }
  if (typeof packet.discontinuity !== 'boolean') {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      observationTick,
      decisionTick,
      detail: 'discontinuity must be a boolean',
    });
  }
  if (!isBoundedString(packet.profileVersionId, YIELD_POLICY_LIMITS.maxProfileVersionLength)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH, {
      observationTick,
      decisionTick,
      detail: 'profileVersionId missing or invalid',
    });
  }
  const profileResult = readParameterResult(packet.profile, {
    profileVersionId: packet.profileVersionId,
  });
  if (!profileResult.ok) {
    return unavailableResult(
      profileResult.reason === 'PROFILE_VERSION_MISMATCH'
        ? YIELD_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH
        : YIELD_POLICY_DIAGNOSTIC.PROFILE_INVALID,
      {
        observationTick,
        decisionTick,
        profileVersionId: packet.profileVersionId,
        detail: profileResult.key ?? profileResult.field ?? profileResult.profileReason ?? null,
      },
    );
  }
  const profileVersionId = profileResult.versionId;
  const parameters = Object.freeze({ yield_time_gap: profileResult.parameters.yield_time_gap });
  const requiredGapS = parameters.yield_time_gap;
  const baseExtras = {
    requiredGapS,
    profileVersionId,
    observationTick,
    decisionTick,
    parameters,
  };
  if (observationTick > decisionTick) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.FUTURE_TICK, {
      ...baseExtras,
      detail: `observationTick ${observationTick} > decisionTick ${decisionTick}`,
    });
  }
  if (decisionTick - observationTick > YIELD_POLICY_DEFAULTS.maxContextAgeTicks) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.STALE_CONTEXT, {
      ...baseExtras,
      detail: `observation age ${decisionTick - observationTick} ticks`,
    });
  }
  if (packet.discontinuity === true) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.DISCONTINUOUS_CONTEXT, {
      ...baseExtras,
      detail: 'observation reported discontinuity',
    });
  }
  const coverageKeys = inspectPlain(packet.coverage);
  if (!coverageKeys || coverageKeys.length !== COVERAGE_KEYS.length
    || !COVERAGE_KEYS.every((key) => hasOwn(packet.coverage, key))) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      detail: 'coverage must be { kind, complete, tick, horizonS }',
    });
  }
  const coverageRaw = packet.coverage;
  if (typeof coverageRaw.kind !== 'string' || !COVERAGE_KIND_SET.has(coverageRaw.kind)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      detail: 'coverage.kind invalid',
    });
  }
  if (typeof coverageRaw.complete !== 'boolean') {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      detail: 'coverage.complete must be a boolean',
    });
  }
  if (!isInteger(coverageRaw.tick)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      detail: 'coverage.tick invalid',
    });
  }
  if (!isFiniteNumber(coverageRaw.horizonS)
    || coverageRaw.horizonS < 0
    || coverageRaw.horizonS > YIELD_POLICY_LIMITS.maxHorizonS) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      detail: 'coverage.horizonS invalid',
    });
  }
  const coverage = Object.freeze({
    kind: coverageRaw.kind,
    complete: coverageRaw.complete,
    tick: cleanZero(coverageRaw.tick),
    horizonS: cleanZero(coverageRaw.horizonS),
  });
  if (coverage.kind !== YIELD_COVERAGE_KIND.COMPLETE_REGISTRY || coverage.complete !== true) {
    return unavailableResult(
      coverage.kind === YIELD_COVERAGE_KIND.LOCAL_QUERY
        ? YIELD_POLICY_DIAGNOSTIC.LOCAL_ONLY
        : YIELD_POLICY_DIAGNOSTIC.INCOMPLETE_COVERAGE,
      { ...baseExtras, coverage, detail: `coverage kind ${coverage.kind}, complete=${coverage.complete}` },
    );
  }
  if (coverage.tick !== observationTick) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.COVERAGE_TICK_MISMATCH, {
      ...baseExtras,
      coverage,
      detail: `coverage tick ${coverage.tick} != observation tick ${observationTick}`,
    });
  }

  // Subject and candidate intervals.
  const subjectKeys = inspectPlain(packet.subject);
  if (!subjectKeys) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      detail: 'subject must be a plain object',
    });
  }
  for (const key of subjectKeys) {
    if (!SUBJECT_KEYS.includes(key)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        detail: `subject unknown field "${key}"`,
      });
    }
  }
  for (const key of SUBJECT_REQUIRED_KEYS) {
    if (!hasOwn(packet.subject, key)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        detail: `subject.${key} missing`,
      });
    }
  }
  const subjectRaw = packet.subject;
  if (!isBoundedString(subjectRaw.vehicleId) || !isInteger(subjectRaw.incarnation)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      detail: 'subject identity invalid',
    });
  }
  let subjectDriverKind = null;
  try {
    subjectDriverKind = checkDriverKind(subjectRaw.driverKind, 'subject.driverKind');
  } catch {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      detail: 'subject.driverKind invalid',
    });
  }
  if (!isFiniteNumber(subjectRaw.speedMps) || subjectRaw.speedMps < 0 || subjectRaw.speedMps > 100) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      detail: 'subject.speedMps invalid',
    });
  }
  const subjectRouteResult = normalizeRoute(subjectRaw.intersectionId, subjectRaw.movementId, 'subject');
  if (!subjectRouteResult.ok) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      detail: subjectRouteResult.detail,
    });
  }
  const subjectActor = {
    vehicleId: subjectRaw.vehicleId,
    incarnation: subjectRaw.incarnation,
    driverKind: subjectDriverKind,
    speedMps: cleanZero(subjectRaw.speedMps),
  };
  const subjectRoute = subjectRouteResult.known
    ? Object.freeze({
      intersectionId: subjectRouteResult.intersectionId,
      movementId: subjectRouteResult.movementId,
    })
    : null;
  if (!Array.isArray(subjectRaw.intervals)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      detail: 'subject.intervals must be an array',
    });
  }
  if (subjectRaw.intervals.length > YIELD_POLICY_LIMITS.maxCandidateIntervals) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INTERVAL_LIMIT, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      detail: `subject.intervals exceeds ${YIELD_POLICY_LIMITS.maxCandidateIntervals}`,
    });
  }
  if (subjectRoute === null) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.MISSING_ROUTE, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: null,
      detail: 'subject route is missing',
    });
  }
  if (subjectRaw.intervals.length === 0) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.MISSING_CANDIDATE, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      detail: 'subject carries no candidate occupation interval',
    });
  }
  const candidateByRelation = new Map();
  for (let i = 0; i < subjectRaw.intervals.length; i++) {
    const raw = subjectRaw.intervals[i];
    const path = `subject.intervals[${i}]`;
    const intervalKeys = inspectPlain(raw);
    if (!intervalKeys || intervalKeys.length !== SUBJECT_INTERVAL_KEYS.length
      || !SUBJECT_INTERVAL_KEYS.every((key) => hasOwn(raw, key))) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: expected { relationId, enterS, exitS }`,
      });
    }
    if (!isBoundedString(raw.relationId)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.relationId invalid`,
      });
    }
    if (candidateByRelation.has(raw.relationId)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.relationId duplicate`,
      });
    }
    if (!isFiniteNumber(raw.enterS) || !isFiniteNumber(raw.exitS)
      || raw.enterS < 0 || raw.exitS < 0
      || raw.enterS > YIELD_POLICY_LIMITS.maxIntervalTimeS
      || raw.exitS > YIELD_POLICY_LIMITS.maxIntervalTimeS
      || raw.enterS > raw.exitS + EPS) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INTERVAL, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: invalid candidate interval times`,
      });
    }
    if (coverage.horizonS + EPS < raw.exitS + requiredGapS) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.HORIZON_INSUFFICIENT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `horizon ${coverage.horizonS} does not cover candidate exit ${raw.exitS} + gap ${requiredGapS}`,
      });
    }
    candidateByRelation.set(raw.relationId, Object.freeze({
      relationId: raw.relationId,
      enterS: cleanZero(raw.enterS),
      exitS: cleanZero(raw.exitS),
    }));
  }

  if (!Array.isArray(packet.traffic)) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      detail: 'traffic must be an array',
    });
  }
  if (packet.traffic.length > YIELD_POLICY_LIMITS.maxActors) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.ACTOR_LIMIT, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      detail: `traffic exceeds ${YIELD_POLICY_LIMITS.maxActors} actors`,
    });
  }
  const normalizedTraffic = [];
  const trafficIds = new Set();
  for (let i = 0; i < packet.traffic.length; i++) {
    const raw = packet.traffic[i];
    const path = `traffic[${i}]`;
    const actorKeys = inspectPlain(raw);
    if (!actorKeys) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: expected a plain object`,
      });
    }
    for (const key of actorKeys) {
      if (!TRAFFIC_KEYS.includes(key)) {
        return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
          ...baseExtras,
          coverage,
          actor: subjectActor,
          route: subjectRoute,
          detail: `${path}: unknown field "${key}"`,
        });
      }
    }
    for (const key of TRAFFIC_REQUIRED_KEYS) {
      if (!hasOwn(raw, key)) {
        return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
          ...baseExtras,
          coverage,
          actor: subjectActor,
          route: subjectRoute,
          detail: `${path}.${key} missing`,
        });
      }
    }
    if (!isBoundedString(raw.vehicleId) || !isInteger(raw.incarnation)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: invalid identity`,
      });
    }
    if (raw.vehicleId === subjectActor.vehicleId) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: duplicates subject in traffic`,
      });
    }
    if (trafficIds.has(raw.vehicleId)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_INPUT, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: duplicate traffic vehicle "${raw.vehicleId}"`,
      });
    }
    trafficIds.add(raw.vehicleId);
    let actorDriverKind = null;
    try {
      actorDriverKind = checkDriverKind(raw.driverKind, `${path}.driverKind`);
    } catch {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.driverKind invalid`,
      });
    }
    if (!isFiniteNumber(raw.speedMps) || raw.speedMps < 0 || raw.speedMps > 100) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.speedMps invalid`,
      });
    }
    if (typeof raw.observable !== 'boolean' || typeof raw.active !== 'boolean') {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}: observable/active must be booleans`,
      });
    }
    if (typeof raw.status !== 'string' || !ACTOR_STATUS_SET.has(raw.status)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.status invalid`,
      });
    }
    if (typeof raw.relation !== 'string' || !RELATION_SET.has(raw.relation)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.relation invalid`,
      });
    }
    if (raw.relationId !== null && !isBoundedString(raw.relationId)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.relationId invalid`,
      });
    }
    if (raw.priorityMovementId !== null && !isBoundedString(raw.priorityMovementId)) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: `${path}.priorityMovementId invalid`,
      });
    }
    const routeResult = normalizeRoute(raw.intersectionId, raw.movementId, path);
    if (!routeResult.ok) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: routeResult.detail,
      });
    }
    const intervalResult = normalizeBoundInterval(raw.interval, `${path}.interval`, YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR);
    if (!intervalResult.ok) {
      return unavailableResult(intervalResult.code, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        detail: intervalResult.detail,
      });
    }
    normalizedTraffic.push({
      vehicleId: raw.vehicleId,
      incarnation: raw.incarnation,
      driverKind: actorDriverKind,
      speedMps: cleanZero(raw.speedMps),
      observable: raw.observable,
      active: raw.active,
      status: raw.status,
      intersectionId: routeResult.intersectionId,
      movementId: routeResult.movementId,
      relationId: raw.relationId,
      relation: raw.relation,
      priorityMovementId: raw.priorityMovementId,
      interval: intervalResult.interval,
    });
  }
  normalizedTraffic.sort((a, b) => compareIds(a.vehicleId, b.vehicleId) || a.incarnation - b.incarnation);

  const excluded = [];
  const relevant = [];
  for (const actor of normalizedTraffic) {
    if (!actor.observable) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.UNOBSERVABLE_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" is not observable`,
      });
    }
    if (actor.status === YIELD_ACTOR_STATUS.CLEARED) {
      excluded.push(Object.freeze({
        vehicleId: actor.vehicleId,
        incarnation: actor.incarnation,
        status: actor.status,
        reason: 'CLEARED',
      }));
      continue;
    }
    if (actor.status === YIELD_ACTOR_STATUS.UNKNOWN) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.UNKNOWN_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" status UNKNOWN`,
      });
    }
    if (!actor.active) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INACTIVE_ACTOR, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" is not active`,
      });
    }
    if (actor.intersectionId === null || actor.movementId === null) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.MISSING_ROUTE, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" route is missing`,
      });
    }
    if (actor.relation === YIELD_PRIORITY_RELATION.NONE) {
      if (actor.relationId !== null || actor.priorityMovementId !== null || actor.interval !== null) {
        return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_ACTOR, {
          ...baseExtras,
          coverage,
          actor: subjectActor,
          route: subjectRoute,
          excluded: Object.freeze(excluded),
          detail: `actor "${actor.vehicleId}" relation NONE must carry null relationId/priorityMovementId/interval`,
        });
      }
      excluded.push(Object.freeze({
        vehicleId: actor.vehicleId,
        incarnation: actor.incarnation,
        status: actor.status,
        reason: 'NO_CONFLICT',
      }));
      continue;
    }
    if (actor.relation === YIELD_PRIORITY_RELATION.EQUAL) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.EQUAL_PRIORITY, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" conflict priority is EQUAL`,
      });
    }
    if (actor.relation === YIELD_PRIORITY_RELATION.UNKNOWN) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.UNKNOWN_PRIORITY, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" conflict priority is UNKNOWN`,
      });
    }
    if (actor.relationId === null || actor.priorityMovementId === null) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_PRIORITY, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" priority relation lacks relationId/priorityMovementId`,
      });
    }
    const subjectHasPriority = actor.priorityMovementId === subjectRoute.movementId;
    const otherHasPriority = actor.priorityMovementId === actor.movementId;
    if ((!subjectHasPriority && !otherHasPriority) || actor.movementId === subjectRoute.movementId) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INVALID_PRIORITY, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" priorityMovementId does not name a conflicting movement`,
      });
    }
    if (actor.status === YIELD_ACTOR_STATUS.STATIONARY && actor.interval === null) {
      // A stationary actor before entry has no owner-predicted times.
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INDEFINITE_INTERVAL, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" is stationary with no owner-predicted interval`,
      });
    }
    if (actor.interval === null
      || actor.interval.enterS === null || actor.interval.exitS === null) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.INDEFINITE_INTERVAL, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `actor "${actor.vehicleId}" has an indefinite occupancy interval`,
      });
    }
    const candidate = candidateByRelation.get(actor.relationId);
    if (!candidate) {
      return unavailableResult(YIELD_POLICY_DIAGNOSTIC.MISSING_CANDIDATE_INTERVAL, {
        ...baseExtras,
        coverage,
        actor: subjectActor,
        route: subjectRoute,
        excluded: Object.freeze(excluded),
        detail: `no candidate interval for relation "${actor.relationId}"`,
      });
    }
    if (subjectHasPriority) {
      excluded.push(Object.freeze({
        vehicleId: actor.vehicleId,
        incarnation: actor.incarnation,
        status: actor.status,
        reason: 'SUBJECT_HAS_PRIORITY',
        relationId: actor.relationId,
      }));
      continue;
    }
    relevant.push({ actor, candidate });
  }

  const pairs = [];
  let minimumGapS = null;
  if (relevant.length > YIELD_POLICY_LIMITS.maxPairComparisons) {
    return unavailableResult(YIELD_POLICY_DIAGNOSTIC.PAIR_LIMIT, {
      ...baseExtras,
      coverage,
      actor: subjectActor,
      route: subjectRoute,
      excluded: Object.freeze(excluded),
      detail: `pair comparisons exceed ${YIELD_POLICY_LIMITS.maxPairComparisons}`,
    });
  }
  for (const { actor, candidate } of relevant) {
    const gapS = cleanZero(Math.max(
      actor.interval.enterS - candidate.exitS,
      candidate.enterS - actor.interval.exitS,
    ));
    const meetsThreshold = gapS + YIELD_POLICY_DEFAULTS.comparisonToleranceS >= requiredGapS;
    if (minimumGapS === null || gapS < minimumGapS) minimumGapS = gapS;
    pairs.push(Object.freeze({
      relationId: actor.relationId,
      otherVehicleId: actor.vehicleId,
      otherIncarnation: actor.incarnation,
      actorStatus: actor.status,
      actorMovementId: actor.movementId,
      priorityMovementId: actor.priorityMovementId,
      candidateInterval: Object.freeze({ enterS: candidate.enterS, exitS: candidate.exitS }),
      priorityInterval: Object.freeze({ enterS: actor.interval.enterS, exitS: actor.interval.exitS }),
      gapS,
      requiredGapS,
      meetsThreshold,
      speeds: Object.freeze({
        subjectMps: subjectActor.speedMps,
        actorMps: actor.speedMps,
      }),
    }));
  }
  pairs.sort((a, b) => (
    compareIds(a.relationId, b.relationId)
    || compareIds(a.otherVehicleId, b.otherVehicleId)
    || a.otherIncarnation - b.otherIncarnation
  ));
  excluded.sort((a, b) => (
    compareIds(a.vehicleId, b.vehicleId)
    || a.incarnation - b.incarnation
    || compareIds(a.reason, b.reason)
  ));
  const frozenPairs = Object.freeze(pairs);
  const frozenExcluded = Object.freeze(excluded);
  const comparisonsUsed = frozenPairs.length;
  const failed = frozenPairs.length > 0 && frozenPairs.some((pair) => !pair.meetsThreshold);
  if (failed) {
    return makeResult({
      status: YIELD_POLICY_STATUS.REFUSE,
      reason: YIELD_POLICY_REASON.INSUFFICIENT_GAP,
      requiredGapS,
      minimumGapS: cleanZero(minimumGapS),
      pairs: frozenPairs,
      excluded: frozenExcluded,
      comparisons: comparisonsUsed,
      profileVersionId,
      observationTick,
      decisionTick,
      actor: subjectActor,
      route: subjectRoute,
      parameters,
      coverage,
      diagnostic: { code: null, detail: null },
    });
  }
  return makeResult({
    status: YIELD_POLICY_STATUS.ACCEPT,
    reason: frozenPairs.length === 0
      ? YIELD_POLICY_REASON.NO_CONFLICTS
      : YIELD_POLICY_REASON.GAP_ACCEPTED,
    requiredGapS,
    minimumGapS: minimumGapS === null ? null : cleanZero(minimumGapS),
    pairs: frozenPairs,
    excluded: frozenExcluded,
    comparisons: comparisonsUsed,
    profileVersionId,
    observationTick,
    decisionTick,
    actor: subjectActor,
    route: subjectRoute,
    parameters,
    coverage,
    diagnostic: { code: null, detail: null },
  });
}

/**
 * Compose behavior FSM policy facts from a yield policy result. Only `REFUSE`
 * requests a conflict yield; `UNKNOWN` or version mismatch becomes `UNKNOWN`
 * (missing policy facts -> FSM `BLOCKED`); `ACCEPT` clears the yield fact to
 * `ACCEPT`. All other facts (signal/stop/lane/service/blocked/recovery) are
 * preserved.
 */
export function yieldBehaviorFacts(input) {
  const keys = ownKeysStrict(input, 'yieldBehaviorFacts input');
  const allowed = ['facts', 'result', 'profileVersionId', 'sourceTick'];
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`yieldBehaviorFacts input: unknown field "${key}"`);
  }
  for (const key of allowed) {
    if (!hasOwn(input, key)) throw new TypeError(`yieldBehaviorFacts input.${key}: missing required field`);
  }
  const factKeys = ownKeysStrict(input.facts, 'yieldBehaviorFacts facts');
  if (!isBoundedString(input.profileVersionId, YIELD_POLICY_LIMITS.maxProfileVersionLength)) {
    throw new RangeError('yieldBehaviorFacts.profileVersionId: invalid');
  }
  if (!isInteger(input.sourceTick)) {
    throw new RangeError('yieldBehaviorFacts.sourceTick: expected a non-negative integer');
  }
  const resultKeys = ownKeysStrict(input.result, 'yieldBehaviorFacts result');
  if (!resultKeys.includes('status') || !resultKeys.includes('reason')) {
    throw new TypeError('yieldBehaviorFacts.result: expected a yield policy result');
  }
  const next = {};
  for (const key of factKeys) {
    if (key === 'yield' || key === 'versionId' || key === 'sourceTick') continue;
    next[key] = input.facts[key];
  }
  const versionMatches = input.result.profileVersionId === input.profileVersionId;
  let fact;
  if (!versionMatches) fact = BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN;
  else if (input.result.status === YIELD_POLICY_STATUS.REFUSE) fact = BEHAVIOR_FACTS_STATUS.YIELD.REFUSE;
  else if (input.result.status === YIELD_POLICY_STATUS.ACCEPT) fact = BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT;
  else fact = BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN;
  next.versionId = input.profileVersionId;
  next.sourceTick = input.sourceTick;
  next.yield = fact;
  return deepFreeze(next);
}

function queueResult(fields) {
  return deepFreeze({
    schemaVersion: YIELD_POLICY_VERSION,
    ok: fields.ok === true,
    status: fields.status,
    action: fields.action,
    reason: fields.reason,
    released: fields.released === true,
    breakerApplied: fields.breakerApplied === true,
    breakerEligible: fields.breakerEligible === true,
    tick: fields.tick ?? null,
    waitS: fields.waitS ?? null,
    isFirstArrival: fields.isFirstArrival === true,
    arrivalOrder: fields.arrivalOrder ?? EMPTY,
    blockingVehicleIds: fields.blockingVehicleIds ?? EMPTY,
    conflictingNearEntry: fields.conflictingNearEntry ?? EMPTY,
    conflictFactsComplete: fields.conflictFactsComplete === true,
    subject: fields.subject ?? null,
    diagnostic: {
      code: fields.diagnostic?.code ?? null,
      detail: fields.diagnostic?.detail ?? null,
    },
  });
}

/**
 * Evaluate an all-way queue arrival-order decision for one subject. Preserves
 * real `(startedTick, vehicleId, incarnation)` order and applies the explicit
 * 8 s queue breaker only to the first arrival when complete conflict facts
 * prove no conflicting actor near entry is moving; signal holds are never
 * overridden and conflicts are never invented.
 */
export function evaluateAllWayQueue(input) {
  let keys;
  try {
    keys = ownKeysStrict(input, 'all-way queue input');
  } catch {
    return queueResult({
      status: YIELD_QUEUE_STATUS.UNKNOWN,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.INVALID_INPUT,
      diagnostic: { code: 'INVALID_INPUT', detail: 'input must be a plain object' },
    });
  }
  for (const key of keys) {
    if (!QUEUE_KEYS.includes(key)) {
      return queueResult({
        status: YIELD_QUEUE_STATUS.UNKNOWN,
        action: YIELD_QUEUE_ACTION.HOLD,
        reason: YIELD_QUEUE_REASON.INVALID_INPUT,
        diagnostic: { code: 'INVALID_INPUT', detail: `unknown field "${key}"` },
      });
    }
  }
  for (const key of QUEUE_KEYS) {
    if (!hasOwn(input, key)) {
      return queueResult({
        status: YIELD_QUEUE_STATUS.UNKNOWN,
        action: YIELD_QUEUE_ACTION.HOLD,
        reason: YIELD_QUEUE_REASON.INVALID_INPUT,
        diagnostic: { code: 'INVALID_INPUT', detail: `missing field "${key}"` },
      });
    }
  }
  const invalid = (detail) => queueResult({
    status: YIELD_QUEUE_STATUS.UNKNOWN,
    action: YIELD_QUEUE_ACTION.HOLD,
    reason: YIELD_QUEUE_REASON.INVALID_INPUT,
    diagnostic: { code: 'INVALID_INPUT', detail },
  });
  if (input.schemaVersion !== 1 || input.units !== 'SI') return invalid('expected schemaVersion 1 / SI');
  if (!isInteger(input.tick)) return invalid('tick invalid');
  const tick = input.tick;
  if (typeof input.conflictFactsComplete !== 'boolean') return invalid('conflictFactsComplete must be boolean');
  const subjectKeys = inspectPlain(input.subject);
  if (!subjectKeys || !QUEUE_SUBJECT_KEYS.every((key) => hasOwn(input.subject, key))
    || subjectKeys.some((key) => !QUEUE_SUBJECT_KEYS.includes(key))) return invalid('subject invalid');
  const subjectRaw = input.subject;
  if (!isBoundedString(subjectRaw.vehicleId) || !isInteger(subjectRaw.incarnation)
    || !isInteger(subjectRaw.startedTick) || subjectRaw.startedTick > tick
    || typeof subjectRaw.signalHold !== 'boolean') return invalid('subject fields invalid');
  if (!Array.isArray(input.queue) || input.queue.length > YIELD_POLICY_LIMITS.maxActors) {
    return invalid('queue must be an array within actor bounds');
  }
  const subjectEntry = Object.freeze({
    vehicleId: subjectRaw.vehicleId,
    incarnation: subjectRaw.incarnation,
    startedTick: subjectRaw.startedTick,
  });
  const seen = new Set([`${subjectEntry.vehicleId}\u0000${subjectEntry.incarnation}`]);
  const entries = [subjectEntry];
  for (let i = 0; i < input.queue.length; i++) {
    const raw = input.queue[i];
    const rawKeys = inspectPlain(raw);
    if (!rawKeys || rawKeys.length !== QUEUE_ENTRY_KEYS.length
      || !QUEUE_ENTRY_KEYS.every((key) => hasOwn(raw, key))) return invalid(`queue[${i}] invalid`);
    if (!isBoundedString(raw.vehicleId) || !isInteger(raw.incarnation)
      || !isInteger(raw.startedTick) || raw.startedTick > tick) return invalid(`queue[${i}] fields invalid`);
    const key = `${raw.vehicleId}\u0000${raw.incarnation}`;
    if (seen.has(key)) return invalid(`queue[${i}] duplicate actor`);
    seen.add(key);
    entries.push(Object.freeze({
      vehicleId: raw.vehicleId,
      incarnation: raw.incarnation,
      startedTick: raw.startedTick,
    }));
  }
  if (!Array.isArray(input.conflictingNearEntry) || input.conflictingNearEntry.length > YIELD_POLICY_LIMITS.maxActors) {
    return invalid('conflictingNearEntry must be an array within actor bounds');
  }
  const conflictIds = new Set();
  const conflictingNearEntry = [];
  for (let i = 0; i < input.conflictingNearEntry.length; i++) {
    const raw = input.conflictingNearEntry[i];
    const rawKeys = inspectPlain(raw);
    if (!rawKeys || rawKeys.length !== QUEUE_CONFLICT_KEYS.length
      || !QUEUE_CONFLICT_KEYS.every((key) => hasOwn(raw, key))) return invalid(`conflictingNearEntry[${i}] invalid`);
    if (!isBoundedString(raw.vehicleId) || typeof raw.moving !== 'boolean'
      || typeof raw.occupying !== 'boolean') return invalid(`conflictingNearEntry[${i}] fields invalid`);
    if (conflictIds.has(raw.vehicleId)) return invalid(`conflictingNearEntry[${i}] duplicate actor`);
    conflictIds.add(raw.vehicleId);
    conflictingNearEntry.push(Object.freeze({
      vehicleId: raw.vehicleId,
      moving: raw.moving,
      occupying: raw.occupying,
    }));
  }
  conflictingNearEntry.sort((a, b) => compareIds(a.vehicleId, b.vehicleId));
  entries.sort((a, b) => (
    a.startedTick - b.startedTick
    || compareIds(a.vehicleId, b.vehicleId)
    || a.incarnation - b.incarnation
  ));
  const arrivalOrder = Object.freeze(entries);
  const subjectKey = `${subjectEntry.vehicleId}\u0000${subjectEntry.incarnation}`;
  const orderIndex = entries.findIndex(
    (entry) => `${entry.vehicleId}\u0000${entry.incarnation}` === subjectKey,
  );
  const isFirstArrival = orderIndex === 0;
  const earlier = entries.filter((entry, index) => (
    `${entry.vehicleId}\u0000${entry.incarnation}` !== subjectKey && index < orderIndex
  ));
  const blockingVehicleIds = Object.freeze(earlier.map((entry) => entry.vehicleId));
  const waitS = cleanZero((tick - subjectEntry.startedTick) / TICK_HZ);
  const frozenConflicts = Object.freeze(conflictingNearEntry);
  const base = {
    tick,
    waitS,
    isFirstArrival,
    arrivalOrder,
    blockingVehicleIds,
    conflictingNearEntry: frozenConflicts,
    conflictFactsComplete: input.conflictFactsComplete,
    subject: subjectEntry,
  };
  if (!input.conflictFactsComplete) {
    return queueResult({
      ...base,
      ok: false,
      status: YIELD_QUEUE_STATUS.UNKNOWN,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.INCOMPLETE_CONFLICT_FACTS,
      released: false,
      breakerEligible: false,
      diagnostic: { code: YIELD_QUEUE_REASON.INCOMPLETE_CONFLICT_FACTS, detail: 'complete conflict facts required' },
    });
  }
  if (subjectRaw.signalHold) {
    return queueResult({
      ...base,
      ok: true,
      status: YIELD_QUEUE_STATUS.WAIT,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.SIGNAL_HOLD,
      released: false,
      breakerEligible: false,
      diagnostic: { code: null, detail: 'signal hold is never overridden by a queue breaker' },
    });
  }
  if (!isFirstArrival) {
    return queueResult({
      ...base,
      ok: true,
      status: YIELD_QUEUE_STATUS.WAIT,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING,
      released: false,
      breakerEligible: false,
      diagnostic: { code: null, detail: 'an earlier arrival is still waiting' },
    });
  }
  const moving = frozenConflicts.some((actor) => actor.moving);
  const occupying = frozenConflicts.some((actor) => actor.occupying);
  const breakerDue = waitS + EPS >= YIELD_POLICY_DEFAULTS.queueBreakerS;
  if (moving) {
    return queueResult({
      ...base,
      ok: true,
      status: YIELD_QUEUE_STATUS.WAIT,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.CONFLICTING_ACTOR_MOVING,
      released: false,
      breakerEligible: false,
      diagnostic: { code: null, detail: 'a conflicting actor near entry is moving' },
    });
  }
  if (occupying) {
    if (breakerDue) {
      return queueResult({
        ...base,
        ok: true,
        status: YIELD_QUEUE_STATUS.PROCEED,
        action: YIELD_QUEUE_ACTION.QUEUE_BREAKER_RELEASE,
        reason: YIELD_QUEUE_REASON.QUEUE_BREAKER_8S,
        released: true,
        breakerApplied: true,
        breakerEligible: true,
        diagnostic: { code: null, detail: '8 s queue breaker released first arrival; no conflicting actor moving' },
      });
    }
    return queueResult({
      ...base,
      ok: true,
      status: YIELD_QUEUE_STATUS.WAIT,
      action: YIELD_QUEUE_ACTION.HOLD,
      reason: YIELD_QUEUE_REASON.CONFLICTING_ACTOR_OCCUPYING,
      released: false,
      breakerEligible: breakerDue,
      diagnostic: { code: null, detail: 'conflicting actor occupies near entry; queue breaker not due' },
    });
  }
  return queueResult({
    ...base,
    ok: true,
    status: YIELD_QUEUE_STATUS.PROCEED,
    action: YIELD_QUEUE_ACTION.GRANT,
    reason: YIELD_QUEUE_REASON.QUEUE_HEAD_CLEAR,
    released: true,
    breakerApplied: false,
    breakerEligible: false,
    diagnostic: { code: null, detail: 'first arrival clear of conflicting traffic' },
  });
}

function stagnationFailure(tick, detail) {
  return deepFreeze({
    schemaVersion: YIELD_POLICY_VERSION,
    ok: false,
    status: YIELD_RECOVERY_STATE.UNKNOWN,
    reason: YIELD_RECOVERY_REASON.INVALID_INPUT,
    tick: tick ?? null,
    actors: EMPTY,
    deadlockGroups: EMPTY,
    recoveries: EMPTY,
    summary: Object.freeze({
      actors: 0,
      waiting: 0,
      stagnation: 0,
      deadlock: 0,
      blockedNetworkRecoveries: 0,
      queueBreakers: 0,
      deadlockGroups: 0,
      signalProtected: 0,
    }),
    diagnostic: { code: 'INVALID_INPUT', detail },
  });
}

function findStronglyConnectedComponents(ids, edges) {
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlinks = new Map();
  const components = [];

  function strongConnect(start) {
    const work = [{ node: start, edgeIndex: 0 }];
    indices.set(start, index);
    lowlinks.set(start, index);
    index += 1;
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const node = frame.node;
      const nodeEdges = edges.get(node) || EMPTY;
      if (frame.edgeIndex < nodeEdges.length) {
        const next = nodeEdges[frame.edgeIndex];
        frame.edgeIndex += 1;
        if (!indices.has(next)) {
          indices.set(next, index);
          lowlinks.set(next, index);
          index += 1;
          stack.push(next);
          onStack.add(next);
          work.push({ node: next, edgeIndex: 0 });
        } else if (onStack.has(next)) {
          lowlinks.set(node, Math.min(lowlinks.get(node), indices.get(next)));
        }
      } else {
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1].node;
          lowlinks.set(parent, Math.min(lowlinks.get(parent), lowlinks.get(node)));
        }
        if (lowlinks.get(node) === indices.get(node)) {
          const component = [];
          while (true) {
            const member = stack.pop();
            onStack.delete(member);
            component.push(member);
            if (member === node) break;
          }
          component.sort(compareIds);
          if (component.length > 1) components.push(component);
        }
      }
    }
  }

  for (const id of ids) {
    if (!indices.has(id)) strongConnect(id);
  }
  components.sort((a, b) => compareIds(a[0], b[0]));
  return components;
}

/**
 * Detect deadlock cycles and stationary stagnation for yield/STOP/BLOCKED
 * holds, reporting closed recovery recommendations. Signal holds are reported
 * as protected and never released by a breaker; a STOP/YIELD/BLOCKED hold with
 * no leader lasting 45 s stationary is a blocked-network condition. Deadlock
 * cycles designate one arrival for the explicit 8 s queue breaker.
 */
export function evaluateYieldStagnation(input) {
  let keys;
  try {
    keys = ownKeysStrict(input, 'yield stagnation input');
  } catch {
    return stagnationFailure(null, 'input must be a plain object');
  }
  for (const key of keys) {
    if (!STAGNATION_KEYS.includes(key)) return stagnationFailure(input?.tick, `unknown field "${key}"`);
  }
  for (const key of STAGNATION_KEYS) {
    if (!hasOwn(input, key)) return stagnationFailure(input?.tick, `missing field "${key}"`);
  }
  if (input.schemaVersion !== 1 || input.units !== 'SI') {
    return stagnationFailure(input.tick, 'expected schemaVersion 1 / SI');
  }
  if (!isInteger(input.tick)) return stagnationFailure(input?.tick, 'tick invalid');
  const tick = input.tick;
  if (!Array.isArray(input.actors) || input.actors.length > YIELD_POLICY_LIMITS.maxActors) {
    return stagnationFailure(tick, 'actors must be an array within actor bounds');
  }
  const actors = [];
  const actorById = new Map();
  for (let i = 0; i < input.actors.length; i++) {
    const raw = input.actors[i];
    const path = `actors[${i}]`;
    const rawKeys = inspectPlain(raw);
    if (!rawKeys) return stagnationFailure(tick, `${path}: expected a plain object`);
    for (const key of rawKeys) {
      if (!STAGNATION_ACTOR_KEYS.includes(key)) return stagnationFailure(tick, `${path}: unknown field "${key}"`);
    }
    for (const key of STAGNATION_ACTOR_KEYS) {
      if (!hasOwn(raw, key)) return stagnationFailure(tick, `${path}.${key} missing`);
    }
    if (!isBoundedString(raw.vehicleId) || !isInteger(raw.incarnation)) {
      return stagnationFailure(tick, `${path}: invalid identity`);
    }
    if (actorById.has(raw.vehicleId)) return stagnationFailure(tick, `${path}: duplicate vehicleId "${raw.vehicleId}"`);
    if (typeof raw.hold !== 'string' || !HOLD_KIND_SET.has(raw.hold)) {
      return stagnationFailure(tick, `${path}.hold invalid`);
    }
    if (!isFiniteNumber(raw.speedMps) || raw.speedMps < 0 || raw.speedMps > 100) {
      return stagnationFailure(tick, `${path}.speedMps invalid`);
    }
    if (typeof raw.hasLeader !== 'boolean' || typeof raw.signalHold !== 'boolean') {
      return stagnationFailure(tick, `${path}: hasLeader/signalHold must be booleans`);
    }
    if (raw.waitingSinceTick !== null
      && (!isInteger(raw.waitingSinceTick) || raw.waitingSinceTick > tick)) {
      return stagnationFailure(tick, `${path}.waitingSinceTick invalid`);
    }
    if (!Array.isArray(raw.waitingFor) || raw.waitingFor.length > YIELD_POLICY_LIMITS.maxActors) {
      return stagnationFailure(tick, `${path}.waitingFor must be an array within actor bounds`);
    }
    const waitingFor = [];
    const seenWaiting = new Set();
    for (let j = 0; j < raw.waitingFor.length; j++) {
      const target = raw.waitingFor[j];
      if (!isBoundedString(target)) return stagnationFailure(tick, `${path}.waitingFor[${j}] invalid`);
      if (target === raw.vehicleId) return stagnationFailure(tick, `${path}.waitingFor: self dependency`);
      if (seenWaiting.has(target)) return stagnationFailure(tick, `${path}.waitingFor: duplicate "${target}"`);
      seenWaiting.add(target);
      waitingFor.push(target);
    }
    waitingFor.sort(compareIds);
    const actor = {
      vehicleId: raw.vehicleId,
      incarnation: raw.incarnation,
      hold: raw.hold,
      speedMps: cleanZero(raw.speedMps),
      hasLeader: raw.hasLeader,
      signalHold: raw.signalHold,
      waitingSinceTick: raw.waitingSinceTick === null ? null : cleanZero(raw.waitingSinceTick),
      waitingFor: Object.freeze(waitingFor),
      stationary: raw.speedMps <= YIELD_POLICY_DEFAULTS.stationarySpeedMps + 1e-12,
    };
    actors.push(actor);
    actorById.set(actor.vehicleId, actor);
  }
  actors.sort((a, b) => compareIds(a.vehicleId, b.vehicleId));
  for (const actor of actors) {
    for (const target of actor.waitingFor) {
      if (!actorById.has(target)) {
        return stagnationFailure(tick, `actor "${actor.vehicleId}" waits for unknown actor "${target}"`);
      }
    }
  }
  const records = new Map();
  for (const actor of actors) {
    let waitS = null;
    if (actor.hold !== YIELD_HOLD_KIND.NONE && actor.waitingSinceTick !== null) {
      waitS = cleanZero((tick - actor.waitingSinceTick) / TICK_HZ);
    }
    const signalProtected = actor.signalHold || actor.hold === YIELD_HOLD_KIND.SIGNAL;
    let state;
    let reason;
    let action;
    let releaseRecommended = false;
    let recoveryEligible = false;
    if (actor.hold === YIELD_HOLD_KIND.NONE) {
      state = YIELD_RECOVERY_STATE.CLEAR;
      reason = YIELD_RECOVERY_REASON.NOT_WAITING;
      action = YIELD_RECOVERY_ACTION.NONE;
    } else if (!actor.stationary) {
      state = YIELD_RECOVERY_STATE.WAITING;
      reason = YIELD_RECOVERY_REASON.MOVING;
      action = YIELD_RECOVERY_ACTION.WAIT;
    } else if (signalProtected) {
      state = YIELD_RECOVERY_STATE.WAITING;
      reason = YIELD_RECOVERY_REASON.SIGNAL_HOLD;
      action = YIELD_RECOVERY_ACTION.WAIT;
    } else if (waitS === null) {
      state = YIELD_RECOVERY_STATE.WAITING;
      reason = YIELD_RECOVERY_REASON.UNKNOWN_WAIT_DURATION;
      action = YIELD_RECOVERY_ACTION.WAIT;
    } else if (actor.hold !== YIELD_HOLD_KIND.SIGNAL
      && waitS + EPS >= YIELD_POLICY_DEFAULTS.blockedNetworkHoldS
      && !actor.hasLeader) {
      state = YIELD_RECOVERY_STATE.STAGNATION;
      reason = YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S;
      action = YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE;
      releaseRecommended = true;
      recoveryEligible = true;
    } else if (actor.hold !== YIELD_HOLD_KIND.SIGNAL && actor.hasLeader) {
      state = YIELD_RECOVERY_STATE.WAITING;
      reason = YIELD_RECOVERY_REASON.LEADER_HOLD;
      action = YIELD_RECOVERY_ACTION.WAIT;
    } else {
      state = YIELD_RECOVERY_STATE.WAITING;
      reason = YIELD_RECOVERY_REASON.WAITING_FOR_PRIORITY;
      action = YIELD_RECOVERY_ACTION.WAIT;
    }
    records.set(actor.vehicleId, {
      actor,
      waitS,
      signalProtected,
      state,
      reason,
      action,
      releaseRecommended,
      recoveryEligible,
      cycleId: null,
      cycleReleasedVehicleId: null,
    });
  }
  // Build waiting-dependency graph among stationary waiting actors.
  const waitingIds = actors
    .filter((actor) => records.get(actor.vehicleId).state !== YIELD_RECOVERY_STATE.CLEAR
      && actor.stationary
      && records.get(actor.vehicleId).waitS !== null)
    .map((actor) => actor.vehicleId)
    .sort(compareIds);
  const waitingSet = new Set(waitingIds);
  const edges = new Map();
  for (const id of waitingIds) {
    const actor = actorById.get(id);
    const targets = [];
    for (const target of actor.waitingFor) {
      if (!waitingSet.has(target)) continue;
      const targetActor = actorById.get(target);
      if (targetActor.stationary) targets.push(target);
    }
    targets.sort(compareIds);
    edges.set(id, targets);
  }
  const components = findStronglyConnectedComponents(waitingIds, edges);
  const deadlockGroups = [];
  for (const component of components) {
    const groupKey = component.join('\u0000');
    const groupId = `deadlock-${deterministicHash(`${YIELD_POLICY_VERSION}|${groupKey}`)}`;
    const members = component.map((id) => records.get(id));
    const signalProtected = members.some((record) => record.signalProtected);
    const memberIds = Object.freeze(members.map((record) => record.actor.vehicleId));
    let designatedId = null;
    if (!signalProtected) {
      const releaseCandidates = members.filter(
        (record) => record.action !== YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE,
      );
      const pending = releaseCandidates.length > 0 ? releaseCandidates : members;
      pending.sort((a, b) => (
        (b.waitS ?? -1) - (a.waitS ?? -1)
        || compareIds(a.actor.vehicleId, b.actor.vehicleId)
        || a.actor.incarnation - b.actor.incarnation
      ));
      designatedId = pending[0].actor.vehicleId;
    }
    for (const record of members) {
      record.cycleId = groupId;
      if (record.cycleReleasedVehicleId === null) record.cycleReleasedVehicleId = designatedId;
      if (signalProtected) {
        record.state = YIELD_RECOVERY_STATE.DEADLOCK;
        if (record.signalProtected) {
          record.reason = YIELD_RECOVERY_REASON.SIGNAL_HOLD;
        } else {
          record.reason = YIELD_RECOVERY_REASON.DEADLOCK_SIGNAL_PROTECTED;
        }
        record.action = YIELD_RECOVERY_ACTION.WAIT;
        record.releaseRecommended = false;
        record.recoveryEligible = false;
        continue;
      }
      if (record.action === YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE) continue;
      record.state = YIELD_RECOVERY_STATE.DEADLOCK;
      if (record.actor.vehicleId === designatedId) {
        const due = record.waitS !== null
          && record.waitS + EPS >= YIELD_POLICY_DEFAULTS.queueBreakerS;
        if (due) {
          record.action = YIELD_RECOVERY_ACTION.QUEUE_BREAKER;
          record.reason = YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAK_READY;
          record.releaseRecommended = true;
          record.recoveryEligible = true;
        } else {
          record.action = YIELD_RECOVERY_ACTION.WAIT;
          record.reason = YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAKER_NOT_DUE;
          record.releaseRecommended = false;
          record.recoveryEligible = false;
        }
      } else {
        record.action = YIELD_RECOVERY_ACTION.WAIT;
        record.reason = YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_WAITING_BREAK;
        record.releaseRecommended = false;
        record.recoveryEligible = false;
      }
    }
    deadlockGroups.push(Object.freeze({
      groupId,
      vehicleIds: memberIds,
      signalProtected,
      designatedVehicleId: designatedId,
    }));
  }
  deadlockGroups.sort((a, b) => compareIds(a.groupId, b.groupId));
  const actorReports = [];
  const recoveries = [];
  const summary = {
    actors: actors.length,
    waiting: 0,
    stagnation: 0,
    deadlock: 0,
    blockedNetworkRecoveries: 0,
    queueBreakers: 0,
    deadlockGroups: deadlockGroups.length,
    signalProtected: 0,
  };
  for (const actor of actors) {
    const record = records.get(actor.vehicleId);
    if (record.state === YIELD_RECOVERY_STATE.WAITING) summary.waiting += 1;
    else if (record.state === YIELD_RECOVERY_STATE.STAGNATION) summary.stagnation += 1;
    else if (record.state === YIELD_RECOVERY_STATE.DEADLOCK) summary.deadlock += 1;
    if (record.signalProtected) summary.signalProtected += 1;
    actorReports.push(Object.freeze({
      vehicleId: actor.vehicleId,
      incarnation: actor.incarnation,
      hold: actor.hold,
      speedMps: actor.speedMps,
      stationary: actor.stationary,
      hasLeader: actor.hasLeader,
      signalHold: actor.signalHold,
      waitS: record.waitS,
      state: record.state,
      reason: record.reason,
      recoveryAction: record.action,
      recoveryEligible: record.recoveryEligible,
      releaseRecommended: record.releaseRecommended,
      signalProtected: record.signalProtected,
      cycleId: record.cycleId,
      cycleReleasedVehicleId: record.cycleReleasedVehicleId,
      waitingFor: actor.waitingFor,
    }));
    if (record.releaseRecommended) {
      if (record.action === YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE) {
        summary.blockedNetworkRecoveries += 1;
      } else if (record.action === YIELD_RECOVERY_ACTION.QUEUE_BREAKER) {
        summary.queueBreakers += 1;
      }
      recoveries.push(Object.freeze({
        vehicleId: actor.vehicleId,
        incarnation: actor.incarnation,
        action: record.action,
        reason: record.reason,
        state: record.state,
        waitS: record.waitS,
      }));
    }
  }
  actorReports.sort((a, b) => compareIds(a.vehicleId, b.vehicleId) || a.incarnation - b.incarnation);
  recoveries.sort((a, b) => (
    compareIds(a.vehicleId, b.vehicleId)
    || a.incarnation - b.incarnation
    || compareIds(a.action, b.action)
  ));
  let status = YIELD_RECOVERY_STATE.CLEAR;
  if (actorReports.some((actor) => actor.state === YIELD_RECOVERY_STATE.DEADLOCK)) {
    status = YIELD_RECOVERY_STATE.DEADLOCK;
  } else if (actorReports.some((actor) => actor.state === YIELD_RECOVERY_STATE.STAGNATION)) {
    status = YIELD_RECOVERY_STATE.STAGNATION;
  } else if (actorReports.some((actor) => actor.state === YIELD_RECOVERY_STATE.WAITING)) {
    status = YIELD_RECOVERY_STATE.WAITING;
  }
  let primaryReason = YIELD_RECOVERY_REASON.OK;
  if (status === YIELD_RECOVERY_STATE.WAITING) primaryReason = YIELD_RECOVERY_REASON.WAITING_FOR_PRIORITY;
  else if (status === YIELD_RECOVERY_STATE.STAGNATION) primaryReason = YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S;
  else if (status === YIELD_RECOVERY_STATE.DEADLOCK) primaryReason = YIELD_RECOVERY_REASON.DEADLOCK_CYCLE;
  return deepFreeze({
    schemaVersion: YIELD_POLICY_VERSION,
    ok: true,
    status,
    reason: primaryReason,
    tick,
    actors: Object.freeze(actorReports),
    deadlockGroups: Object.freeze(deadlockGroups),
    recoveries: Object.freeze(recoveries),
    summary: Object.freeze(summary),
    diagnostic: { code: null, detail: null },
  });
}
