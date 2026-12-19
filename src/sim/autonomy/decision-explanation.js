/**
 * Immutable decision explanations and bounded per-actor cache (PBI 307,
 * AUTOPILOT.md §8.1).
 *
 * Contract:
 * - `explainDecision(input)` builds and returns a deeply frozen immutable
 *   `055-decision-explanation-v1` record from detached scalars only. Input is
 *   `{ sessionId, worldEpoch, actor, decisionTick, behavior, reasons, action,
 *   targets, influences }`; `behavior` carries `{ state, reason,
 *   previousState, transitioned, sourceTick, profileVersionId }`; `reasons` is
 *   ordered 1..16 unique closed behavior reason codes whose last entry equals
 *   `behavior.reason`; `action` is a closed policy action token or `null`;
 *   `targets` is 1..32 uniquely named `{ name, value }` entries; `influences` is
 *   0..32 `{ key, value, implemented: true }` entries for consumed catalog keys
 *   that the PBI 293 capability registry marks implemented. Unknown or
 *   unimplemented keys (including reserved R keys such as
 *   `speed_delta_arterial`) are rejected before output; null influence values
 *   are dropped after the key gate. The output holds no input references,
 *   reports `retainedHistory: 0` and is deeply frozen.
 * - `explainDecisionWithCost(input)` returns `{ explanation, cost }` with
 *   deterministic work-unit accounting (`workUnits`, `fields`, `reasons`,
 *   `targets`, `influences`, `bytes`) bounded by
 *   `DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision` and by the
 *   `maxExplanationBytes` payload ceiling. Cost is pure CPU counting, never a
 *   wall-clock measurement.
 * - `createDecisionExplainer(scope)` owns a bounded per-actor current store
 *   (`scope = { sessionId, worldEpoch }`): `setActors` (<= 110 dense actors
 *   `{ id, incarnation, authority? }`), `capture` (strictly advancing
 *   decision tick per actor, AUTO authority only), `read` (nullable),
 *   `view` (explicit present/absent union with literal `NO_DECISION` when no
 *   decision exists yet, after invalidation or during `MANUAL`/`LEARNING`),
 *   `reset` (strictly increasing world epoch), `dispose` (idempotent) and
 *   `stats`. The decision cache is bounded by `maxActors` * payload ceiling
 *   within `maxCacheBytes`; the cost sample window is a fixed 600-entry ring
 *   with constant capture cost and no tick loop over history.
 * - Closed error codes are exposed as `DECISION_EXPLANATION_CODES` and thrown
 *   as `DecisionExplanationError` with `.code`.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timer, network or unseeded randomness; inputs are never mutated; output
 * records, cost samples and stats are frozen; `retainedHistory` is literal 0.
 * Exports: `explainDecision()`, `explainDecisionWithCost()`,
 * `createDecisionExplainer()`, `DecisionExplanationError()`,
 * `DECISION_EXPLANATION_VERSION`, `DECISION_EXPLANATION_SCHEMA_VERSION`,
 * `DECISION_EXPLANATION_LIMITS`, `DECISION_EXPLANATION_CODES`,
 * `DECISION_EXPLANATION_ACTIONS`, `NO_DECISION`.
 */
import {
  BEHAVIOR_ALLOWED_REASONS,
  BEHAVIOR_REASONS,
  BEHAVIOR_STATES,
} from './behavior-fsm.js';
import { AUTHORITY_REENTRY_ACTION, BLOCKED_RECOVERY_ACTION } from './blocked-recovery.js';
import { LANE_CHANGE_ACTION } from './lane-change.js';
import { SIGNAL_POLICY_ACTION } from './signal-policy.js';
import { STOP_POLICY_ACTION } from './stop-policy.js';
import { YIELD_POLICY_STATUS, YIELD_QUEUE_ACTION, YIELD_RECOVERY_ACTION } from './yield-policy.js';
import { ACCESS_CLASSES } from './semantic-map.js';
import {
  hasParameter,
  isParameterImplemented,
  isV1ParameterKey,
  validateParameterValue,
} from '../parameters.js';
import { validateParameterValueV2 } from '../parameters-v2.js';
import {
  V2_CONTEXT_ACTIONS,
  V2_CONTEXT_REASONS,
  V2_CONTEXT_REASON_ALLOWED_STATES,
  isV2ContextPolicyKey,
} from './v2-policy-keys.js';

export const DECISION_EXPLANATION_VERSION = '055-decision-explanation-v1';
export const DECISION_EXPLANATION_SCHEMA_VERSION = DECISION_EXPLANATION_VERSION;
export const NO_DECISION = 'NO_DECISION';

export const DECISION_EXPLANATION_LIMITS = Object.freeze({
  maxActors: 110,
  maxReasons: 16,
  maxTargets: 32,
  maxInfluences: 32,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxKeyLength: 256,
  maxTargetStringLength: 1024,
  maxTargetArrayLength: 16,
  maxWorkUnitsPerDecision: 2048,
  maxExplanationBytes: 32 * 1024,
  maxCacheBytes: 4 * 1024 * 1024,
  maxCostSamples: 600,
  maxCostSampleBytes: 10 * 1024,
  sampleRecordBytes: 16,
});

export const DECISION_EXPLANATION_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_SESSION: 'INVALID_SESSION',
  INVALID_EPOCH: 'INVALID_EPOCH',
  INVALID_ACTOR: 'INVALID_ACTOR',
  ACTOR_MISMATCH: 'ACTOR_MISMATCH',
  UNKNOWN_ACTOR: 'UNKNOWN_ACTOR',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  INVALID_TICK: 'INVALID_TICK',
  TICK_NOT_ADVANCING: 'TICK_NOT_ADVANCING',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  INVALID_BEHAVIOR: 'INVALID_BEHAVIOR',
  INVALID_REASON: 'INVALID_REASON',
  DUPLICATE_REASON: 'DUPLICATE_REASON',
  REASON_MISMATCH: 'REASON_MISMATCH',
  INVALID_ACTION: 'INVALID_ACTION',
  INVALID_TARGET: 'INVALID_TARGET',
  DUPLICATE_TARGET: 'DUPLICATE_TARGET',
  TARGET_LIMIT: 'TARGET_LIMIT',
  INVALID_INFLUENCE: 'INVALID_INFLUENCE',
  DUPLICATE_INFLUENCE: 'DUPLICATE_INFLUENCE',
  INFLUENCE_LIMIT: 'INFLUENCE_LIMIT',
  INFLUENCE_NOT_IMPLEMENTED: 'INFLUENCE_NOT_IMPLEMENTED',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  UNIMPLEMENTED_KEY: 'UNIMPLEMENTED_KEY',
  INVALID_INFLUENCE_VALUE: 'INVALID_INFLUENCE_VALUE',
  EXPLANATION_LIMIT: 'EXPLANATION_LIMIT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  EPOCH_NOT_ADVANCING: 'EPOCH_NOT_ADVANCING',
  CACHE_LIMIT: 'CACHE_LIMIT',
  DISPOSED: 'DISPOSED',
});

const ACTION_TOKENS = new Set([
  ...BEHAVIOR_STATES,
  ...Object.values(BLOCKED_RECOVERY_ACTION),
  ...Object.values(AUTHORITY_REENTRY_ACTION),
  ...Object.values(LANE_CHANGE_ACTION),
  ...Object.values(SIGNAL_POLICY_ACTION),
  ...Object.values(STOP_POLICY_ACTION),
  ...Object.values(YIELD_POLICY_STATUS),
  ...Object.values(YIELD_QUEUE_ACTION),
  ...Object.values(YIELD_RECOVERY_ACTION),
  ...Object.values(V2_CONTEXT_ACTIONS),
]);
export const DECISION_EXPLANATION_ACTIONS = Object.freeze([...ACTION_TOKENS].sort());

const INPUT_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'actor', 'decisionTick', 'behavior',
  'reasons', 'action', 'targets', 'influences',
]);
const ACTOR_KEYS = Object.freeze(['id', 'incarnation', 'access']);
const ACTOR_REQUIRED_KEYS = Object.freeze(['id', 'incarnation']);
const BEHAVIOR_KEYS = Object.freeze([
  'state', 'reason', 'previousState', 'transitioned', 'sourceTick', 'profileVersionId',
]);
const TARGET_KEYS = Object.freeze(['name', 'value']);
const INFLUENCE_KEYS = Object.freeze(['key', 'value', 'implemented']);
const SCOPE_KEYS = Object.freeze(['sessionId', 'worldEpoch']);
const ACTOR_INPUT_KEYS = Object.freeze(['id', 'incarnation', 'authority']);
const AUTHORITY_SET = new Set(['AUTO', 'MANUAL', 'LEARNING']);
const ACCESS_SET = new Set(ACCESS_CLASSES);
const STATE_SET = new Set(BEHAVIOR_STATES);
const REASON_SET = new Set([...BEHAVIOR_REASONS, ...Object.values(V2_CONTEXT_REASONS)]);
function isAllowedReasonForState(state, reason) {
  return BEHAVIOR_ALLOWED_REASONS[state].includes(reason)
    || (V2_CONTEXT_REASON_ALLOWED_STATES[state] && V2_CONTEXT_REASON_ALLOWED_STATES[state].includes(reason));
}
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

export class DecisionExplanationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'DecisionExplanationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new DecisionExplanationError(code, message);
}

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

function ownKeysStrict(object, path, code = DECISION_EXPLANATION_CODES.INVALID_INPUT) {
  const keys = inspectPlain(object);
  if (keys === null) fail(code, `${path}: expected a plain data object`);
  return keys;
}

function checkKeys(object, allowed, path, code = DECISION_EXPLANATION_CODES.UNKNOWN_FIELD) {
  const keys = ownKeysStrict(object, path, DECISION_EXPLANATION_CODES.INVALID_INPUT);
  for (const key of keys) {
    if (!allowed.includes(key)) fail(code, `${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireKeys(object, required, path, code = DECISION_EXPLANATION_CODES.MISSING_FIELD) {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      fail(code, `${path}.${key}: missing required field`);
    }
  }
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

function isBoundedString(value, maxLength = DECISION_EXPLANATION_LIMITS.maxIdLength) {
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

function cloneTargetScalar(raw, path, cost) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `${path}: number must be finite`);
    cost.workUnits += 1;
    return cleanZero(raw);
  }
  if (typeof raw === 'boolean') {
    cost.workUnits += 1;
    return raw;
  }
  if (typeof raw === 'string') {
    if (!isBoundedString(raw, DECISION_EXPLANATION_LIMITS.maxTargetStringLength)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `${path}: string is empty, invalid or too long`);
    }
    cost.workUnits += 1;
    return raw;
  }
  fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `${path}: expected a finite number, boolean, bounded string or array`);
}

function cloneTargetValue(raw, path, cost) {
  if (Array.isArray(raw)) {
    if (raw.length > DECISION_EXPLANATION_LIMITS.maxTargetArrayLength) {
      fail(
        DECISION_EXPLANATION_CODES.TARGET_LIMIT,
        `${path}: array exceeds ${DECISION_EXPLANATION_LIMITS.maxTargetArrayLength} entries`,
      );
    }
    const out = [];
    for (let index = 0; index < raw.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(raw, index)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `${path}[${index}]: dense array required`);
      }
      const item = raw[index];
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        out.push(cloneTargetScalar(item, `${path}[${index}]`, cost));
      } else {
        fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `${path}[${index}]: expected a scalar primitive`);
      }
    }
    cost.workUnits += 1;
    return Object.freeze(out);
  }
  return cloneTargetScalar(raw, path, cost);
}

function normalizeActor(raw, cost, code = DECISION_EXPLANATION_CODES.INVALID_ACTOR) {
  const keys = inspectPlain(raw);
  if (!keys) fail(code, 'actor: expected a plain object');
  for (const key of keys) {
    if (!ACTOR_KEYS.includes(key)) fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `actor: unknown field "${key}"`);
  }
  requireKeys(raw, ACTOR_REQUIRED_KEYS, 'actor', DECISION_EXPLANATION_CODES.MISSING_FIELD);
  if (!isBoundedString(raw.id)) fail(code, 'actor.id: expected a bounded identifier');
  if (!isInteger(raw.incarnation)) fail(code, 'actor.incarnation: expected a non-negative integer');
  cost.workUnits += 2;
  let access;
  if (Object.prototype.hasOwnProperty.call(raw, 'access')) {
    if (typeof raw.access !== 'string' || !ACCESS_SET.has(raw.access)) {
      fail(code, 'actor.access: expected CIVIL or TAXI');
    }
    access = raw.access;
    cost.workUnits += 1;
  }
  return access === undefined
    ? { id: raw.id, incarnation: cleanZero(raw.incarnation) }
    : { id: raw.id, incarnation: cleanZero(raw.incarnation), access };
}

function normalizeBehavior(raw, decisionTick, cost) {
  const keys = inspectPlain(raw);
  if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior: expected a plain object');
  for (const key of keys) {
    if (!BEHAVIOR_KEYS.includes(key)) {
      fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `behavior: unknown field "${key}"`);
    }
  }
  requireKeys(raw, BEHAVIOR_KEYS, 'behavior', DECISION_EXPLANATION_CODES.MISSING_FIELD);
  if (typeof raw.state !== 'string' || !STATE_SET.has(raw.state)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.state: unknown behavior state');
  }
  if (typeof raw.reason !== 'string' || !REASON_SET.has(raw.reason)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_REASON, 'behavior.reason: unknown behavior reason');
  }
  if (!isAllowedReasonForState(raw.state, raw.reason)) {
    fail(
      DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR,
      `behavior.reason: "${raw.reason}" is not allowed for state "${raw.state}"`,
    );
  }
  let previousState = null;
  if (raw.previousState !== null) {
    if (typeof raw.previousState !== 'string' || !STATE_SET.has(raw.previousState)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.previousState: expected null or a behavior state');
    }
    previousState = raw.previousState;
  }
  if (typeof raw.transitioned !== 'boolean') {
    fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.transitioned: expected a boolean');
  }
  if (raw.transitioned !== (previousState !== raw.state)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.transitioned: inconsistent with previousState/state');
  }
  let sourceTick = null;
  if (raw.sourceTick !== null) {
    if (!isInteger(raw.sourceTick)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.sourceTick: expected null or a non-negative integer');
    }
    sourceTick = cleanZero(raw.sourceTick);
  }
  let profileVersionId = null;
  if (raw.profileVersionId !== null) {
    if (!isBoundedString(raw.profileVersionId, DECISION_EXPLANATION_LIMITS.maxProfileVersionLength)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR, 'behavior.profileVersionId: invalid');
    }
    profileVersionId = raw.profileVersionId;
  }
  cost.workUnits += BEHAVIOR_KEYS.length + 2;
  return {
    state: raw.state,
    reason: raw.reason,
    previousState,
    transitioned: raw.transitioned,
    sourceTick,
    profileVersionId,
  };
}

function normalizeReasons(raw, behaviorReason, cost) {
  if (!Array.isArray(raw)) fail(DECISION_EXPLANATION_CODES.INVALID_REASON, 'reasons: expected an array');
  if (raw.length < 1 || raw.length > DECISION_EXPLANATION_LIMITS.maxReasons) {
    fail(
      DECISION_EXPLANATION_CODES.INVALID_REASON,
      `reasons: expected 1..${DECISION_EXPLANATION_LIMITS.maxReasons} entries`,
    );
  }
  const out = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_REASON, `reasons[${index}]: dense array required`);
    }
    const reason = raw[index];
    if (typeof reason !== 'string' || !REASON_SET.has(reason)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_REASON, `reasons[${index}]: unknown behavior reason`);
    }
    if (seen.has(reason)) {
      fail(DECISION_EXPLANATION_CODES.DUPLICATE_REASON, `reasons[${index}]: duplicate "${reason}"`);
    }
    seen.add(reason);
    out.push(reason);
    cost.workUnits += 2;
  }
  if (out[out.length - 1] !== behaviorReason) {
    fail(
      DECISION_EXPLANATION_CODES.REASON_MISMATCH,
      `reasons: last entry must equal behavior.reason "${behaviorReason}"`,
    );
  }
  return Object.freeze(out);
}

function normalizeAction(raw, cost) {
  if (raw === null) {
    cost.workUnits += 1;
    return null;
  }
  if (typeof raw !== 'string' || !ACTION_TOKENS.has(raw)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_ACTION, 'action: expected a closed policy action token or null');
  }
  cost.workUnits += 1;
  return raw;
}

function normalizeTargets(raw, cost) {
  if (!Array.isArray(raw)) fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, 'targets: expected an array');
  if (raw.length < 1 || raw.length > DECISION_EXPLANATION_LIMITS.maxTargets) {
    fail(
      DECISION_EXPLANATION_CODES.TARGET_LIMIT,
      `targets: expected 1..${DECISION_EXPLANATION_LIMITS.maxTargets} entries`,
    );
  }
  const out = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `targets[${index}]: dense array required`);
    }
    const entry = raw[index];
    const keys = inspectPlain(entry);
    if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `targets[${index}]: expected a plain object`);
    for (const key of keys) {
      if (!TARGET_KEYS.includes(key)) {
        fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `targets[${index}]: unknown field "${key}"`);
      }
    }
    requireKeys(entry, TARGET_KEYS, `targets[${index}]`, DECISION_EXPLANATION_CODES.MISSING_FIELD);
    if (!isBoundedString(entry.name, DECISION_EXPLANATION_LIMITS.maxIdLength)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_TARGET, `targets[${index}].name: invalid target name`);
    }
    if (seen.has(entry.name)) {
      fail(DECISION_EXPLANATION_CODES.DUPLICATE_TARGET, `targets[${index}].name: duplicate "${entry.name}"`);
    }
    seen.add(entry.name);
    cost.workUnits += 2;
    const value = cloneTargetValue(entry.value, `targets[${index}].value`, cost);
    out.push(Object.freeze({ name: entry.name, value }));
  }
  return Object.freeze(out);
}

function normalizeInfluences(raw, cost) {
  if (!Array.isArray(raw)) fail(DECISION_EXPLANATION_CODES.INVALID_INFLUENCE, 'influences: expected an array');
  if (raw.length > DECISION_EXPLANATION_LIMITS.maxInfluences) {
    fail(
      DECISION_EXPLANATION_CODES.INFLUENCE_LIMIT,
      `influences: exceeds ${DECISION_EXPLANATION_LIMITS.maxInfluences} entries`,
    );
  }
  const out = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_INFLUENCE, `influences[${index}]: dense array required`);
    }
    const entry = raw[index];
    const keys = inspectPlain(entry);
    if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_INFLUENCE, `influences[${index}]: expected a plain object`);
    for (const key of keys) {
      if (!INFLUENCE_KEYS.includes(key)) {
        fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `influences[${index}]: unknown field "${key}"`);
      }
    }
    requireKeys(entry, INFLUENCE_KEYS, `influences[${index}]`, DECISION_EXPLANATION_CODES.MISSING_FIELD);
    if (typeof entry.implemented !== 'boolean') {
      fail(DECISION_EXPLANATION_CODES.INVALID_INFLUENCE, `influences[${index}].implemented: expected true`);
    }
    if (entry.implemented !== true) {
      fail(
        DECISION_EXPLANATION_CODES.INFLUENCE_NOT_IMPLEMENTED,
        `influences[${index}].implemented: only implemented registry keys are allowed`,
      );
    }
    if (!isBoundedString(entry.key, DECISION_EXPLANATION_LIMITS.maxKeyLength)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_INFLUENCE, `influences[${index}].key: invalid key`);
    }
    if (isV2ContextPolicyKey(entry.key)) {
      cost.workUnits += 4;
      if (entry.value === null) continue;
      const checkedV2 = validateParameterValueV2(entry.key, entry.value);
      if (!checkedV2.ok) {
        fail(
          DECISION_EXPLANATION_CODES.INVALID_INFLUENCE_VALUE,
          `influences[${index}].value: ${checkedV2.reason}`,
        );
      }
      if (seen.has(entry.key)) {
        fail(DECISION_EXPLANATION_CODES.DUPLICATE_INFLUENCE, `influences[${index}].key: duplicate "${entry.key}"`);
      }
      seen.add(entry.key);
      cost.workUnits += 1;
      out.push(Object.freeze({ key: entry.key, value: cleanZero(checkedV2.value), implemented: true }));
      continue;
    }
    if (!isV1ParameterKey(entry.key)) {
      if (hasParameter(entry.key)) {
        fail(
          DECISION_EXPLANATION_CODES.UNIMPLEMENTED_KEY,
          `influences[${index}].key: "${entry.key}" is not implemented`,
        );
      }
      fail(
        DECISION_EXPLANATION_CODES.KEY_UNKNOWN,
        `influences[${index}].key: unknown parameter "${entry.key}"`,
      );
    }
    if (!isParameterImplemented(entry.key)) {
      fail(
        DECISION_EXPLANATION_CODES.UNIMPLEMENTED_KEY,
        `influences[${index}].key: "${entry.key}" is not marked implemented`,
      );
    }
    cost.workUnits += 4;
    if (entry.value === null) continue;
    const checked = validateParameterValue(entry.key, entry.value);
    if (!checked.ok) {
      fail(
        DECISION_EXPLANATION_CODES.INVALID_INFLUENCE_VALUE,
        `influences[${index}].value: ${checked.reason}`,
      );
    }
    if (seen.has(entry.key)) {
      fail(DECISION_EXPLANATION_CODES.DUPLICATE_INFLUENCE, `influences[${index}].key: duplicate "${entry.key}"`);
    }
    seen.add(entry.key);
    cost.workUnits += 1;
    out.push(Object.freeze({ key: entry.key, value: cleanZero(checked.value), implemented: true }));
  }
  return Object.freeze(out);
}

function buildDecisionExplanation(input) {
  const keys = inspectPlain(input);
  if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_INPUT, 'input: expected a plain data object');
  for (const key of keys) {
    if (!INPUT_KEYS.includes(key)) fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `input: unknown field "${key}"`);
  }
  requireKeys(input, INPUT_KEYS, 'input', DECISION_EXPLANATION_CODES.MISSING_FIELD);
  const cost = {
    workUnits: 0,
    fields: 0,
    reasons: 0,
    targets: 0,
    influences: 0,
    bytes: 0,
  };
  if (!isBoundedString(input.sessionId)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_SESSION, 'sessionId: expected a bounded non-empty string');
  }
  if (!isInteger(input.worldEpoch)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_EPOCH, 'worldEpoch: expected a non-negative integer');
  }
  if (!isInteger(input.decisionTick)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_TICK, 'decisionTick: expected a non-negative integer');
  }
  cost.workUnits += 3;
  cost.fields += 3;

  const actor = normalizeActor(input.actor, cost);
  const behavior = normalizeBehavior(input.behavior, input.decisionTick, cost);
  const reasons = normalizeReasons(input.reasons, behavior.reason, cost);
  const action = normalizeAction(input.action, cost);
  const targets = normalizeTargets(input.targets, cost);
  const influences = normalizeInfluences(input.influences, cost);
  cost.workUnits += 12;
  cost.fields += 6;
  cost.reasons = reasons.length;
  cost.targets = targets.length;
  cost.influences = influences.length;

  const explanation = deepFreeze({
    schemaVersion: DECISION_EXPLANATION_VERSION,
    sessionId: input.sessionId,
    worldEpoch: cleanZero(input.worldEpoch),
    actor,
    decisionTick: cleanZero(input.decisionTick),
    behavior,
    reasons,
    action,
    targets,
    influences,
    retainedHistory: 0,
  });
  const bytes = JSON.stringify(explanation).length * 2;
  cost.bytes = bytes;
  cost.workUnits += 2;
  if (workExceedsLimit(cost.workUnits)) {
    fail(
      DECISION_EXPLANATION_CODES.EXPLANATION_LIMIT,
      `explanation work units ${cost.workUnits} exceed ${DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision}`,
    );
  }
  if (bytes > DECISION_EXPLANATION_LIMITS.maxExplanationBytes) {
    fail(
      DECISION_EXPLANATION_CODES.EXPLANATION_LIMIT,
      `explanation payload ${bytes} bytes exceeds ${DECISION_EXPLANATION_LIMITS.maxExplanationBytes}`,
    );
  }
  return {
    explanation,
    cost: deepFreeze(cost),
  };
}

function workExceedsLimit(workUnits) {
  return workUnits > DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision;
}

/**
 * Build a deeply frozen immutable decision explanation record. Throws
 * `DecisionExplanationError` with a closed `.code` on invalid input,
 * unimplemented/unknown influence keys, invented reasons or size limits.
 */
export function explainDecision(input) {
  return buildDecisionExplanation(input).explanation;
}

/**
 * Build a decision explanation together with deterministic work-unit cost.
 */
export function explainDecisionWithCost(input) {
  const built = buildDecisionExplanation(input);
  return deepFreeze({ explanation: built.explanation, cost: built.cost });
}

function requireBoundedId(value, path) {
  if (!isBoundedString(value)) fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `${path}: invalid identifier`);
  return value;
}

/**
 * Create a bounded per-actor explanation current store with explicit
 * NO_DECISION views, epoch reset, idempotent disposal and deterministic cost
 * sample stats.
 */
export function createDecisionExplainer(scopeInput) {
  const scopeKeys = inspectPlain(scopeInput);
  if (!scopeKeys) fail(DECISION_EXPLANATION_CODES.INVALID_INPUT, 'scope: expected a plain object');
  for (const key of scopeKeys) {
    if (!SCOPE_KEYS.includes(key)) fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `scope: unknown field "${key}"`);
  }
  requireKeys(scopeInput, SCOPE_KEYS, 'scope', DECISION_EXPLANATION_CODES.MISSING_FIELD);
  if (!isBoundedString(scopeInput.sessionId)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_SESSION, 'scope.sessionId: invalid');
  }
  if (!isInteger(scopeInput.worldEpoch)) {
    fail(DECISION_EXPLANATION_CODES.INVALID_EPOCH, 'scope.worldEpoch: expected a non-negative integer');
  }
  const sessionId = scopeInput.sessionId;
  let worldEpoch = cleanZero(scopeInput.worldEpoch);
  let disposed = false;

  const actors = new Map();
  const current = new Map();
  const lastCaptureTick = new Map();
  const maxIncarnationById = new Map();
  let globalLastTick = null;
  let cacheBytes = 0;
  let sampleHead = 0;
  let sampleCount = 0;
  const sampleWork = new Array(DECISION_EXPLANATION_LIMITS.maxCostSamples).fill(0);
  const sampleTicks = new Array(DECISION_EXPLANATION_LIMITS.maxCostSamples).fill(0);
  const counters = {
    setActorsCalls: 0,
    captures: 0,
    rejected: 0,
    resets: 0,
    totalWorkUnits: 0,
  };

  function assertActive() {
    if (disposed) fail(DECISION_EXPLANATION_CODES.DISPOSED, 'decision explainer has been disposed');
  }

  function pushCostSample(workUnits, decisionTick) {
    if (sampleCount < DECISION_EXPLANATION_LIMITS.maxCostSamples) {
      const index = (sampleHead + sampleCount) % DECISION_EXPLANATION_LIMITS.maxCostSamples;
      sampleWork[index] = workUnits;
      sampleTicks[index] = decisionTick;
      sampleCount += 1;
      return;
    }
    sampleWork[sampleHead] = workUnits;
    sampleTicks[sampleHead] = decisionTick;
    sampleHead = (sampleHead + 1) % DECISION_EXPLANATION_LIMITS.maxCostSamples;
  }

  function clearCurrent() {
    const cleared = current.size;
    current.clear();
    cacheBytes = 0;
    return cleared;
  }

  function clearSamples() {
    sampleHead = 0;
    sampleCount = 0;
  }

  function stats() {
    const values = [];
    let totalWork = 0;
    for (let index = 0; index < sampleCount; index++) {
      const work = sampleWork[(sampleHead + index) % DECISION_EXPLANATION_LIMITS.maxCostSamples];
      values.push(work);
      totalWork += work;
    }
    const sorted = values.slice().sort((a, b) => a - b);
    const maxWorkUnits = sorted.length ? sorted[sorted.length - 1] : 0;
    const p95Index = sorted.length ? Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1) : 0;
    const p95WorkUnits = sorted.length ? sorted[p95Index] : 0;
    const lastWorkUnits = sampleCount
      ? sampleWork[(sampleHead + sampleCount - 1) % DECISION_EXPLANATION_LIMITS.maxCostSamples]
      : 0;
    const sampleBytes = sampleCount * DECISION_EXPLANATION_LIMITS.sampleRecordBytes;
    return deepFreeze({
      sessionId,
      worldEpoch,
      disposed,
      actors: actors.size,
      cachedDecisions: current.size,
      setActorsCalls: counters.setActorsCalls,
      captures: counters.captures,
      rejected: counters.rejected,
      resets: counters.resets,
      cacheBytes,
      maxCacheBytes: DECISION_EXPLANATION_LIMITS.maxCacheBytes,
      withinMemory: cacheBytes <= DECISION_EXPLANATION_LIMITS.maxCacheBytes,
      costSamples: sampleCount,
      maxCostSamples: DECISION_EXPLANATION_LIMITS.maxCostSamples,
      sampleBytes,
      maxSampleBytes: DECISION_EXPLANATION_LIMITS.maxCostSampleBytes,
      withinSampleMemory: sampleBytes <= DECISION_EXPLANATION_LIMITS.maxCostSampleBytes,
      lastWorkUnits,
      maxWorkUnits,
      p95WorkUnits,
      totalWorkUnits: counters.totalWorkUnits,
      windowWorkUnits: totalWork,
      costBudgetWorkUnits: DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision,
      withinCostBudget: maxWorkUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision,
    });
  }

  function setActors(actorInputs) {
    assertActive();
    if (!Array.isArray(actorInputs)) {
      fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, 'setActors: expected an array of dense actors');
    }
    if (actorInputs.length > DECISION_EXPLANATION_LIMITS.maxActors) {
      fail(
        DECISION_EXPLANATION_CODES.ACTOR_LIMIT,
        `setActors: exceeds ${DECISION_EXPLANATION_LIMITS.maxActors} dense actors`,
      );
    }
    const next = new Map();
    for (let index = 0; index < actorInputs.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(actorInputs, index)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `setActors[${index}]: dense array required`);
      }
      const raw = actorInputs[index];
      const keys = inspectPlain(raw);
      if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `setActors[${index}]: expected a plain object`);
      for (const key of keys) {
        if (!ACTOR_INPUT_KEYS.includes(key)) {
          fail(DECISION_EXPLANATION_CODES.UNKNOWN_FIELD, `setActors[${index}]: unknown field "${key}"`);
        }
      }
      requireKeys(raw, ['id', 'incarnation'], `setActors[${index}]`, DECISION_EXPLANATION_CODES.MISSING_FIELD);
      requireBoundedId(raw.id, `setActors[${index}].id`);
      if (!isInteger(raw.incarnation)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `setActors[${index}].incarnation: invalid`);
      }
      let authority = 'AUTO';
      if (Object.prototype.hasOwnProperty.call(raw, 'authority')) {
        if (typeof raw.authority !== 'string' || !AUTHORITY_SET.has(raw.authority)) {
          fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `setActors[${index}].authority: invalid`);
        }
        authority = raw.authority;
      }
      if (next.has(raw.id)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, `setActors[${index}].id: duplicate "${raw.id}"`);
      }
      const incarnation = cleanZero(raw.incarnation);
      const knownMax = maxIncarnationById.get(raw.id);
      if (knownMax !== undefined && incarnation < knownMax) {
        fail(
          DECISION_EXPLANATION_CODES.INVALID_ACTOR,
          `setActors[${index}].incarnation: stale incarnation ${incarnation} < ${knownMax}`,
        );
      }
      next.set(raw.id, { id: raw.id, incarnation, authority });
    }
    for (const id of [...current.keys()]) {
      const nextActor = next.get(id);
      const record = current.get(id);
      if (!nextActor || nextActor.incarnation !== record.incarnation || nextActor.authority !== 'AUTO') {
        cacheBytes -= record.bytes;
        current.delete(id);
      }
    }
    for (const id of [...lastCaptureTick.keys()]) {
      if (!next.has(id)) lastCaptureTick.delete(id);
    }
    for (const [id, actor] of actors) {
      const nextActor = next.get(id);
      if (!nextActor || nextActor.incarnation !== actor.incarnation) {
        lastCaptureTick.delete(id);
      }
    }
    actors.clear();
    for (const [id, actor] of next) {
      actors.set(id, actor);
      const knownMax = maxIncarnationById.get(id);
      if (knownMax === undefined || actor.incarnation > knownMax) {
        maxIncarnationById.set(id, actor.incarnation);
      }
    }
    if (cacheBytes !== [...current.values()].reduce((sum, record) => sum + record.bytes, 0)) {
      cacheBytes = [...current.values()].reduce((sum, record) => sum + record.bytes, 0);
    }
    counters.setActorsCalls += 1;
    return deepFreeze({ ok: true, actors: actors.size });
  }

  function capture(input) {
    assertActive();
    try {
      const keys = inspectPlain(input);
      if (!keys) fail(DECISION_EXPLANATION_CODES.INVALID_INPUT, 'capture: expected a plain object');
      if (input.sessionId !== sessionId || input.worldEpoch !== worldEpoch) {
        fail(DECISION_EXPLANATION_CODES.SCOPE_MISMATCH, 'capture: input does not match explainer scope');
      }
      const actorRaw = input.actor;
      const actorKeys = inspectPlain(actorRaw);
      if (!actorKeys || !isBoundedString(actorRaw.id) || !isInteger(actorRaw.incarnation)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_ACTOR, 'capture.actor: invalid identity');
      }
      const registered = actors.get(actorRaw.id);
      if (!registered) {
        fail(DECISION_EXPLANATION_CODES.UNKNOWN_ACTOR, `capture.actor: unknown actor "${actorRaw.id}"`);
      }
      if (registered.incarnation !== cleanZero(actorRaw.incarnation)) {
        fail(DECISION_EXPLANATION_CODES.ACTOR_MISMATCH, 'capture.actor: incarnation mismatch');
      }
      if (registered.authority !== 'AUTO') {
        fail(
          DECISION_EXPLANATION_CODES.AUTHORITY_NOT_AUTO,
          `capture.actor: authority is ${registered.authority}`,
        );
      }
      if (!isInteger(input.decisionTick)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_TICK, 'capture.decisionTick: invalid');
      }
      const decisionTick = cleanZero(input.decisionTick);
      const last = lastCaptureTick.get(actorRaw.id);
      if (last !== undefined && decisionTick <= last) {
        fail(
          DECISION_EXPLANATION_CODES.TICK_NOT_ADVANCING,
          `capture.decisionTick: ${decisionTick} must be strictly greater than ${last}`,
        );
      }
      if (globalLastTick !== null && decisionTick < globalLastTick) {
        fail(
          DECISION_EXPLANATION_CODES.TICK_NOT_ADVANCING,
          `capture.decisionTick: ${decisionTick} regresses global tick ${globalLastTick}`,
        );
      }
      const built = buildDecisionExplanation(input);
      const record = {
        explanation: built.explanation,
        incarnation: registered.incarnation,
        decisionTick,
        bytes: built.cost.bytes,
      };
      const previous = current.get(actorRaw.id);
      const nextCacheBytes = cacheBytes - (previous ? previous.bytes : 0) + record.bytes;
      if (nextCacheBytes > DECISION_EXPLANATION_LIMITS.maxCacheBytes) {
        fail(DECISION_EXPLANATION_CODES.CACHE_LIMIT, 'capture: cache memory budget exceeded');
      }
      current.set(actorRaw.id, record);
      cacheBytes = nextCacheBytes;
      lastCaptureTick.set(actorRaw.id, decisionTick);
      if (globalLastTick === null || decisionTick > globalLastTick) globalLastTick = decisionTick;
      pushCostSample(built.cost.workUnits, decisionTick);
      counters.captures += 1;
      counters.totalWorkUnits += built.cost.workUnits;
      return built.explanation;
    } catch (error) {
      counters.rejected += 1;
      throw error;
    }
  }

  function read(actorIdInput) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'read.actorId');
    const record = current.get(actorId);
    return record ? record.explanation : null;
  }

  function view(actorIdInput) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'view.actorId');
    const actor = actors.get(actorId) || null;
    const identity = actor
      ? { id: actor.id, incarnation: actor.incarnation }
      : { id: actorId, incarnation: null };
    const authority = actor ? actor.authority : null;
    const record = current.get(actorId) || null;
    if (!actor || actor.authority !== 'AUTO' || !record || record.incarnation !== actor.incarnation) {
      return deepFreeze({
        schemaVersion: DECISION_EXPLANATION_VERSION,
        present: false,
        reason: NO_DECISION,
        sessionId,
        worldEpoch,
        actor: identity,
        authority,
        decisionTick: null,
        explanation: null,
      });
    }
    return deepFreeze({
      schemaVersion: DECISION_EXPLANATION_VERSION,
      present: true,
      reason: null,
      sessionId,
      worldEpoch,
      actor: identity,
      authority: 'AUTO',
      decisionTick: record.decisionTick,
      explanation: record.explanation,
    });
  }

  function reset(nextEpochInput) {
    assertActive();
    let nextEpoch;
    if (nextEpochInput === undefined) {
      if (worldEpoch >= MAX_SAFE_INTEGER) {
        fail(DECISION_EXPLANATION_CODES.EPOCH_NOT_ADVANCING, 'reset: world epoch cannot advance further');
      }
      nextEpoch = worldEpoch + 1;
    } else {
      if (!isInteger(nextEpochInput)) {
        fail(DECISION_EXPLANATION_CODES.INVALID_EPOCH, 'reset.worldEpoch: expected a non-negative integer');
      }
      if (nextEpochInput <= worldEpoch) {
        fail(
          DECISION_EXPLANATION_CODES.EPOCH_NOT_ADVANCING,
          `reset.worldEpoch: ${nextEpochInput} must be strictly greater than ${worldEpoch}`,
        );
      }
      nextEpoch = cleanZero(nextEpochInput);
    }
    const cleared = clearCurrent();
    actors.clear();
    lastCaptureTick.clear();
    maxIncarnationById.clear();
    globalLastTick = null;
    clearSamples();
    worldEpoch = nextEpoch;
    counters.resets += 1;
    return deepFreeze({ ok: true, worldEpoch, cleared });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, alreadyDisposed: true, cleared: 0 });
    const cleared = clearCurrent();
    actors.clear();
    lastCaptureTick.clear();
    maxIncarnationById.clear();
    globalLastTick = null;
    clearSamples();
    disposed = true;
    return deepFreeze({ ok: true, alreadyDisposed: false, cleared });
  }

  return Object.freeze({
    setActors,
    capture,
    read,
    view,
    reset,
    dispose,
    stats,
  });
}
