/**
 * Pure player progression: idempotent micro-XP ledger, versioned levels,
 * active-time accounting, additive unlocks and mission reward settlement
 * (PBI 329, Docs/MISSIONS.md sections 5.1, 6 and 8.4).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness. All time facts are supplied as
 * authoritative ticks or explicit real milliseconds from the host. XP is stored
 * as an exact non-negative integer micro-XP ledger (1 XP = 1,000,000 micro-XP):
 * balance is always exactly the sum of entry amounts, entry identities are
 * idempotent, and no debit/refund/reset-XP path exists. Restoring a snapshot
 * that would lower balance, level, cursor, rewards or unlocks is refused.
 *
 * `createPlayerProgress({ playerId })` returns the progress controller:
 * - `creditMission({ rewardLedger, rewardIdentity, realTimeMs? })` credits an
 *   XP row from a real mission reward ledger (kind XP, status GRANTED).
 * - `creditMission({ causeType: 'CHALLENGE', causeId, amountMicroXp,
 *   rewardKind: 'XP', rewardStatus: 'GRANTED', tick, realTimeMs?, evidence? })`
 *   credits a challenge reward key through the same rule.
 * - `creditDaily({ instanceId, amountMicroXp, kind: 'XP', status: 'GRANTED',
 *   tick, realTimeMs? })` credits one authored daily reward by
 *   `dailyRewardId(playerId, instanceId)`.
 * - `observeActiveTime({ startedAtMs, endedAtMs, scope, paused, focused,
 *   visible, controlMode?, tick? })` credits fractional active time only for
 *   focused/visible/unpaused ACADEMY windows with real input activity. Refused
 *   windows are recorded so lost time can never be recovered.
 * - `recordInput(realTimeMs)` reports real keyboard/pointer/wheel activity.
 * - `readModel()`, `snapshot()` and `restore(snapshot)` expose verified,
 *   bounded state. `parsePlayerProgress` / `validatePlayerProgressSnapshot`
 *   recompute and verify every entry identity, running balance, cursor and
 *   active-time credit.
 *
 * `createMissionRewards({ definitions | tracker, namespace?, tick?,
 * vehicleClasses? })` implements schema `mission-rewards-v1`: `settle`,
 * `recordAttemptFailure`, `resetMission`, `progress`, `unlocks`, `rewards`,
 * `getGrantedReward`, `isRewardGranted`, `hasCapability`, `snapshot`,
 * `restore`, `stats`. Settlement accepts only a real mission tracker instance
 * in COMPLETED state; reward identities use PBI 328 `missionRewardId`.
 * Base capabilities (`access:drive-existing-vehicles`,
 * `access:select-any-taxi`, `vehicle-class:<id>`) are always present and
 * unlocks are strictly additive: revoked=0, blockedTaxis=0.
 */

import { FLEET_CLASS_IDS } from './fleet-registry.js';
import {
  MISSION_STATES,
  missionInstanceId,
  missionRewardId,
  validateMissionDefinition,
} from './missions.js';

export const PROGRESS_VERSION = '329-progress-v1';
export const PROGRESS_SCHEMA_VERSION = 1;
export const PROGRESS_UNITS = 'microXp';
export const XP_RULE_VERSION = 'xp-rules-v1';
export const LEVEL_TABLE_VERSION = 'xp-levels-v1';
export const MISSION_REWARDS_VERSION = 'mission-rewards-v1';
export const MISSION_REWARDS_SCHEMA_VERSION = 1;

export const XP_MICRO_PER_XP = 1_000_000;
export const DEFAULT_DAILY_XP_MICRO = 100 * XP_MICRO_PER_XP;

export const XP_CAUSE_TYPES = Object.freeze({
  MISSION: 'MISSION',
  DAILY: 'DAILY',
  CHALLENGE: 'CHALLENGE',
  ACTIVE_TIME: 'ACTIVE_TIME',
});
const XP_CAUSE_TYPE_VALUES = Object.freeze(Object.values(XP_CAUSE_TYPES));
const XP_CAUSE_TYPE_SET = new Set(XP_CAUSE_TYPE_VALUES);

export const ACTIVE_TIME_SCOPES = Object.freeze({
  ACADEMY: 'ACADEMY',
  REPLAY: 'REPLAY',
  EXPERIMENT: 'EXPERIMENT',
  HAOS: 'HAOS',
  CHAOS: 'CHAOS',
});
const ACTIVE_TIME_SCOPE_LIST = Object.freeze(Object.values(ACTIVE_TIME_SCOPES));
const ACTIVE_TIME_SCOPE_SET = new Set(ACTIVE_TIME_SCOPE_LIST);

export const ACTIVE_TIME_REFUSAL_REASONS = Object.freeze({
  PAUSED: 'PAUSED',
  NOT_FOCUSED: 'NOT_FOCUSED',
  BACKGROUND: 'BACKGROUND',
  AFK: 'AFK',
  OUTSIDE_ACADEMY: 'OUTSIDE_ACADEMY',
});
const ACTIVE_TIME_REFUSAL_REASON_LIST = Object.freeze(Object.values(ACTIVE_TIME_REFUSAL_REASONS));

/** Versioned active-time policy (calibration values from Docs/MISSIONS.md 6.3). */
export const ACTIVE_TIME_POLICY = Object.freeze({
  xpPerActiveMinute: 1,
  maxObservationWindowMs: 30_000,
  maxObservationGapMs: 30_000,
  afkThresholdMs: 120_000,
});

export const CONTROL_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const CONTROL_MODE_SET = new Set(CONTROL_MODES);

export const MISSION_REWARD_TYPES = Object.freeze({
  XP: 'XP',
  UNLOCK_CHALLENGE: 'UNLOCK_CHALLENGE',
  UNLOCK_VEHICLE_CLASS: 'UNLOCK_VEHICLE_CLASS',
  UNLOCK_ANALYSIS_TOOL: 'UNLOCK_ANALYSIS_TOOL',
});
const MISSION_REWARD_TYPE_SET = new Set(Object.values(MISSION_REWARD_TYPES));

export const CAPABILITY_KINDS = Object.freeze({
  ACCESS: 'ACCESS',
  CHALLENGE: 'CHALLENGE',
  VEHICLE_CLASS: 'VEHICLE_CLASS',
  ANALYSIS_TOOL: 'ANALYSIS_TOOL',
});
const CAPABILITY_KIND_SET = new Set(Object.values(CAPABILITY_KINDS));

export const BASE_CAPABILITY_IDS = Object.freeze({
  DRIVE_EXISTING_VEHICLES: 'access:drive-existing-vehicles',
  SELECT_ANY_TAXI: 'access:select-any-taxi',
});

export const MISSION_PROGRESS_STATES = Object.freeze({
  LOCKED: 'LOCKED',
  AVAILABLE: 'AVAILABLE',
  COMPLETED: 'COMPLETED',
});
const MISSION_PROGRESS_STATE_SET = new Set(Object.values(MISSION_PROGRESS_STATES));

export const MISSION_REWARD_STATUS = Object.freeze({
  GRANTED: 'GRANTED',
});

export const PROGRESS_LIMITS = Object.freeze({
  playerIdCodeUnits: 128,
  namespaceCodeUnits: 128,
  missionIdCodeUnits: 128,
  rewardIdCodeUnits: 128,
  causeIdCodeUnits: 512,
  entryIdCodeUnits: 1024,
  capabilityCodeUnits: 256,
  maxEntries: 16384,
  maxSeenWindowKeys: 16384,
  maxAmountMicroXp: 1_000_000_000_000,
  maxEvidenceFields: 64,
  maxEvidenceDepth: 6,
  maxEvidenceStringLength: 1024,
  maxEvidenceArrayLength: 256,
  maxMissions: 32,
  maxAttemptsPerMission: 8,
  maxCompletions: 256,
  maxRewards: 256,
  maxCapabilities: 128,
  maxVehicles: 70,
  maxMissionStates: 256,
  maxMissionRewardsPerMission: 32,
});

export const PROGRESS_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_PLAYER_ID: 'INVALID_PLAYER_ID',
  INVALID_NAMESPACE: 'INVALID_NAMESPACE',
  NAMESPACE_REQUIRED: 'NAMESPACE_REQUIRED',
  INVALID_MISSION_ID: 'INVALID_MISSION_ID',
  MISSION_NOT_FOUND: 'MISSION_NOT_FOUND',
  INVALID_ID: 'INVALID_ID',
  INVALID_CAUSE_TYPE: 'INVALID_CAUSE_TYPE',
  INVALID_CAUSE_ID: 'INVALID_CAUSE_ID',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_DEFINITION: 'INVALID_DEFINITION',
  INVALID_REWARD: 'INVALID_REWARD',
  INVALID_REWARD_TYPE: 'INVALID_REWARD_TYPE',
  INVALID_REWARD_ID: 'INVALID_REWARD_ID',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  NEGATIVE_AMOUNT: 'NEGATIVE_AMOUNT',
  AMOUNT_LIMIT: 'AMOUNT_LIMIT',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  TICK_MISMATCH: 'TICK_MISMATCH',
  INVALID_REAL_TIME: 'INVALID_REAL_TIME',
  INVALID_EVIDENCE: 'INVALID_EVIDENCE',
  EVIDENCE_LIMIT_EXCEEDED: 'EVIDENCE_LIMIT_EXCEEDED',
  INVALID_SCOPE: 'INVALID_SCOPE',
  INVALID_BOOLEAN: 'INVALID_BOOLEAN',
  INVALID_CONTROL_MODE: 'INVALID_CONTROL_MODE',
  INVALID_WINDOW: 'INVALID_WINDOW',
  WINDOW_TOO_LONG: 'WINDOW_TOO_LONG',
  WINDOW_OVERLAP: 'WINDOW_OVERLAP',
  STALE_WINDOW: 'STALE_WINDOW',
  DUPLICATE: 'DUPLICATE',
  PAUSED: 'PAUSED',
  NOT_FOCUSED: 'NOT_FOCUSED',
  BACKGROUND: 'BACKGROUND',
  AFK: 'AFK',
  OUTSIDE_ACADEMY: 'OUTSIDE_ACADEMY',
  STALE_INPUT: 'STALE_INPUT',
  REWARD_LEDGER_INVALID: 'REWARD_LEDGER_INVALID',
  REWARD_NOT_GRANTED: 'REWARD_NOT_GRANTED',
  REWARD_KIND_NOT_XP: 'REWARD_KIND_NOT_XP',
  REWARD_STATUS_INVALID: 'REWARD_STATUS_INVALID',
  REWARD_ALREADY_GRANTED: 'REWARD_ALREADY_GRANTED',
  COMPLETION_ALREADY_SETTLED: 'COMPLETION_ALREADY_SETTLED',
  NO_REWARDS_DEFINED: 'NO_REWARDS_DEFINED',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  INSTANCE_NOT_COMPLETED: 'INSTANCE_NOT_COMPLETED',
  INSTANCE_INVALID: 'INSTANCE_INVALID',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  DEFINITION_VERSION_MISMATCH: 'DEFINITION_VERSION_MISMATCH',
  CATALOG_MISMATCH: 'CATALOG_MISMATCH',
  COMPLETION_MISMATCH: 'COMPLETION_MISMATCH',
  SKIPPED_ATTEMPT: 'SKIPPED_ATTEMPT',
  ATTEMPT_ALREADY_USED: 'ATTEMPT_ALREADY_USED',
  ATTEMPT_ALREADY_RECORDED: 'ATTEMPT_ALREADY_RECORDED',
  ATTEMPT_LIMIT: 'ATTEMPT_LIMIT',
  INVALID_ATTEMPT: 'INVALID_ATTEMPT',
  REWARD_REGISTRY_FULL: 'REWARD_REGISTRY_FULL',
  COMPLETION_LIMIT: 'COMPLETION_LIMIT',
  CAPABILITY_LIMIT: 'CAPABILITY_LIMIT',
  ENTRY_LIMIT: 'ENTRY_LIMIT',
  STATE_LIMIT: 'STATE_LIMIT',
  BALANCE_OVERFLOW: 'BALANCE_OVERFLOW',
  PLAYER_MISMATCH: 'PLAYER_MISMATCH',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  POLICY_MISMATCH: 'POLICY_MISMATCH',
  BALANCE_MISMATCH: 'BALANCE_MISMATCH',
  LIFETIME_MISMATCH: 'LIFETIME_MISMATCH',
  LEVEL_MISMATCH: 'LEVEL_MISMATCH',
  ACTIVE_TIME_MISMATCH: 'ACTIVE_TIME_MISMATCH',
  RUNNING_BALANCE_MISMATCH: 'RUNNING_BALANCE_MISMATCH',
  ENTRY_IDENTITY_MISMATCH: 'ENTRY_IDENTITY_MISMATCH',
  ENTRY_DUPLICATE: 'ENTRY_DUPLICATE',
  ACTIVE_CREDIT_MISMATCH: 'ACTIVE_CREDIT_MISMATCH',
  CURSOR_MISMATCH: 'CURSOR_MISMATCH',
  SEEN_WINDOW_INVALID: 'SEEN_WINDOW_INVALID',
  SEEN_WINDOW_DUPLICATE: 'SEEN_WINDOW_DUPLICATE',
  COUNTER_MISMATCH: 'COUNTER_MISMATCH',
  EVIDENCE_MISMATCH: 'EVIDENCE_MISMATCH',
  XP_REGRESSION: 'XP_REGRESSION',
  LEVEL_REGRESSION: 'LEVEL_REGRESSION',
  LEDGER_DIVERGED: 'LEDGER_DIVERGED',
  STALE_CURSOR: 'STALE_CURSOR',
  REWARD_REGRESSION: 'REWARD_REGRESSION',
  REWARD_MISMATCH: 'REWARD_MISMATCH',
  UNLOCK_REGRESSION: 'UNLOCK_REGRESSION',
  COMPLETION_REGRESSION: 'COMPLETION_REGRESSION',
  RESET_REGRESSION: 'RESET_REGRESSION',
  ATTEMPT_REGRESSION: 'ATTEMPT_REGRESSION',
  NAMESPACE_MISMATCH: 'NAMESPACE_MISMATCH',
  TRACKER_INVALID: 'TRACKER_INVALID',
});

const CONTEXT_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isBoundedId(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTEXT_CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  if (!Object.isFrozen(value)) Object.freeze(value);
  return value;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: PROGRESS_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: PROGRESS_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: PROGRESS_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: PROGRESS_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: PROGRESS_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: PROGRESS_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: PROGRESS_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkAllowedFields(inspected, allowedSet) {
  for (const name of inspected.names) {
    if (!allowedSet.has(name)) {
      return { ok: false, reason: PROGRESS_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  return { ok: true };
}

function checkRequiredFields(inspected, requiredNames) {
  for (const name of requiredNames) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: PROGRESS_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true };
}

class ProgressValidationError extends Error {
  constructor(message, reason, field) {
    super(`${message} (${reason})`);
    this.name = 'ProgressValidationError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

export { ProgressValidationError };

function refuse(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
}

function internalAllow(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return out;
}

function allow(extras) {
  return deepFreeze(internalAllow(extras));
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON, hashing and bounded cloning                                */
/* -------------------------------------------------------------------------- */

function canonicalStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical value must be finite');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      parts.push(canonicalStringify(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareCodeUnits);
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('canonical value is not JSON-safe');
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function cloneBoundedJson(value, path, depth, seen) {
  if (depth > PROGRESS_LIMITS.maxEvidenceDepth) {
    return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_LIMIT_EXCEEDED, field: path || 'evidence' };
  }
  if (value === null) return { ok: true, value: null };
  const type = typeof value;
  if (type === 'boolean') return { ok: true, value };
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: path || 'evidence' };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (type === 'string') {
    if (value.length > PROGRESS_LIMITS.maxEvidenceStringLength) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_LIMIT_EXCEEDED, field: path || 'evidence' };
    }
    return { ok: true, value };
  }
  if (type !== 'object') {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: path || 'evidence' };
  }
  if (seen.has(value)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: path || 'evidence' };
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > PROGRESS_LIMITS.maxEvidenceArrayLength) {
      seen.delete(value);
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_LIMIT_EXCEEDED, field: path || 'evidence' };
    }
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!hasOwn(value, index) || value[index] === undefined) {
        seen.delete(value);
        return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: `${path || 'evidence'}[${index}]` };
      }
      const cloned = cloneBoundedJson(value[index], `${path || 'evidence'}[${index}]`, depth + 1, seen);
      if (!cloned.ok) {
        seen.delete(value);
        return cloned;
      }
      out.push(cloned.value);
    }
    seen.delete(value);
    return { ok: true, value: deepFreeze(out) };
  }
  const inspected = inspectPlainRecord(value);
  if (!inspected.ok) {
    seen.delete(value);
    return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: path || 'evidence' };
  }
  if (inspected.names.length > PROGRESS_LIMITS.maxEvidenceFields) {
    seen.delete(value);
    return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_LIMIT_EXCEEDED, field: path || 'evidence' };
  }
  const keys = [...inspected.names].sort(compareCodeUnits);
  const out = {};
  for (const key of keys) {
    if (!FIELD_PATTERN.test(key) || RESERVED_FIELD_NAMES.has(key)) {
      seen.delete(value);
      return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: path ? `${path}.${key}` : key };
    }
    const childPath = path ? `${path}.${key}` : key;
    const cloned = cloneBoundedJson(inspected.fields.get(key), childPath, depth + 1, seen);
    if (!cloned.ok) {
      seen.delete(value);
      return cloned;
    }
    setOwn(out, key, cloned.value);
  }
  seen.delete(value);
  return { ok: true, value: deepFreeze(out) };
}

function encodeIdentityPart(value) {
  return `${value.length}:${value}`;
}

/* -------------------------------------------------------------------------- */
/* Public identity and level helpers                                          */
/* -------------------------------------------------------------------------- */

/**
 * Stable XP entry identity `xpEntryId(playerId, causeType, causeId)`.
 * Length-prefixed parts make distinct tuples collision-free and bounded.
 */
export function xpEntryId(playerId, causeType, causeId) {
  if (!isBoundedId(playerId, PROGRESS_LIMITS.playerIdCodeUnits)) {
    throw new ProgressValidationError('invalid playerId', PROGRESS_REASONS.INVALID_PLAYER_ID, 'playerId');
  }
  if (typeof causeType !== 'string' || !XP_CAUSE_TYPE_SET.has(causeType)) {
    throw new ProgressValidationError('invalid causeType', PROGRESS_REASONS.INVALID_CAUSE_TYPE, 'causeType');
  }
  if (!isBoundedId(causeId, PROGRESS_LIMITS.causeIdCodeUnits)) {
    throw new ProgressValidationError('invalid causeId', PROGRESS_REASONS.INVALID_CAUSE_ID, 'causeId');
  }
  const id = `xp1:${causeType}:${encodeIdentityPart(playerId)}:${encodeIdentityPart(causeId)}`;
  if (id.length > PROGRESS_LIMITS.entryIdCodeUnits) {
    throw new ProgressValidationError(
      `entry identity exceeds ${PROGRESS_LIMITS.entryIdCodeUnits} code units`,
      PROGRESS_REASONS.INVALID_ID,
      'entryId',
    );
  }
  return id;
}

/** Stable daily reward identity `dailyRewardId(playerId, instanceId)`. */
export function dailyRewardId(playerId, instanceId) {
  if (!isBoundedId(playerId, PROGRESS_LIMITS.playerIdCodeUnits)) {
    throw new ProgressValidationError('invalid playerId', PROGRESS_REASONS.INVALID_PLAYER_ID, 'playerId');
  }
  if (!isBoundedId(instanceId, PROGRESS_LIMITS.namespaceCodeUnits)) {
    throw new ProgressValidationError('invalid instanceId', PROGRESS_REASONS.INVALID_ID, 'instanceId');
  }
  const id = `dr1:${encodeIdentityPart(playerId)}:${encodeIdentityPart(instanceId)}`;
  if (id.length > PROGRESS_LIMITS.causeIdCodeUnits) {
    throw new ProgressValidationError(
      `daily reward identity exceeds ${PROGRESS_LIMITS.causeIdCodeUnits} code units`,
      PROGRESS_REASONS.INVALID_ID,
      'causeId',
    );
  }
  return id;
}

/** Exact integer micro-XP for active milliseconds: floor(ms * 50 / 3). */
export function microXpForMs(ms) {
  if (!isNonNegativeSafeInteger(ms)) {
    throw new ProgressValidationError('ms must be a non-negative safe integer', PROGRESS_REASONS.INVALID_AMOUNT, 'ms');
  }
  const micro = (BigInt(ms) * 50n) / 3n;
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProgressValidationError('micro-XP overflow', PROGRESS_REASONS.AMOUNT_LIMIT, 'ms');
  }
  return Number(micro);
}

/** Convert integer micro-XP to an XP display number (never used for ledger math). */
export function microXpToXp(microXp) {
  if (!isNonNegativeSafeInteger(microXp)) {
    throw new ProgressValidationError('invalid microXp', PROGRESS_REASONS.INVALID_AMOUNT, 'microXp');
  }
  return microXp / XP_MICRO_PER_XP;
}

/**
 * Versioned level threshold table (`xp-levels-v1`):
 * level 2 = 100 XP, level 3 = 300 XP, level 50 = 122,500 XP, i.e.
 * threshold(level) = 50 XP * (level - 1) * level in micro-XP.
 */
export function levelThresholdMicroXp(level) {
  if (!isPositiveSafeInteger(level)) {
    throw new ProgressValidationError('level must be a positive safe integer', PROGRESS_REASONS.INVALID_FIELD, 'level');
  }
  const micro = 50n * BigInt(XP_MICRO_PER_XP) * BigInt(level - 1) * BigInt(level);
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProgressValidationError('level threshold overflow', PROGRESS_REASONS.LEVEL_MISMATCH, 'level');
  }
  return Number(micro);
}

/** Pure monotone level function: largest level whose threshold <= balance. */
export function levelForMicroXp(microXp) {
  if (!isNonNegativeSafeInteger(microXp)) {
    throw new ProgressValidationError('invalid microXp', PROGRESS_REASONS.INVALID_AMOUNT, 'microXp');
  }
  const perLevel = 50n * BigInt(XP_MICRO_PER_XP);
  const limit = BigInt(microXp) / perLevel;
  if (limit <= 0n) return 1;
  let low = 1;
  let high = 1;
  while (BigInt(high - 1) * BigInt(high) <= limit) high *= 2;
  low = Math.floor(high / 2);
  while (low < high - 1) {
    const mid = Math.floor((low + high) / 2);
    if (BigInt(mid - 1) * BigInt(mid) <= limit) low = mid;
    else high = mid;
  }
  return low;
}

/** Exact integer level progress read model for a micro-XP balance. */
export function levelProgressForMicroXp(microXp) {
  if (!isNonNegativeSafeInteger(microXp)) {
    throw new ProgressValidationError('invalid microXp', PROGRESS_REASONS.INVALID_AMOUNT, 'microXp');
  }
  const level = levelForMicroXp(microXp);
  const currentThresholdMicroXp = levelThresholdMicroXp(level);
  const nextThresholdMicroXp = levelThresholdMicroXp(level + 1);
  return deepFreeze({
    level,
    levelTableVersion: LEVEL_TABLE_VERSION,
    xpBalanceMicroXp: microXp,
    currentThresholdMicroXp,
    nextThresholdMicroXp,
    progressMicroXp: microXp - currentThresholdMicroXp,
    requiredMicroXp: nextThresholdMicroXp - currentThresholdMicroXp,
    remainingMicroXp: nextThresholdMicroXp - microXp,
  });
}

/* -------------------------------------------------------------------------- */
/* XP entry / active-time state helpers                                       */
/* -------------------------------------------------------------------------- */

const ENTRY_FIELDS = Object.freeze([
  'entryId', 'ruleVersion', 'causeType', 'causeId', 'amountMicroXp',
  'tick', 'realTimeMs', 'evidence', 'balanceAfterMicroXp',
]);
const ENTRY_FIELD_SET = new Set(ENTRY_FIELDS);
const SNAPSHOT_FIELDS = Object.freeze([
  'version', 'schemaVersion', 'kind', 'units', 'playerId', 'xpRuleVersion',
  'levelTableVersion', 'xpBalance', 'lifetimeXpEarned', 'level', 'activePlayMs',
  'activePlaySeconds', 'entries', 'activeTime', 'counters', 'policy',
]);
const SNAPSHOT_FIELD_SET = new Set(SNAPSHOT_FIELDS);
const ACTIVE_TIME_SNAPSHOT_FIELDS = Object.freeze([
  'cursorMs', 'lastInputAtMs', 'activePlayMs', 'totalObservedWindowMs',
  'processedWindows', 'creditedWindows', 'refusedWindows', 'duplicateWindows',
  'rejectedWindows', 'unobservedMs', 'offlineGaps', 'unobservedGaps',
  'refusedByReason', 'excludedMsByReason', 'seenWindowKeys',
]);
const ACTIVE_TIME_SNAPSHOT_FIELD_SET = new Set(ACTIVE_TIME_SNAPSHOT_FIELDS);
const COUNTER_KEYS = Object.freeze([
  'entriesAdded', 'duplicateCredits', 'creditsRejected',
  'missionCreditsGained', 'dailyCreditsGained', 'challengeCreditsGained',
  'activeTimeCreditsGained', 'missionDuplicates', 'dailyDuplicates',
  'challengeDuplicates', 'activeTimeDuplicates',
]);
const REFUSAL_REASON_KEYS = Object.freeze([...ACTIVE_TIME_REFUSAL_REASON_LIST]);

function createProgressCounters() {
  const counters = {};
  for (const key of COUNTER_KEYS) counters[key] = 0;
  return counters;
}

function cloneCounterRecord(source) {
  const counters = {};
  for (const key of COUNTER_KEYS) counters[key] = source[key];
  return counters;
}

function createRefusalRecord(initial = 0) {
  const record = {};
  for (const key of REFUSAL_REASON_KEYS) record[key] = initial;
  return record;
}

function cloneRefusalRecord(source) {
  const record = {};
  for (const key of REFUSAL_REASON_KEYS) record[key] = source[key];
  return record;
}

function validateAmountMicroXp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_AMOUNT, field: 'amountMicroXp' };
  }
  if (!Number.isInteger(value)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_AMOUNT, field: 'amountMicroXp' };
  }
  if (value < 0) {
    return { ok: false, reason: PROGRESS_REASONS.NEGATIVE_AMOUNT, field: 'amountMicroXp' };
  }
  if (!Number.isSafeInteger(value) || value > PROGRESS_LIMITS.maxAmountMicroXp) {
    return { ok: false, reason: PROGRESS_REASONS.AMOUNT_LIMIT, field: 'amountMicroXp' };
  }
  return { ok: true, value };
}

function validateOptionalRealTime(value, field = 'realTimeMs') {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isNonNegativeSafeInteger(value)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REAL_TIME, field };
  }
  return { ok: true, value };
}

function validateTickValue(value, field = 'tick') {
  if (!isNonNegativeSafeInteger(value)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_TICK, field };
  }
  return { ok: true, value };
}

function makeEntryRecord({
  entryId, ruleVersion, causeType, causeId, amountMicroXp, tick, realTimeMs, evidence, balanceAfterMicroXp,
}) {
  return deepFreeze({
    entryId,
    ruleVersion,
    causeType,
    causeId,
    amountMicroXp,
    tick,
    realTimeMs,
    evidence,
    balanceAfterMicroXp,
  });
}

function activeWindowKey(startedAtMs, endedAtMs) {
  return `${startedAtMs}:${endedAtMs}`;
}

function parseWindowKey(key) {
  if (typeof key !== 'string' || key.length > 48) return null;
  const parts = key.split(':');
  if (parts.length !== 2) return null;
  if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
  const startedAtMs = Number(parts[0]);
  const endedAtMs = Number(parts[1]);
  if (!isNonNegativeSafeInteger(startedAtMs) || !isNonNegativeSafeInteger(endedAtMs)) return null;
  if (endedAtMs <= startedAtMs) return null;
  if (endedAtMs - startedAtMs > ACTIVE_TIME_POLICY.maxObservationWindowMs) return null;
  return { startedAtMs, endedAtMs, key };
}

/* -------------------------------------------------------------------------- */
/* PlayerProgress                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure PlayerProgress controller for one player. Options accept only
 * `{ playerId }` (bounded identifier). All mutation methods are explicit,
 * idempotent and return frozen result objects with closed reasons.
 */
export function createPlayerProgress(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw new ProgressValidationError('progress options must be a plain object', inspectedOptions.reason, inspectedOptions.field);
  }
  const allowedOptions = checkAllowedFields(inspectedOptions, new Set(['playerId']));
  if (!allowedOptions.ok) {
    throw new ProgressValidationError(`unknown progress option "${allowedOptions.field}"`, PROGRESS_REASONS.INVALID_OPTIONS, allowedOptions.field);
  }
  if (!inspectedOptions.fields.has('playerId')) {
    throw new ProgressValidationError('progress requires playerId', PROGRESS_REASONS.MISSING_FIELD, 'playerId');
  }
  const playerId = inspectedOptions.fields.get('playerId');
  if (!isBoundedId(playerId, PROGRESS_LIMITS.playerIdCodeUnits)) {
    throw new ProgressValidationError('playerId must be a bounded identifier', PROGRESS_REASONS.INVALID_PLAYER_ID, 'playerId');
  }

  let entries = [];
  let entryById = new Map();
  let balanceMicroXp = 0;
  let counters = createProgressCounters();

  // Active-time state (all real milliseconds, cursor exclusive end).
  let cursorMs = null;
  let lastInputAtMs = null;
  let activePlayMs = 0;
  let totalObservedWindowMs = 0;
  let processedWindows = 0;
  let creditedWindows = 0;
  let refusedWindows = 0;
  let duplicateWindows = 0;
  let rejectedWindows = 0;
  let unobservedMs = 0;
  let offlineGaps = 0;
  let unobservedGaps = 0;
  let refusedByReason = createRefusalRecord();
  let excludedMsByReason = createRefusalRecord();
  let seenWindowKeys = [];
  let seenWindowSet = new Set();

  function currentLevel() {
    return levelForMicroXp(balanceMicroXp);
  }

  function buildReadModel() {
    const level = currentLevel();
    const activePlaySeconds = activePlayMs / 1000;
    return deepFreeze({
      version: PROGRESS_VERSION,
      schemaVersion: PROGRESS_SCHEMA_VERSION,
      playerId,
      xpBalance: balanceMicroXp,
      balanceMicroXp,
      lifetimeXpEarned: balanceMicroXp,
      activePlayMs,
      activePlaySeconds,
      level,
      xpRuleVersion: XP_RULE_VERSION,
      levelTableVersion: LEVEL_TABLE_VERSION,
      levelProgress: levelProgressForMicroXp(balanceMicroXp),
      entries: [...entries],
      activeTime: {
        cursorMs,
        lastInputAtMs,
        activePlayMs,
        totalObservedWindowMs,
        processedWindows,
        creditedWindows,
        refusedWindows,
        duplicateWindows,
        rejectedWindows,
        unobservedMs,
        offlineGaps,
        unobservedGaps,
        refusedByReason: cloneRefusalRecord(refusedByReason),
        excludedMsByReason: cloneRefusalRecord(excludedMsByReason),
        seenWindowKeys: [...seenWindowKeys],
      },
      counters: cloneCounterRecord(counters),
      policy: { ...ACTIVE_TIME_POLICY },
      debits: 0,
      negativeCredits: false,
      balanceIsSumOfEntries: true,
      profileWrites: 0,
    });
  }

  function duplicateResult(causeType, entryId, extras) {
    const dupKey = causeType === XP_CAUSE_TYPES.MISSION
      ? 'missionDuplicates'
      : causeType === XP_CAUSE_TYPES.DAILY
        ? 'dailyDuplicates'
        : causeType === XP_CAUSE_TYPES.CHALLENGE
          ? 'challengeDuplicates'
          : 'activeTimeDuplicates';
    counters.duplicateCredits += 1;
    counters[dupKey] += 1;
    return allow({
      credited: false,
      duplicate: true,
      status: 'DUPLICATE',
      reason: PROGRESS_REASONS.DUPLICATE,
      creditedMicroXp: 0,
      entryId,
      xpBalance: balanceMicroXp,
      level: currentLevel(),
      ...extras,
    });
  }

  function refusedResult(reason, extras, counterKey = 'creditsRejected') {
    let counter = counterKey;
    if (counter === 'activeTimeRejected') {
      rejectedWindows += 1;
      counter = 'creditsRejected';
    }
    counters[counter] += 1;
    return refuse(reason, {
      credited: false,
      duplicate: false,
      status: 'REFUSED',
      creditedMicroXp: 0,
      ...extras,
    });
  }

  function appendEntry({
    causeType, causeId, amountMicroXp, tick, realTimeMs, evidence,
  }) {
    let entryId;
    try {
      entryId = xpEntryId(playerId, causeType, causeId);
    } catch (error) {
      return refusedResult(error.reason ?? PROGRESS_REASONS.INVALID_ID, { field: error.field });
    }
    if (entryById.has(entryId)) {
      return duplicateResult(causeType, entryId);
    }
    if (entries.length >= PROGRESS_LIMITS.maxEntries) {
      return refusedResult(PROGRESS_REASONS.ENTRY_LIMIT, { limit: PROGRESS_LIMITS.maxEntries, entryId });
    }
    const nextBalance = balanceMicroXp + amountMicroXp;
    if (!Number.isSafeInteger(nextBalance)) {
      return refusedResult(PROGRESS_REASONS.BALANCE_OVERFLOW, { entryId });
    }
    const entry = makeEntryRecord({
      entryId,
      ruleVersion: XP_RULE_VERSION,
      causeType,
      causeId,
      amountMicroXp,
      tick,
      realTimeMs,
      evidence,
      balanceAfterMicroXp: nextBalance,
    });
    entries = [...entries, entry];
    entryById.set(entryId, entry);
    balanceMicroXp = nextBalance;
    counters.entriesAdded += 1;
    if (causeType === XP_CAUSE_TYPES.MISSION) counters.missionCreditsGained += 1;
    else if (causeType === XP_CAUSE_TYPES.DAILY) counters.dailyCreditsGained += 1;
    else if (causeType === XP_CAUSE_TYPES.CHALLENGE) counters.challengeCreditsGained += 1;
    else counters.activeTimeCreditsGained += 1;
    return allow({
      credited: true,
      duplicate: false,
      status: 'CREDITED',
      reason: null,
      creditedMicroXp: amountMicroXp,
      entry,
      entryId,
      xpBalance: balanceMicroXp,
      level: currentLevel(),
    });
  }

  function creditMission(input) {
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) return refusedResult(inspected.reason, { field: inspected.field });
    const fields = inspected.fields;

    // Preferred form: real mission reward ledger granted XP row.
    if (fields.has('rewardLedger') || fields.has('rewardIdentity')) {
      const allowed = checkAllowedFields(inspected, new Set(['rewardLedger', 'rewardIdentity', 'realTimeMs']));
      if (!allowed.ok) return refusedResult(allowed.reason, { field: allowed.field });
      const required = checkRequiredFields(inspected, ['rewardLedger', 'rewardIdentity']);
      if (!required.ok) return refusedResult(required.reason, { field: required.field });
      const rewardLedger = fields.get('rewardLedger');
      const rewardIdentity = fields.get('rewardIdentity');
      if (!missionRewardLedgers.has(rewardLedger)) {
        return refusedResult(PROGRESS_REASONS.REWARD_LEDGER_INVALID, { field: 'rewardLedger' });
      }
      if (!isBoundedId(rewardIdentity, 256)) {
        return refusedResult(PROGRESS_REASONS.INVALID_REWARD_ID, { field: 'rewardIdentity' });
      }
      const row = rewardLedger.getGrantedReward(rewardIdentity);
      if (!row) {
        return refusedResult(PROGRESS_REASONS.REWARD_NOT_GRANTED, { rewardIdentity });
      }
      if (row.kind !== MISSION_REWARD_TYPES.XP) {
        return refusedResult(PROGRESS_REASONS.REWARD_KIND_NOT_XP, { rewardIdentity, kind: row.kind });
      }
      if (row.status !== MISSION_REWARD_STATUS.GRANTED) {
        return refusedResult(PROGRESS_REASONS.REWARD_STATUS_INVALID, { rewardIdentity, status: row.status });
      }
      const amount = validateAmountMicroXp(row.amountMicroXp);
      if (!amount.ok) return refusedResult(amount.reason, { field: amount.field, rewardIdentity });
      const realTime = validateOptionalRealTime(fields.has('realTimeMs') ? fields.get('realTimeMs') : null);
      if (!realTime.ok) return refusedResult(realTime.reason, { field: realTime.field });
      const evidence = deepFreeze({
        rewardIdentity: row.rewardIdentity,
        completionKey: row.completionKey,
        namespace: row.namespace,
        missionId: row.missionId,
        definitionVersion: row.definitionVersion,
        rewardId: row.rewardId,
        attempt: row.attempt,
        kind: row.kind,
        status: row.status,
        amountMicroXp: row.amountMicroXp,
      });
      return appendEntry({
        causeType: XP_CAUSE_TYPES.MISSION,
        causeId: row.rewardIdentity,
        amountMicroXp: amount.value,
        tick: row.grantedTick,
        realTimeMs: realTime.value,
        evidence,
      });
    }

    // Challenge reward path through the same rule (causeType CHALLENGE).
    const allowed = checkAllowedFields(inspected, new Set([
      'causeType', 'causeId', 'amountMicroXp', 'rewardKind', 'rewardStatus',
      'tick', 'realTimeMs', 'evidence',
    ]));
    if (!allowed.ok) return refusedResult(allowed.reason, { field: allowed.field });
    const required = checkRequiredFields(inspected, [
      'causeType', 'causeId', 'amountMicroXp', 'rewardKind', 'rewardStatus', 'tick',
    ]);
    if (!required.ok) return refusedResult(required.reason, { field: required.field });
    if (fields.get('causeType') !== 'CHALLENGE') {
      return refusedResult(PROGRESS_REASONS.INVALID_CAUSE_TYPE, { field: 'causeType' });
    }
    const causeId = fields.get('causeId');
    if (!isBoundedId(causeId, PROGRESS_LIMITS.causeIdCodeUnits) || causeId.startsWith('mr1:')) {
      return refusedResult(PROGRESS_REASONS.INVALID_CAUSE_ID, { field: 'causeId' });
    }
    if (fields.get('rewardKind') !== MISSION_REWARD_TYPES.XP) {
      return refusedResult(PROGRESS_REASONS.REWARD_KIND_NOT_XP, { field: 'rewardKind' });
    }
    if (fields.get('rewardStatus') !== MISSION_REWARD_STATUS.GRANTED) {
      return refusedResult(PROGRESS_REASONS.REWARD_STATUS_INVALID, { field: 'rewardStatus' });
    }
    const amount = validateAmountMicroXp(fields.get('amountMicroXp'));
    if (!amount.ok) return refusedResult(amount.reason, { field: amount.field });
    const tick = validateTickValue(fields.get('tick'));
    if (!tick.ok) return refusedResult(tick.reason, { field: tick.field });
    const realTime = validateOptionalRealTime(fields.has('realTimeMs') ? fields.get('realTimeMs') : null);
    if (!realTime.ok) return refusedResult(realTime.reason, { field: realTime.field });
    let detail = null;
    if (fields.has('evidence')) {
      const cloned = cloneBoundedJson(fields.get('evidence'), 'evidence', 0, new Set());
      if (!cloned.ok) return refusedResult(cloned.reason, { field: cloned.field });
      detail = cloned.value;
    }
    const evidence = deepFreeze({
      causeId,
      kind: MISSION_REWARD_TYPES.XP,
      status: MISSION_REWARD_STATUS.GRANTED,
      amountMicroXp: amount.value,
      detail,
    });
    return appendEntry({
      causeType: XP_CAUSE_TYPES.CHALLENGE,
      causeId,
      amountMicroXp: amount.value,
      tick: tick.value,
      realTimeMs: realTime.value,
      evidence,
    });
  }

  function creditDaily(input) {
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) return refusedResult(inspected.reason, { field: inspected.field });
    let recordFields;
    let topTick = null;
    let topRealTime = null;
    if (inspected.fields.has('reward')) {
      const allowed = checkAllowedFields(inspected, new Set(['reward', 'tick', 'realTimeMs']));
      if (!allowed.ok) return refusedResult(allowed.reason, { field: allowed.field });
      const rewardInspected = inspectPlainRecord(inspected.fields.get('reward'));
      if (!rewardInspected.ok) return refusedResult(PROGRESS_REASONS.INVALID_REWARD, { field: `reward.${rewardInspected.field ?? ''}`.replace(/\.$/, '') });
      const rewardAllowed = checkAllowedFields(rewardInspected, new Set([
        'playerId', 'instanceId', 'kind', 'type', 'status', 'amountMicroXp', 'tick',
      ]));
      if (!rewardAllowed.ok) return refusedResult(PROGRESS_REASONS.INVALID_REWARD, { field: `reward.${rewardAllowed.field}` });
      recordFields = rewardInspected.fields;
      if (inspected.fields.has('tick')) {
        const top = validateTickValue(inspected.fields.get('tick'));
        if (!top.ok) return refusedResult(top.reason, { field: top.field });
        topTick = top.value;
      }
      if (inspected.fields.has('realTimeMs')) {
        const rt = validateOptionalRealTime(inspected.fields.get('realTimeMs'));
        if (!rt.ok) return refusedResult(rt.reason, { field: rt.field });
        topRealTime = rt.value;
      }
    } else {
      const allowed = checkAllowedFields(inspected, new Set([
        'playerId', 'instanceId', 'kind', 'type', 'status', 'amountMicroXp', 'tick', 'realTimeMs',
      ]));
      if (!allowed.ok) return refusedResult(allowed.reason, { field: allowed.field });
      recordFields = inspected.fields;
    }

    if (recordFields.has('playerId') && recordFields.get('playerId') !== playerId) {
      return refusedResult(PROGRESS_REASONS.PLAYER_MISMATCH, { field: 'playerId' });
    }
    const required = [
      ['instanceId', 'INVALID_ID'], ['amountMicroXp', 'INVALID_AMOUNT'], ['tick', 'INVALID_TICK'],
    ];
    for (const [name] of required) {
      if (!recordFields.has(name) || recordFields.get(name) === undefined) {
        return refusedResult(PROGRESS_REASONS.MISSING_FIELD, { field: name });
      }
    }
    const kindValue = recordFields.has('kind') ? recordFields.get('kind') : recordFields.get('type');
    const typeValue = recordFields.has('type') ? recordFields.get('type') : kindValue;
    if (kindValue !== MISSION_REWARD_TYPES.XP || typeValue !== MISSION_REWARD_TYPES.XP) {
      return refusedResult(PROGRESS_REASONS.REWARD_KIND_NOT_XP, { field: 'kind' });
    }
    if (recordFields.get('status') !== MISSION_REWARD_STATUS.GRANTED) {
      return refusedResult(PROGRESS_REASONS.REWARD_STATUS_INVALID, { field: 'status' });
    }
    const instanceId = recordFields.get('instanceId');
    if (!isBoundedId(instanceId, PROGRESS_LIMITS.namespaceCodeUnits)) {
      return refusedResult(PROGRESS_REASONS.INVALID_ID, { field: 'instanceId' });
    }
    const amount = validateAmountMicroXp(recordFields.get('amountMicroXp'));
    if (!amount.ok) return refusedResult(amount.reason, { field: amount.field });
    const tick = validateTickValue(recordFields.get('tick'));
    if (!tick.ok) return refusedResult(tick.reason, { field: tick.field });
    if (topTick !== null && topTick !== tick.value) {
      return refusedResult(PROGRESS_REASONS.TICK_MISMATCH, { field: 'tick' });
    }
    let realTimeValue = null;
    if (recordFields.has('realTimeMs')) {
      const rt = validateOptionalRealTime(recordFields.get('realTimeMs'));
      if (!rt.ok) return refusedResult(rt.reason, { field: rt.field });
      realTimeValue = rt.value;
    }
    if (topRealTime !== null) realTimeValue = topRealTime;
    let causeId;
    try {
      causeId = dailyRewardId(playerId, instanceId);
    } catch (error) {
      return refusedResult(error.reason ?? PROGRESS_REASONS.INVALID_ID, { field: error.field });
    }
    const evidence = deepFreeze({
      dailyRewardId: causeId,
      playerId,
      instanceId,
      kind: MISSION_REWARD_TYPES.XP,
      status: MISSION_REWARD_STATUS.GRANTED,
      amountMicroXp: amount.value,
    });
    return appendEntry({
      causeType: XP_CAUSE_TYPES.DAILY,
      causeId,
      amountMicroXp: amount.value,
      tick: tick.value,
      realTimeMs: realTimeValue,
      evidence,
    });
  }

  function recordInput(input) {
    let inspected;
    if (typeof input === 'number') {
      inspected = { ok: true, value: input, field: undefined };
    } else {
      const obj = inspectPlainRecord(input);
      if (!obj.ok) return refuse(obj.reason, { field: obj.field, recorded: false, status: 'REFUSED' });
      const allowed = checkAllowedFields(obj, new Set(['realTimeMs']));
      if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field, recorded: false, status: 'REFUSED' });
      if (!obj.fields.has('realTimeMs')) {
        return refuse(PROGRESS_REASONS.MISSING_FIELD, { field: 'realTimeMs', recorded: false, status: 'REFUSED' });
      }
      const value = obj.fields.get('realTimeMs');
      inspected = { ok: isNonNegativeSafeInteger(value), value, field: 'realTimeMs' };
      if (!inspected.ok) {
        return refuse(PROGRESS_REASONS.INVALID_REAL_TIME, { field: 'realTimeMs', recorded: false, status: 'REFUSED' });
      }
    }
    if (!isNonNegativeSafeInteger(inspected.value)) {
      return refuse(PROGRESS_REASONS.INVALID_REAL_TIME, { field: 'realTimeMs', recorded: false, status: 'REFUSED' });
    }
    const realTimeMs = inspected.value;
    if (lastInputAtMs !== null && realTimeMs < lastInputAtMs) {
      return allow({
        recorded: false,
        status: 'IGNORED',
        reason: PROGRESS_REASONS.STALE_INPUT,
        lastInputAtMs,
      });
    }
    lastInputAtMs = realTimeMs;
    return allow({
      recorded: true,
      status: 'RECORDED',
      reason: null,
      lastInputAtMs,
    });
  }

  function observeActiveTime(input) {
    const inspected = inspectPlainRecord(input);
    if (!inspected.ok) return refusedResult(inspected.reason, { field: inspected.field }, 'activeTimeRejected');
    const allowed = checkAllowedFields(inspected, new Set([
      'startedAtMs', 'endedAtMs', 'scope', 'paused', 'focused', 'visible', 'controlMode', 'tick',
    ]));
    if (!allowed.ok) return refusedResult(allowed.reason, { field: allowed.field }, 'activeTimeRejected');
    const required = checkRequiredFields(inspected, [
      'startedAtMs', 'endedAtMs', 'scope', 'paused', 'focused', 'visible',
    ]);
    if (!required.ok) return refusedResult(required.reason, { field: required.field }, 'activeTimeRejected');
    const fields = inspected.fields;
    const startedAtMs = fields.get('startedAtMs');
    const endedAtMs = fields.get('endedAtMs');
    if (!isNonNegativeSafeInteger(startedAtMs) || !isNonNegativeSafeInteger(endedAtMs) || endedAtMs <= startedAtMs) {
      return refusedResult(PROGRESS_REASONS.INVALID_WINDOW, { field: 'endedAtMs' }, 'activeTimeRejected');
    }
    const durationMs = endedAtMs - startedAtMs;
    if (durationMs > ACTIVE_TIME_POLICY.maxObservationWindowMs) {
      return refusedResult(PROGRESS_REASONS.WINDOW_TOO_LONG, {
        field: 'endedAtMs',
        durationMs,
        maxObservationWindowMs: ACTIVE_TIME_POLICY.maxObservationWindowMs,
      }, 'activeTimeRejected');
    }
    const scope = fields.get('scope');
    if (typeof scope !== 'string' || !ACTIVE_TIME_SCOPE_SET.has(scope)) {
      return refusedResult(PROGRESS_REASONS.INVALID_SCOPE, { field: 'scope' }, 'activeTimeRejected');
    }
    for (const name of ['paused', 'focused', 'visible']) {
      if (typeof fields.get(name) !== 'boolean') {
        return refusedResult(PROGRESS_REASONS.INVALID_BOOLEAN, { field: name }, 'activeTimeRejected');
      }
    }
    const paused = fields.get('paused');
    const focused = fields.get('focused');
    const visible = fields.get('visible');
    let controlMode = 'AUTO';
    if (fields.has('controlMode')) {
      controlMode = fields.get('controlMode');
      if (typeof controlMode !== 'string' || !CONTROL_MODE_SET.has(controlMode)) {
        return refusedResult(PROGRESS_REASONS.INVALID_CONTROL_MODE, { field: 'controlMode' }, 'activeTimeRejected');
      }
    }
    let tick = 0;
    if (fields.has('tick')) {
      const tickCheck = validateTickValue(fields.get('tick'));
      if (!tickCheck.ok) return refusedResult(tickCheck.reason, { field: tickCheck.field }, 'activeTimeRejected');
      tick = tickCheck.value;
    }

    const windowKey = activeWindowKey(startedAtMs, endedAtMs);
    if (seenWindowSet.has(windowKey)) {
      duplicateWindows += 1;
      return allow({
        credited: false,
        duplicate: true,
        status: 'DUPLICATE',
        reason: PROGRESS_REASONS.DUPLICATE,
        creditedMicroXp: 0,
        windowKey,
        window: { startedAtMs, endedAtMs, durationMs },
        cursorMs,
      });
    }
    if (cursorMs !== null && startedAtMs < cursorMs) {
      const reason = endedAtMs > cursorMs ? PROGRESS_REASONS.WINDOW_OVERLAP : PROGRESS_REASONS.STALE_WINDOW;
      return refusedResult(reason, {
        field: 'startedAtMs',
        windowKey,
        cursorMs,
        window: { startedAtMs, endedAtMs, durationMs },
      }, 'activeTimeRejected');
    }
    const gapMs = cursorMs !== null && startedAtMs > cursorMs ? startedAtMs - cursorMs : 0;

    // Refusal precedence is explicit and deterministic.
    let refusalReason = null;
    if (scope !== ACTIVE_TIME_SCOPES.ACADEMY) refusalReason = ACTIVE_TIME_REFUSAL_REASONS.OUTSIDE_ACADEMY;
    else if (paused) refusalReason = ACTIVE_TIME_REFUSAL_REASONS.PAUSED;
    else if (!focused) refusalReason = ACTIVE_TIME_REFUSAL_REASONS.NOT_FOCUSED;
    else if (!visible) refusalReason = ACTIVE_TIME_REFUSAL_REASONS.BACKGROUND;
    else {
      const idleMs = lastInputAtMs === null ? null : Math.max(0, endedAtMs - lastInputAtMs);
      if (lastInputAtMs === null || idleMs >= ACTIVE_TIME_POLICY.afkThresholdMs) {
        refusalReason = ACTIVE_TIME_REFUSAL_REASONS.AFK;
      }
    }

    const recordWindow = () => {
      if (gapMs > 0) {
        unobservedMs += gapMs;
        unobservedGaps += 1;
        if (gapMs > ACTIVE_TIME_POLICY.maxObservationGapMs) offlineGaps += 1;
      }
      seenWindowKeys = [...seenWindowKeys, windowKey];
      if (seenWindowKeys.length > PROGRESS_LIMITS.maxSeenWindowKeys) {
        const evicted = seenWindowKeys.shift();
        seenWindowSet.delete(evicted);
      }
      seenWindowSet.add(windowKey);
      cursorMs = endedAtMs;
      totalObservedWindowMs += durationMs;
      processedWindows += 1;
    };

    if (refusalReason !== null) {
      recordWindow();
      refusedWindows += 1;
      refusedByReason[refusalReason] += 1;
      excludedMsByReason[refusalReason] += durationMs;
      return refuse(refusalReason, {
        credited: false,
        duplicate: false,
        status: 'REFUSED',
        creditedMicroXp: 0,
        reason: refusalReason,
        windowKey,
        cursorMs,
        activePlayMs,
        activePlaySeconds: activePlayMs / 1000,
        xpBalance: balanceMicroXp,
        level: currentLevel(),
        window: {
          startedAtMs,
          endedAtMs,
          durationMs,
          scope,
          controlMode,
          paused,
          focused,
          visible,
        },
      });
    }

    // Preflight entry capacity/overflow before mutating any state.
    let entryId;
    try {
      entryId = xpEntryId(playerId, XP_CAUSE_TYPES.ACTIVE_TIME, windowKey);
    } catch (error) {
      return refusedResult(error.reason ?? PROGRESS_REASONS.INVALID_ID, { field: error.field }, 'activeTimeRejected');
    }
    if (entryById.has(entryId)) {
      duplicateWindows += 1;
      return allow({
        credited: false,
        duplicate: true,
        status: 'DUPLICATE',
        reason: PROGRESS_REASONS.DUPLICATE,
        creditedMicroXp: 0,
        entryId,
        windowKey,
        cursorMs,
      });
    }
    if (entries.length >= PROGRESS_LIMITS.maxEntries) {
      return refusedResult(PROGRESS_REASONS.ENTRY_LIMIT, { limit: PROGRESS_LIMITS.maxEntries, entryId }, 'activeTimeRejected');
    }
    const nextActiveMs = activePlayMs + durationMs;
    if (!Number.isSafeInteger(nextActiveMs)) {
      return refusedResult(PROGRESS_REASONS.BALANCE_OVERFLOW, { entryId }, 'activeTimeRejected');
    }
    const creditMicroXp = microXpForMs(nextActiveMs) - microXpForMs(activePlayMs);
    const nextBalance = balanceMicroXp + creditMicroXp;
    if (!Number.isSafeInteger(nextBalance)) {
      return refusedResult(PROGRESS_REASONS.BALANCE_OVERFLOW, { entryId }, 'activeTimeRejected');
    }
    const evidence = deepFreeze({
      windowKey,
      startedAtMs,
      endedAtMs,
      durationMs,
      scope,
      controlMode,
      paused: false,
      focused: true,
      visible: true,
    });
    const entry = makeEntryRecord({
      entryId,
      ruleVersion: XP_RULE_VERSION,
      causeType: XP_CAUSE_TYPES.ACTIVE_TIME,
      causeId: windowKey,
      amountMicroXp: creditMicroXp,
      tick,
      realTimeMs: endedAtMs,
      evidence,
      balanceAfterMicroXp: nextBalance,
    });
    recordWindow();
    activePlayMs = nextActiveMs;
    entries = [...entries, entry];
    entryById.set(entryId, entry);
    balanceMicroXp = nextBalance;
    creditedWindows += 1;
    counters.entriesAdded += 1;
    counters.activeTimeCreditsGained += 1;
    return allow({
      credited: true,
      duplicate: false,
      status: 'CREDITED',
      reason: null,
      creditedMicroXp: creditMicroXp,
      entry,
      entryId,
      xpBalance: balanceMicroXp,
      level: currentLevel(),
      activePlayMs,
      activePlaySeconds: activePlayMs / 1000,
      windowKey,
      cursorMs,
      window: evidence,
    });
  }

  function snapshot() {
    return deepFreeze({
      version: PROGRESS_VERSION,
      schemaVersion: PROGRESS_SCHEMA_VERSION,
      kind: 'player-progress-snapshot',
      units: PROGRESS_UNITS,
      playerId,
      xpRuleVersion: XP_RULE_VERSION,
      levelTableVersion: LEVEL_TABLE_VERSION,
      xpBalance: balanceMicroXp,
      lifetimeXpEarned: balanceMicroXp,
      level: currentLevel(),
      activePlayMs,
      activePlaySeconds: activePlayMs / 1000,
      entries: [...entries],
      activeTime: {
        cursorMs,
        lastInputAtMs,
        activePlayMs,
        totalObservedWindowMs,
        processedWindows,
        creditedWindows,
        refusedWindows,
        duplicateWindows,
        rejectedWindows,
        unobservedMs,
        offlineGaps,
        unobservedGaps,
        refusedByReason: cloneRefusalRecord(refusedByReason),
        excludedMsByReason: cloneRefusalRecord(excludedMsByReason),
        seenWindowKeys: [...seenWindowKeys],
      },
      counters: cloneCounterRecord(counters),
      policy: { ...ACTIVE_TIME_POLICY },
    });
  }

  function restore(snapshotInput) {
    const decoded = decodePlayerProgressSnapshot(snapshotInput);
    if (!decoded.ok) {
      return refuse(decoded.reason, {
        restored: false,
        status: 'REFUSED',
        field: decoded.field,
      });
    }
    const next = decoded.snapshot;
    if (next.playerId !== playerId) {
      return refuse(PROGRESS_REASONS.PLAYER_MISMATCH, {
        restored: false,
        status: 'REFUSED',
        field: 'playerId',
      });
    }
    const currentLevelValue = currentLevel();
    if (next.level < currentLevelValue) {
      return refuse(PROGRESS_REASONS.LEVEL_REGRESSION, {
        restored: false,
        status: 'REFUSED',
        currentLevel: currentLevelValue,
        snapshotLevel: next.level,
      });
    }
    if (next.xpBalance < balanceMicroXp) {
      return refuse(PROGRESS_REASONS.XP_REGRESSION, {
        restored: false,
        status: 'REFUSED',
        currentXpBalance: balanceMicroXp,
        snapshotXpBalance: next.xpBalance,
      });
    }
    if (next.entries.length < entries.length) {
      return refuse(PROGRESS_REASONS.LEDGER_DIVERGED, {
        restored: false,
        status: 'REFUSED',
        currentEntries: entries.length,
        snapshotEntries: next.entries.length,
      });
    }
    for (let index = 0; index < entries.length; index += 1) {
      if (canonicalStringify(next.entries[index]) !== canonicalStringify(entries[index])) {
        return refuse(PROGRESS_REASONS.LEDGER_DIVERGED, {
          restored: false,
          status: 'REFUSED',
          entryIndex: index,
        });
      }
    }
    if (cursorMs !== null) {
      const nextCursor = next.activeTime.cursorMs;
      if (nextCursor === null || nextCursor < cursorMs) {
        return refuse(PROGRESS_REASONS.STALE_CURSOR, {
          restored: false,
          status: 'REFUSED',
          currentCursorMs: cursorMs,
          snapshotCursorMs: nextCursor,
        });
      }
    }

    // Commit verified state atomically.
    entries = [...next.entries];
    entryById = new Map(entries.map((entry) => [entry.entryId, entry]));
    balanceMicroXp = next.xpBalance;
    const at = next.activeTime;
    cursorMs = at.cursorMs;
    lastInputAtMs = at.lastInputAtMs;
    activePlayMs = at.activePlayMs;
    totalObservedWindowMs = at.totalObservedWindowMs;
    processedWindows = at.processedWindows;
    creditedWindows = at.creditedWindows;
    refusedWindows = at.refusedWindows;
    duplicateWindows = at.duplicateWindows;
    rejectedWindows = at.rejectedWindows;
    unobservedMs = at.unobservedMs;
    offlineGaps = at.offlineGaps;
    unobservedGaps = at.unobservedGaps;
    refusedByReason = cloneRefusalRecord(at.refusedByReason);
    excludedMsByReason = cloneRefusalRecord(at.excludedMsByReason);
    seenWindowKeys = [...at.seenWindowKeys];
    seenWindowSet = new Set(seenWindowKeys);
    counters = cloneCounterRecord(next.counters);
    return allow({
      restored: true,
      status: 'RESTORED',
      reason: null,
      xpBalance: balanceMicroXp,
      level: currentLevel(),
      entries: entries.length,
      cursorMs,
    });
  }

  function stats() {
    return deepFreeze({
      version: PROGRESS_VERSION,
      schemaVersion: PROGRESS_SCHEMA_VERSION,
      playerId,
      xpBalance: balanceMicroXp,
      level: currentLevel(),
      entries: entries.length,
      entryLimit: PROGRESS_LIMITS.maxEntries,
      cursorMs,
      lastInputAtMs,
      activePlayMs,
      activePlaySeconds: activePlayMs / 1000,
      counters: cloneCounterRecord(counters),
      refusalReasons: ACTIVE_TIME_REFUSAL_REASONS,
      activeTimePolicy: ACTIVE_TIME_POLICY,
      xpRuleVersion: XP_RULE_VERSION,
      levelTableVersion: LEVEL_TABLE_VERSION,
    });
  }

  const controller = {
    get playerId() { return playerId; },
    get xpBalance() { return balanceMicroXp; },
    get balanceMicroXp() { return balanceMicroXp; },
    get lifetimeXpEarned() { return balanceMicroXp; },
    get activePlayMs() { return activePlayMs; },
    get activePlaySeconds() { return activePlayMs / 1000; },
    get level() { return currentLevel(); },
    get xpRuleVersion() { return XP_RULE_VERSION; },
    get levelTableVersion() { return LEVEL_TABLE_VERSION; },
    get entries() { return Object.freeze([...entries]); },
    get lastInputAtMs() { return lastInputAtMs; },
    get cursorMs() { return cursorMs; },
    creditMission,
    creditDaily,
    observeActiveTime,
    recordInput,
    readModel: buildReadModel,
    levelProgress() { return levelProgressForMicroXp(balanceMicroXp); },
    snapshot,
    restore,
    stats,
  };
  return Object.freeze(controller);
}

/* -------------------------------------------------------------------------- */
/* PlayerProgress snapshot validation                                         */
/* -------------------------------------------------------------------------- */

function validateProgressEntry(raw, index, context) {
  const path = `entries[${index}]`;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: inspected.reason, field: path };
  const allowed = checkAllowedFields(inspected, ENTRY_FIELD_SET);
  if (!allowed.ok) return { ok: false, reason: allowed.reason, field: `${path}.${allowed.field}` };
  const required = checkRequiredFields(inspected, ENTRY_FIELDS);
  if (!required.ok) return { ok: false, reason: required.reason, field: `${path}.${required.field}` };
  const fields = inspected.fields;
  const entryId = fields.get('entryId');
  const ruleVersion = fields.get('ruleVersion');
  const causeType = fields.get('causeType');
  const causeId = fields.get('causeId');
  const amountMicroXp = fields.get('amountMicroXp');
  const tick = fields.get('tick');
  const realTimeMs = fields.get('realTimeMs');
  const rawEvidence = fields.get('evidence');
  const balanceAfterMicroXp = fields.get('balanceAfterMicroXp');

  if (typeof entryId !== 'string' || !isBoundedId(entryId, PROGRESS_LIMITS.entryIdCodeUnits)) {
    return { ok: false, reason: PROGRESS_REASONS.ENTRY_IDENTITY_MISMATCH, field: `${path}.entryId` };
  }
  if (ruleVersion !== context.xpRuleVersion) {
    return { ok: false, reason: PROGRESS_REASONS.UNSUPPORTED_VERSION, field: `${path}.ruleVersion` };
  }
  if (typeof causeType !== 'string' || !XP_CAUSE_TYPE_SET.has(causeType)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_CAUSE_TYPE, field: `${path}.causeType` };
  }
  if (!isBoundedId(causeId, PROGRESS_LIMITS.causeIdCodeUnits)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_CAUSE_ID, field: `${path}.causeId` };
  }
  const amount = validateAmountMicroXp(amountMicroXp);
  if (!amount.ok) return { ok: false, reason: amount.reason, field: `${path}.amountMicroXp` };
  if (!isNonNegativeSafeInteger(tick)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_TICK, field: `${path}.tick` };
  }
  if (realTimeMs !== null && !isNonNegativeSafeInteger(realTimeMs)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REAL_TIME, field: `${path}.realTimeMs` };
  }
  if (!isNonNegativeSafeInteger(balanceAfterMicroXp)) {
    return { ok: false, reason: PROGRESS_REASONS.RUNNING_BALANCE_MISMATCH, field: `${path}.balanceAfterMicroXp` };
  }
  let expectedEntryId;
  try {
    expectedEntryId = xpEntryId(context.playerId, causeType, causeId);
  } catch (error) {
    return { ok: false, reason: PROGRESS_REASONS.ENTRY_IDENTITY_MISMATCH, field: `${path}.entryId` };
  }
  if (entryId !== expectedEntryId) {
    return { ok: false, reason: PROGRESS_REASONS.ENTRY_IDENTITY_MISMATCH, field: `${path}.entryId` };
  }
  if (context.seenEntryIds.has(entryId)) {
    return { ok: false, reason: PROGRESS_REASONS.ENTRY_DUPLICATE, field: `${path}.entryId` };
  }
  context.seenEntryIds.add(entryId);

  const evidenceClone = cloneBoundedJson(rawEvidence, `${path}.evidence`, 0, new Set());
  if (!evidenceClone.ok) {
    return { ok: false, reason: evidenceClone.reason, field: evidenceClone.field };
  }
  const evidence = evidenceClone.value;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_EVIDENCE, field: `${path}.evidence` };
  }

  if (causeType === XP_CAUSE_TYPES.MISSION) {
    if (evidence.rewardIdentity !== causeId
      || evidence.kind !== MISSION_REWARD_TYPES.XP
      || evidence.status !== MISSION_REWARD_STATUS.GRANTED
      || evidence.amountMicroXp !== amount.value
      || !isBoundedId(evidence.namespace, PROGRESS_LIMITS.namespaceCodeUnits)
      || !isBoundedId(evidence.missionId, PROGRESS_LIMITS.missionIdCodeUnits)
      || !isPositiveSafeInteger(evidence.definitionVersion)
      || !isBoundedId(evidence.rewardId, PROGRESS_LIMITS.rewardIdCodeUnits)
      || !isBoundedId(evidence.completionKey, 256)
      || !isPositiveSafeInteger(evidence.attempt)) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
    let expectedIdentity;
    try {
      expectedIdentity = missionRewardId(
        evidence.namespace,
        evidence.missionId,
        evidence.definitionVersion,
        evidence.rewardId,
      );
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
    if (expectedIdentity !== causeId) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
  } else if (causeType === XP_CAUSE_TYPES.DAILY) {
    if (evidence.dailyRewardId !== causeId
      || evidence.playerId !== context.playerId
      || evidence.kind !== MISSION_REWARD_TYPES.XP
      || evidence.status !== MISSION_REWARD_STATUS.GRANTED
      || evidence.amountMicroXp !== amount.value
      || !isBoundedId(evidence.instanceId, PROGRESS_LIMITS.namespaceCodeUnits)) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
    let expectedIdentity;
    try {
      expectedIdentity = dailyRewardId(context.playerId, evidence.instanceId);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
    if (expectedIdentity !== causeId) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
  } else if (causeType === XP_CAUSE_TYPES.CHALLENGE) {
    if (evidence.causeId !== causeId
      || evidence.kind !== MISSION_REWARD_TYPES.XP
      || evidence.status !== MISSION_REWARD_STATUS.GRANTED
      || evidence.amountMicroXp !== amount.value) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
  } else if (causeType === XP_CAUSE_TYPES.ACTIVE_TIME) {
    const startedAtMs = evidence.startedAtMs;
    const endedAtMs = evidence.endedAtMs;
    const durationMs = evidence.durationMs;
    if (evidence.windowKey !== causeId
      || !isNonNegativeSafeInteger(startedAtMs)
      || !isNonNegativeSafeInteger(endedAtMs)
      || !isPositiveSafeInteger(durationMs)
      || endedAtMs - startedAtMs !== durationMs
      || durationMs > ACTIVE_TIME_POLICY.maxObservationWindowMs
      || activeWindowKey(startedAtMs, endedAtMs) !== causeId
      || evidence.scope !== ACTIVE_TIME_SCOPES.ACADEMY
      || evidence.paused !== false
      || evidence.focused !== true
      || evidence.visible !== true
      || typeof evidence.controlMode !== 'string'
      || !CONTROL_MODE_SET.has(evidence.controlMode)
      || realTimeMs !== endedAtMs) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.evidence` };
    }
    if (context.lastActiveEndMs !== null && startedAtMs < context.lastActiveEndMs) {
      return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: `${path}.evidence` };
    }
    const activeBefore = context.activeMs;
    const activeAfter = activeBefore + durationMs;
    if (!Number.isSafeInteger(activeAfter)) {
      return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: `${path}.evidence` };
    }
    const expectedCredit = microXpForMs(activeAfter) - microXpForMs(activeBefore);
    if (amount.value !== expectedCredit) {
      return { ok: false, reason: PROGRESS_REASONS.ACTIVE_CREDIT_MISMATCH, field: `${path}.amountMicroXp` };
    }
    context.activeMs = activeAfter;
    context.activeEntryCount += 1;
    context.lastActiveEndMs = endedAtMs;
  }

  const nextBalance = context.balance + amount.value;
  if (!Number.isSafeInteger(nextBalance) || balanceAfterMicroXp !== nextBalance) {
    return { ok: false, reason: PROGRESS_REASONS.RUNNING_BALANCE_MISMATCH, field: `${path}.balanceAfterMicroXp` };
  }
  context.balance = nextBalance;

  return {
    ok: true,
    entry: makeEntryRecord({
      entryId,
      ruleVersion,
      causeType,
      causeId,
      amountMicroXp: amount.value,
      tick,
      realTimeMs,
      evidence,
      balanceAfterMicroXp,
    }),
  };
}

function decodePlayerProgressSnapshot(rawInput, options = {}) {
  let raw = rawInput;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(rawInput);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'snapshot' };
    }
  }
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: inspected.field };
  const allowed = checkAllowedFields(inspected, SNAPSHOT_FIELD_SET);
  if (!allowed.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: allowed.field };
  const required = checkRequiredFields(inspected, SNAPSHOT_FIELDS);
  if (!required.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: required.field };
  const fields = inspected.fields;

  if (fields.get('version') !== PROGRESS_VERSION
    || fields.get('schemaVersion') !== PROGRESS_SCHEMA_VERSION
    || fields.get('kind') !== 'player-progress-snapshot'
    || fields.get('units') !== PROGRESS_UNITS) {
    return { ok: false, reason: PROGRESS_REASONS.UNSUPPORTED_VERSION, field: 'version' };
  }
  const playerId = fields.get('playerId');
  if (!isBoundedId(playerId, PROGRESS_LIMITS.playerIdCodeUnits)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_PLAYER_ID, field: 'playerId' };
  }
  const xpRuleVersion = fields.get('xpRuleVersion');
  if (xpRuleVersion !== XP_RULE_VERSION) {
    return { ok: false, reason: PROGRESS_REASONS.UNSUPPORTED_VERSION, field: 'xpRuleVersion' };
  }
  const levelTableVersion = fields.get('levelTableVersion');
  if (levelTableVersion !== LEVEL_TABLE_VERSION) {
    return { ok: false, reason: PROGRESS_REASONS.UNSUPPORTED_VERSION, field: 'levelTableVersion' };
  }
  const rawPolicy = fields.get('policy');
  const policyInspected = inspectPlainRecord(rawPolicy);
  if (!policyInspected.ok) return { ok: false, reason: PROGRESS_REASONS.POLICY_MISMATCH, field: 'policy' };
  for (const key of Object.keys(ACTIVE_TIME_POLICY)) {
    if (policyInspected.fields.get(key) !== ACTIVE_TIME_POLICY[key] || policyInspected.names.length !== Object.keys(ACTIVE_TIME_POLICY).length) {
      return { ok: false, reason: PROGRESS_REASONS.POLICY_MISMATCH, field: 'policy' };
    }
  }

  const rawEntries = fields.get('entries');
  if (!Array.isArray(rawEntries)) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'entries' };
  if (rawEntries.length > PROGRESS_LIMITS.maxEntries) {
    return { ok: false, reason: PROGRESS_REASONS.ENTRY_LIMIT, field: 'entries' };
  }
  const context = {
    playerId,
    xpRuleVersion,
    seenEntryIds: new Set(),
    balance: 0,
    activeMs: 0,
    activeEntryCount: 0,
    lastActiveEndMs: null,
  };
  const entries = [];
  for (let index = 0; index < rawEntries.length; index += 1) {
    if (!hasOwn(rawEntries, index)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `entries[${index}]` };
    }
    const parsed = validateProgressEntry(rawEntries[index], index, context);
    if (!parsed.ok) return parsed;
    entries.push(parsed.entry);
  }
  const computedBalance = context.balance;
  const computedLevel = levelForMicroXp(computedBalance);

  if (fields.get('xpBalance') !== computedBalance) {
    return { ok: false, reason: PROGRESS_REASONS.BALANCE_MISMATCH, field: 'xpBalance' };
  }
  if (fields.get('lifetimeXpEarned') !== computedBalance) {
    return { ok: false, reason: PROGRESS_REASONS.LIFETIME_MISMATCH, field: 'lifetimeXpEarned' };
  }
  if (fields.get('level') !== computedLevel) {
    return { ok: false, reason: PROGRESS_REASONS.LEVEL_MISMATCH, field: 'level' };
  }
  if (fields.get('activePlayMs') !== context.activeMs) {
    return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: 'activePlayMs' };
  }
  if (fields.get('activePlaySeconds') !== context.activeMs / 1000) {
    return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: 'activePlaySeconds' };
  }

  const rawActive = fields.get('activeTime');
  const activeInspected = inspectPlainRecord(rawActive);
  if (!activeInspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'activeTime' };
  const activeAllowed = checkAllowedFields(activeInspected, ACTIVE_TIME_SNAPSHOT_FIELD_SET);
  if (!activeAllowed.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `activeTime.${activeAllowed.field}` };
  const activeRequired = checkRequiredFields(activeInspected, ACTIVE_TIME_SNAPSHOT_FIELDS);
  if (!activeRequired.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `activeTime.${activeRequired.field}` };
  const af = activeInspected.fields;

  const numericActiveFields = [
    'activePlayMs', 'totalObservedWindowMs', 'processedWindows', 'creditedWindows',
    'refusedWindows', 'duplicateWindows', 'rejectedWindows', 'unobservedMs',
    'offlineGaps', 'unobservedGaps',
  ];
  for (const name of numericActiveFields) {
    if (!isNonNegativeSafeInteger(af.get(name))) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `activeTime.${name}` };
    }
  }
  const cursorMs = af.get('cursorMs');
  if (cursorMs !== null && !isNonNegativeSafeInteger(cursorMs)) {
    return { ok: false, reason: PROGRESS_REASONS.CURSOR_MISMATCH, field: 'activeTime.cursorMs' };
  }
  const lastInputAtMs = af.get('lastInputAtMs');
  if (lastInputAtMs !== null && !isNonNegativeSafeInteger(lastInputAtMs)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REAL_TIME, field: 'activeTime.lastInputAtMs' };
  }

  const refusedByReason = {};
  const excludedMsByReason = {};
  for (const [fieldName, target] of [['refusedByReason', refusedByReason], ['excludedMsByReason', excludedMsByReason]]) {
    const rawRecord = af.get(fieldName);
    const recordInspected = inspectPlainRecord(rawRecord);
    if (!recordInspected.ok || recordInspected.names.length !== REFUSAL_REASON_KEYS.length) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `activeTime.${fieldName}` };
    }
    for (const key of REFUSAL_REASON_KEYS) {
      const value = recordInspected.fields.get(key);
      if (!isNonNegativeSafeInteger(value)) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `activeTime.${fieldName}.${key}` };
      }
      target[key] = value;
    }
  }

  const rawSeen = af.get('seenWindowKeys');
  if (!Array.isArray(rawSeen) || rawSeen.length > PROGRESS_LIMITS.maxSeenWindowKeys) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'activeTime.seenWindowKeys' };
  }
  const seenWindowKeys = [];
  const seenSet = new Set();
  let previousEnd = null;
  let maxEnd = null;
  for (let index = 0; index < rawSeen.length; index += 1) {
    if (!hasOwn(rawSeen, index)) {
      return { ok: false, reason: PROGRESS_REASONS.SEEN_WINDOW_INVALID, field: `activeTime.seenWindowKeys[${index}]` };
    }
    const key = rawSeen[index];
    const parsedKey = parseWindowKey(key);
    if (!parsedKey) {
      return { ok: false, reason: PROGRESS_REASONS.SEEN_WINDOW_INVALID, field: `activeTime.seenWindowKeys[${index}]` };
    }
    if (seenSet.has(parsedKey.key)) {
      return { ok: false, reason: PROGRESS_REASONS.SEEN_WINDOW_DUPLICATE, field: `activeTime.seenWindowKeys[${index}]` };
    }
    if (previousEnd !== null && parsedKey.startedAtMs < previousEnd) {
      return { ok: false, reason: PROGRESS_REASONS.SEEN_WINDOW_INVALID, field: `activeTime.seenWindowKeys[${index}]` };
    }
    if (cursorMs !== null && parsedKey.endedAtMs > cursorMs) {
      return { ok: false, reason: PROGRESS_REASONS.CURSOR_MISMATCH, field: `activeTime.seenWindowKeys[${index}]` };
    }
    seenSet.add(parsedKey.key);
    seenWindowKeys.push(parsedKey.key);
    previousEnd = parsedKey.endedAtMs;
    if (maxEnd === null || parsedKey.endedAtMs > maxEnd) maxEnd = parsedKey.endedAtMs;
  }
  if (cursorMs === null) {
    if (seenWindowKeys.length > 0 || context.activeMs > 0 || af.get('processedWindows') > 0) {
      return { ok: false, reason: PROGRESS_REASONS.CURSOR_MISMATCH, field: 'activeTime.cursorMs' };
    }
  } else {
    if (seenWindowKeys.length === 0 || maxEnd !== cursorMs) {
      return { ok: false, reason: PROGRESS_REASONS.CURSOR_MISMATCH, field: 'activeTime.cursorMs' };
    }
  }
  if (af.get('activePlayMs') !== context.activeMs) {
    return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: 'activeTime.activePlayMs' };
  }
  if (af.get('creditedWindows') !== context.activeEntryCount) {
    return { ok: false, reason: PROGRESS_REASONS.COUNTER_MISMATCH, field: 'activeTime.creditedWindows' };
  }
  const refusedSum = REFUSAL_REASON_KEYS.reduce((sum, key) => sum + refusedByReason[key], 0);
  const excludedSum = REFUSAL_REASON_KEYS.reduce((sum, key) => sum + excludedMsByReason[key], 0);
  if (af.get('refusedWindows') !== refusedSum) {
    return { ok: false, reason: PROGRESS_REASONS.COUNTER_MISMATCH, field: 'activeTime.refusedWindows' };
  }
  if (af.get('processedWindows') !== af.get('creditedWindows') + af.get('refusedWindows')) {
    return { ok: false, reason: PROGRESS_REASONS.COUNTER_MISMATCH, field: 'activeTime.processedWindows' };
  }
  if (af.get('totalObservedWindowMs') !== context.activeMs + excludedSum) {
    return { ok: false, reason: PROGRESS_REASONS.ACTIVE_TIME_MISMATCH, field: 'activeTime.totalObservedWindowMs' };
  }

  const rawCounters = fields.get('counters');
  const countersInspected = inspectPlainRecord(rawCounters);
  if (!countersInspected.ok || countersInspected.names.length !== COUNTER_KEYS.length) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'counters' };
  }
  const counters = {};
  for (const key of COUNTER_KEYS) {
    if (!countersInspected.fields.has(key)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `counters.${key}` };
    }
    const value = countersInspected.fields.get(key);
    if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `counters.${key}` };
    }
    counters[key] = value;
  }
  let missionEntryCount = 0;
  let dailyEntryCount = 0;
  let challengeEntryCount = 0;
  let activeEntryCount = 0;
  for (const entry of entries) {
    if (entry.causeType === XP_CAUSE_TYPES.MISSION) missionEntryCount += 1;
    else if (entry.causeType === XP_CAUSE_TYPES.DAILY) dailyEntryCount += 1;
    else if (entry.causeType === XP_CAUSE_TYPES.CHALLENGE) challengeEntryCount += 1;
    else activeEntryCount += 1;
  }
  if (counters.entriesAdded !== entries.length
    || counters.missionCreditsGained !== missionEntryCount
    || counters.dailyCreditsGained !== dailyEntryCount
    || counters.challengeCreditsGained !== challengeEntryCount
    || counters.activeTimeCreditsGained !== activeEntryCount) {
    return { ok: false, reason: PROGRESS_REASONS.COUNTER_MISMATCH, field: 'counters' };
  }

  if (options.playerId !== undefined && options.playerId !== playerId) {
    return { ok: false, reason: PROGRESS_REASONS.PLAYER_MISMATCH, field: 'playerId' };
  }

  const normalized = deepFreeze({
    version: PROGRESS_VERSION,
    schemaVersion: PROGRESS_SCHEMA_VERSION,
    kind: 'player-progress-snapshot',
    units: PROGRESS_UNITS,
    playerId,
    xpRuleVersion,
    levelTableVersion,
    xpBalance: computedBalance,
    lifetimeXpEarned: computedBalance,
    level: computedLevel,
    activePlayMs: context.activeMs,
    activePlaySeconds: context.activeMs / 1000,
    entries,
    activeTime: {
      cursorMs,
      lastInputAtMs,
      activePlayMs: context.activeMs,
      totalObservedWindowMs: af.get('totalObservedWindowMs'),
      processedWindows: af.get('processedWindows'),
      creditedWindows: af.get('creditedWindows'),
      refusedWindows: af.get('refusedWindows'),
      duplicateWindows: af.get('duplicateWindows'),
      rejectedWindows: af.get('rejectedWindows'),
      unobservedMs: af.get('unobservedMs'),
      offlineGaps: af.get('offlineGaps'),
      unobservedGaps: af.get('unobservedGaps'),
      refusedByReason,
      excludedMsByReason,
      seenWindowKeys,
    },
    counters,
    policy: { ...ACTIVE_TIME_POLICY },
  });
  return { ok: true, snapshot: normalized };
}

/**
 * Pure snapshot validation. Accepts a snapshot object or JSON string and an
 * optional `{ playerId }` expectation. Recomputes balance, lifetime total,
 * level, every entry identity/running balance and active-time cursor/credits.
 * Returns `{ ok, reason, field?, snapshot }` with a frozen normalized snapshot.
 */
export function validatePlayerProgressSnapshot(rawInput, options = {}) {
  if (options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    return refuse(PROGRESS_REASONS.INVALID_OPTIONS, { field: 'options' });
  }
  const decoded = decodePlayerProgressSnapshot(rawInput, options ?? {});
  if (!decoded.ok) return refuse(decoded.reason, { field: decoded.field });
  return allow({ snapshot: decoded.snapshot });
}

/**
 * Parse and fully verify a PlayerProgress snapshot. Throws
 * `ProgressValidationError` (`.reason`, `.field`) on invalid/forged snapshots.
 */
export function parsePlayerProgress(rawInput, options = {}) {
  const decoded = decodePlayerProgressSnapshot(rawInput, options ?? {});
  if (!decoded.ok) {
    throw new ProgressValidationError('invalid player progress snapshot', decoded.reason, decoded.field);
  }
  return decoded.snapshot;
}

/* -------------------------------------------------------------------------- */
/* Mission rewards, additive unlocks and attempt records                      */
/* -------------------------------------------------------------------------- */

const missionRewardLedgers = new WeakSet();

const REWARD_LEDGER_LIMITS = Object.freeze({
  maxMissions: PROGRESS_LIMITS.maxMissions,
  maxAttemptsPerMission: PROGRESS_LIMITS.maxAttemptsPerMission,
  maxCompletions: PROGRESS_LIMITS.maxCompletions,
  maxRewards: PROGRESS_LIMITS.maxRewards,
  maxCapabilities: PROGRESS_LIMITS.maxCapabilities,
  maxVehicles: PROGRESS_LIMITS.maxVehicles,
  maxMissionStates: PROGRESS_LIMITS.maxMissionStates,
  maxMissionRewardsPerMission: PROGRESS_LIMITS.maxMissionRewardsPerMission,
  identityCodeUnits: 256,
});

const REWARD_COUNTER_KEYS = Object.freeze([
  'settlements', 'duplicateSettlements', 'noRewardSettlements',
  'rewardsGranted', 'rewardsSkipped', 'failuresRecorded', 'resets', 'rejected',
]);

function createRewardCounters() {
  const counters = {};
  for (const key of REWARD_COUNTER_KEYS) counters[key] = 0;
  return counters;
}

function cloneRewardCounters(source) {
  const counters = {};
  for (const key of REWARD_COUNTER_KEYS) counters[key] = source[key];
  return counters;
}

function parseMissionRewardDescriptor(descriptor, missionId, index) {
  const path = `mission ${missionId} rewards[${index}]`;
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD, field: path };
  }
  const rewardId = descriptor.rewardId;
  if (!isBoundedId(rewardId, PROGRESS_LIMITS.rewardIdCodeUnits)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD_ID, field: `${path}.rewardId` };
  }
  const hasType = hasOwn(descriptor, 'type') && descriptor.type !== undefined && descriptor.type !== null;
  const hasKind = hasOwn(descriptor, 'kind') && descriptor.kind !== undefined && descriptor.kind !== null;
  if (hasType && hasKind && descriptor.type !== descriptor.kind) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD_TYPE, field: path };
  }
  const type = hasType ? descriptor.type : descriptor.kind;
  if (typeof type !== 'string' || !MISSION_REWARD_TYPE_SET.has(type)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD_TYPE, field: path };
  }
  if (type === MISSION_REWARD_TYPES.XP) {
    const amount = validateAmountMicroXp(descriptor.amountMicroXp);
    if (!amount.ok) {
      return { ok: false, reason: amount.reason, field: `${path}.amountMicroXp` };
    }
    return {
      ok: true,
      value: deepFreeze({
        rewardId,
        type: MISSION_REWARD_TYPES.XP,
        kind: MISSION_REWARD_TYPES.XP,
        amountMicroXp: amount.value,
      }),
    };
  }
  let capabilityKind;
  let prefix;
  if (type === MISSION_REWARD_TYPES.UNLOCK_CHALLENGE) {
    capabilityKind = CAPABILITY_KINDS.CHALLENGE;
    prefix = 'challenge:';
  } else if (type === MISSION_REWARD_TYPES.UNLOCK_VEHICLE_CLASS) {
    capabilityKind = CAPABILITY_KINDS.VEHICLE_CLASS;
    prefix = 'vehicle-class:';
  } else {
    capabilityKind = CAPABILITY_KINDS.ANALYSIS_TOOL;
    prefix = 'analysis:';
  }
  const candidate = descriptor.targetId
    ?? descriptor.challengeId
    ?? descriptor.classId
    ?? descriptor.toolId
    ?? descriptor.analysisToolId
    ?? descriptor.capabilityId
    ?? descriptor.target
    ?? rewardId;
  let targetId = candidate;
  if (typeof targetId === 'string' && targetId.startsWith(prefix)) {
    targetId = targetId.slice(prefix.length);
  }
  if (!isBoundedId(targetId, PROGRESS_LIMITS.capabilityCodeUnits - prefix.length)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD, field: `${path}.targetId` };
  }
  const capability = `${prefix}${targetId}`;
  if (capability.length > PROGRESS_LIMITS.capabilityCodeUnits) {
    return { ok: false, reason: PROGRESS_REASONS.CAPABILITY_LIMIT, field: `${path}.capability` };
  }
  return {
    ok: true,
    value: deepFreeze({
      rewardId,
      type,
      kind: type,
      capabilityKind,
      targetId,
      capability,
    }),
  };
}

function buildMissionRewardsCatalog(definitionsRaw) {
  if (!Array.isArray(definitionsRaw)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_DEFINITION, field: 'definitions' };
  }
  if (definitionsRaw.length > REWARD_LEDGER_LIMITS.maxMissions) {
    return { ok: false, reason: PROGRESS_REASONS.STATE_LIMIT, field: 'definitions' };
  }
  const definitions = [];
  const byMissionId = new Map();
  const parsedRewardsByMissionId = new Map();
  for (let index = 0; index < definitionsRaw.length; index += 1) {
    const validated = validateMissionDefinition(definitionsRaw[index]);
    if (!validated.ok) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_DEFINITION, field: `definitions[${index}].${validated.field ?? ''}`.replace(/\.$/, '') };
    }
    const definition = validated.definition;
    if (byMissionId.has(definition.missionId)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_DEFINITION, field: `definitions[${index}].missionId` };
    }
    if (definition.rewards.length > REWARD_LEDGER_LIMITS.maxMissionRewardsPerMission) {
      return { ok: false, reason: PROGRESS_REASONS.STATE_LIMIT, field: `definitions[${index}].rewards` };
    }
    const parsedRewards = [];
    for (let rewardIndex = 0; rewardIndex < definition.rewards.length; rewardIndex += 1) {
      const parsed = parseMissionRewardDescriptor(definition.rewards[rewardIndex], definition.missionId, rewardIndex);
      if (!parsed.ok) return parsed;
      parsedRewards.push(parsed.value);
    }
    byMissionId.set(definition.missionId, definition);
    parsedRewardsByMissionId.set(definition.missionId, Object.freeze(parsedRewards));
    definitions.push(definition);
  }
  definitions.sort((a, b) => compareCodeUnits(a.missionId, b.missionId));
  const digest = fnv1a64Hex(canonicalStringify(definitions));
  return {
    ok: true,
    catalog: Object.freeze({
      definitions: Object.freeze(definitions),
      byMissionId,
      parsedRewardsByMissionId,
      digest,
    }),
  };
}

function buildBaseCapabilities(vehicleClasses) {
  let classes;
  if (vehicleClasses === undefined) {
    classes = [...FLEET_CLASS_IDS];
  } else {
    if (!Array.isArray(vehicleClasses) || vehicleClasses.length === 0 || vehicleClasses.length > REWARD_LEDGER_LIMITS.maxVehicles) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_OPTIONS, field: 'vehicleClasses' };
    }
    classes = [];
    const seen = new Set();
    for (const classId of vehicleClasses) {
      if (!isBoundedId(classId, PROGRESS_LIMITS.capabilityCodeUnits - 'vehicle-class:'.length) || seen.has(classId)) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_OPTIONS, field: 'vehicleClasses' };
      }
      seen.add(classId);
      classes.push(classId);
    }
  }
  const capabilities = [
    Object.freeze({
      capability: BASE_CAPABILITY_IDS.DRIVE_EXISTING_VEHICLES,
      kind: CAPABILITY_KINDS.ACCESS,
      source: 'BASE',
      provenance: null,
    }),
    Object.freeze({
      capability: BASE_CAPABILITY_IDS.SELECT_ANY_TAXI,
      kind: CAPABILITY_KINDS.ACCESS,
      source: 'BASE',
      provenance: null,
    }),
    ...classes.map((classId) => Object.freeze({
      capability: `vehicle-class:${classId}`,
      kind: CAPABILITY_KINDS.VEHICLE_CLASS,
      source: 'BASE',
      provenance: null,
    })),
  ];
  if (capabilities.length > REWARD_LEDGER_LIMITS.maxCapabilities) {
    return { ok: false, reason: PROGRESS_REASONS.CAPABILITY_LIMIT, field: 'vehicleClasses' };
  }
  return { ok: true, capabilities: Object.freeze(capabilities) };
}

function makeRewardRecordFromDescriptor(descriptor, identityContext, tick) {
  const base = {
    rewardIdentity: identityContext.rewardIdentity,
    completionKey: identityContext.completionKey,
    instanceId: identityContext.instanceId,
    namespace: identityContext.namespace,
    missionId: identityContext.missionId,
    definitionVersion: identityContext.definitionVersion,
    attempt: identityContext.attempt,
    rewardId: descriptor.rewardId,
    kind: descriptor.kind,
    type: descriptor.kind,
    status: MISSION_REWARD_STATUS.GRANTED,
    grantedTick: identityContext.closedTick,
    settledTick: tick,
    provenance: {
      namespace: identityContext.namespace,
      missionId: identityContext.missionId,
      definitionVersion: identityContext.definitionVersion,
      rewardId: descriptor.rewardId,
      rewardIdentity: identityContext.rewardIdentity,
      missionInstanceId: identityContext.instanceId,
      attempt: identityContext.attempt,
      grantedTick: identityContext.closedTick,
    },
  };
  if (descriptor.kind === MISSION_REWARD_TYPES.XP) {
    base.amountMicroXp = descriptor.amountMicroXp;
  } else {
    base.capability = descriptor.capability;
    base.capabilityKind = descriptor.capabilityKind;
    base.targetId = descriptor.targetId;
  }
  return deepFreeze(base);
}

function missionStateKey(namespace, missionId) {
  return `${namespace}\u0000${missionId}`;
}

function createMissionStateRecord(namespace, missionId) {
  return {
    namespace,
    missionId,
    attempts: 0,
    resets: 0,
    lastCompletedTick: null,
    failures: new Map(),
    completions: new Map(),
  };
}

function encodeMissionRewardsSnapshot(state, catalog, baseCapabilities, defaultNamespace) {
  const missionStates = [...state.missionStates.values()]
    .sort((a, b) => compareCodeUnits(a.namespace, b.namespace) || compareCodeUnits(a.missionId, b.missionId))
    .map((missionState) => ({
      namespace: missionState.namespace,
      missionId: missionState.missionId,
      attempts: missionState.attempts,
      resets: missionState.resets,
      lastCompletedTick: missionState.lastCompletedTick,
      failures: [...missionState.failures.values()]
        .sort((a, b) => a.attempt - b.attempt)
        .map((failure) => ({ attempt: failure.attempt, tick: failure.tick })),
      completions: [...missionState.completions.values()]
        .sort((a, b) => a.attempt - b.attempt)
        .map((completion) => ({
          completionKey: completion.completionKey,
          instanceId: completion.instanceId,
          attempt: completion.attempt,
          definitionVersion: completion.definitionVersion,
          closedTick: completion.closedTick,
          settledTick: completion.settledTick,
          rewardIdentities: [...completion.rewardIdentities],
          grantedRewardIdentities: [...completion.grantedRewardIdentities],
        })),
    }));
  const rewards = state.rewardOrder.map((identity) => state.rewardRegistry.get(identity));
  return deepFreeze({
    version: MISSION_REWARDS_VERSION,
    schemaVersion: MISSION_REWARDS_SCHEMA_VERSION,
    kind: 'mission-rewards-snapshot',
    catalogDigest: catalog.digest,
    namespace: defaultNamespace,
    tick: state.clock,
    missionStates,
    rewards,
    counters: cloneRewardCounters(state.counters),
  });
}

const REWARD_SNAPSHOT_FIELDS = Object.freeze([
  'version', 'schemaVersion', 'kind', 'catalogDigest', 'namespace', 'tick',
  'missionStates', 'rewards', 'counters',
]);
const REWARD_SNAPSHOT_FIELD_SET = new Set(REWARD_SNAPSHOT_FIELDS);

function decodeMissionRewardsSnapshot(rawInput, catalog, baseCapabilities, expectedNamespace = null, enforceNamespace = false) {
  let raw = rawInput;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(rawInput);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'snapshot' };
    }
  }
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: inspected.field };
  const allowed = checkAllowedFields(inspected, REWARD_SNAPSHOT_FIELD_SET);
  if (!allowed.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: allowed.field };
  const required = checkRequiredFields(inspected, REWARD_SNAPSHOT_FIELDS);
  if (!required.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: required.field };
  const fields = inspected.fields;
  if (fields.get('version') !== MISSION_REWARDS_VERSION
    || fields.get('schemaVersion') !== MISSION_REWARDS_SCHEMA_VERSION
    || fields.get('kind') !== 'mission-rewards-snapshot') {
    return { ok: false, reason: PROGRESS_REASONS.UNSUPPORTED_VERSION, field: 'version' };
  }
  if (fields.get('catalogDigest') !== catalog.digest) {
    return { ok: false, reason: PROGRESS_REASONS.CATALOG_MISMATCH, field: 'catalogDigest' };
  }
  const namespace = fields.get('namespace');
  if (namespace !== null && !isBoundedId(namespace, PROGRESS_LIMITS.namespaceCodeUnits)) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_NAMESPACE, field: 'namespace' };
  }
  if (enforceNamespace && namespace !== expectedNamespace) {
    return { ok: false, reason: PROGRESS_REASONS.NAMESPACE_MISMATCH, field: 'namespace' };
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) return { ok: false, reason: PROGRESS_REASONS.INVALID_TICK, field: 'tick' };

  const rawStates = fields.get('missionStates');
  if (!Array.isArray(rawStates) || rawStates.length > REWARD_LEDGER_LIMITS.maxMissionStates) {
    return { ok: false, reason: PROGRESS_REASONS.STATE_LIMIT, field: 'missionStates' };
  }
  const missionStates = new Map();
  const completions = new Map();
  let totalCompletions = 0;
  let previousStateKey = null;
  for (let index = 0; index < rawStates.length; index += 1) {
    const path = `missionStates[${index}]`;
    const stateInspected = inspectPlainRecord(rawStates[index]);
    if (!stateInspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: path };
    const stateAllowed = checkAllowedFields(stateInspected, new Set([
      'namespace', 'missionId', 'attempts', 'resets', 'lastCompletedTick', 'failures', 'completions',
    ]));
    if (!stateAllowed.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.${stateAllowed.field}` };
    const stateRequired = checkRequiredFields(stateInspected, [
      'namespace', 'missionId', 'attempts', 'resets', 'lastCompletedTick', 'failures', 'completions',
    ]);
    if (!stateRequired.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.${stateRequired.field}` };
    const sf = stateInspected.fields;
    const stateNamespace = sf.get('namespace');
    const missionId = sf.get('missionId');
    if (typeof stateNamespace !== 'string' || !isBoundedId(stateNamespace, PROGRESS_LIMITS.namespaceCodeUnits)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_NAMESPACE, field: `${path}.namespace` };
    }
    if (typeof missionId !== 'string' || !isBoundedId(missionId, PROGRESS_LIMITS.missionIdCodeUnits)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_MISSION_ID, field: `${path}.missionId` };
    }
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return { ok: false, reason: PROGRESS_REASONS.MISSION_NOT_FOUND, field: `${path}.missionId` };
    const stateKey = missionStateKey(stateNamespace, missionId);
    if (missionStates.has(stateKey)) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: path };
    if (previousStateKey !== null && compareCodeUnits(previousStateKey, stateKey) >= 0) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: path };
    }
    previousStateKey = stateKey;
    const attempts = sf.get('attempts');
    if (!isNonNegativeSafeInteger(attempts) || attempts > REWARD_LEDGER_LIMITS.maxAttemptsPerMission) {
      return { ok: false, reason: PROGRESS_REASONS.ATTEMPT_LIMIT, field: `${path}.attempts` };
    }
    const resets = sf.get('resets');
    if (!isNonNegativeSafeInteger(resets)) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.resets` };
    const lastCompletedTick = sf.get('lastCompletedTick');
    if (lastCompletedTick !== null && !isNonNegativeSafeInteger(lastCompletedTick)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.lastCompletedTick` };
    }
    const failuresMap = new Map();
    const rawFailures = sf.get('failures');
    if (!Array.isArray(rawFailures) || rawFailures.length > REWARD_LEDGER_LIMITS.maxAttemptsPerMission) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.failures` };
    }
    let previousAttempt = 0;
    for (let failureIndex = 0; failureIndex < rawFailures.length; failureIndex += 1) {
      const fPath = `${path}.failures[${failureIndex}]`;
      const fInspected = inspectPlainRecord(rawFailures[failureIndex]);
      if (!fInspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: fPath };
      if (fInspected.names.length !== 2 || !fInspected.fields.has('attempt') || !fInspected.fields.has('tick')) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: fPath };
      }
      const attempt = fInspected.fields.get('attempt');
      const failureTick = fInspected.fields.get('tick');
      if (!isPositiveSafeInteger(attempt) || attempt > attempts || attempt <= previousAttempt
        || !isNonNegativeSafeInteger(failureTick) || failureTick > tick) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: fPath };
      }
      failuresMap.set(attempt, deepFreeze({ attempt, tick: failureTick }));
      previousAttempt = attempt;
    }
    const completionsMap = new Map();
    let previousCompletionAttempt = 0;
    const rawCompletions = sf.get('completions');
    if (!Array.isArray(rawCompletions) || rawCompletions.length > REWARD_LEDGER_LIMITS.maxAttemptsPerMission) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.completions` };
    }
    for (let completionIndex = 0; completionIndex < rawCompletions.length; completionIndex += 1) {
      const cPath = `${path}.completions[${completionIndex}]`;
      const cInspected = inspectPlainRecord(rawCompletions[completionIndex]);
      if (!cInspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: cPath };
      const cAllowed = checkAllowedFields(cInspected, new Set([
        'completionKey', 'instanceId', 'attempt', 'definitionVersion', 'closedTick',
        'settledTick', 'rewardIdentities', 'grantedRewardIdentities',
      ]));
      if (!cAllowed.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${cPath}.${cAllowed.field}` };
      const cRequired = checkRequiredFields(cInspected, [
        'completionKey', 'instanceId', 'attempt', 'definitionVersion', 'closedTick',
        'settledTick', 'rewardIdentities', 'grantedRewardIdentities',
      ]);
      if (!cRequired.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${cPath}.${cRequired.field}` };
      const cf = cInspected.fields;
      const attempt = cf.get('attempt');
      const definitionVersion = cf.get('definitionVersion');
      const completionKey = cf.get('completionKey');
      const instanceId = cf.get('instanceId');
      const closedTick = cf.get('closedTick');
      const settledTick = cf.get('settledTick');
      if (!isPositiveSafeInteger(attempt) || attempt > attempts || attempt <= previousCompletionAttempt
        || completionsMap.has(attempt) || failuresMap.has(attempt)) {
        return { ok: false, reason: PROGRESS_REASONS.SKIPPED_ATTEMPT, field: cPath };
      }
      if (definitionVersion !== definition.definitionVersion) {
        return { ok: false, reason: PROGRESS_REASONS.DEFINITION_VERSION_MISMATCH, field: `${cPath}.definitionVersion` };
      }
      let expectedKey;
      let expectedInstanceId;
      try {
        expectedInstanceId = missionInstanceId(stateNamespace, missionId, attempt);
        expectedKey = expectedInstanceId;
      } catch {
        return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.instanceId` };
      }
      if (instanceId !== expectedInstanceId || completionKey !== expectedKey) {
        return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: cPath };
      }
      if (!isNonNegativeSafeInteger(closedTick) || closedTick > tick
        || !isNonNegativeSafeInteger(settledTick) || settledTick < closedTick || settledTick > tick) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: cPath };
      }
      const expectedRewardIdentities = [];
      try {
        for (const reward of definition.rewards) {
          expectedRewardIdentities.push(
            missionRewardId(stateNamespace, missionId, definitionVersion, reward.rewardId),
          );
        }
      } catch {
        return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.rewardIdentities` };
      }
      const rawRewardIdentities = cf.get('rewardIdentities');
      const rawGranted = cf.get('grantedRewardIdentities');
      if (!Array.isArray(rawRewardIdentities) || rawRewardIdentities.length !== expectedRewardIdentities.length
        || !Array.isArray(rawGranted) || rawGranted.length > expectedRewardIdentities.length) {
        return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.rewardIdentities` };
      }
      for (let rewardIndex = 0; rewardIndex < expectedRewardIdentities.length; rewardIndex += 1) {
        if (rawRewardIdentities[rewardIndex] !== expectedRewardIdentities[rewardIndex]) {
          return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.rewardIdentities[${rewardIndex}]` };
        }
      }
      const grantedSet = new Set();
      for (let grantedIndex = 0; grantedIndex < rawGranted.length; grantedIndex += 1) {
        const identity = rawGranted[grantedIndex];
        if (!expectedRewardIdentities.includes(identity) || grantedSet.has(identity)) {
          return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.grantedRewardIdentities[${grantedIndex}]` };
        }
        grantedSet.add(identity);
      }
      const completion = deepFreeze({
        completionKey,
        instanceId,
        namespace: stateNamespace,
        missionId,
        definitionVersion,
        attempt,
        closedTick,
        settledTick,
        rewardIdentities: expectedRewardIdentities,
        grantedRewardIdentities: [...rawGranted],
      });
      completionsMap.set(attempt, completion);
      previousCompletionAttempt = attempt;
      totalCompletions += 1;
      if (totalCompletions > REWARD_LEDGER_LIMITS.maxCompletions) {
        return { ok: false, reason: PROGRESS_REASONS.COMPLETION_LIMIT, field: `${cPath}` };
      }
      if (completions.has(completionKey)) {
        return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${cPath}.completionKey` };
      }
      completions.set(completionKey, completion);
    }
    const recordedAttemptNumbers = [...failuresMap.keys(), ...completionsMap.keys()];
    const maxRecordedAttempt = recordedAttemptNumbers.length > 0
      ? Math.max(...recordedAttemptNumbers)
      : 0;
    if (attempts !== maxRecordedAttempt) {
      return { ok: false, reason: PROGRESS_REASONS.SKIPPED_ATTEMPT, field: `${path}.attempts` };
    }
    if (resets === 0) {
      // Without a reset, attempts 1..attempts must each be either a failure or a completion.
      if (failuresMap.size + completionsMap.size !== attempts) {
        return { ok: false, reason: PROGRESS_REASONS.SKIPPED_ATTEMPT, field: `${path}.attempts` };
      }
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (!failuresMap.has(attempt) && !completionsMap.has(attempt)) {
          return { ok: false, reason: PROGRESS_REASONS.SKIPPED_ATTEMPT, field: `${path}.attempts` };
        }
      }
    }
    let expectedLastCompletedTick = null;
    for (const completion of completionsMap.values()) {
      if (expectedLastCompletedTick === null || completion.closedTick > expectedLastCompletedTick) {
        expectedLastCompletedTick = completion.closedTick;
      }
    }
    if (lastCompletedTick !== expectedLastCompletedTick) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.lastCompletedTick` };
    }
    missionStates.set(stateKey, {
      namespace: stateNamespace,
      missionId,
      attempts,
      resets,
      lastCompletedTick,
      failures: failuresMap,
      completions: completionsMap,
    });
  }

  const rawRewards = fields.get('rewards');
  if (!Array.isArray(rawRewards) || rawRewards.length > REWARD_LEDGER_LIMITS.maxRewards) {
    return { ok: false, reason: PROGRESS_REASONS.REWARD_REGISTRY_FULL, field: 'rewards' };
  }
  const rewardRegistry = new Map();
  const rewardOrder = [];
  const unlockMap = new Map();
  for (let index = 0; index < rawRewards.length; index += 1) {
    const path = `rewards[${index}]`;
    const rewardInspected = inspectPlainRecord(rawRewards[index]);
    if (!rewardInspected.ok) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: path };
    const rf = rewardInspected.fields;
    for (const name of rewardInspected.names) {
      if (![
        'rewardIdentity', 'completionKey', 'instanceId', 'namespace', 'missionId',
        'definitionVersion', 'attempt', 'rewardId', 'kind', 'type', 'status',
        'grantedTick', 'settledTick', 'provenance', 'amountMicroXp', 'capability',
        'capabilityKind', 'targetId',
      ].includes(name)) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.${name}` };
      }
    }
    for (const name of [
      'rewardIdentity', 'completionKey', 'instanceId', 'namespace', 'missionId',
      'definitionVersion', 'attempt', 'rewardId', 'kind', 'type', 'status',
      'grantedTick', 'settledTick', 'provenance',
    ]) {
      if (!rf.has(name)) return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.${name}` };
    }
    const rewardIdentity = rf.get('rewardIdentity');
    const rewardNamespace = rf.get('namespace');
    const missionId = rf.get('missionId');
    const definitionVersion = rf.get('definitionVersion');
    const attempt = rf.get('attempt');
    const rewardId = rf.get('rewardId');
    const kind = rf.get('kind');
    const type = rf.get('type');
    const status = rf.get('status');
    const grantedTick = rf.get('grantedTick');
    const settledTick = rf.get('settledTick');
    const completionKey = rf.get('completionKey');
    const instanceId = rf.get('instanceId');
    if (!isBoundedId(rewardNamespace, PROGRESS_LIMITS.namespaceCodeUnits)
      || !isBoundedId(missionId, PROGRESS_LIMITS.missionIdCodeUnits)
      || !isPositiveSafeInteger(definitionVersion)
      || !isPositiveSafeInteger(attempt)
      || !isBoundedId(rewardId, PROGRESS_LIMITS.rewardIdCodeUnits)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD, field: path };
    }
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return { ok: false, reason: PROGRESS_REASONS.MISSION_NOT_FOUND, field: `${path}.missionId` };
    if (definitionVersion !== definition.definitionVersion) {
      return { ok: false, reason: PROGRESS_REASONS.DEFINITION_VERSION_MISMATCH, field: `${path}.definitionVersion` };
    }
    const descriptorList = catalog.parsedRewardsByMissionId.get(missionId);
    const descriptor = descriptorList.find((candidate) => candidate.rewardId === rewardId);
    if (!descriptor) return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD_ID, field: `${path}.rewardId` };
    let expectedRewardIdentity;
    try {
      expectedRewardIdentity = missionRewardId(rewardNamespace, missionId, definitionVersion, rewardId);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${path}.rewardIdentity` };
    }
    if (rewardIdentity !== expectedRewardIdentity) {
      return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${path}.rewardIdentity` };
    }
    if (rewardRegistry.has(rewardIdentity)) {
      return { ok: false, reason: PROGRESS_REASONS.REWARD_MISMATCH, field: `${path}.rewardIdentity` };
    }
    let expectedCompletionKey;
    try {
      expectedCompletionKey = missionInstanceId(rewardNamespace, missionId, attempt);
    } catch {
      return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${path}.completionKey` };
    }
    if (completionKey !== expectedCompletionKey || instanceId !== expectedCompletionKey) {
      return { ok: false, reason: PROGRESS_REASONS.IDENTITY_MISMATCH, field: `${path}.completionKey` };
    }
    if (kind !== descriptor.kind || type !== kind) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD_TYPE, field: `${path}.kind` };
    }
    if (status !== MISSION_REWARD_STATUS.GRANTED) {
      return { ok: false, reason: PROGRESS_REASONS.REWARD_STATUS_INVALID, field: `${path}.status` };
    }
    if (!isNonNegativeSafeInteger(grantedTick) || !isNonNegativeSafeInteger(settledTick) || settledTick < grantedTick || settledTick > tick) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `${path}.settledTick` };
    }
    const rewardPath = path;
    let record;
    if (descriptor.kind === MISSION_REWARD_TYPES.XP) {
      if (rf.has('capability') || rf.has('capabilityKind') || rf.has('targetId')) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD, field: rewardPath };
      }
      const amount = validateAmountMicroXp(rf.get('amountMicroXp'));
      if (!amount.ok || amount.value !== descriptor.amountMicroXp) {
        return { ok: false, reason: PROGRESS_REASONS.REWARD_MISMATCH, field: `${rewardPath}.amountMicroXp` };
      }
      record = deepFreeze({
        rewardIdentity,
        completionKey,
        instanceId,
        namespace: rewardNamespace,
        missionId,
        definitionVersion,
        attempt,
        rewardId,
        kind,
        type: kind,
        status,
        amountMicroXp: amount.value,
        grantedTick,
        settledTick,
        provenance: {
          namespace: rewardNamespace,
          missionId,
          definitionVersion,
          rewardId,
          rewardIdentity,
          missionInstanceId: instanceId,
          attempt,
          grantedTick,
        },
      });
    } else {
      if (rf.has('amountMicroXp')) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_REWARD, field: rewardPath };
      }
      if (rf.get('capability') !== descriptor.capability
        || rf.get('capabilityKind') !== descriptor.capabilityKind
        || rf.get('targetId') !== descriptor.targetId) {
        return { ok: false, reason: PROGRESS_REASONS.REWARD_MISMATCH, field: `${rewardPath}.capability` };
      }
      record = deepFreeze({
        rewardIdentity,
        completionKey,
        instanceId,
        namespace: rewardNamespace,
        missionId,
        definitionVersion,
        attempt,
        rewardId,
        kind,
        type: kind,
        status,
        capability: descriptor.capability,
        capabilityKind: descriptor.capabilityKind,
        targetId: descriptor.targetId,
        grantedTick,
        settledTick,
        provenance: {
          namespace: rewardNamespace,
          missionId,
          definitionVersion,
          rewardId,
          rewardIdentity,
          missionInstanceId: instanceId,
          attempt,
          grantedTick,
        },
      });
    }
    const provenanceInspected = inspectPlainRecord(rf.get('provenance'));
    if (!provenanceInspected.ok) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.provenance` };
    }
    const prov = {};
    for (const [key, value] of provenanceInspected.fields.entries()) setOwn(prov, key, value);
    if (canonicalStringify(prov) !== canonicalStringify(record.provenance)) {
      return { ok: false, reason: PROGRESS_REASONS.EVIDENCE_MISMATCH, field: `${path}.provenance` };
    }
    rewardRegistry.set(rewardIdentity, record);
    rewardOrder.push(rewardIdentity);
    if (record.kind !== MISSION_REWARD_TYPES.XP) {
      const baseSet = new Set(baseCapabilities.map((capability) => capability.capability));
      if (!baseSet.has(record.capability) && !unlockMap.has(record.capability)) {
        if (baseCapabilities.length + unlockMap.size + 1 > REWARD_LEDGER_LIMITS.maxCapabilities) {
          return { ok: false, reason: PROGRESS_REASONS.CAPABILITY_LIMIT, field: `${path}.capability` };
        }
        unlockMap.set(record.capability, deepFreeze({
          capability: record.capability,
          kind: record.capabilityKind,
          source: 'REWARD',
          provenance: {
            namespace: record.namespace,
            missionId: record.missionId,
            definitionVersion: record.definitionVersion,
            rewardId: record.rewardId,
            rewardIdentity: record.rewardIdentity,
            missionInstanceId: record.instanceId,
            attempt: record.attempt,
            grantedTick: record.grantedTick,
          },
        }));
      }
    }
  }
  // Completion granted identities must refer to real granted reward rows.
  for (const completion of completions.values()) {
    for (const identity of completion.grantedRewardIdentities) {
      if (!rewardRegistry.has(identity)) {
        return { ok: false, reason: PROGRESS_REASONS.REWARD_MISMATCH, field: 'rewards' };
      }
    }
  }

  const rawCounters = fields.get('counters');
  const countersInspected = inspectPlainRecord(rawCounters);
  if (!countersInspected.ok || countersInspected.names.length !== REWARD_COUNTER_KEYS.length) {
    return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: 'counters' };
  }
  const counters = {};
  for (const key of REWARD_COUNTER_KEYS) {
    if (!countersInspected.fields.has(key)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `counters.${key}` };
    }
    const value = countersInspected.fields.get(key);
    if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, reason: PROGRESS_REASONS.INVALID_SNAPSHOT, field: `counters.${key}` };
    }
    counters[key] = value;
  }
  if (counters.rewardsGranted !== rewardOrder.length) {
    return { ok: false, reason: PROGRESS_REASONS.COUNTER_MISMATCH, field: 'counters.rewardsGranted' };
  }

  const state = {
    clock: tick,
    missionStates,
    completions,
    rewardRegistry,
    rewardOrder,
    unlockMap,
    counters,
  };
  const normalized = encodeMissionRewardsSnapshot(state, catalog, baseCapabilities, namespace);
  return { ok: true, snapshot: normalized, state };
}

/**
 * Create schema `mission-rewards-v1` service. Requires either `definitions`
 * (mission definitions accepted by PBI 328) or a real `tracker` (whose catalog
 * is used); optional `namespace`, `tick`, `vehicleClasses`.
 */
export function createMissionRewards(options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw new ProgressValidationError('mission rewards options must be a plain object', inspected.reason, inspected.field);
  }
  const allowed = checkAllowedFields(inspected, new Set(['definitions', 'tracker', 'namespace', 'tick', 'vehicleClasses']));
  if (!allowed.ok) {
    throw new ProgressValidationError(`unknown mission rewards option "${allowed.field}"`, PROGRESS_REASONS.INVALID_OPTIONS, allowed.field);
  }
  const fields = inspected.fields;
  const trackerOption = fields.has('tracker') && fields.get('tracker') !== null ? fields.get('tracker') : null;
  if (trackerOption !== null) {
    if (typeof trackerOption !== 'object' || !Object.isFrozen(trackerOption)
      || typeof trackerOption.listDefinitions !== 'function'
      || typeof trackerOption.getInstance !== 'function' || typeof trackerOption.catalogDigest !== 'string') {
      throw new ProgressValidationError('tracker option must be a real mission tracker', PROGRESS_REASONS.TRACKER_INVALID, 'tracker');
    }
  }
  let definitionsInput;
  if (fields.has('definitions')) {
    definitionsInput = fields.get('definitions');
  } else if (trackerOption !== null) {
    definitionsInput = trackerOption.listDefinitions();
  } else {
    throw new ProgressValidationError('mission rewards requires definitions or tracker', PROGRESS_REASONS.MISSING_FIELD, 'definitions');
  }
  const built = buildMissionRewardsCatalog(definitionsInput);
  if (!built.ok) {
    throw new ProgressValidationError('invalid mission rewards catalog', built.reason, built.field);
  }
  const catalog = built.catalog;
  if (trackerOption !== null && trackerOption.catalogDigest !== catalog.digest) {
    throw new ProgressValidationError('tracker catalog digest does not match definitions', PROGRESS_REASONS.CATALOG_MISMATCH, 'tracker');
  }
  let defaultNamespace = null;
  if (fields.has('namespace') && fields.get('namespace') !== null) {
    defaultNamespace = fields.get('namespace');
    if (!isBoundedId(defaultNamespace, PROGRESS_LIMITS.namespaceCodeUnits)) {
      throw new ProgressValidationError('namespace must be a bounded identifier', PROGRESS_REASONS.INVALID_NAMESPACE, 'namespace');
    }
  }
  let clock = 0;
  if (fields.has('tick')) {
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      throw new ProgressValidationError('tick must be a non-negative safe integer', PROGRESS_REASONS.INVALID_TICK, 'tick');
    }
    clock = tick;
  }
  const baseResult = buildBaseCapabilities(fields.has('vehicleClasses') ? fields.get('vehicleClasses') : undefined);
  if (!baseResult.ok) {
    throw new ProgressValidationError('invalid vehicleClasses option', baseResult.reason, baseResult.field);
  }
  const baseCapabilities = baseResult.capabilities;
  const baseCapabilitySet = new Set(baseCapabilities.map((capability) => capability.capability));
  const defaultTracker = trackerOption;

  let missionStates = new Map();
  let completions = new Map();
  let rewardRegistry = new Map();
  let rewardOrder = [];
  let unlockMap = new Map();
  let counters = createRewardCounters();

  function reject(reason, field, extras) {
    counters.rejected += 1;
    return refuse(reason, {
      ...(field !== undefined ? { field } : {}),
      ...extras,
    });
  }

  function resolveNamespaceInput(inputFields, inputHasOwn) {
    if (inputHasOwn && inputFields.has('namespace')) {
      const ns = inputFields.get('namespace');
      if (ns === null) return { ok: false, reason: PROGRESS_REASONS.NAMESPACE_REQUIRED, field: 'namespace' };
      if (!isBoundedId(ns, PROGRESS_LIMITS.namespaceCodeUnits)) {
        return { ok: false, reason: PROGRESS_REASONS.INVALID_NAMESPACE, field: 'namespace' };
      }
      return { ok: true, namespace: ns };
    }
    if (defaultNamespace === null) {
      return { ok: false, reason: PROGRESS_REASONS.NAMESPACE_REQUIRED, field: 'namespace' };
    }
    return { ok: true, namespace: defaultNamespace };
  }

  function getMissionState(namespace, missionId, create = false) {
    const key = missionStateKey(namespace, missionId);
    let state = missionStates.get(key);
    if (!state && create) {
      if (missionStates.size >= REWARD_LEDGER_LIMITS.maxMissionStates) return null;
      state = createMissionStateRecord(namespace, missionId);
      missionStates.set(key, state);
    }
    return state ?? null;
  }

  function missionSatisfied(namespace, missionId, visiting = new Set()) {
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return false;
    const key = missionStateKey(namespace, missionId);
    if (visiting.has(key)) return false;
    visiting.add(key);
    const state = missionStates.get(key);
    if (!state || state.completions.size === 0) return false;
    for (const prerequisite of definition.prerequisites) {
      if (!missionSatisfied(namespace, prerequisite, visiting)) return false;
    }
    visiting.delete(key);
    return true;
  }

  function settle(input) {
    const inputInspected = inspectPlainRecord(input);
    if (!inputInspected.ok) return reject(inputInspected.reason, inputInspected.field);
    const allowed = checkAllowedFields(inputInspected, new Set([
      'tracker', 'missionId', 'namespace', 'instanceId', 'attempt',
      'definitionVersion', 'closedTick', 'tick',
    ]));
    if (!allowed.ok) return reject(allowed.reason, allowed.field);
    const fields = inputInspected.fields;
    const tracker = fields.has('tracker') && fields.get('tracker') !== null ? fields.get('tracker') : defaultTracker;
    if (tracker === null) return reject(PROGRESS_REASONS.TRACKER_INVALID, 'tracker');
    if (typeof tracker !== 'object' || !Object.isFrozen(tracker)
      || typeof tracker.getInstance !== 'function'
      || typeof tracker.listDefinitions !== 'function' || typeof tracker.catalogDigest !== 'string') {
      return reject(PROGRESS_REASONS.TRACKER_INVALID, 'tracker');
    }
    if (tracker.catalogDigest !== catalog.digest) {
      return reject(PROGRESS_REASONS.CATALOG_MISMATCH, 'tracker');
    }
    const trackerTick = tracker.tick;
    if (!isNonNegativeSafeInteger(trackerTick)) return reject(PROGRESS_REASONS.INVALID_TICK, 'tracker');
    if (!fields.has('missionId')) return reject(PROGRESS_REASONS.MISSING_FIELD, 'missionId');
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, PROGRESS_LIMITS.missionIdCodeUnits)) {
      return reject(PROGRESS_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    const nsResolved = resolveNamespaceInput(fields, true);
    if (!nsResolved.ok) return reject(nsResolved.reason, nsResolved.field);
    const namespace = nsResolved.namespace;
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return reject(PROGRESS_REASONS.MISSION_NOT_FOUND, 'missionId');
    if (fields.has('tick')) {
      const tick = fields.get('tick');
      if (!isNonNegativeSafeInteger(tick)) return reject(PROGRESS_REASONS.INVALID_TICK, 'tick');
      if (tick !== trackerTick) return reject(PROGRESS_REASONS.TICK_MISMATCH, 'tick');
    }
    if (trackerTick < clock) return reject(PROGRESS_REASONS.STALE_TICK, 'tracker');

    const lookup = tracker.getInstance({ missionId, namespace });
    if (!lookup || lookup.ok !== true || !lookup.instance) {
      return reject(PROGRESS_REASONS.INSTANCE_NOT_FOUND, 'missionId');
    }
    const instance = lookup.instance;
    if (instance.state !== MISSION_STATES.COMPLETED) {
      return reject(PROGRESS_REASONS.INSTANCE_NOT_COMPLETED, 'instance');
    }
    const attempt = instance.attempt;
    if (!isPositiveSafeInteger(attempt) || attempt > REWARD_LEDGER_LIMITS.maxAttemptsPerMission) {
      return reject(PROGRESS_REASONS.INVALID_ATTEMPT, 'attempt');
    }
    let expectedInstanceId;
    try {
      expectedInstanceId = missionInstanceId(namespace, missionId, attempt);
    } catch {
      return reject(PROGRESS_REASONS.IDENTITY_MISMATCH, 'instanceId');
    }
    if (instance.instanceId !== expectedInstanceId
      || instance.namespace !== namespace
      || instance.missionId !== missionId) {
      return reject(PROGRESS_REASONS.IDENTITY_MISMATCH, 'instanceId');
    }
    if (instance.definitionVersion !== definition.definitionVersion) {
      return reject(PROGRESS_REASONS.DEFINITION_VERSION_MISMATCH, 'definitionVersion');
    }
    const closedTick = instance.closedTick;
    if (!isNonNegativeSafeInteger(closedTick) || closedTick > trackerTick) {
      return reject(PROGRESS_REASONS.INVALID_TICK, 'closedTick');
    }
    if (fields.has('instanceId') && fields.get('instanceId') !== expectedInstanceId) {
      return reject(PROGRESS_REASONS.IDENTITY_MISMATCH, 'instanceId');
    }
    if (fields.has('attempt') && fields.get('attempt') !== attempt) {
      return reject(PROGRESS_REASONS.IDENTITY_MISMATCH, 'attempt');
    }
    if (fields.has('definitionVersion') && fields.get('definitionVersion') !== definition.definitionVersion) {
      return reject(PROGRESS_REASONS.DEFINITION_VERSION_MISMATCH, 'definitionVersion');
    }
    if (fields.has('closedTick') && fields.get('closedTick') !== closedTick) {
      return reject(PROGRESS_REASONS.TICK_MISMATCH, 'closedTick');
    }

    const existingCompletion = completions.get(expectedInstanceId);
    if (existingCompletion) {
      if (existingCompletion.definitionVersion !== definition.definitionVersion
        || existingCompletion.closedTick !== closedTick) {
        return reject(PROGRESS_REASONS.COMPLETION_MISMATCH, 'instanceId');
      }
      counters.duplicateSettlements += 1;
      return allow({
        settled: false,
        duplicate: true,
        granted: false,
        rewarded: false,
        status: 'DUPLICATE',
        reason: PROGRESS_REASONS.COMPLETION_ALREADY_SETTLED,
        completionKey: expectedInstanceId,
        instanceId: expectedInstanceId,
        namespace,
        missionId,
        definitionVersion: definition.definitionVersion,
        attempt,
        completedTick: closedTick,
        settledTick: trackerTick,
        rewardsGranted: [],
        skippedRewards: [],
        xpRewards: [],
        unlocks: [],
        rewardIdentities: existingCompletion.rewardIdentities,
      });
    }

    let missionState = getMissionState(namespace, missionId, false);
    const previousAttempts = missionState ? missionState.attempts : 0;
    const resets = missionState ? missionState.resets : 0;
    const afterResetFirstCompletion = previousAttempts === 0 && resets > 0;
    if (!afterResetFirstCompletion) {
      if (attempt <= previousAttempts) {
        return reject(PROGRESS_REASONS.ATTEMPT_ALREADY_USED, 'attempt');
      }
      if (attempt > previousAttempts + 1) {
        return reject(PROGRESS_REASONS.SKIPPED_ATTEMPT, 'attempt');
      }
    }
    if (completions.size >= REWARD_LEDGER_LIMITS.maxCompletions) {
      return reject(PROGRESS_REASONS.COMPLETION_LIMIT, 'instances');
    }
    if (!missionState) {
      if (missionStates.size >= REWARD_LEDGER_LIMITS.maxMissionStates) {
        return reject(PROGRESS_REASONS.STATE_LIMIT, 'instances');
      }
    }

    const identityContext = {
      namespace,
      missionId,
      definitionVersion: definition.definitionVersion,
      attempt,
      completionKey: expectedInstanceId,
      instanceId: expectedInstanceId,
      closedTick,
    };
    const descriptorRewards = catalog.parsedRewardsByMissionId.get(missionId);
    let rewardIdentities;
    try {
      rewardIdentities = descriptorRewards.map((descriptor) => (
        missionRewardId(namespace, missionId, definition.definitionVersion, descriptor.rewardId)
      ));
    } catch {
      return reject(PROGRESS_REASONS.IDENTITY_MISMATCH, 'rewards');
    }
    const skippedRewards = [];
    const plannedRows = [];
    for (let index = 0; index < descriptorRewards.length; index += 1) {
      const descriptor = descriptorRewards[index];
      const rewardIdentity = rewardIdentities[index];
      if (rewardRegistry.has(rewardIdentity)) {
        skippedRewards.push(deepFreeze({
          rewardIdentity,
          rewardId: descriptor.rewardId,
          kind: descriptor.kind,
          reason: PROGRESS_REASONS.REWARD_ALREADY_GRANTED,
        }));
      } else {
        plannedRows.push({ descriptor, rewardIdentity });
      }
    }
    if (rewardRegistry.size + plannedRows.length > REWARD_LEDGER_LIMITS.maxRewards) {
      return reject(PROGRESS_REASONS.REWARD_REGISTRY_FULL, 'rewards');
    }
    const plannedUnlocks = [];
    for (const planned of plannedRows) {
      const row = makeRewardRecordFromDescriptor(
        planned.descriptor,
        { ...identityContext, rewardIdentity: planned.rewardIdentity },
        trackerTick,
      );
      if (planned.descriptor.kind !== MISSION_REWARD_TYPES.XP) {
        const capability = planned.descriptor.capability;
        if (!baseCapabilitySet.has(capability) && !unlockMap.has(capability)
          && !plannedUnlocks.some((unlock) => unlock.capability === capability)) {
          if (baseCapabilities.length + unlockMap.size + plannedUnlocks.length + 1 > REWARD_LEDGER_LIMITS.maxCapabilities) {
            return reject(PROGRESS_REASONS.CAPABILITY_LIMIT, 'unlocks');
          }
          plannedUnlocks.push(deepFreeze({
            capability,
            kind: planned.descriptor.capabilityKind,
            source: 'REWARD',
            provenance: {
              namespace,
              missionId,
              definitionVersion: definition.definitionVersion,
              rewardId: planned.descriptor.rewardId,
              rewardIdentity: planned.rewardIdentity,
              missionInstanceId: expectedInstanceId,
              attempt,
              grantedTick: closedTick,
            },
          }));
        }
      }
      planned.record = row;
    }

    // Commit settlement atomically.
    if (!missionState) {
      missionState = createMissionStateRecord(namespace, missionId);
      missionStates.set(missionStateKey(namespace, missionId), missionState);
    }
    missionState.attempts = attempt;
    if (missionState.lastCompletedTick === null || closedTick > missionState.lastCompletedTick) {
      missionState.lastCompletedTick = closedTick;
    }
    const grantedRows = [];
    const grantedIdentities = [];
    for (const planned of plannedRows) {
      rewardRegistry.set(planned.rewardIdentity, planned.record);
      rewardOrder.push(planned.rewardIdentity);
      grantedRows.push(planned.record);
      grantedIdentities.push(planned.rewardIdentity);
      counters.rewardsGranted += 1;
    }
    for (const skipped of skippedRewards) {
      counters.rewardsSkipped += 1;
    }
    for (const unlock of plannedUnlocks) {
      unlockMap.set(unlock.capability, unlock);
    }
    const completion = deepFreeze({
      completionKey: expectedInstanceId,
      instanceId: expectedInstanceId,
      namespace,
      missionId,
      definitionVersion: definition.definitionVersion,
      attempt,
      closedTick,
      settledTick: trackerTick,
      rewardIdentities: Object.freeze(rewardIdentities),
      grantedRewardIdentities: Object.freeze(grantedIdentities),
    });
    missionState.completions.set(attempt, completion);
    completions.set(expectedInstanceId, completion);
    counters.settlements += 1;
    clock = trackerTick;
    const rewarded = grantedRows.length > 0;
    let status;
    let reason;
    if (rewarded) {
      status = 'SETTLED';
      reason = null;
    } else if (descriptorRewards.length === 0) {
      status = 'NO_REWARD';
      reason = PROGRESS_REASONS.NO_REWARDS_DEFINED;
      counters.noRewardSettlements += 1;
    } else {
      status = 'NO_REWARD';
      reason = PROGRESS_REASONS.REWARD_ALREADY_GRANTED;
      counters.noRewardSettlements += 1;
    }
    return allow({
      settled: true,
      duplicate: false,
      granted: rewarded,
      rewarded,
      status,
      reason,
      completionKey: expectedInstanceId,
      instanceId: expectedInstanceId,
      namespace,
      missionId,
      definitionVersion: definition.definitionVersion,
      attempt,
      completedTick: closedTick,
      settledTick: trackerTick,
      rewardsGranted: deepFreeze(grantedRows),
      skippedRewards: deepFreeze(skippedRewards),
      xpRewards: deepFreeze(grantedRows.filter((row) => row.kind === MISSION_REWARD_TYPES.XP)),
      unlocks: deepFreeze(plannedUnlocks),
      rewardIdentities: Object.freeze(rewardIdentities),
    });
  }

  function recordAttemptFailure(input, positionalAttempt, positionalTick, positionalNamespace) {
    let raw;
    if (typeof input === 'string') {
      raw = { missionId: input, attempt: positionalAttempt, tick: positionalTick };
      if (positionalNamespace !== undefined) raw.namespace = positionalNamespace;
    } else {
      raw = input;
    }
    const inspectedInput = inspectPlainRecord(raw);
    if (!inspectedInput.ok) return reject(inspectedInput.reason, inspectedInput.field);
    const allowed = checkAllowedFields(inspectedInput, new Set(['missionId', 'namespace', 'attempt', 'tick']));
    if (!allowed.ok) return reject(allowed.reason, allowed.field);
    const fields = inspectedInput.fields;
    if (!fields.has('missionId')) return reject(PROGRESS_REASONS.MISSING_FIELD, 'missionId');
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, PROGRESS_LIMITS.missionIdCodeUnits)) {
      return reject(PROGRESS_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    if (!catalog.byMissionId.has(missionId)) return reject(PROGRESS_REASONS.MISSION_NOT_FOUND, 'missionId');
    const nsResolved = resolveNamespaceInput(fields, true);
    if (!nsResolved.ok) return reject(nsResolved.reason, nsResolved.field);
    const namespace = nsResolved.namespace;
    if (!fields.has('attempt')) return reject(PROGRESS_REASONS.MISSING_FIELD, 'attempt');
    const attempt = fields.get('attempt');
    if (!isPositiveSafeInteger(attempt) || attempt > REWARD_LEDGER_LIMITS.maxAttemptsPerMission) {
      return reject(attempt > REWARD_LEDGER_LIMITS.maxAttemptsPerMission
        ? PROGRESS_REASONS.ATTEMPT_LIMIT
        : PROGRESS_REASONS.INVALID_ATTEMPT, 'attempt');
    }
    if (!fields.has('tick')) return reject(PROGRESS_REASONS.MISSING_FIELD, 'tick');
    const tickCheck = validateTickValue(fields.get('tick'));
    if (!tickCheck.ok) return reject(tickCheck.reason, tickCheck.field);
    const tick = tickCheck.value;
    if (tick < clock) return reject(PROGRESS_REASONS.STALE_TICK, 'tick');
    let missionState = getMissionState(namespace, missionId, false);
    const previousAttempts = missionState ? missionState.attempts : 0;
    const resets = missionState ? missionState.resets : 0;
    const afterResetFirstFailure = previousAttempts === 0 && resets > 0;
    if (attempt <= previousAttempts) {
      if (missionState && missionState.failures.has(attempt)) {
        return allow({
          recorded: false,
          duplicate: true,
          status: 'DUPLICATE',
          reason: PROGRESS_REASONS.ATTEMPT_ALREADY_RECORDED,
          namespace,
          missionId,
          attempt,
          tick: missionState.failures.get(attempt).tick,
          nextAttempt: previousAttempts < REWARD_LEDGER_LIMITS.maxAttemptsPerMission ? previousAttempts + 1 : null,
        });
      }
      return reject(PROGRESS_REASONS.ATTEMPT_ALREADY_USED, 'attempt');
    }
    if (!afterResetFirstFailure && attempt > previousAttempts + 1) {
      return reject(PROGRESS_REASONS.SKIPPED_ATTEMPT, 'attempt');
    }
    if (!missionState) {
      if (missionStates.size >= REWARD_LEDGER_LIMITS.maxMissionStates) {
        return reject(PROGRESS_REASONS.STATE_LIMIT, 'attempt');
      }
      missionState = createMissionStateRecord(namespace, missionId);
      missionStates.set(missionStateKey(namespace, missionId), missionState);
    }
    missionState.attempts = attempt;
    missionState.failures.set(attempt, deepFreeze({ attempt, tick }));
    counters.failuresRecorded += 1;
    if (tick > clock) clock = tick;
    return allow({
      recorded: true,
      duplicate: false,
      status: 'RECORDED',
      reason: null,
      namespace,
      missionId,
      attempt,
      tick,
      nextAttempt: attempt < REWARD_LEDGER_LIMITS.maxAttemptsPerMission ? attempt + 1 : null,
    });
  }

  function resetMission(input) {
    const inspectedInput = inspectPlainRecord(input);
    if (!inspectedInput.ok) return reject(inspectedInput.reason, inspectedInput.field);
    const allowed = checkAllowedFields(inspectedInput, new Set(['missionId', 'namespace', 'tick']));
    if (!allowed.ok) return reject(allowed.reason, allowed.field);
    const fields = inspectedInput.fields;
    if (!fields.has('missionId')) return reject(PROGRESS_REASONS.MISSING_FIELD, 'missionId');
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, PROGRESS_LIMITS.missionIdCodeUnits)) {
      return reject(PROGRESS_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    if (!catalog.byMissionId.has(missionId)) return reject(PROGRESS_REASONS.MISSION_NOT_FOUND, 'missionId');
    const nsResolved = resolveNamespaceInput(fields, true);
    if (!nsResolved.ok) return reject(nsResolved.reason, nsResolved.field);
    const namespace = nsResolved.namespace;
    let tick = clock;
    if (fields.has('tick')) {
      const tickCheck = validateTickValue(fields.get('tick'));
      if (!tickCheck.ok) return reject(tickCheck.reason, tickCheck.field);
      tick = tickCheck.value;
      if (tick < clock) return reject(PROGRESS_REASONS.STALE_TICK, 'tick');
    }
    const missionState = getMissionState(namespace, missionId, false);
    if (missionState) {
      for (const completion of missionState.completions.values()) {
        completions.delete(completion.completionKey);
      }
      missionState.completions.clear();
      missionState.failures.clear();
      missionState.attempts = 0;
      missionState.lastCompletedTick = null;
      missionState.resets += 1;
    } else {
      const created = createMissionStateRecord(namespace, missionId);
      created.resets = 1;
      if (missionStates.size >= REWARD_LEDGER_LIMITS.maxMissionStates) {
        return reject(PROGRESS_REASONS.STATE_LIMIT, 'instances');
      }
      missionStates.set(missionStateKey(namespace, missionId), created);
    }
    counters.resets += 1;
    if (tick > clock) clock = tick;
    const resets = missionStates.get(missionStateKey(namespace, missionId)).resets;
    return allow({
      reset: true,
      status: 'RESET',
      reason: null,
      namespace,
      missionId,
      attempts: 0,
      nextAttempt: 1,
      resets,
      tick,
      rewardsPreserved: rewardRegistry.size,
      unlocksPreserved: unlockMap.size,
    });
  }

  function progress(input) {
    let filterNamespace;
    if (input === undefined || input === null) {
      filterNamespace = defaultNamespace;
    } else {
      const inputInspected = inspectPlainRecord(input);
      if (!inputInspected.ok) return reject(inputInspected.reason, inputInspected.field);
      const allowed = checkAllowedFields(inputInspected, new Set(['namespace']));
      if (!allowed.ok) return reject(allowed.reason, allowed.field);
      if (inputInspected.fields.has('namespace')) {
        const ns = inputInspected.fields.get('namespace');
        if (!isBoundedId(ns, PROGRESS_LIMITS.namespaceCodeUnits)) {
          return reject(PROGRESS_REASONS.INVALID_NAMESPACE, 'namespace');
        }
        filterNamespace = ns;
      } else {
        filterNamespace = defaultNamespace;
      }
    }
    if (filterNamespace === null) {
      return reject(PROGRESS_REASONS.NAMESPACE_REQUIRED, 'namespace');
    }
    const rows = [];
    for (const definition of catalog.definitions) {
      const missionId = definition.missionId;
      const missionState = getMissionState(filterNamespace, missionId, false);
      const missingPrerequisites = definition.prerequisites.filter((prerequisite) => (
        !missionSatisfied(filterNamespace, prerequisite)
      ));
      let state;
      if (missingPrerequisites.length > 0) state = MISSION_PROGRESS_STATES.LOCKED;
      else if (missionState && missionState.completions.size > 0) state = MISSION_PROGRESS_STATES.COMPLETED;
      else state = MISSION_PROGRESS_STATES.AVAILABLE;
      const attempts = missionState ? missionState.attempts : 0;
      const resets = missionState ? missionState.resets : 0;
      const lastCompletedTick = missionState ? missionState.lastCompletedTick : null;
      const rewardRows = rewardOrder
        .map((identity) => rewardRegistry.get(identity))
        .filter((row) => row.namespace === filterNamespace && row.missionId === missionId);
      rows.push(deepFreeze({
        missionId,
        definitionVersion: definition.definitionVersion,
        titleKey: definition.titleKey,
        descriptionKey: definition.descriptionKey,
        state,
        prerequisites: [...definition.prerequisites],
        missingPrerequisites,
        attempts,
        attemptsRemaining: Math.max(0, REWARD_LEDGER_LIMITS.maxAttemptsPerMission - attempts),
        nextAttempt: attempts < REWARD_LEDGER_LIMITS.maxAttemptsPerMission ? attempts + 1 : null,
        playable: state === MISSION_PROGRESS_STATES.AVAILABLE
          && attempts < REWARD_LEDGER_LIMITS.maxAttemptsPerMission,
        canReplay: (state === MISSION_PROGRESS_STATES.COMPLETED || (missionState !== null && attempts > 0))
          && attempts < REWARD_LEDGER_LIMITS.maxAttemptsPerMission,
        lastCompletedTick,
        resets,
        resetCount: resets,
        rewardsGranted: rewardRows.length,
        rewardIdentities: rewardRows.map((row) => row.rewardIdentity),
      }));
    }
    const counts = {
      total: rows.length,
      locked: rows.filter((row) => row.state === MISSION_PROGRESS_STATES.LOCKED).length,
      available: rows.filter((row) => row.state === MISSION_PROGRESS_STATES.AVAILABLE).length,
      completed: rows.filter((row) => row.state === MISSION_PROGRESS_STATES.COMPLETED).length,
    };
    return allow({
      version: MISSION_REWARDS_VERSION,
      schemaVersion: MISSION_REWARDS_SCHEMA_VERSION,
      namespace: filterNamespace,
      count: rows.length,
      counts,
      missions: Object.freeze(rows),
    });
  }

  function buildUnlocksReadModel() {
    const granted = [...unlockMap.values()];
    const capabilities = [...baseCapabilities, ...granted];
    return deepFreeze({
      version: MISSION_REWARDS_VERSION,
      schemaVersion: MISSION_REWARDS_SCHEMA_VERSION,
      baseCapabilities: [...baseCapabilities],
      grantedCapabilities: [...granted],
      capabilities,
      capabilityIds: capabilities.map((capability) => capability.capability),
      capabilityCount: capabilities.length,
      maxCapabilities: REWARD_LEDGER_LIMITS.maxCapabilities,
      revoked: 0,
      blockedTaxis: 0,
      existingVehiclesBlocked: 0,
      existingTaxisBlocked: 0,
      allTaxisSelectable: true,
      allVehiclesDrivable: true,
      canSelectAnyTaxi: true,
      canDriveExistingVehicle: true,
      baseAccessPreserved: true,
    });
  }

  function unlocks() {
    return buildUnlocksReadModel();
  }

  function rewards() {
    return Object.freeze(rewardOrder.map((identity) => rewardRegistry.get(identity)));
  }

  function getGrantedReward(rewardIdentity) {
    if (!isBoundedId(rewardIdentity, REWARD_LEDGER_LIMITS.identityCodeUnits)) return null;
    return rewardRegistry.get(rewardIdentity) ?? null;
  }

  function isRewardGranted(rewardIdentity) {
    return getGrantedReward(rewardIdentity) !== null;
  }

  function hasCapability(capability) {
    if (!isBoundedId(capability, PROGRESS_LIMITS.capabilityCodeUnits)) return false;
    if (baseCapabilitySet.has(capability)) return true;
    return unlockMap.has(capability);
  }

  function snapshot() {
    return encodeMissionRewardsSnapshot({
      clock,
      missionStates,
      completions,
      rewardRegistry,
      rewardOrder,
      unlockMap,
      counters,
    }, catalog, baseCapabilities, defaultNamespace);
  }

  function restore(snapshotInput) {
    const decoded = decodeMissionRewardsSnapshot(
      snapshotInput,
      catalog,
      baseCapabilities,
      defaultNamespace,
      true,
    );
    if (!decoded.ok) {
      return refuse(decoded.reason, {
        restored: false,
        status: 'REFUSED',
        field: decoded.field,
      });
    }
    const nextState = decoded.state;
    for (const identity of rewardOrder) {
      const current = rewardRegistry.get(identity);
      const next = nextState.rewardRegistry.get(identity);
      if (!next) {
        return refuse(PROGRESS_REASONS.REWARD_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          rewardIdentity: identity,
        });
      }
      if (canonicalStringify(current) !== canonicalStringify(next)) {
        return refuse(PROGRESS_REASONS.REWARD_MISMATCH, {
          restored: false,
          status: 'REFUSED',
          rewardIdentity: identity,
        });
      }
    }
    for (const [completionKey, current] of completions) {
      const next = nextState.completions.get(completionKey);
      if (!next) {
        return refuse(PROGRESS_REASONS.COMPLETION_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          completionKey,
        });
      }
      if (canonicalStringify(current) !== canonicalStringify(next)) {
        return refuse(PROGRESS_REASONS.COMPLETION_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          completionKey,
        });
      }
    }
    for (const [capability] of unlockMap) {
      if (!nextState.unlockMap.has(capability)) {
        return refuse(PROGRESS_REASONS.UNLOCK_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          capability,
        });
      }
    }
    for (const [key, current] of missionStates) {
      const next = nextState.missionStates.get(key);
      if (!next) {
        if (current.attempts > 0 || current.resets > 0) {
          return refuse(PROGRESS_REASONS.ATTEMPT_REGRESSION, {
            restored: false,
            status: 'REFUSED',
            missionId: current.missionId,
          });
        }
        continue;
      }
      if (next.attempts < current.attempts) {
        return refuse(PROGRESS_REASONS.ATTEMPT_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          missionId: current.missionId,
          field: 'attempts',
        });
      }
      if (next.resets < current.resets) {
        return refuse(PROGRESS_REASONS.RESET_REGRESSION, {
          restored: false,
          status: 'REFUSED',
          missionId: current.missionId,
          field: 'resets',
        });
      }
    }
    if (nextState.clock < clock) {
      return refuse(PROGRESS_REASONS.STALE_TICK, {
        restored: false,
        status: 'REFUSED',
        currentTick: clock,
        snapshotTick: nextState.clock,
      });
    }

    missionStates = nextState.missionStates;
    completions = nextState.completions;
    rewardRegistry = nextState.rewardRegistry;
    rewardOrder = nextState.rewardOrder;
    unlockMap = nextState.unlockMap;
    counters = cloneRewardCounters(nextState.counters);
    clock = nextState.clock;
    return allow({
      restored: true,
      status: 'RESTORED',
      reason: null,
      tick: clock,
      rewardIdentities: rewardOrder.length,
      completions: completions.size,
      capabilities: baseCapabilities.length + unlockMap.size,
    });
  }

  function stats() {
    return deepFreeze({
      version: MISSION_REWARDS_VERSION,
      schemaVersion: MISSION_REWARDS_SCHEMA_VERSION,
      catalogDigest: catalog.digest,
      namespace: defaultNamespace,
      tick: clock,
      definitions: catalog.definitions.length,
      missionIds: catalog.definitions.map((definition) => definition.missionId),
      missionStates: missionStates.size,
      stateLimit: REWARD_LEDGER_LIMITS.maxMissionStates,
      completions: completions.size,
      completionLimit: REWARD_LEDGER_LIMITS.maxCompletions,
      rewardIdentities: rewardOrder.length,
      rewardLimit: REWARD_LEDGER_LIMITS.maxRewards,
      capabilities: baseCapabilities.length + unlockMap.size,
      baseCapabilities: baseCapabilities.length,
      grantedCapabilities: unlockMap.size,
      capabilityLimit: REWARD_LEDGER_LIMITS.maxCapabilities,
      counters: cloneRewardCounters(counters),
    });
  }

  const service = {
    get version() { return MISSION_REWARDS_VERSION; },
    get schemaVersion() { return MISSION_REWARDS_SCHEMA_VERSION; },
    get catalogDigest() { return catalog.digest; },
    get namespace() { return defaultNamespace; },
    get tick() { return clock; },
    get definitions() { return catalog.definitions; },
    settle,
    recordAttemptFailure,
    resetMission,
    progress,
    unlocks,
    rewards,
    getGrantedReward,
    isRewardGranted,
    hasCapability,
    canSelectTaxi() { return true; },
    canDriveExistingVehicle() { return true; },
    snapshot,
    restore,
    stats,
  };
  missionRewardLedgers.add(service);
  return Object.freeze(service);
}

/**
 * Validate a mission-rewards snapshot against a definitions catalog without
 * mutating a service. Options accept `{ definitions | tracker, namespace?,
 * vehicleClasses? }`; namespace is checked when provided.
 */
export function validateMissionRewardsSnapshot(snapshotInput, options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, new Set(['definitions', 'tracker', 'namespace', 'vehicleClasses']));
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const fields = inspected.fields;
  let definitionsInput;
  let trackerDigest = null;
  if (fields.has('definitions')) {
    definitionsInput = fields.get('definitions');
  } else if (fields.has('tracker') && fields.get('tracker') !== null) {
    const tracker = fields.get('tracker');
    if (typeof tracker !== 'object' || !Object.isFrozen(tracker)
      || typeof tracker.listDefinitions !== 'function' || typeof tracker.catalogDigest !== 'string') {
      return refuse(PROGRESS_REASONS.TRACKER_INVALID, { field: 'tracker' });
    }
    trackerDigest = tracker.catalogDigest;
    definitionsInput = tracker.listDefinitions();
  } else {
    return refuse(PROGRESS_REASONS.MISSING_FIELD, { field: 'definitions' });
  }
  const built = buildMissionRewardsCatalog(definitionsInput);
  if (!built.ok) return refuse(built.reason, { field: built.field });
  if (trackerDigest !== null && trackerDigest !== built.catalog.digest) {
    return refuse(PROGRESS_REASONS.CATALOG_MISMATCH, { field: 'tracker' });
  }
  const baseResult = buildBaseCapabilities(fields.has('vehicleClasses') ? fields.get('vehicleClasses') : undefined);
  if (!baseResult.ok) return refuse(baseResult.reason, { field: baseResult.field });
  let expectedNamespace = null;
  let enforceNamespace = false;
  if (fields.has('namespace')) {
    expectedNamespace = fields.get('namespace');
    if (expectedNamespace !== null && !isBoundedId(expectedNamespace, PROGRESS_LIMITS.namespaceCodeUnits)) {
      return refuse(PROGRESS_REASONS.INVALID_NAMESPACE, { field: 'namespace' });
    }
    enforceNamespace = true;
  }
  const decoded = decodeMissionRewardsSnapshot(
    snapshotInput,
    built.catalog,
    baseResult.capabilities,
    expectedNamespace,
    enforceNamespace,
  );
  if (!decoded.ok) return refuse(decoded.reason, { field: decoded.field });
  return allow({ snapshot: decoded.snapshot });
}

/* -------------------------------------------------------------------------- */
/* Frozen public collections                                                  */
/* -------------------------------------------------------------------------- */

export {
  XP_CAUSE_TYPE_VALUES,
  ACTIVE_TIME_SCOPE_LIST as ACTIVE_TIME_SCOPE_VALUES,
  ACTIVE_TIME_REFUSAL_REASON_LIST as ACTIVE_TIME_REFUSAL_REASON_VALUES,
  COUNTER_KEYS as COUNTER_KEYS_LIST,
  REWARD_COUNTER_KEYS as REWARD_COUNTER_KEYS_LIST,
  REWARD_LEDGER_LIMITS as REWARD_LEDGER_LIMITS_FROZEN,
};
