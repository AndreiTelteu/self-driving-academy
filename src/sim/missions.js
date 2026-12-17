/**
 * Pure mission definitions, tracker, FSM and bounded idempotency (PBI 328).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, wall clock, timer, audio,
 * network or unseeded randomness dependency. Definitions are versioned and
 * closed: stable missionId/definitionVersion, localized title keys, objective
 * vocabulary, reward descriptors, replay policy (CURRENT/SNAPSHOT plus
 * snapshotId/scenarioId), windowTicks, incidentBudget and prerequisites.
 * Instances derive stable identity from (namespace, missionId, attempt), move
 * through ACTIVE/COMPLETED/FAILED, and carry a closed failure reason
 * (EVALUATION_WINDOW_EXPIRED, INCIDENT_BUDGET_EXCEEDED, SCENARIO_RESET,
 * PLAYER_ABANDONED). `advance(tick)` is the only authoritative clock; windows
 * are measured in 120 Hz ticks and terminal events after expiry never complete.
 *
 * Objectives are computed only from validated events and ticks, never from HUD
 * text or caller scores. Supported objective types are DROPOFFS,
 * MANUAL_DROPOFFS, CLEAN_DROPOFFS, LEARNING_ACTIVATIONS,
 * DISTINCT_PROFILE_VERSIONS, FULL_STOPS, LANE_CHANGES and LEADER_ACQUIRED.
 * Each objective normalizes `{ objectiveId, type, target, threshold, mode,
 * learningEligible, zones }`: `threshold` is required for FULL_STOPS (strict
 * `durationS > threshold`), `mode` (ANY/AUTO/MANUAL/LEARNING) and
 * `learningEligible` filter DROPOFF objectives, and non-empty `zones` require
 * matching payload.zoneId. CLEAN_DROPOFFS tracks collisions per vehicle since
 * its previous DROPOFF and MANUAL_DROPOFFS requires a real MANUAL_START
 * covering the ride interval (AUTO/MANUAL are derived from MANUAL_START/END
 * intervals, explicit mode/controlMode events add LEARNING/MIXED). Core event
 * payloads use `vehicleId`, `rideId`, `zoneId`, `profileVersionId` (alias
 * `versionId`), optional `otherVehicleId`/`leaderId`, `durationS` and
 * optional `learningEligible`/`mode`/`controlMode`; events are validated
 * against the closed core vocabulary and canonicalized for fingerprinting.
 * Completion is automatic when every objective reaches its target; exceeding
 * the real COLLISION incident budget fails without reward.
 *
 * Two explicit bounded registries preserve idempotency across reset and
 * snapshot/restore: event identities (eventId + canonical payload fingerprint;
 * duplicate re-delivery returns DUPLICATE without progress, conflicting reuse
 * is EVENT_ID_CONFLICT; 8192 identities and 1,048,576 UTF-16 code units) and
 * reward identities (`missionRewardId(namespace, missionId, definitionVersion,
 * rewardId)`; at most once, 4096 identities, full registry fails closed).
 * `reset` closes active instances with SCENARIO_RESET while preserving both
 * registries. Event identities are FIFO-evicted under their bounds; the
 * reward registry fails closed at capacity so granted rewards are never
 * evicted. Tracker snapshot/restore is verified: catalog digest, instance
 * identity, definition version, contiguous attempt numbering, objective
 * metadata/progress, registry entries and chronological ticks are checked
 * before atomic commit; forged, skipped or stale snapshots change nothing.
 * Fixed limits also cover 16 active instances, 64 retained instances, 8
 * attempts per mission and 16 recent event IDs per instance.
 *
 * Contract: `createMissionTracker(options)` returns a frozen tracker with
 * `start`, `replay`, `advance`, `ingestEvent`, `abandon`, `reset`,
 * `grantReward`, `isRewardGranted`, `getInstance`, `listInstances`,
 * `getDefinition`, `listDefinitions`, `snapshot`, `restore`, `stats`.
 * Pure exports cover identity helpers (`missionInstanceId`,
 * `missionRewardId`), definition/event validation (`createMissionDefinition`,
 * `validateMissionDefinition`, `validateMissionEvent`,
 * `validateMissionSnapshot`), closed vocabularies, limits and constants.
 * Later reward/XP, evaluator, campaign, daily and UI PBIs consume this
 * tracker without adding a second source of truth.
 */

import { TICK_HZ, FIXED_DT, EVENT_VERSION } from './events.js';

export const MISSIONS_VERSION = '328-missions-v1';
export const MISSIONS_SCHEMA_VERSION = 1;
export const MISSIONS_UNITS = 'SI';
export const MISSIONS_TICK_HZ = TICK_HZ;
export const MISSIONS_FIXED_DT = FIXED_DT;

export const MISSION_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
});
const MISSION_STATE_VALUES = Object.freeze(Object.values(MISSION_STATES));
const MISSION_STATE_SET = new Set(MISSION_STATE_VALUES);

export const MISSION_FAILURE_REASONS = Object.freeze({
  EVALUATION_WINDOW_EXPIRED: 'EVALUATION_WINDOW_EXPIRED',
  INCIDENT_BUDGET_EXCEEDED: 'INCIDENT_BUDGET_EXCEEDED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  PLAYER_ABANDONED: 'PLAYER_ABANDONED',
});
const FAILURE_REASON_VALUES = Object.freeze(Object.values(MISSION_FAILURE_REASONS));
const FAILURE_REASON_SET = new Set(FAILURE_REASON_VALUES);

export const MISSION_OBJECTIVE_TYPES = Object.freeze({
  DROPOFFS: 'DROPOFFS',
  MANUAL_DROPOFFS: 'MANUAL_DROPOFFS',
  CLEAN_DROPOFFS: 'CLEAN_DROPOFFS',
  LEARNING_ACTIVATIONS: 'LEARNING_ACTIVATIONS',
  DISTINCT_PROFILE_VERSIONS: 'DISTINCT_PROFILE_VERSIONS',
  FULL_STOPS: 'FULL_STOPS',
  LANE_CHANGES: 'LANE_CHANGES',
  LEADER_ACQUIRED: 'LEADER_ACQUIRED',
});
const OBJECTIVE_TYPE_VALUES = Object.freeze(Object.values(MISSION_OBJECTIVE_TYPES));
const OBJECTIVE_TYPE_SET = new Set(OBJECTIVE_TYPE_VALUES);
const DROPOFF_OBJECTIVE_TYPES = new Set([
  MISSION_OBJECTIVE_TYPES.DROPOFFS,
  MISSION_OBJECTIVE_TYPES.MANUAL_DROPOFFS,
  MISSION_OBJECTIVE_TYPES.CLEAN_DROPOFFS,
]);

export const REPLAY_PROFILE_SOURCES = Object.freeze({
  CURRENT: 'CURRENT',
  SNAPSHOT: 'SNAPSHOT',
});
const REPLAY_SOURCE_VALUES = Object.freeze(Object.values(REPLAY_PROFILE_SOURCES));

export const MISSION_CONTROL_MODES = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
  MIXED: 'MIXED',
});
const CONTROL_MODE_VALUES = Object.freeze(Object.values(MISSION_CONTROL_MODES));
const CONTROL_MODE_SET = new Set(CONTROL_MODE_VALUES);

export const OBJECTIVE_MODE_FILTERS = Object.freeze({
  ANY: 'ANY',
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});
const OBJECTIVE_MODE_FILTER_VALUES = Object.freeze(Object.values(OBJECTIVE_MODE_FILTERS));
const OBJECTIVE_MODE_FILTER_SET = new Set(OBJECTIVE_MODE_FILTER_VALUES);

export const MISSION_EVENT_TYPES = Object.freeze({
  PICKUP: 'PICKUP',
  DROPOFF: 'DROPOFF',
  MANUAL_START: 'MANUAL_START',
  MANUAL_END: 'MANUAL_END',
  COLLISION: 'COLLISION',
  PROFILE_ACTIVATE: 'PROFILE_ACTIVATE',
  LEADER_ACQUIRED: 'LEADER_ACQUIRED',
  LANE_CHANGE_COMPLETED: 'LANE_CHANGE_COMPLETED',
  FULL_STOP: 'FULL_STOP',
  SIGNAL_CHANGED: 'SIGNAL_CHANGED',
  STOP_APPROACH: 'STOP_APPROACH',
  STOP_LINE_CROSSED: 'STOP_LINE_CROSSED',
});
const EVENT_TYPE_VALUES = Object.freeze(Object.values(MISSION_EVENT_TYPES));
const EVENT_TYPE_SET = new Set(EVENT_TYPE_VALUES);

export const MISSION_EVENT_STATUS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DUPLICATE: 'DUPLICATE',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
});

export const MISSION_REASONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DUPLICATE: 'DUPLICATE',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_EVENT_ID: 'INVALID_EVENT_ID',
  INVALID_EVENT_TYPE: 'INVALID_EVENT_TYPE',
  UNKNOWN_EVENT_TYPE: 'UNKNOWN_EVENT_TYPE',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  FUTURE_TICK: 'FUTURE_TICK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  INVALID_ENTITIES: 'INVALID_ENTITIES',
  INVALID_ENTITY_ID: 'INVALID_ENTITY_ID',
  DUPLICATE_ENTITY: 'DUPLICATE_ENTITY',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  PAYLOAD_LIMIT_EXCEEDED: 'PAYLOAD_LIMIT_EXCEEDED',
  INVALID_DEFINITION: 'INVALID_DEFINITION',
  INVALID_MISSION_ID: 'INVALID_MISSION_ID',
  INVALID_DEFINITION_VERSION: 'INVALID_DEFINITION_VERSION',
  INVALID_TITLE_KEY: 'INVALID_TITLE_KEY',
  INVALID_OBJECTIVES: 'INVALID_OBJECTIVES',
  OBJECTIVE_LIMIT: 'OBJECTIVE_LIMIT',
  INVALID_OBJECTIVE_ID: 'INVALID_OBJECTIVE_ID',
  DUPLICATE_OBJECTIVE_ID: 'DUPLICATE_OBJECTIVE_ID',
  INVALID_OBJECTIVE_TYPE: 'INVALID_OBJECTIVE_TYPE',
  INVALID_TARGET: 'INVALID_TARGET',
  TARGET_LIMIT: 'TARGET_LIMIT',
  INVALID_THRESHOLD: 'INVALID_THRESHOLD',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_LEARNING_ELIGIBLE: 'INVALID_LEARNING_ELIGIBLE',
  INVALID_ZONES: 'INVALID_ZONES',
  ZONE_LIMIT: 'ZONE_LIMIT',
  DUPLICATE_ZONE: 'DUPLICATE_ZONE',
  INVALID_REWARDS: 'INVALID_REWARDS',
  REWARD_LIMIT: 'REWARD_LIMIT',
  INVALID_REWARD_ID: 'INVALID_REWARD_ID',
  DUPLICATE_REWARD_ID: 'DUPLICATE_REWARD_ID',
  INVALID_REPLAY: 'INVALID_REPLAY',
  INVALID_PROFILE_SOURCE: 'INVALID_PROFILE_SOURCE',
  INVALID_SNAPSHOT_ID: 'INVALID_SNAPSHOT_ID',
  INVALID_SCENARIO_ID: 'INVALID_SCENARIO_ID',
  INVALID_WINDOW: 'INVALID_WINDOW',
  INVALID_INCIDENT_BUDGET: 'INVALID_INCIDENT_BUDGET',
  INVALID_PREREQUISITES: 'INVALID_PREREQUISITES',
  PREREQUISITE_LIMIT: 'PREREQUISITE_LIMIT',
  DUPLICATE_PREREQUISITE: 'DUPLICATE_PREREQUISITE',
  SELF_PREREQUISITE: 'SELF_PREREQUISITE',
  DEFINITION_LIMIT: 'DEFINITION_LIMIT',
  DUPLICATE_MISSION_ID: 'DUPLICATE_MISSION_ID',
  INVALID_NAMESPACE: 'INVALID_NAMESPACE',
  NAMESPACE_REQUIRED: 'NAMESPACE_REQUIRED',
  MISSION_NOT_FOUND: 'MISSION_NOT_FOUND',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  INSTANCE_ALREADY_ACTIVE: 'INSTANCE_ALREADY_ACTIVE',
  INSTANCE_NOT_TERMINAL: 'INSTANCE_NOT_TERMINAL',
  INSTANCE_TERMINAL: 'INSTANCE_TERMINAL',
  ACTIVE_INSTANCE_LIMIT: 'ACTIVE_INSTANCE_LIMIT',
  RETAINED_INSTANCE_LIMIT: 'RETAINED_INSTANCE_LIMIT',
  ATTEMPT_LIMIT: 'ATTEMPT_LIMIT',
  DEADLINE_OVERFLOW: 'DEADLINE_OVERFLOW',
  TICK_MISMATCH: 'TICK_MISMATCH',
  INVALID_ATTEMPT: 'INVALID_ATTEMPT',
  REWARD_REGISTRY_FULL: 'REWARD_REGISTRY_FULL',
  INVALID_REWARD_IDENTITY: 'INVALID_REWARD_IDENTITY',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  DEFINITION_VERSION_MISMATCH: 'DEFINITION_VERSION_MISMATCH',
  DEFINITION_MISMATCH: 'DEFINITION_MISMATCH',
  CATALOG_MISMATCH: 'CATALOG_MISMATCH',
  SKIPPED_ATTEMPT: 'SKIPPED_ATTEMPT',
  OBJECTIVE_MISMATCH: 'OBJECTIVE_MISMATCH',
  REGISTRY_LIMIT: 'REGISTRY_LIMIT',
  STALE_STATE: 'STALE_STATE',
});

export const MISSION_LIMITS = Object.freeze({
  maxEventIdentities: 8192,
  maxEventRegistryCodeUnits: 1048576,
  maxRewardIdentities: 4096,
  maxActiveInstances: 16,
  maxRetainedInstances: 64,
  maxAttemptsPerMission: 8,
  maxRecentEventIdsPerInstance: 16,
  maxDefinitions: 64,
  maxObjectivesPerMission: 16,
  maxRewardsPerMission: 32,
  maxPrerequisitesPerMission: 64,
  maxZonesPerObjective: 16,
  maxAttemptCounters: 256,
  maxObjectiveTarget: 10000,
  maxDistinctProfileVersionsPerInstance: 1024,
  maxTrackedVehiclesPerInstance: 256,
  identityCodeUnits: 256,
  componentIdCodeUnits: 128,
  namespaceCodeUnits: 128,
  missionIdCodeUnits: 128,
  objectiveIdCodeUnits: 128,
  rewardIdCodeUnits: 128,
  eventIdCodeUnits: 256,
  rewardIdentityCodeUnits: 256,
  instanceIdCodeUnits: 256,
  titleKeyCodeUnits: 256,
  snapshotIdCodeUnits: 128,
  scenarioIdCodeUnits: 128,
  sessionIdCodeUnits: 256,
  entityIdCodeUnits: 256,
  maxDurationSeconds: 86400,
  maxEntitiesPerEvent: 16,
  maxPayloadDepth: 6,
  maxPayloadFields: 64,
  maxPayloadArrayLength: 256,
  maxPayloadStringLength: 1024,
  snapshotEventRegistryCodeUnits: 1048576,
});

const FAILURE_REASON_LIST = Object.freeze(FAILURE_REASON_VALUES);
const EVENT_TYPE_LIST = Object.freeze(EVENT_TYPE_VALUES);
const CONTROL_MODE_LIST = Object.freeze(CONTROL_MODE_VALUES);
const OBJECTIVE_MODE_FILTER_LIST = Object.freeze(OBJECTIVE_MODE_FILTER_VALUES);

const ENVELOPE_FIELDS = Object.freeze([
  'version', 'eventId', 'type', 'tick', 'sessionId', 'worldEpoch',
  'learningEpoch', 'entities', 'payload',
]);
const ENVELOPE_FIELD_SET = new Set(ENVELOPE_FIELDS);
const DEFINITION_FIELDS = Object.freeze([
  'missionId', 'definitionVersion', 'version', 'titleKey', 'descriptionKey',
  'objectives', 'rewards', 'replay', 'windowTicks', 'incidentBudget',
  'prerequisites',
]);
const DEFINITION_FIELD_SET = new Set(DEFINITION_FIELDS);
const OBJECTIVE_FIELDS = Object.freeze([
  'objectiveId', 'type', 'target', 'threshold', 'mode', 'learningEligible',
  'zones',
]);
const OBJECTIVE_FIELD_SET = new Set(OBJECTIVE_FIELDS);
const REPLAY_FIELDS = Object.freeze(['profileSource', 'snapshotId', 'scenarioId']);
const REPLAY_FIELD_SET = new Set(REPLAY_FIELDS);
const SNAPSHOT_FIELDS = Object.freeze([
  'version', 'schemaVersion', 'kind', 'tickHz', 'fixedDt', 'catalogDigest',
  'tick', 'lastEventTick', 'attemptCounters', 'instances', 'eventRegistry',
  'rewardRegistry', 'counters',
]);
const SNAPSHOT_FIELD_SET = new Set(SNAPSHOT_FIELDS);
const INSTANCE_FIELDS = Object.freeze([
  'instanceId', 'namespace', 'missionId', 'definitionVersion', 'attempt',
  'state', 'startedTick', 'deadlineTick', 'closedTick', 'failureReason',
  'incidents', 'objectives', 'recentEventIds', 'progressState',
]);
const INSTANCE_FIELD_SET = new Set(INSTANCE_FIELDS);
const PROGRESS_STATE_FIELDS = Object.freeze([
  'manualByVehicle', 'ridesByVehicle', 'collisionsSinceDropoff',
  'distinctVersionsByObjective',
]);
const PROGRESS_STATE_FIELD_SET = new Set(PROGRESS_STATE_FIELDS);
const COUNTER_KEYS = Object.freeze([
  'eventsAccepted', 'eventsDuplicate', 'eventsConflicted', 'eventsRejected',
  'eventRegistryEvictions', 'instanceEvictions', 'instancesCreated',
  'instancesCompleted', 'instancesFailed', 'attemptsReplayed', 'rewardsGranted',
  'rewardsDuplicate', 'rewardsRejected', 'resets',
]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const HEX_16_PATTERN = /^[0-9a-f]{16}$/;
const REWARD_ID_PREFIX = 'mr1:';
const INSTANCE_ID_PREFIX = 'mi1:';

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isBoundedId(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNullableBoundedId(value, maxLength) {
  return value === null || isBoundedId(value, maxLength);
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
    return { ok: false, reason: MISSION_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: MISSION_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: MISSION_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: MISSION_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: MISSION_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: MISSION_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) {
      return { ok: false, reason: MISSION_REASONS.ACCESSOR_FIELD, field: name };
    }
    if (!desc.enumerable) {
      return { ok: false, reason: MISSION_REASONS.NON_ENUMERABLE_FIELD, field: name };
    }
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkAllowedFields(inspected, allowedSet) {
  for (const name of inspected.names) {
    if (!allowedSet.has(name)) {
      return { ok: false, reason: MISSION_REASONS.UNKNOWN_FIELD, field: name };
    }
  }
  return { ok: true };
}

function checkRequiredFields(inspected, requiredNames) {
  for (const name of requiredNames) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: MISSION_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true };
}

class MissionValidationError extends Error {
  constructor(message, reason, field) {
    super(`${message} (${reason})`);
    this.name = 'MissionValidationError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

function makeConfigError(message, reason, field, Type = TypeError) {
  const error = new Type(`${message} (${reason})${field ? `: ${field}` : ''}`);
  error.reason = reason;
  if (field !== undefined) error.field = field;
  return error;
}

function refuse(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
}

function allow(extras) {
  return deepFreeze(internalAllow(extras));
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

function createCounters() {
  const counters = {};
  for (const key of COUNTER_KEYS) counters[key] = 0;
  return counters;
}

function cloneCounters(source) {
  const counters = {};
  for (const key of COUNTER_KEYS) counters[key] = source[key];
  return counters;
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON, hashing and bounded JSON cloning                           */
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
  if (depth > MISSION_LIMITS.maxPayloadDepth) {
    return { ok: false, reason: MISSION_REASONS.PAYLOAD_LIMIT_EXCEEDED, field: path || 'payload' };
  }
  if (value === null) return { ok: true, value: null };
  const type = typeof value;
  if (type === 'boolean') return { ok: true, value };
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: path || 'payload' };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (type === 'string') {
    if (value.length > MISSION_LIMITS.maxPayloadStringLength) {
      return { ok: false, reason: MISSION_REASONS.PAYLOAD_LIMIT_EXCEEDED, field: path || 'payload' };
    }
    return { ok: true, value };
  }
  if (type !== 'object') {
    return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: path || 'payload' };
  }
  if (seen.has(value)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: path || 'payload' };
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > MISSION_LIMITS.maxPayloadArrayLength) {
      seen.delete(value);
      return { ok: false, reason: MISSION_REASONS.PAYLOAD_LIMIT_EXCEEDED, field: path || 'payload' };
    }
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index) || value[index] === undefined) {
        seen.delete(value);
        return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: `${path || 'payload'}[${index}]` };
      }
      const cloned = cloneBoundedJson(value[index], `${path || 'payload'}[${index}]`, depth + 1, seen);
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
    return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: path || 'payload' };
  }
  if (inspected.names.length > MISSION_LIMITS.maxPayloadFields) {
    seen.delete(value);
    return { ok: false, reason: MISSION_REASONS.PAYLOAD_LIMIT_EXCEEDED, field: path || 'payload' };
  }
  const keys = [...inspected.names].sort(compareCodeUnits);
  const out = {};
  for (const key of keys) {
    if (!FIELD_PATTERN.test(key) || RESERVED_FIELD_NAMES.has(key)) {
      seen.delete(value);
      return { ok: false, reason: MISSION_REASONS.INVALID_PAYLOAD, field: path ? `${path}.${key}` : key };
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

/* -------------------------------------------------------------------------- */
/* Stable identities                                                          */
/* -------------------------------------------------------------------------- */

function encodeIdentityPart(value) {
  return `${value.length}:${value}`;
}

function requireIdentityPart(value, name, maxLength, reason, Type = TypeError) {
  if (!isBoundedId(value, maxLength)) {
    throw makeConfigError(`${name} must be a bounded non-empty identifier`, reason, name, Type);
  }
  return value;
}

/**
 * Stable instance identity derived from `(namespace, missionId, attempt)`.
 * Length-prefixed parts keep the identity collision-free and bounded.
 */
export function missionInstanceId(namespace, missionId, attempt) {
  const ns = requireIdentityPart(namespace, 'namespace', MISSION_LIMITS.namespaceCodeUnits, MISSION_REASONS.INVALID_NAMESPACE);
  const mission = requireIdentityPart(missionId, 'missionId', MISSION_LIMITS.missionIdCodeUnits, MISSION_REASONS.INVALID_MISSION_ID);
  if (!isPositiveSafeInteger(attempt) || attempt > MISSION_LIMITS.maxAttemptsPerMission) {
    throw makeConfigError(
      `attempt must be an integer in 1..${MISSION_LIMITS.maxAttemptsPerMission}`,
      MISSION_REASONS.INVALID_ATTEMPT,
      'attempt',
      RangeError,
    );
  }
  const id = `${INSTANCE_ID_PREFIX}${attempt}:${encodeIdentityPart(ns)}:${encodeIdentityPart(mission)}`;
  if (id.length > MISSION_LIMITS.instanceIdCodeUnits) {
    throw makeConfigError(
      `instance identity exceeds ${MISSION_LIMITS.instanceIdCodeUnits} code units`,
      MISSION_REASONS.IDENTITY_MISMATCH,
      'instanceId',
      RangeError,
    );
  }
  return id;
}

/**
 * Stable reward identity `missionRewardId(namespace, missionId,
 * definitionVersion, rewardId)`, separate from event identities.
 */
export function missionRewardId(namespace, missionId, definitionVersion, rewardId) {
  const ns = requireIdentityPart(namespace, 'namespace', MISSION_LIMITS.namespaceCodeUnits, MISSION_REASONS.INVALID_NAMESPACE);
  const mission = requireIdentityPart(missionId, 'missionId', MISSION_LIMITS.missionIdCodeUnits, MISSION_REASONS.INVALID_MISSION_ID);
  if (!isPositiveSafeInteger(definitionVersion)) {
    throw makeConfigError(
      'definitionVersion must be a positive safe integer',
      MISSION_REASONS.INVALID_DEFINITION_VERSION,
      'definitionVersion',
      RangeError,
    );
  }
  const reward = requireIdentityPart(rewardId, 'rewardId', MISSION_LIMITS.rewardIdCodeUnits, MISSION_REASONS.INVALID_REWARD_ID);
  const id = `${REWARD_ID_PREFIX}${definitionVersion}:${encodeIdentityPart(ns)}:${encodeIdentityPart(mission)}:${encodeIdentityPart(reward)}`;
  if (id.length > MISSION_LIMITS.rewardIdentityCodeUnits) {
    throw makeConfigError(
      `reward identity exceeds ${MISSION_LIMITS.rewardIdentityCodeUnits} code units`,
      MISSION_REASONS.INVALID_REWARD_IDENTITY,
      'rewardIdentity',
      RangeError,
    );
  }
  return id;
}

function parseRewardIdentity(identity) {
  if (!isBoundedId(identity, MISSION_LIMITS.rewardIdentityCodeUnits)
    || !identity.startsWith(REWARD_ID_PREFIX)) {
    return null;
  }
  let cursor = REWARD_ID_PREFIX.length;
  const readNumberUntilColon = () => {
    const colon = identity.indexOf(':', cursor);
    if (colon <= cursor) return null;
    const digits = identity.slice(cursor, colon);
    if (!/^[1-9]\d*$/.test(digits)) return null;
    const value = Number(digits);
    if (!Number.isSafeInteger(value)) return null;
    cursor = colon + 1;
    return value;
  };
  const definitionVersion = readNumberUntilColon();
  if (definitionVersion === null) return null;
  const parts = [];
  for (let index = 0; index < 3; index += 1) {
    const length = readNumberUntilColon();
    if (length === null || length < 1 || length > 1024) return null;
    if (cursor + length > identity.length) return null;
    const text = identity.slice(cursor, cursor + length);
    cursor += length;
    if (index < 2) {
      if (identity[cursor] !== ':') return null;
      cursor += 1;
    }
    parts.push(text);
  }
  if (cursor !== identity.length) return null;
  const [namespace, missionId, rewardId] = parts;
  if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)
    || !isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)
    || !isBoundedId(rewardId, MISSION_LIMITS.rewardIdCodeUnits)) {
    return null;
  }
  let computed;
  try {
    computed = missionRewardId(namespace, missionId, definitionVersion, rewardId);
  } catch {
    return null;
  }
  if (computed !== identity) return null;
  return { namespace, missionId, definitionVersion, rewardId, rewardIdentity: identity };
}

/* -------------------------------------------------------------------------- */
/* Definition validation                                                      */
/* -------------------------------------------------------------------------- */

function parseObjective(raw, index) {
  const path = `objectives[${index}]`;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return { ok: false, reason: inspected.reason, field: inspected.field ? `${path}.${inspected.field}` : path };
  }
  const allowed = checkAllowedFields(inspected, OBJECTIVE_FIELD_SET);
  if (!allowed.ok) return { ok: false, reason: allowed.reason, field: `${path}.${allowed.field}` };
  const required = checkRequiredFields(inspected, ['objectiveId', 'type', 'target']);
  if (!required.ok) return { ok: false, reason: required.reason, field: `${path}.${required.field}` };
  const fields = inspected.fields;

  const objectiveId = fields.get('objectiveId');
  if (!isBoundedId(objectiveId, MISSION_LIMITS.objectiveIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_OBJECTIVE_ID, field: `${path}.objectiveId` };
  }
  const type = fields.get('type');
  if (typeof type !== 'string' || !OBJECTIVE_TYPE_SET.has(type)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_OBJECTIVE_TYPE, field: `${path}.type` };
  }
  const target = fields.get('target');
  if (!isPositiveSafeInteger(target)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_TARGET, field: `${path}.target` };
  }
  if (target > MISSION_LIMITS.maxObjectiveTarget
    || (type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS
      && target > MISSION_LIMITS.maxDistinctProfileVersionsPerInstance)) {
    return { ok: false, reason: MISSION_REASONS.TARGET_LIMIT, field: `${path}.target` };
  }

  let threshold = null;
  if (type === MISSION_OBJECTIVE_TYPES.FULL_STOPS) {
    if (!fields.has('threshold')) {
      return { ok: false, reason: MISSION_REASONS.INVALID_THRESHOLD, field: `${path}.threshold` };
    }
    threshold = fields.get('threshold');
    if (!isFiniteNumber(threshold) || threshold < 0 || threshold > MISSION_LIMITS.maxDurationSeconds) {
      return { ok: false, reason: MISSION_REASONS.INVALID_THRESHOLD, field: `${path}.threshold` };
    }
  } else if (fields.has('threshold') && fields.get('threshold') !== null) {
    return { ok: false, reason: MISSION_REASONS.INVALID_THRESHOLD, field: `${path}.threshold` };
  }

  let mode = OBJECTIVE_MODE_FILTERS.ANY;
  if (fields.has('mode')) {
    mode = fields.get('mode');
    if (typeof mode !== 'string' || !OBJECTIVE_MODE_FILTER_SET.has(mode)) {
      return { ok: false, reason: MISSION_REASONS.INVALID_MODE, field: `${path}.mode` };
    }
    if (!DROPOFF_OBJECTIVE_TYPES.has(type)) {
      if (mode !== OBJECTIVE_MODE_FILTERS.ANY) {
        return { ok: false, reason: MISSION_REASONS.INVALID_MODE, field: `${path}.mode` };
      }
    } else if (type === MISSION_OBJECTIVE_TYPES.MANUAL_DROPOFFS
      && mode !== OBJECTIVE_MODE_FILTERS.ANY
      && mode !== OBJECTIVE_MODE_FILTERS.MANUAL) {
      return { ok: false, reason: MISSION_REASONS.INVALID_MODE, field: `${path}.mode` };
    }
  }

  let learningEligible = null;
  if (fields.has('learningEligible')) {
    const rawLearningEligible = fields.get('learningEligible');
    if (!DROPOFF_OBJECTIVE_TYPES.has(type)) {
      if (rawLearningEligible !== null) {
        return { ok: false, reason: MISSION_REASONS.INVALID_LEARNING_ELIGIBLE, field: `${path}.learningEligible` };
      }
    } else {
      if (rawLearningEligible !== null && typeof rawLearningEligible !== 'boolean') {
        return { ok: false, reason: MISSION_REASONS.INVALID_LEARNING_ELIGIBLE, field: `${path}.learningEligible` };
      }
      learningEligible = rawLearningEligible;
    }
  }

  const zones = [];
  if (fields.has('zones')) {
    const rawZones = fields.get('zones');
    if (!Array.isArray(rawZones)) {
      return { ok: false, reason: MISSION_REASONS.INVALID_ZONES, field: `${path}.zones` };
    }
    if (rawZones.length > MISSION_LIMITS.maxZonesPerObjective) {
      return { ok: false, reason: MISSION_REASONS.ZONE_LIMIT, field: `${path}.zones` };
    }
    const seenZones = new Set();
    for (let zoneIndex = 0; zoneIndex < rawZones.length; zoneIndex += 1) {
      if (!Object.prototype.hasOwnProperty.call(rawZones, zoneIndex)) {
        return { ok: false, reason: MISSION_REASONS.INVALID_ZONES, field: `${path}.zones[${zoneIndex}]` };
      }
      const zone = rawZones[zoneIndex];
      if (!isBoundedId(zone, MISSION_LIMITS.componentIdCodeUnits)) {
        return { ok: false, reason: MISSION_REASONS.INVALID_ZONES, field: `${path}.zones[${zoneIndex}]` };
      }
      if (seenZones.has(zone)) {
        return { ok: false, reason: MISSION_REASONS.DUPLICATE_ZONE, field: `${path}.zones[${zoneIndex}]` };
      }
      seenZones.add(zone);
      zones.push(zone);
    }
  }

  const objective = {
    objectiveId,
    type,
    target,
    threshold,
    mode,
    learningEligible,
    zones: Object.freeze(zones),
  };
  return { ok: true, value: deepFreeze(objective) };
}

function parseReplayPolicy(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return { ok: false, reason: MISSION_REASONS.INVALID_REPLAY, field: inspected.field ? `replay.${inspected.field}` : 'replay' };
  }
  const allowed = checkAllowedFields(inspected, REPLAY_FIELD_SET);
  if (!allowed.ok) return { ok: false, reason: allowed.reason, field: `replay.${allowed.field}` };
  const required = checkRequiredFields(inspected, REPLAY_FIELDS);
  if (!required.ok) return { ok: false, reason: required.reason, field: `replay.${required.field}` };
  const fields = inspected.fields;
  const profileSource = fields.get('profileSource');
  if (typeof profileSource !== 'string' || !REPLAY_SOURCE_VALUES.includes(profileSource)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_PROFILE_SOURCE, field: 'replay.profileSource' };
  }
  const snapshotId = fields.get('snapshotId');
  if (!isNullableBoundedId(snapshotId, MISSION_LIMITS.snapshotIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_SNAPSHOT_ID, field: 'replay.snapshotId' };
  }
  const scenarioId = fields.get('scenarioId');
  if (!isNullableBoundedId(scenarioId, MISSION_LIMITS.scenarioIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_SCENARIO_ID, field: 'replay.scenarioId' };
  }
  if (profileSource === REPLAY_PROFILE_SOURCES.SNAPSHOT && (snapshotId === null || scenarioId === null)) {
    return {
      ok: false,
      reason: snapshotId === null ? MISSION_REASONS.INVALID_SNAPSHOT_ID : MISSION_REASONS.INVALID_SCENARIO_ID,
      field: snapshotId === null ? 'replay.snapshotId' : 'replay.scenarioId',
    };
  }
  return { ok: true, value: deepFreeze({ profileSource, snapshotId, scenarioId }) };
}

function parseRewardDescriptor(raw, index) {
  const path = `rewards[${index}]`;
  const cloned = cloneBoundedJson(raw, path, 0, new Set());
  if (!cloned.ok) return cloned;
  const reward = cloned.value;
  if (!isBoundedId(reward.rewardId, MISSION_LIMITS.rewardIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_REWARD_ID, field: `${path}.rewardId` };
  }
  return { ok: true, value: reward };
}

/**
 * Pure definition validation. Returns `{ ok, reason, definition }`; the
 * normalized definition is deeply frozen with canonical fields
 * `missionId, definitionVersion, titleKey, descriptionKey, objectives,
 * rewards, replay, windowTicks, incidentBudget, prerequisites`. Input accepts
 * `version` as an alias of `definitionVersion`.
 */
export function validateMissionDefinition(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason, { field: inspected.field });
  }
  const allowed = checkAllowedFields(inspected, DEFINITION_FIELD_SET);
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const fields = inspected.fields;

  for (const name of ['missionId', 'titleKey', 'objectives', 'rewards', 'replay', 'windowTicks', 'incidentBudget', 'prerequisites']) {
    if (!fields.has(name)) return refuse(MISSION_REASONS.MISSING_FIELD, { field: name });
  }
  const hasDefinitionVersion = fields.has('definitionVersion');
  const hasVersion = fields.has('version');
  if (!hasDefinitionVersion && !hasVersion) {
    return refuse(MISSION_REASONS.MISSING_FIELD, { field: 'definitionVersion' });
  }
  if (hasDefinitionVersion && hasVersion && fields.get('definitionVersion') !== fields.get('version')) {
    return refuse(MISSION_REASONS.INVALID_DEFINITION_VERSION, { field: 'version' });
  }

  const missionId = fields.get('missionId');
  if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
    return refuse(MISSION_REASONS.INVALID_MISSION_ID, { field: 'missionId' });
  }
  const definitionVersion = hasDefinitionVersion ? fields.get('definitionVersion') : fields.get('version');
  if (!isPositiveSafeInteger(definitionVersion)) {
    return refuse(MISSION_REASONS.INVALID_DEFINITION_VERSION, { field: 'definitionVersion' });
  }
  const titleKey = fields.get('titleKey');
  if (!isBoundedId(titleKey, MISSION_LIMITS.titleKeyCodeUnits)) {
    return refuse(MISSION_REASONS.INVALID_TITLE_KEY, { field: 'titleKey' });
  }
  let descriptionKey = null;
  if (fields.has('descriptionKey')) {
    descriptionKey = fields.get('descriptionKey');
    if (!isNullableBoundedId(descriptionKey, MISSION_LIMITS.titleKeyCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_TITLE_KEY, { field: 'descriptionKey' });
    }
  }

  const rawObjectives = fields.get('objectives');
  if (!Array.isArray(rawObjectives) || rawObjectives.length === 0) {
    return refuse(MISSION_REASONS.INVALID_OBJECTIVES, { field: 'objectives' });
  }
  if (rawObjectives.length > MISSION_LIMITS.maxObjectivesPerMission) {
    return refuse(MISSION_REASONS.OBJECTIVE_LIMIT, { field: 'objectives' });
  }
  const objectives = [];
  const objectiveIds = new Set();
  for (let index = 0; index < rawObjectives.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawObjectives, index)) {
      return refuse(MISSION_REASONS.INVALID_OBJECTIVES, { field: `objectives[${index}]` });
    }
    const parsed = parseObjective(rawObjectives[index], index);
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    if (objectiveIds.has(parsed.value.objectiveId)) {
      return refuse(MISSION_REASONS.DUPLICATE_OBJECTIVE_ID, { field: `objectives[${index}].objectiveId` });
    }
    objectiveIds.add(parsed.value.objectiveId);
    objectives.push(parsed.value);
  }

  const rawRewards = fields.get('rewards');
  if (!Array.isArray(rawRewards)) {
    return refuse(MISSION_REASONS.INVALID_REWARDS, { field: 'rewards' });
  }
  if (rawRewards.length > MISSION_LIMITS.maxRewardsPerMission) {
    return refuse(MISSION_REASONS.REWARD_LIMIT, { field: 'rewards' });
  }
  const rewards = [];
  const rewardIds = new Set();
  for (let index = 0; index < rawRewards.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawRewards, index)) {
      return refuse(MISSION_REASONS.INVALID_REWARDS, { field: `rewards[${index}]` });
    }
    const parsed = parseRewardDescriptor(rawRewards[index], index);
    if (!parsed.ok) return refuse(parsed.reason, { field: parsed.field });
    if (rewardIds.has(parsed.value.rewardId)) {
      return refuse(MISSION_REASONS.DUPLICATE_REWARD_ID, { field: `rewards[${index}].rewardId` });
    }
    rewardIds.add(parsed.value.rewardId);
    rewards.push(parsed.value);
  }

  const replayParsed = parseReplayPolicy(fields.get('replay'));
  if (!replayParsed.ok) return refuse(replayParsed.reason, { field: replayParsed.field });

  const windowTicks = fields.get('windowTicks');
  if (!isPositiveSafeInteger(windowTicks)) {
    return refuse(MISSION_REASONS.INVALID_WINDOW, { field: 'windowTicks' });
  }
  const incidentBudget = fields.get('incidentBudget');
  if (!isNonNegativeSafeInteger(incidentBudget)) {
    return refuse(MISSION_REASONS.INVALID_INCIDENT_BUDGET, { field: 'incidentBudget' });
  }

  const rawPrerequisites = fields.get('prerequisites');
  if (!Array.isArray(rawPrerequisites)) {
    return refuse(MISSION_REASONS.INVALID_PREREQUISITES, { field: 'prerequisites' });
  }
  if (rawPrerequisites.length > MISSION_LIMITS.maxPrerequisitesPerMission) {
    return refuse(MISSION_REASONS.PREREQUISITE_LIMIT, { field: 'prerequisites' });
  }
  const prerequisites = [];
  const prerequisiteSet = new Set();
  for (let index = 0; index < rawPrerequisites.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawPrerequisites, index)) {
      return refuse(MISSION_REASONS.INVALID_PREREQUISITES, { field: `prerequisites[${index}]` });
    }
    const prerequisite = rawPrerequisites[index];
    if (!isBoundedId(prerequisite, MISSION_LIMITS.missionIdCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_PREREQUISITES, { field: `prerequisites[${index}]` });
    }
    if (prerequisite === missionId) {
      return refuse(MISSION_REASONS.SELF_PREREQUISITE, { field: `prerequisites[${index}]` });
    }
    if (prerequisiteSet.has(prerequisite)) {
      return refuse(MISSION_REASONS.DUPLICATE_PREREQUISITE, { field: `prerequisites[${index}]` });
    }
    prerequisiteSet.add(prerequisite);
    prerequisites.push(prerequisite);
  }

  const definition = deepFreeze({
    missionId,
    definitionVersion,
    titleKey,
    descriptionKey,
    objectives: Object.freeze(objectives),
    rewards: Object.freeze(rewards),
    replay: replayParsed.value,
    windowTicks,
    incidentBudget,
    prerequisites: Object.freeze(prerequisites),
  });
  return allow({ definition });
}

/**
 * Validate and return a normalized frozen mission definition; throws
 * `MissionValidationError` with `.reason`/`.field` on failure.
 */
export function createMissionDefinition(raw) {
  const result = validateMissionDefinition(raw);
  if (!result.ok) {
    throw new MissionValidationError('invalid mission definition', result.reason, result.field);
  }
  return result.definition;
}

function buildCatalog(definitionsRaw, throwOnError) {
  const fail = (reason, field) => {
    if (throwOnError) {
      throw new MissionValidationError('invalid mission catalog', reason, field);
    }
    return refuse(reason, { field });
  };
  if (!Array.isArray(definitionsRaw)) return fail(MISSION_REASONS.INVALID_OPTIONS, 'definitions');
  if (definitionsRaw.length > MISSION_LIMITS.maxDefinitions) {
    return fail(MISSION_REASONS.DEFINITION_LIMIT, 'definitions');
  }
  const list = [];
  const byMissionId = new Map();
  for (let index = 0; index < definitionsRaw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(definitionsRaw, index)) {
      return fail(MISSION_REASONS.INVALID_DEFINITION, `definitions[${index}]`);
    }
    const result = validateMissionDefinition(definitionsRaw[index]);
    if (!result.ok) {
      const field = result.field ? `definitions[${index}].${result.field}` : `definitions[${index}]`;
      return fail(result.reason, field);
    }
    const definition = result.definition;
    if (byMissionId.has(definition.missionId)) {
      return fail(MISSION_REASONS.DUPLICATE_MISSION_ID, `definitions[${index}].missionId`);
    }
    byMissionId.set(definition.missionId, definition);
    list.push(definition);
  }
  list.sort((a, b) => compareCodeUnits(a.missionId, b.missionId));
  const digest = fnv1a64Hex(canonicalStringify(list));
  return allow({
    catalog: Object.freeze({
      definitions: Object.freeze(list),
      byMissionId,
      digest,
    }),
  });
}

/* -------------------------------------------------------------------------- */
/* Event validation                                                           */
/* -------------------------------------------------------------------------- */

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function readOptionalIdField(payload, name) {
  if (!hasOwn(payload, name)) return { ok: true, present: false, value: null };
  const value = payload[name];
  if (value === null) return { ok: true, present: true, value: null };
  if (!isBoundedId(value, MISSION_LIMITS.componentIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_FIELD, field: `payload.${name}` };
  }
  return { ok: true, present: true, value };
}

function readRequiredIdField(payload, name) {
  if (!hasOwn(payload, name)) {
    return { ok: false, reason: MISSION_REASONS.MISSING_FIELD, field: `payload.${name}` };
  }
  const value = payload[name];
  if (!isBoundedId(value, MISSION_LIMITS.componentIdCodeUnits)) {
    return { ok: false, reason: MISSION_REASONS.INVALID_ID, field: `payload.${name}` };
  }
  return { ok: true, value };
}

/**
 * Validate a mission-relevant core event envelope and payload. Accepted event
 * types are closed to `MISSION_EVENT_TYPES`; payload carries canonical IDs and
 * facts (DROPOFF/PICKUP vehicleId+rideId, MANUAL_START/MANUAL_END vehicleId,
 * COLLISION vehicleId, PROFILE_ACTIVATE profileVersionId or versionId,
 * FULL_STOP vehicleId+durationS, LANE_CHANGE_COMPLETED vehicleId,
 * LEADER_ACQUIRED vehicleId). Returns `{ ok, reason, field?, event }` with a
 * frozen normalized event including canonical payload fingerprint.
 */
export function validateMissionEvent(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field });
  for (const name of inspected.names) {
    if (!ENVELOPE_FIELD_SET.has(name)) {
      return refuse(MISSION_REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  for (const name of ENVELOPE_FIELDS) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return refuse(MISSION_REASONS.MISSING_FIELD, { field: name });
    }
  }
  const fields = inspected.fields;

  if (fields.get('version') !== EVENT_VERSION) {
    return refuse(MISSION_REASONS.INVALID_VERSION, { field: 'version' });
  }
  const eventId = fields.get('eventId');
  if (!isBoundedId(eventId, MISSION_LIMITS.eventIdCodeUnits)) {
    return refuse(MISSION_REASONS.INVALID_EVENT_ID, { field: 'eventId' });
  }
  const type = fields.get('type');
  if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) {
    if (typeof type !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(type)) {
      return refuse(MISSION_REASONS.INVALID_EVENT_TYPE, { field: 'type' });
    }
    return refuse(MISSION_REASONS.UNKNOWN_EVENT_TYPE, { field: 'type' });
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return refuse(MISSION_REASONS.INVALID_TICK, { field: 'tick' });
  }
  const sessionId = fields.get('sessionId');
  if (!isBoundedId(sessionId, MISSION_LIMITS.sessionIdCodeUnits)) {
    return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'sessionId' });
  }
  const worldEpoch = fields.get('worldEpoch');
  if (!isNonNegativeSafeInteger(worldEpoch)) {
    return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'worldEpoch' });
  }
  const learningEpoch = fields.get('learningEpoch');
  if (!isNonNegativeSafeInteger(learningEpoch)) {
    return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'learningEpoch' });
  }

  const rawEntities = fields.get('entities');
  if (!Array.isArray(rawEntities) || rawEntities.length > MISSION_LIMITS.maxEntitiesPerEvent) {
    return refuse(MISSION_REASONS.INVALID_ENTITIES, { field: 'entities' });
  }
  const entities = [];
  const entitySet = new Set();
  for (let index = 0; index < rawEntities.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawEntities, index)) {
      return refuse(MISSION_REASONS.INVALID_ENTITIES, { field: 'entities' });
    }
    const entity = rawEntities[index];
    if (!isBoundedId(entity, MISSION_LIMITS.entityIdCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_ENTITY_ID, { field: `entities[${index}]` });
    }
    if (entitySet.has(entity)) {
      return refuse(MISSION_REASONS.DUPLICATE_ENTITY, { field: `entities[${index}]` });
    }
    entitySet.add(entity);
    entities.push(entity);
  }
  entities.sort(compareCodeUnits);

  const rawPayload = fields.get('payload');
  const payloadInspected = inspectPlainRecord(rawPayload);
  if (!payloadInspected.ok) {
    return refuse(
      payloadInspected.reason === MISSION_REASONS.NON_PLAIN_OBJECT
        ? MISSION_REASONS.INVALID_PAYLOAD
        : payloadInspected.reason,
      { field: payloadInspected.field ? `payload.${payloadInspected.field}` : 'payload' },
    );
  }
  const payloadClone = cloneBoundedJson(rawPayload, 'payload', 0, new Set());
  if (!payloadClone.ok) return refuse(payloadClone.reason, { field: payloadClone.field });
  const payload = payloadClone.value;

  for (const fieldName of [
    'vehicleId', 'otherVehicleId', 'zoneId', 'profileId', 'leaderId',
    'stopLineId', 'signalId',
  ]) {
    if (!hasOwn(payload, fieldName)) continue;
    if (!isBoundedId(payload[fieldName], MISSION_LIMITS.componentIdCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: `payload.${fieldName}` });
    }
  }
  for (const fieldName of ['rideId', 'profileVersionId', 'versionId']) {
    const checked = readOptionalIdField(payload, fieldName);
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
  }
  if (hasOwn(payload, 'learningEligible') && typeof payload.learningEligible !== 'boolean') {
    return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.learningEligible' });
  }
  if (hasOwn(payload, 'durationS')) {
    const durationS = payload.durationS;
    if (!isFiniteNumber(durationS) || durationS < 0 || durationS > MISSION_LIMITS.maxDurationSeconds) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.durationS' });
    }
  }
  if (hasOwn(payload, 'mode') && hasOwn(payload, 'controlMode') && payload.mode !== payload.controlMode) {
    return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.controlMode' });
  }
  for (const fieldName of ['mode', 'controlMode']) {
    if (!hasOwn(payload, fieldName)) continue;
    const value = payload[fieldName];
    if (typeof value !== 'string' || !CONTROL_MODE_SET.has(value)) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: `payload.${fieldName}` });
    }
  }

  if (type === MISSION_EVENT_TYPES.PICKUP || type === MISSION_EVENT_TYPES.DROPOFF) {
    for (const name of ['vehicleId', 'rideId']) {
      const checked = readRequiredIdField(payload, name);
      if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    }
  } else if (type === MISSION_EVENT_TYPES.MANUAL_START || type === MISSION_EVENT_TYPES.MANUAL_END) {
    const checked = readRequiredIdField(payload, 'vehicleId');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
  } else if (type === MISSION_EVENT_TYPES.COLLISION) {
    const checked = readRequiredIdField(payload, 'vehicleId');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    if (hasOwn(payload, 'otherVehicleId') && payload.otherVehicleId !== null
      && !isBoundedId(payload.otherVehicleId, MISSION_LIMITS.componentIdCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.otherVehicleId' });
    }
  } else if (type === MISSION_EVENT_TYPES.PROFILE_ACTIVATE) {
    const hasVersionField = hasOwn(payload, 'profileVersionId') || hasOwn(payload, 'versionId');
    if (!hasVersionField) {
      return refuse(MISSION_REASONS.MISSING_FIELD, { field: 'payload.profileVersionId' });
    }
    if (hasOwn(payload, 'profileVersionId') && hasOwn(payload, 'versionId')
      && payload.profileVersionId !== payload.versionId) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.profileVersionId' });
    }
    if (!isBoundedId(payload.profileVersionId ?? payload.versionId, MISSION_LIMITS.componentIdCodeUnits)) {
      return refuse(MISSION_REASONS.INVALID_ID, { field: 'payload.profileVersionId' });
    }
  } else if (type === MISSION_EVENT_TYPES.FULL_STOP) {
    const checked = readRequiredIdField(payload, 'vehicleId');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
    if (!hasOwn(payload, 'durationS')) {
      return refuse(MISSION_REASONS.MISSING_FIELD, { field: 'payload.durationS' });
    }
    if (!isFiniteNumber(payload.durationS) || payload.durationS < 0
      || payload.durationS > MISSION_LIMITS.maxDurationSeconds) {
      return refuse(MISSION_REASONS.INVALID_FIELD, { field: 'payload.durationS' });
    }
  } else if (type === MISSION_EVENT_TYPES.LANE_CHANGE_COMPLETED) {
    const checked = readRequiredIdField(payload, 'vehicleId');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
  } else if (type === MISSION_EVENT_TYPES.LEADER_ACQUIRED) {
    const checked = readRequiredIdField(payload, 'vehicleId');
    if (!checked.ok) return refuse(checked.reason, { field: checked.field });
  }

  const fingerprintBasis = {
    version: EVENT_VERSION,
    type,
    tick,
    sessionId,
    worldEpoch,
    learningEpoch,
    entities,
    payload,
  };
  const fingerprint = fnv1a64Hex(canonicalStringify(fingerprintBasis));
  const event = deepFreeze({
    version: EVENT_VERSION,
    eventId,
    type,
    tick,
    sessionId,
    worldEpoch,
    learningEpoch,
    entities: Object.freeze(entities),
    payload,
    fingerprint,
  });
  return allow({ event });
}

/* -------------------------------------------------------------------------- */
/* Tracker implementation                                                     */
/* -------------------------------------------------------------------------- */

function createBoundedMap(limit) {
  const map = new Map();
  return {
    map,
    set(key, value) {
      if (map.has(key)) map.delete(key);
      else if (map.size >= limit) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      map.set(key, value);
    },
    delete(key) {
      return map.delete(key);
    },
    get(key) {
      return map.get(key);
    },
    has(key) {
      return map.has(key);
    },
    get size() {
      return map.size;
    },
  };
}

function modeFromPayload(payload) {
  if (hasOwn(payload, 'controlMode')) return payload.controlMode;
  if (hasOwn(payload, 'mode')) return payload.mode;
  return null;
}

function profileVersionFromPayload(payload) {
  if (hasOwn(payload, 'profileVersionId')) return payload.profileVersionId;
  if (hasOwn(payload, 'versionId')) return payload.versionId;
  return null;
}

function payloadZone(payload) {
  return hasOwn(payload, 'zoneId') && typeof payload.zoneId === 'string' ? payload.zoneId : null;
}

function objectiveZonesMatch(objective, payload) {
  if (objective.zones.length === 0) return true;
  const zone = payloadZone(payload);
  return zone !== null && objective.zones.includes(zone);
}

function objectiveLearningMatches(objective, payload) {
  if (objective.learningEligible === null) return true;
  const eligible = payload.learningEligible === true;
  return eligible === objective.learningEligible;
}

function objectiveModeMatches(objective, rideMode) {
  if (objective.mode === OBJECTIVE_MODE_FILTERS.ANY) return true;
  return objective.mode === rideMode;
}

function isManualActiveForRide(instance, vehicleId, rideId) {
  const entry = instance.progressState.manualByVehicle.get(vehicleId);
  if (!entry) return false;
  return entry.rideId === null || entry.rideId === rideId;
}

function syncRideManualChange(instance, vehicleId, rideId) {
  const ride = instance.progressState.ridesByVehicle.get(vehicleId);
  if (!ride) return;
  if (ride.rideId !== rideId) return;
  const currentManual = isManualActiveForRide(instance, vehicleId, rideId);
  if (ride.currentManual !== currentManual) {
    ride.changed = true;
    ride.currentManual = currentManual;
  }
}

function objectiveReadModel(objectiveState, snapshotMode) {
  const def = objectiveState.def;
  const base = {
    objectiveId: def.objectiveId,
    type: def.type,
    target: def.target,
    threshold: def.threshold,
    mode: def.mode,
    learningEligible: def.learningEligible,
    zones: [...def.zones],
    progress: objectiveState.progress,
    completed: objectiveState.completed,
  };
  if (snapshotMode && def.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS) {
    return { ...base, versionIds: [...objectiveState.distinctVersions] };
  }
  return base;
}

function instanceReadModel(instance) {
  const def = instance.definition;
  return deepFreeze({
    instanceId: instance.instanceId,
    namespace: instance.namespace,
    missionId: instance.missionId,
    definitionVersion: instance.definitionVersion,
    attempt: instance.attempt,
    state: instance.state,
    startedTick: instance.startedTick,
    deadlineTick: instance.deadlineTick,
    closedTick: instance.closedTick,
    failureReason: instance.failureReason,
    windowTicks: def.windowTicks,
    incidentBudget: def.incidentBudget,
    incidents: instance.incidents,
    replay: def.replay,
    replayPolicy: def.replay,
    objectives: instance.objectiveStates.map((state) => objectiveReadModel(state, false)),
    recentEventIds: [...instance.recentEventIds],
  });
}

function instanceSnapshotRecord(instance) {
  const manualEntries = [...instance.progressState.manualByVehicle.map.entries()]
    .sort((a, b) => compareCodeUnits(a[0], b[0]))
    .map(([vehicleId, entry]) => ({
      vehicleId,
      rideId: entry.rideId,
      startedTick: entry.startedTick,
    }));
  const rideEntries = [...instance.progressState.ridesByVehicle.map.entries()]
    .sort((a, b) => compareCodeUnits(a[0], b[0]))
    .map(([vehicleId, ride]) => ({
      vehicleId,
      rideId: ride.rideId,
      pickupTick: ride.pickupTick,
      pickupMode: ride.pickupMode,
      startedManual: ride.startedManual,
      currentManual: ride.currentManual,
      changed: ride.changed,
    }));
  const collisions = [...instance.progressState.collisionsSinceDropoff.map.keys()]
    .sort(compareCodeUnits);
  const distinct = instance.objectiveStates
    .filter((state) => state.def.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS)
    .map((state) => ({
      objectiveId: state.def.objectiveId,
      versionIds: [...state.distinctVersions],
    }));
  return {
    instanceId: instance.instanceId,
    namespace: instance.namespace,
    missionId: instance.missionId,
    definitionVersion: instance.definitionVersion,
    attempt: instance.attempt,
    state: instance.state,
    startedTick: instance.startedTick,
    deadlineTick: instance.deadlineTick,
    closedTick: instance.closedTick,
    failureReason: instance.failureReason,
    incidents: instance.incidents,
    objectives: instance.objectiveStates.map((state) => objectiveReadModel(state, true)),
    recentEventIds: [...instance.recentEventIds],
    progressState: {
      manualByVehicle: manualEntries,
      ridesByVehicle: rideEntries,
      collisionsSinceDropoff: collisions,
      distinctVersionsByObjective: distinct,
    },
  };
}

function encodeSnapshot(state, catalog) {
  const attemptEntries = [...state.attempts.values()]
    .map((entry) => ({
      namespace: entry.namespace,
      missionId: entry.missionId,
      attempts: entry.attempts,
    }))
    .sort((a, b) => compareCodeUnits(a.namespace, b.namespace)
      || compareCodeUnits(a.missionId, b.missionId));
  const eventEntries = [];
  for (const entry of state.eventRegistry.values()) {
    eventEntries.push({
      eventId: entry.eventId,
      fingerprint: entry.fingerprint,
      type: entry.type,
      tick: entry.tick,
    });
  }
  const rewardEntries = [];
  for (const identity of state.rewardOrder) {
    const entry = state.rewardRegistry.get(identity);
    rewardEntries.push({
      rewardIdentity: entry.rewardIdentity,
      namespace: entry.namespace,
      missionId: entry.missionId,
      definitionVersion: entry.definitionVersion,
      rewardId: entry.rewardId,
      grantedTick: entry.grantedTick,
    });
  }
  return deepFreeze({
    version: MISSIONS_VERSION,
    schemaVersion: MISSIONS_SCHEMA_VERSION,
    kind: 'mission-tracker-snapshot',
    tickHz: MISSIONS_TICK_HZ,
    fixedDt: MISSIONS_FIXED_DT,
    catalogDigest: catalog.digest,
    tick: state.clock,
    lastEventTick: state.lastEventTick,
    attemptCounters: attemptEntries,
    instances: state.retained.map(instanceSnapshotRecord),
    eventRegistry: eventEntries,
    rewardRegistry: rewardEntries,
    counters: cloneCounters(state.counters),
  });
}

function snapshotRefuse(reason, field) {
  return refuse(reason, field !== undefined ? { field } : undefined);
}

function decodeSnapshot(raw, catalog, options = {}) {
  const minimumTick = options.minimumTick ?? 0;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, inspected.field);
  const allowed = checkAllowedFields(inspected, SNAPSHOT_FIELD_SET);
  if (!allowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, allowed.field);
  const required = checkRequiredFields(inspected, SNAPSHOT_FIELDS);
  if (!required.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, required.field);
  const fields = inspected.fields;

  if (fields.get('version') !== MISSIONS_VERSION
    || fields.get('schemaVersion') !== MISSIONS_SCHEMA_VERSION
    || fields.get('kind') !== 'mission-tracker-snapshot'
    || fields.get('tickHz') !== MISSIONS_TICK_HZ
    || fields.get('fixedDt') !== MISSIONS_FIXED_DT) {
    return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT);
  }
  if (fields.get('catalogDigest') !== catalog.digest) {
    return snapshotRefuse(MISSION_REASONS.CATALOG_MISMATCH, 'catalogDigest');
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) return snapshotRefuse(MISSION_REASONS.INVALID_TICK, 'tick');
  if (tick < minimumTick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, 'tick');
  const lastEventTick = fields.get('lastEventTick');
  if (lastEventTick !== null && !isNonNegativeSafeInteger(lastEventTick)) {
    return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'lastEventTick');
  }
  if (lastEventTick !== null && lastEventTick > tick) {
    return snapshotRefuse(MISSION_REASONS.STALE_TICK, 'lastEventTick');
  }

  const rawCounters = fields.get('counters');
  const countersInspected = inspectPlainRecord(rawCounters);
  if (!countersInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'counters');
  if (countersInspected.names.length !== COUNTER_KEYS.length) {
    return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'counters');
  }
  const counters = createCounters();
  for (const name of COUNTER_KEYS) {
    if (!countersInspected.fields.has(name)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `counters.${name}`);
    }
    const value = countersInspected.fields.get(name);
    if (!isNonNegativeSafeInteger(value)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `counters.${name}`);
    }
    counters[name] = value;
  }

  const rawAttemptCounters = fields.get('attemptCounters');
  if (!Array.isArray(rawAttemptCounters)) {
    return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'attemptCounters');
  }
  if (rawAttemptCounters.length > MISSION_LIMITS.maxAttemptCounters) {
    return snapshotRefuse(MISSION_REASONS.REGISTRY_LIMIT, 'attemptCounters');
  }
  const attempts = new Map();
  for (let index = 0; index < rawAttemptCounters.length; index += 1) {
    const path = `attemptCounters[${index}]`;
    const entryInspected = inspectPlainRecord(rawAttemptCounters[index]);
    if (!entryInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    const entryAllowed = checkAllowedFields(entryInspected, new Set(['namespace', 'missionId', 'attempts']));
    if (!entryAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryAllowed.field}`);
    const entryRequired = checkRequiredFields(entryInspected, ['namespace', 'missionId', 'attempts']);
    if (!entryRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryRequired.field}`);
    const namespace = entryInspected.fields.get('namespace');
    const missionId = entryInspected.fields.get('missionId');
    const count = entryInspected.fields.get('attempts');
    if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_NAMESPACE, `${path}.namespace`);
    }
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_MISSION_ID, `${path}.missionId`);
    }
    if (!catalog.byMissionId.has(missionId)) {
      return snapshotRefuse(MISSION_REASONS.MISSION_NOT_FOUND, `${path}.missionId`);
    }
    if (!isPositiveSafeInteger(count) || count > MISSION_LIMITS.maxAttemptsPerMission) {
      return snapshotRefuse(MISSION_REASONS.ATTEMPT_LIMIT, `${path}.attempts`);
    }
    const key = `${namespace}\u0000${missionId}`;
    if (attempts.has(key)) return snapshotRefuse(MISSION_REASONS.SKIPPED_ATTEMPT, path);
    attempts.set(key, { namespace, missionId, attempts: count });
  }

  const rawInstances = fields.get('instances');
  if (!Array.isArray(rawInstances)) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'instances');
  if (rawInstances.length > MISSION_LIMITS.maxRetainedInstances) {
    return snapshotRefuse(MISSION_REASONS.RETAINED_INSTANCE_LIMIT, 'instances');
  }
  const retained = [];
  const seenInstanceIds = new Set();
  const perMission = new Map();
  let activeCount = 0;
  for (let index = 0; index < rawInstances.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawInstances, index)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `instances[${index}]`);
    }
    const path = `instances[${index}]`;
    const instInspected = inspectPlainRecord(rawInstances[index]);
    if (!instInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    const instAllowed = checkAllowedFields(instInspected, INSTANCE_FIELD_SET);
    if (!instAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${instAllowed.field}`);
    const instRequired = checkRequiredFields(instInspected, INSTANCE_FIELDS);
    if (!instRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${instRequired.field}`);
    const inst = instInspected.fields;

    const namespace = inst.get('namespace');
    const missionId = inst.get('missionId');
    if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_NAMESPACE, `${path}.namespace`);
    }
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_MISSION_ID, `${path}.missionId`);
    }
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return snapshotRefuse(MISSION_REASONS.MISSION_NOT_FOUND, `${path}.missionId`);
    const definitionVersion = inst.get('definitionVersion');
    if (!isPositiveSafeInteger(definitionVersion)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_DEFINITION_VERSION, `${path}.definitionVersion`);
    }
    if (definitionVersion !== definition.definitionVersion) {
      return snapshotRefuse(MISSION_REASONS.DEFINITION_VERSION_MISMATCH, `${path}.definitionVersion`);
    }
    const attempt = inst.get('attempt');
    if (!isPositiveSafeInteger(attempt)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_ATTEMPT, `${path}.attempt`);
    }
    if (attempt > MISSION_LIMITS.maxAttemptsPerMission) {
      return snapshotRefuse(MISSION_REASONS.ATTEMPT_LIMIT, `${path}.attempt`);
    }
    const instanceId = inst.get('instanceId');
    if (typeof instanceId !== 'string' || !isBoundedId(instanceId, MISSION_LIMITS.instanceIdCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.instanceId`);
    }
    let expectedInstanceId;
    try {
      expectedInstanceId = missionInstanceId(namespace, missionId, attempt);
    } catch {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.instanceId`);
    }
    if (instanceId !== expectedInstanceId) {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.instanceId`);
    }
    if (seenInstanceIds.has(instanceId)) return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.instanceId`);
    seenInstanceIds.add(instanceId);

    const stateValue = inst.get('state');
    if (typeof stateValue !== 'string' || !MISSION_STATE_SET.has(stateValue)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.state`);
    }
    const startedTick = inst.get('startedTick');
    if (!isNonNegativeSafeInteger(startedTick)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_TICK, `${path}.startedTick`);
    }
    if (startedTick > tick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.startedTick`);
    if (!Number.isSafeInteger(startedTick + definition.windowTicks) || startedTick + definition.windowTicks > Number.MAX_SAFE_INTEGER - 1) {
      return snapshotRefuse(MISSION_REASONS.DEADLINE_OVERFLOW, `${path}.deadlineTick`);
    }
    const deadlineTick = inst.get('deadlineTick');
    if (deadlineTick !== startedTick + definition.windowTicks) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.deadlineTick`);
    }
    const closedTick = inst.get('closedTick');
    if (closedTick !== null) {
      if (!isNonNegativeSafeInteger(closedTick)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_TICK, `${path}.closedTick`);
      }
      if (closedTick < startedTick) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.closedTick`);
      if (closedTick > tick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.closedTick`);
    }
    const failureReason = inst.get('failureReason');
    if (failureReason !== null
      && (typeof failureReason !== 'string' || !FAILURE_REASON_SET.has(failureReason))) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.failureReason`);
    }
    const incidents = inst.get('incidents');
    if (!isNonNegativeSafeInteger(incidents)) {
      return snapshotRefuse(MISSION_REASONS.INVALID_INCIDENT_BUDGET, `${path}.incidents`);
    }

    const rawObjectives = inst.get('objectives');
    if (!Array.isArray(rawObjectives) || rawObjectives.length !== definition.objectives.length) {
      return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${path}.objectives`);
    }
    const objectiveStates = [];
    for (let objectiveIndex = 0; objectiveIndex < rawObjectives.length; objectiveIndex += 1) {
      const objPath = `${path}.objectives[${objectiveIndex}]`;
      const rawObjective = rawObjectives[objectiveIndex];
      const objInspected = inspectPlainRecord(rawObjective);
      if (!objInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, objPath);
      const expected = definition.objectives[objectiveIndex];
      const isDistinct = expected.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS;
      const allowedObjectiveFields = isDistinct
        ? [...OBJECTIVE_FIELDS, 'progress', 'completed', 'versionIds']
        : [...OBJECTIVE_FIELDS, 'progress', 'completed'];
      for (const name of objInspected.names) {
        if (!allowedObjectiveFields.includes(name)) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${objPath}.${name}`);
        }
      }
      for (const name of [...OBJECTIVE_FIELDS, 'progress', 'completed']) {
        if (!objInspected.fields.has(name)) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${objPath}.${name}`);
        }
      }
      const o = objInspected.fields;
      if (o.get('objectiveId') !== expected.objectiveId
        || o.get('type') !== expected.type
        || o.get('target') !== expected.target
        || o.get('threshold') !== expected.threshold
        || o.get('mode') !== expected.mode
        || o.get('learningEligible') !== expected.learningEligible) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, objPath);
      }
      const zonesRaw = o.get('zones');
      if (!Array.isArray(zonesRaw) || zonesRaw.length !== expected.zones.length) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.zones`);
      }
      for (let zoneIndex = 0; zoneIndex < zonesRaw.length; zoneIndex += 1) {
        if (zonesRaw[zoneIndex] !== expected.zones[zoneIndex]) {
          return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.zones[${zoneIndex}]`);
        }
      }
      const progress = o.get('progress');
      if (!isNonNegativeSafeInteger(progress) || progress > expected.target) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.progress`);
      }
      const completed = o.get('completed');
      if (typeof completed !== 'boolean' || completed !== (progress >= expected.target)) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.completed`);
      }
      let distinctVersions = null;
      if (isDistinct) {
        if (!Array.isArray(o.get('versionIds'))) {
          return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.versionIds`);
        }
        const versionIds = [];
        const seenVersions = new Set();
        for (let versionIndex = 0; versionIndex < o.get('versionIds').length; versionIndex += 1) {
          const versionId = o.get('versionIds')[versionIndex];
          if (!isBoundedId(versionId, MISSION_LIMITS.componentIdCodeUnits)
            || seenVersions.has(versionId)) {
            return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.versionIds[${versionIndex}]`);
          }
          seenVersions.add(versionId);
          versionIds.push(versionId);
        }
        if (versionIds.length !== progress) {
          return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${objPath}.versionIds`);
        }
        distinctVersions = versionIds;
      } else if (objInspected.fields.has('versionIds')) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${objPath}.versionIds`);
      }
      const objectiveState = {
        def: expected,
        progress,
        completed,
        distinctVersions: distinctVersions ?? [],
      };
      objectiveStates.push(objectiveState);
    }

    const allCompleted = objectiveStates.every((objective) => objective.completed);
    if (stateValue === MISSION_STATES.ACTIVE) {
      if (closedTick !== null || failureReason !== null) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.state`);
      }
      if (incidents > definition.incidentBudget) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.incidents`);
      }
      if (allCompleted) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.objectives`);
      if (deadlineTick < tick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.deadlineTick`);
    } else if (stateValue === MISSION_STATES.COMPLETED) {
      if (closedTick === null || failureReason !== null) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.state`);
      }
      if (closedTick > deadlineTick) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.closedTick`);
      if (!allCompleted) return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${path}.objectives`);
      if (incidents > definition.incidentBudget) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.incidents`);
      }
    } else {
      if (closedTick === null || failureReason === null) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.state`);
      }
      if (allCompleted) return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${path}.objectives`);
      if (failureReason === MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED) {
        if (closedTick !== deadlineTick + 1) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.closedTick`);
        }
        if (incidents > definition.incidentBudget) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.incidents`);
        }
      } else if (failureReason === MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED) {
        if (incidents <= definition.incidentBudget) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.incidents`);
        }
        if (closedTick > deadlineTick) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.closedTick`);
        }
      } else {
        if (incidents > definition.incidentBudget) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.incidents`);
        }
        if (closedTick > deadlineTick) {
          return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.closedTick`);
        }
      }
    }
    if (stateValue === MISSION_STATES.ACTIVE) activeCount += 1;

    const rawRecent = inst.get('recentEventIds');
    if (!Array.isArray(rawRecent) || rawRecent.length > MISSION_LIMITS.maxRecentEventIdsPerInstance) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.recentEventIds`);
    }
    const recentEventIds = [];
    const recentSet = new Set();
    for (let recentIndex = 0; recentIndex < rawRecent.length; recentIndex += 1) {
      const recentId = rawRecent[recentIndex];
      if (!isBoundedId(recentId, MISSION_LIMITS.eventIdCodeUnits) || recentSet.has(recentId)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.recentEventIds[${recentIndex}]`);
      }
      recentSet.add(recentId);
      recentEventIds.push(recentId);
    }

    const progressStateRaw = inst.get('progressState');
    const progressInspected = inspectPlainRecord(progressStateRaw);
    if (!progressInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState`);
    const progressAllowed = checkAllowedFields(progressInspected, PROGRESS_STATE_FIELD_SET);
    if (!progressAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.${progressAllowed.field}`);
    const progressRequired = checkRequiredFields(progressInspected, PROGRESS_STATE_FIELDS);
    if (!progressRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.${progressRequired.field}`);
    const pState = progressInspected.fields;
    const eventBoundary = stateValue === MISSION_STATES.ACTIVE ? tick : closedTick;

    const rawManual = pState.get('manualByVehicle');
    if (!Array.isArray(rawManual) || rawManual.length > MISSION_LIMITS.maxTrackedVehiclesPerInstance) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.manualByVehicle`);
    }
    const manualByVehicle = createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance);
    for (let manualIndex = 0; manualIndex < rawManual.length; manualIndex += 1) {
      const manualPath = `${path}.progressState.manualByVehicle[${manualIndex}]`;
      const entryInspected = inspectPlainRecord(rawManual[manualIndex]);
      if (!entryInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, manualPath);
      const entryAllowed = checkAllowedFields(entryInspected, new Set(['vehicleId', 'rideId', 'startedTick']));
      if (!entryAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${manualPath}.${entryAllowed.field}`);
      const entryRequired = checkRequiredFields(entryInspected, ['vehicleId', 'rideId', 'startedTick']);
      if (!entryRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${manualPath}.${entryRequired.field}`);
      const vehicleId = entryInspected.fields.get('vehicleId');
      const rideId = entryInspected.fields.get('rideId');
      const manualStartedTick = entryInspected.fields.get('startedTick');
      if (!isBoundedId(vehicleId, MISSION_LIMITS.componentIdCodeUnits)
        || !isNullableBoundedId(rideId, MISSION_LIMITS.componentIdCodeUnits)
        || !isNonNegativeSafeInteger(manualStartedTick)
        || manualStartedTick < startedTick
        || manualStartedTick > eventBoundary
        || manualByVehicle.has(vehicleId)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, manualPath);
      }
      manualByVehicle.set(vehicleId, { rideId, startedTick: manualStartedTick });
    }

    const rawRides = pState.get('ridesByVehicle');
    if (!Array.isArray(rawRides) || rawRides.length > MISSION_LIMITS.maxTrackedVehiclesPerInstance) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.ridesByVehicle`);
    }
    const ridesByVehicle = createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance);
    const rideKeys = new Set(['vehicleId', 'rideId', 'pickupTick', 'pickupMode', 'startedManual', 'currentManual', 'changed']);
    for (let rideIndex = 0; rideIndex < rawRides.length; rideIndex += 1) {
      const ridePath = `${path}.progressState.ridesByVehicle[${rideIndex}]`;
      const rideInspected = inspectPlainRecord(rawRides[rideIndex]);
      if (!rideInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, ridePath);
      const rideAllowed = checkAllowedFields(rideInspected, rideKeys);
      if (!rideAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${ridePath}.${rideAllowed.field}`);
      const rideRequired = checkRequiredFields(rideInspected, [...rideKeys]);
      if (!rideRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${ridePath}.${rideRequired.field}`);
      const r = rideInspected.fields;
      const vehicleId = r.get('vehicleId');
      const rideId = r.get('rideId');
      const pickupTick = r.get('pickupTick');
      const pickupMode = r.get('pickupMode');
      const startedManual = r.get('startedManual');
      const currentManual = r.get('currentManual');
      const changed = r.get('changed');
      if (!isBoundedId(vehicleId, MISSION_LIMITS.componentIdCodeUnits)
        || !isBoundedId(rideId, MISSION_LIMITS.componentIdCodeUnits)
        || !isNonNegativeSafeInteger(pickupTick)
        || pickupTick < startedTick
        || pickupTick > eventBoundary
        || typeof pickupMode !== 'string'
        || !CONTROL_MODE_SET.has(pickupMode)
        || typeof startedManual !== 'boolean'
        || typeof currentManual !== 'boolean'
        || typeof changed !== 'boolean'
        || ridesByVehicle.has(vehicleId)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, ridePath);
      }
      if (!changed && startedManual !== currentManual) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, ridePath);
      }
      ridesByVehicle.set(vehicleId, {
        rideId,
        pickupTick,
        pickupMode,
        startedManual,
        currentManual,
        changed,
      });
    }

    const rawCollisions = pState.get('collisionsSinceDropoff');
    if (!Array.isArray(rawCollisions) || rawCollisions.length > MISSION_LIMITS.maxTrackedVehiclesPerInstance) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.collisionsSinceDropoff`);
    }
    const collisionMap = createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance);
    const collisionSeen = new Set();
    for (let collisionIndex = 0; collisionIndex < rawCollisions.length; collisionIndex += 1) {
      const vehicleId = rawCollisions[collisionIndex];
      if (!isBoundedId(vehicleId, MISSION_LIMITS.componentIdCodeUnits) || collisionSeen.has(vehicleId)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.collisionsSinceDropoff[${collisionIndex}]`);
      }
      collisionSeen.add(vehicleId);
      collisionMap.set(vehicleId, true);
    }

    const rawDistinct = pState.get('distinctVersionsByObjective');
    const distinctObjectiveCount = definition.objectives
      .filter((objective) => objective.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS).length;
    if (!Array.isArray(rawDistinct) || rawDistinct.length !== distinctObjectiveCount) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.progressState.distinctVersionsByObjective`);
    }
    const distinctSeen = new Set();
    for (let distinctIndex = 0; distinctIndex < rawDistinct.length; distinctIndex += 1) {
      const distinctPath = `${path}.progressState.distinctVersionsByObjective[${distinctIndex}]`;
      const distinctInspected = inspectPlainRecord(rawDistinct[distinctIndex]);
      if (!distinctInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, distinctPath);
      const distinctAllowed = checkAllowedFields(distinctInspected, new Set(['objectiveId', 'versionIds']));
      if (!distinctAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${distinctPath}.${distinctAllowed.field}`);
      const distinctRequired = checkRequiredFields(distinctInspected, ['objectiveId', 'versionIds']);
      if (!distinctRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${distinctPath}.${distinctRequired.field}`);
      const objectiveId = distinctInspected.fields.get('objectiveId');
      if (!isBoundedId(objectiveId, MISSION_LIMITS.objectiveIdCodeUnits) || distinctSeen.has(objectiveId)) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, distinctPath);
      }
      const objectiveState = objectiveStates.find((candidate) => candidate.def.objectiveId === objectiveId);
      if (!objectiveState || objectiveState.def.type !== MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS
        || !Array.isArray(distinctInspected.fields.get('versionIds'))
        || distinctInspected.fields.get('versionIds').length !== objectiveState.distinctVersions.length) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, distinctPath);
      }
      const versionIds = distinctInspected.fields.get('versionIds');
      for (let versionIndex = 0; versionIndex < versionIds.length; versionIndex += 1) {
        if (versionIds[versionIndex] !== objectiveState.distinctVersions[versionIndex]) {
          return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, distinctPath);
        }
      }
      distinctSeen.add(objectiveId);
    }
    for (const objectiveState of objectiveStates) {
      if (objectiveState.def.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS
        && !distinctSeen.has(objectiveState.def.objectiveId)) {
        return snapshotRefuse(MISSION_REASONS.OBJECTIVE_MISMATCH, `${path}.progressState.distinctVersionsByObjective`);
      }
    }

    const missionKey = `${namespace}\u0000${missionId}`;
    if (!perMission.has(missionKey)) perMission.set(missionKey, []);
    const entries = perMission.get(missionKey);
    if (entries.length > 0) {
      const previous = entries[entries.length - 1];
      if (attempt !== previous.attempt + 1) {
        return snapshotRefuse(MISSION_REASONS.SKIPPED_ATTEMPT, `${path}.attempt`);
      }
      if (previous.state === MISSION_STATES.ACTIVE) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.state`);
      }
      if (previous.closedTick === null || startedTick < previous.closedTick) {
        return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.startedTick`);
      }
    } else if (stateValue === MISSION_STATES.ACTIVE && attempt !== 1) {
      // First retained attempt may be > 1 only if earlier attempts were evicted;
      // allow contiguous retained windows but reject a skipped first attempt
      // when there are no earlier retained entries only if it is not the latest
      // history record? Attempts are only numbered sequentially at creation.
    }
    entries.push({
      attempt,
      state: stateValue,
      closedTick,
      startedTick,
    });
    retained.push({
      instanceId,
      namespace,
      missionId,
      definitionVersion,
      attempt,
      definition,
      state: stateValue,
      startedTick,
      deadlineTick,
      closedTick,
      failureReason,
      incidents,
      objectiveStates,
      recentEventIds,
      progressState: {
        manualByVehicle,
        ridesByVehicle,
        collisionsSinceDropoff: collisionMap,
        distinctVersionsByObjective: distinctSeen,
      },
    });
  }
  // Attempt counters must match the latest retained attempt number; counters
  // without retained instances are valid only after eviction.
  for (const [key, entries] of perMission) {
    const counter = attempts.get(key);
    if (!counter || counter.attempts !== entries[entries.length - 1].attempt) {
      return snapshotRefuse(MISSION_REASONS.SKIPPED_ATTEMPT, 'attemptCounters');
    }
  }
  for (const [key, counter] of attempts) {
    if (perMission.has(key)) continue;
    if (counter.attempts < 1 || counter.attempts > MISSION_LIMITS.maxAttemptsPerMission) {
      return snapshotRefuse(MISSION_REASONS.ATTEMPT_LIMIT, 'attemptCounters');
    }
  }
  // Only the latest retained instance of a mission may be ACTIVE.
  for (const entries of perMission.values()) {
    for (let index = 0; index < entries.length - 1; index += 1) {
      if (entries[index].state === MISSION_STATES.ACTIVE) {
        return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'instances');
      }
    }
  }
  if (activeCount > MISSION_LIMITS.maxActiveInstances) {
    return snapshotRefuse(MISSION_REASONS.ACTIVE_INSTANCE_LIMIT, 'instances');
  }

  const rawEvents = fields.get('eventRegistry');
  if (!Array.isArray(rawEvents)) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'eventRegistry');
  if (rawEvents.length > MISSION_LIMITS.maxEventIdentities) {
    return snapshotRefuse(MISSION_REASONS.REGISTRY_LIMIT, 'eventRegistry');
  }
  const eventRegistry = new Map();
  let eventCodeUnits = 0;
  let previousEventTick = -1;
  for (let index = 0; index < rawEvents.length; index += 1) {
    const path = `eventRegistry[${index}]`;
    const entryInspected = inspectPlainRecord(rawEvents[index]);
    if (!entryInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    const entryAllowed = checkAllowedFields(entryInspected, new Set(['eventId', 'fingerprint', 'type', 'tick']));
    if (!entryAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryAllowed.field}`);
    const entryRequired = checkRequiredFields(entryInspected, ['eventId', 'fingerprint', 'type', 'tick']);
    if (!entryRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryRequired.field}`);
    const eventId = entryInspected.fields.get('eventId');
    const fingerprint = entryInspected.fields.get('fingerprint');
    const eventType = entryInspected.fields.get('type');
    const eventTick = entryInspected.fields.get('tick');
    if (!isBoundedId(eventId, MISSION_LIMITS.eventIdCodeUnits)
      || typeof fingerprint !== 'string'
      || !HEX_16_PATTERN.test(fingerprint)
      || typeof eventType !== 'string'
      || !EVENT_TYPE_SET.has(eventType)
      || !isNonNegativeSafeInteger(eventTick)
      || eventTick > tick) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    }
    if (eventTick < previousEventTick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.tick`);
    previousEventTick = eventTick;
    if (eventRegistry.has(eventId)) return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.eventId`);
    eventRegistry.set(eventId, { eventId, fingerprint, type: eventType, tick: eventTick });
    eventCodeUnits += eventId.length + fingerprint.length + eventType.length;
    if (eventCodeUnits > MISSION_LIMITS.maxEventRegistryCodeUnits) {
      return snapshotRefuse(MISSION_REASONS.REGISTRY_LIMIT, 'eventRegistry');
    }
  }
  if (eventRegistry.size === 0) {
    if (lastEventTick !== null) return snapshotRefuse(MISSION_REASONS.STALE_TICK, 'lastEventTick');
  } else {
    let newest = null;
    for (const entry of eventRegistry.values()) newest = entry;
    if (newest.tick !== lastEventTick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, 'lastEventTick');
  }

  const rawRewards = fields.get('rewardRegistry');
  if (!Array.isArray(rawRewards)) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, 'rewardRegistry');
  if (rawRewards.length > MISSION_LIMITS.maxRewardIdentities) {
    return snapshotRefuse(MISSION_REASONS.REGISTRY_LIMIT, 'rewardRegistry');
  }
  const rewardRegistry = new Map();
  const rewardOrder = [];
  let previousRewardTick = -1;
  for (let index = 0; index < rawRewards.length; index += 1) {
    const path = `rewardRegistry[${index}]`;
    const entryInspected = inspectPlainRecord(rawRewards[index]);
    if (!entryInspected.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    const entryAllowed = checkAllowedFields(
      entryInspected,
      new Set(['rewardIdentity', 'namespace', 'missionId', 'definitionVersion', 'rewardId', 'grantedTick']),
    );
    if (!entryAllowed.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryAllowed.field}`);
    const entryRequired = checkRequiredFields(
      entryInspected,
      ['rewardIdentity', 'namespace', 'missionId', 'definitionVersion', 'rewardId', 'grantedTick'],
    );
    if (!entryRequired.ok) return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, `${path}.${entryRequired.field}`);
    const rewardIdentity = entryInspected.fields.get('rewardIdentity');
    const namespace = entryInspected.fields.get('namespace');
    const missionId = entryInspected.fields.get('missionId');
    const definitionVersion = entryInspected.fields.get('definitionVersion');
    const rewardId = entryInspected.fields.get('rewardId');
    const grantedTick = entryInspected.fields.get('grantedTick');
    if (!isBoundedId(rewardIdentity, MISSION_LIMITS.rewardIdentityCodeUnits)) {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.rewardIdentity`);
    }
    if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)
      || !isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)
      || !isPositiveSafeInteger(definitionVersion)
      || !isBoundedId(rewardId, MISSION_LIMITS.rewardIdCodeUnits)
      || !isNonNegativeSafeInteger(grantedTick)
      || grantedTick > tick) {
      return snapshotRefuse(MISSION_REASONS.INVALID_SNAPSHOT, path);
    }
    if (grantedTick < previousRewardTick) return snapshotRefuse(MISSION_REASONS.STALE_TICK, `${path}.grantedTick`);
    previousRewardTick = grantedTick;
    let expectedIdentity;
    try {
      expectedIdentity = missionRewardId(namespace, missionId, definitionVersion, rewardId);
    } catch {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.rewardIdentity`);
    }
    if (expectedIdentity !== rewardIdentity) {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.rewardIdentity`);
    }
    if (rewardRegistry.has(rewardIdentity)) {
      return snapshotRefuse(MISSION_REASONS.IDENTITY_MISMATCH, `${path}.rewardIdentity`);
    }
    const entry = {
      rewardIdentity,
      namespace,
      missionId,
      definitionVersion,
      rewardId,
      grantedTick,
    };
    rewardRegistry.set(rewardIdentity, entry);
    rewardOrder.push(rewardIdentity);
  }

  return internalAllow({
    decoded: {
      clock: tick,
      lastEventTick,
      attempts,
      retained,
      eventRegistry,
      eventCodeUnits,
      rewardRegistry,
      rewardOrder,
      counters,
    },
  });
}

/**
 * Create a pure mission tracker over a frozen, validated definition catalog.
 * Options are `{ definitions, namespace?, tick? }`; `namespace` is the default
 * namespace for operations that omit one and `tick` is the initial clock
 * (default 0). Invalid options throw `MissionValidationError` with closed
 * `reason`/`field`.
 */
export function createMissionTracker(options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throw new MissionValidationError('mission tracker options must be a plain object', inspected.reason, inspected.field);
  }
  for (const name of inspected.names) {
    if (!['definitions', 'namespace', 'tick'].includes(name)) {
      throw new MissionValidationError(`unknown mission tracker option "${name}"`, MISSION_REASONS.INVALID_OPTIONS, name);
    }
  }
  if (!inspected.fields.has('definitions')) {
    throw new MissionValidationError('definitions are required', MISSION_REASONS.INVALID_OPTIONS, 'definitions');
  }
  const definitionsInput = inspected.fields.get('definitions');
  const catalogResult = buildCatalog(definitionsInput, true);
  const catalog = catalogResult.catalog;
  let defaultNamespace = null;
  if (inspected.fields.has('namespace') && inspected.fields.get('namespace') !== null) {
    defaultNamespace = inspected.fields.get('namespace');
    if (!isBoundedId(defaultNamespace, MISSION_LIMITS.namespaceCodeUnits)) {
      throw new MissionValidationError('namespace must be a bounded identifier', MISSION_REASONS.INVALID_NAMESPACE, 'namespace');
    }
  }
  let clock = 0;
  if (inspected.fields.has('tick')) {
    clock = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(clock)) {
      throw new MissionValidationError('tick must be a non-negative safe integer', MISSION_REASONS.INVALID_TICK, 'tick');
    }
  }

  let retained = [];
  let lastEventTick = null;
  let eventRegistry = new Map();
  let eventCodeUnits = 0;
  let rewardRegistry = new Map();
  let rewardOrder = [];
  let attempts = new Map();
  const counters = createCounters();

  function rejectOptions(reason, field) {
    return refuse(reason, field !== undefined ? { field } : undefined);
  }

  function resolveNamespaceInput(input, useDefault) {
    const inspectedInput = inspectPlainRecord(input);
    if (!inspectedInput.ok) return rejectOptions(inspectedInput.reason, inspectedInput.field);
    if (!useDefault) return allow({ namespace: null, fields: inspectedInput.fields });
    let namespace = null;
    if (inspectedInput.fields.has('namespace')) {
      namespace = inspectedInput.fields.get('namespace');
    } else if (defaultNamespace !== null) {
      namespace = defaultNamespace;
    }
    if (namespace === null) {
      return rejectOptions(MISSION_REASONS.NAMESPACE_REQUIRED, 'namespace');
    }
    if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_NAMESPACE, 'namespace');
    }
    return allow({ namespace, fields: inspectedInput.fields });
  }

  function validateOperationInput(input, allowedKeys, label) {
    const opInspected = inspectPlainRecord(input);
    if (!opInspected.ok) return rejectOptions(opInspected.reason, opInspected.field);
    for (const name of opInspected.names) {
      if (!allowedKeys.includes(name)) return rejectOptions(MISSION_REASONS.UNKNOWN_FIELD, name);
    }
    return allow({ fields: opInspected.fields });
  }

  function checkTickOption(fields) {
    if (!fields.has('tick') || fields.get('tick') === undefined || fields.get('tick') === null) {
      return allow({});
    }
    const tick = fields.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return rejectOptions(MISSION_REASONS.INVALID_TICK, 'tick');
    }
    if (tick !== clock) return rejectOptions(MISSION_REASONS.TICK_MISMATCH, 'tick');
    return allow({});
  }

  function currentForMission(namespace, missionId) {
    for (let index = retained.length - 1; index >= 0; index -= 1) {
      const instance = retained[index];
      if (instance.namespace === namespace && instance.missionId === missionId) return instance;
    }
    return null;
  }

  function activeCount() {
    let count = 0;
    for (const instance of retained) {
      if (instance.state === MISSION_STATES.ACTIVE) count += 1;
    }
    return count;
  }

  function createInstance(namespace, missionId, definition, attempt, tick) {
    const deadline = tick + definition.windowTicks;
    if (!Number.isSafeInteger(deadline) || deadline > Number.MAX_SAFE_INTEGER - 1) {
      return rejectOptions(MISSION_REASONS.DEADLINE_OVERFLOW, 'windowTicks');
    }
    let instanceId;
    try {
      instanceId = missionInstanceId(namespace, missionId, attempt);
    } catch (error) {
      return rejectOptions(error.reason ?? MISSION_REASONS.IDENTITY_MISMATCH, 'instanceId');
    }
    while (retained.length >= MISSION_LIMITS.maxRetainedInstances) {
      const evictIndex = retained.findIndex((candidate) => candidate.state !== MISSION_STATES.ACTIVE);
      if (evictIndex < 0) return rejectOptions(MISSION_REASONS.RETAINED_INSTANCE_LIMIT, 'instances');
      retained.splice(evictIndex, 1);
      counters.instanceEvictions += 1;
    }
    const objectiveStates = definition.objectives.map((objectiveDef) => ({
      def: objectiveDef,
      progress: 0,
      completed: false,
      distinctVersions: [],
    }));
    const instance = {
      instanceId,
      namespace,
      missionId,
      definitionVersion: definition.definitionVersion,
      attempt,
      definition,
      state: MISSION_STATES.ACTIVE,
      startedTick: tick,
      deadlineTick: deadline,
      closedTick: null,
      failureReason: null,
      incidents: 0,
      objectiveStates,
      recentEventIds: [],
      progressState: {
        manualByVehicle: createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance),
        ridesByVehicle: createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance),
        collisionsSinceDropoff: createBoundedMap(MISSION_LIMITS.maxTrackedVehiclesPerInstance),
      },
    };
    retained.push(instance);
    counters.instancesCreated += 1;
    return internalAllow({ instance });
  }

  function startOrReplay(input, replayMode) {
    const allowedKeys = replayMode
      ? ['missionId', 'namespace', 'tick']
      : ['missionId', 'namespace', 'tick'];
    const inputCheck = validateOperationInput(input, allowedKeys, 'start');
    if (!inputCheck.ok) return inputCheck;
    const fields = inputCheck.fields;
    if (!fields.has('missionId') || fields.get('missionId') === undefined) {
      return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'missionId');
    }
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    const nsCheck = resolveNamespaceInput(input, true);
    if (!nsCheck.ok) return nsCheck;
    // resolveNamespaceInput validates whole object; missionId/tick already checked.
    const namespace = nsCheck.namespace;
    const definition = catalog.byMissionId.get(missionId);
    if (!definition) return rejectOptions(MISSION_REASONS.MISSION_NOT_FOUND, 'missionId');
    const tickCheck = checkTickOption(fields);
    if (!tickCheck.ok) return tickCheck;

    const missionKey = `${namespace}\u0000${missionId}`;
    const attemptRecord = attempts.get(missionKey);
    const previous = currentForMission(namespace, missionId);
    if (previous && previous.state === MISSION_STATES.ACTIVE) {
      return rejectOptions(MISSION_REASONS.INSTANCE_ALREADY_ACTIVE, 'missionId');
    }
    if (replayMode && !previous) {
      return rejectOptions(MISSION_REASONS.INSTANCE_NOT_FOUND, 'missionId');
    }
    if (replayMode && previous.state !== MISSION_STATES.FAILED && previous.state !== MISSION_STATES.COMPLETED) {
      return rejectOptions(MISSION_REASONS.INSTANCE_NOT_TERMINAL, 'missionId');
    }
    const previousAttempts = attemptRecord ? attemptRecord.attempts : 0;
    if (previous && previous.attempt !== previousAttempts) {
      return rejectOptions(MISSION_REASONS.STALE_STATE, 'attempt');
    }
    if (previousAttempts >= MISSION_LIMITS.maxAttemptsPerMission) {
      return rejectOptions(MISSION_REASONS.ATTEMPT_LIMIT, 'attempt');
    }
    if (!attemptRecord && attempts.size >= MISSION_LIMITS.maxAttemptCounters) {
      return rejectOptions(MISSION_REASONS.REGISTRY_LIMIT, 'attemptCounters');
    }
    const attempt = previousAttempts + 1;
    if (activeCount() >= MISSION_LIMITS.maxActiveInstances) {
      return rejectOptions(MISSION_REASONS.ACTIVE_INSTANCE_LIMIT, 'instances');
    }
    const created = createInstance(namespace, missionId, definition, attempt, clock);
    if (!created.ok) return created;
    attempts.set(missionKey, { namespace, missionId, attempts: attempt });
    if (replayMode) counters.attemptsReplayed += 1;
    const instance = created.instance;
    return allow({
      instance: instanceReadModel(instance),
      replayPolicy: definition.replay,
    });
  }

  function start(input) {
    return startOrReplay(input, false);
  }

  function replay(input) {
    return startOrReplay(input, true);
  }

  function advance(tick) {
    if (!isNonNegativeSafeInteger(tick)) return rejectOptions(MISSION_REASONS.INVALID_TICK, 'tick');
    if (tick < clock) return rejectOptions(MISSION_REASONS.STALE_TICK, 'tick');
    const previousClock = clock;
    clock = tick;
    if (tick === previousClock) {
      return allow({ tick: clock, expired: Object.freeze([]) });
    }
    const expired = [];
    for (const instance of retained) {
      if (instance.state !== MISSION_STATES.ACTIVE) continue;
      if (clock > instance.deadlineTick) {
        instance.state = MISSION_STATES.FAILED;
        instance.failureReason = MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED;
        instance.closedTick = instance.deadlineTick + 1;
        counters.instancesFailed += 1;
        expired.push(instance.instanceId);
      }
    }
    return allow({ tick: clock, expired: Object.freeze(expired) });
  }

  function failInstance(instance, reason, tick) {
    instance.state = MISSION_STATES.FAILED;
    instance.failureReason = reason;
    instance.closedTick = tick;
    counters.instancesFailed += 1;
  }

  function completeInstance(instance, tick) {
    instance.state = MISSION_STATES.COMPLETED;
    instance.failureReason = null;
    instance.closedTick = tick;
    counters.instancesCompleted += 1;
  }

  function applyEventToInstance(instance, event) {
    const payload = event.payload;
    const tick = event.tick;
    const type = event.type;
    const explicitMode = modeFromPayload(payload);

    instance.recentEventIds.push(event.eventId);
    while (instance.recentEventIds.length > MISSION_LIMITS.maxRecentEventIdsPerInstance) {
      instance.recentEventIds.shift();
    }

    let dropoffMode = null;
    let dropoffClean = false;
    let dropoffManual = false;

    if (type === MISSION_EVENT_TYPES.MANUAL_START) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId ?? null;
      instance.progressState.manualByVehicle.set(vehicleId, { rideId, startedTick: tick });
      const openRide = instance.progressState.ridesByVehicle.get(vehicleId);
      if (openRide && (rideId === null || openRide.rideId === rideId)) {
        syncRideManualChange(instance, vehicleId, openRide.rideId);
      }
    } else if (type === MISSION_EVENT_TYPES.MANUAL_END) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId ?? null;
      const entry = instance.progressState.manualByVehicle.get(vehicleId);
      if (entry && (rideId === null || entry.rideId === null || entry.rideId === rideId)) {
        instance.progressState.manualByVehicle.delete(vehicleId);
        const openRide = instance.progressState.ridesByVehicle.get(vehicleId);
        if (openRide && (entry.rideId === null || entry.rideId === openRide.rideId)) {
          syncRideManualChange(instance, vehicleId, openRide.rideId);
        }
      }
    } else if (type === MISSION_EVENT_TYPES.PICKUP) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId;
      const manual = isManualActiveForRide(instance, vehicleId, rideId);
      const pickupMode = explicitMode ?? (manual ? MISSION_CONTROL_MODES.MANUAL : MISSION_CONTROL_MODES.AUTO);
      instance.progressState.ridesByVehicle.set(vehicleId, {
        rideId,
        pickupTick: tick,
        pickupMode,
        startedManual: manual,
        currentManual: manual,
        changed: false,
      });
    } else if (type === MISSION_EVENT_TYPES.COLLISION) {
      instance.incidents += 1;
      const vehicleId = payload.vehicleId;
      instance.progressState.collisionsSinceDropoff.set(vehicleId, true);
      if (typeof payload.otherVehicleId === 'string') {
        instance.progressState.collisionsSinceDropoff.set(payload.otherVehicleId, true);
      }
    } else if (type === MISSION_EVENT_TYPES.DROPOFF) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId;
      const openRide = instance.progressState.ridesByVehicle.get(vehicleId);
      const matchingRide = openRide && openRide.rideId === rideId ? openRide : null;
      const manualNow = isManualActiveForRide(instance, vehicleId, rideId);
      if (matchingRide) {
        const endMode = explicitMode ?? (manualNow ? MISSION_CONTROL_MODES.MANUAL : MISSION_CONTROL_MODES.AUTO);
        if (matchingRide.changed || matchingRide.pickupMode !== endMode) {
          dropoffMode = MISSION_CONTROL_MODES.MIXED;
        } else {
          dropoffMode = endMode;
        }
        dropoffManual = matchingRide.startedManual
          && dropoffMode === MISSION_CONTROL_MODES.MANUAL;
      } else {
        dropoffMode = explicitMode ?? (manualNow ? MISSION_CONTROL_MODES.MANUAL : MISSION_CONTROL_MODES.AUTO);
        dropoffManual = manualNow && dropoffMode === MISSION_CONTROL_MODES.MANUAL;
      }
      dropoffClean = !instance.progressState.collisionsSinceDropoff.has(vehicleId);
      if (matchingRide) instance.progressState.ridesByVehicle.delete(vehicleId);
      instance.progressState.collisionsSinceDropoff.delete(vehicleId);
      // A ride-scoped MANUAL_START remains active for the vehicle after the
      // completed ride interval, but is no longer bound to that rideId.
      const manualEntry = instance.progressState.manualByVehicle.get(vehicleId);
      if (manualEntry && manualEntry.rideId === rideId) manualEntry.rideId = null;
    }

    for (const objectiveState of instance.objectiveStates) {
      if (objectiveState.completed) continue;
      const def = objectiveState.def;
      let qualifies = false;
      if (type === MISSION_EVENT_TYPES.DROPOFF) {
        if (def.type === MISSION_OBJECTIVE_TYPES.DROPOFFS) {
          qualifies = objectiveModeMatches(def, dropoffMode)
            && objectiveLearningMatches(def, payload)
            && objectiveZonesMatch(def, payload);
        } else if (def.type === MISSION_OBJECTIVE_TYPES.MANUAL_DROPOFFS) {
          qualifies = dropoffManual
            && objectiveModeMatches(def, dropoffMode)
            && objectiveLearningMatches(def, payload)
            && objectiveZonesMatch(def, payload);
        } else if (def.type === MISSION_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
          qualifies = dropoffClean
            && objectiveModeMatches(def, dropoffMode)
            && objectiveLearningMatches(def, payload)
            && objectiveZonesMatch(def, payload);
        }
      } else if (type === MISSION_EVENT_TYPES.PROFILE_ACTIVATE) {
        if (def.type === MISSION_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS) {
          qualifies = objectiveZonesMatch(def, payload);
        } else if (def.type === MISSION_OBJECTIVE_TYPES.DISTINCT_PROFILE_VERSIONS) {
          if (objectiveZonesMatch(def, payload)) {
            const versionId = profileVersionFromPayload(payload);
            if (versionId !== null && !objectiveState.distinctVersions.includes(versionId)
              && objectiveState.distinctVersions.length < def.target) {
              objectiveState.distinctVersions.push(versionId);
            }
            objectiveState.progress = objectiveState.distinctVersions.length;
            if (objectiveState.progress >= def.target) objectiveState.completed = true;
          }
          continue;
        }
      } else if (type === MISSION_EVENT_TYPES.FULL_STOP) {
        if (def.type === MISSION_OBJECTIVE_TYPES.FULL_STOPS) {
          qualifies = payload.durationS > def.threshold && objectiveZonesMatch(def, payload);
        }
      } else if (type === MISSION_EVENT_TYPES.LANE_CHANGE_COMPLETED) {
        if (def.type === MISSION_OBJECTIVE_TYPES.LANE_CHANGES) {
          qualifies = objectiveZonesMatch(def, payload);
        }
      } else if (type === MISSION_EVENT_TYPES.LEADER_ACQUIRED) {
        if (def.type === MISSION_OBJECTIVE_TYPES.LEADER_ACQUIRED) {
          qualifies = objectiveZonesMatch(def, payload);
        }
      }
      if (qualifies && objectiveState.progress < def.target) {
        objectiveState.progress += 1;
      }
      if (objectiveState.progress >= def.target) {
        objectiveState.progress = def.target;
        objectiveState.completed = true;
      }
    }

    if (type === MISSION_EVENT_TYPES.COLLISION
      && instance.incidents > instance.definition.incidentBudget) {
      failInstance(instance, MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED, tick);
      return { state: MISSION_STATES.FAILED, reason: MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED };
    }
    if (instance.objectiveStates.every((objectiveState) => objectiveState.completed)) {
      completeInstance(instance, tick);
      return { state: MISSION_STATES.COMPLETED, reason: null };
    }
    return null;
  }

  function ingestEvent(raw) {
    const validation = validateMissionEvent(raw);
    if (!validation.ok) {
      counters.eventsRejected += 1;
      return refuse(validation.reason, {
        accepted: false,
        duplicate: false,
        status: validation.reason,
        field: validation.field,
      });
    }
    const event = validation.event;
    if (event.tick > clock) {
      counters.eventsRejected += 1;
      return refuse(MISSION_REASONS.FUTURE_TICK, {
        accepted: false,
        duplicate: false,
        status: MISSION_REASONS.FUTURE_TICK,
        field: 'tick',
        eventId: event.eventId,
      });
    }
    const existing = eventRegistry.get(event.eventId);
    if (existing) {
      if (existing.fingerprint === event.fingerprint) {
        counters.eventsDuplicate += 1;
        return deepFreeze({
          ok: true,
          accepted: false,
          duplicate: true,
          status: MISSION_EVENT_STATUS.DUPLICATE,
          reason: MISSION_REASONS.DUPLICATE,
          eventId: event.eventId,
          fingerprint: event.fingerprint,
          tick: event.tick,
          appliedTo: [],
        });
      }
      counters.eventsConflicted += 1;
      return refuse(MISSION_REASONS.EVENT_ID_CONFLICT, {
        accepted: false,
        duplicate: false,
        status: MISSION_EVENT_STATUS.EVENT_ID_CONFLICT,
        eventId: event.eventId,
        fingerprint: event.fingerprint,
      });
    }
    if (lastEventTick !== null && event.tick < lastEventTick) {
      counters.eventsRejected += 1;
      return refuse(MISSION_REASONS.OUT_OF_ORDER, {
        accepted: false,
        duplicate: false,
        status: MISSION_REASONS.OUT_OF_ORDER,
        field: 'tick',
        eventId: event.eventId,
      });
    }

    // Register the accepted event identity with FIFO eviction under fixed bounds.
    const cost = event.eventId.length + event.fingerprint.length + event.type.length;
    while (eventRegistry.size >= MISSION_LIMITS.maxEventIdentities
      || (eventRegistry.size > 0
        && eventCodeUnits + cost > MISSION_LIMITS.maxEventRegistryCodeUnits)) {
      const oldestId = eventRegistry.keys().next().value;
      const oldest = eventRegistry.get(oldestId);
      eventRegistry.delete(oldestId);
      eventCodeUnits -= oldest.eventId.length + oldest.fingerprint.length + oldest.type.length;
      counters.eventRegistryEvictions += 1;
    }
    eventRegistry.set(event.eventId, {
      eventId: event.eventId,
      fingerprint: event.fingerprint,
      type: event.type,
      tick: event.tick,
    });
    eventCodeUnits += cost;
    lastEventTick = event.tick;
    counters.eventsAccepted += 1;

    const appliedTo = [];
    const completed = [];
    const failed = [];
    for (const instance of retained) {
      if (instance.state !== MISSION_STATES.ACTIVE) continue;
      if (event.tick < instance.startedTick || event.tick > instance.deadlineTick) continue;
      appliedTo.push(instance.instanceId);
      const outcome = applyEventToInstance(instance, event);
      if (outcome && outcome.state === MISSION_STATES.COMPLETED) {
        completed.push({ instanceId: instance.instanceId, reason: outcome.reason });
      } else if (outcome && outcome.state === MISSION_STATES.FAILED) {
        failed.push({ instanceId: instance.instanceId, reason: outcome.reason });
      }
    }
    return deepFreeze({
      ok: true,
      accepted: true,
      duplicate: false,
      status: MISSION_EVENT_STATUS.ACCEPTED,
      reason: null,
      eventId: event.eventId,
      fingerprint: event.fingerprint,
      tick: event.tick,
      appliedTo,
      completed,
      failed,
    });
  }

  function abandon(input) {
    const inputCheck = validateOperationInput(input, ['missionId', 'namespace', 'tick'], 'abandon');
    if (!inputCheck.ok) return inputCheck;
    const fields = inputCheck.fields;
    if (!fields.has('missionId') || fields.get('missionId') === undefined) {
      return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'missionId');
    }
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    const nsCheck = resolveNamespaceInput(input, true);
    if (!nsCheck.ok) return nsCheck;
    const tickCheck = checkTickOption(fields);
    if (!tickCheck.ok) return tickCheck;
    const instance = currentForMission(nsCheck.namespace, missionId);
    if (!instance) return rejectOptions(MISSION_REASONS.INSTANCE_NOT_FOUND, 'missionId');
    if (instance.state !== MISSION_STATES.ACTIVE) {
      return rejectOptions(MISSION_REASONS.INSTANCE_TERMINAL, 'missionId');
    }
    failInstance(instance, MISSION_FAILURE_REASONS.PLAYER_ABANDONED, clock);
    return allow({ instance: instanceReadModel(instance) });
  }

  function reset(input) {
    let fields;
    if (input === undefined) {
      fields = new Map();
    } else {
      const inputCheck = validateOperationInput(input, ['namespace', 'missionId', 'tick'], 'reset');
      if (!inputCheck.ok) return inputCheck;
      fields = inputCheck.fields;
    }
    if (fields.has('namespace') && !isBoundedId(fields.get('namespace'), MISSION_LIMITS.namespaceCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_NAMESPACE, 'namespace');
    }
    if (fields.has('missionId') && !isBoundedId(fields.get('missionId'), MISSION_LIMITS.missionIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    const tickCheck = checkTickOption(fields);
    if (!tickCheck.ok) return tickCheck;
    const namespaceFilter = fields.has('namespace') ? fields.get('namespace') : null;
    const missionFilter = fields.has('missionId') ? fields.get('missionId') : null;
    const closedInstances = [];
    for (const instance of retained) {
      if (instance.state !== MISSION_STATES.ACTIVE) continue;
      if (namespaceFilter !== null && instance.namespace !== namespaceFilter) continue;
      if (missionFilter !== null && instance.missionId !== missionFilter) continue;
      failInstance(instance, MISSION_FAILURE_REASONS.SCENARIO_RESET, clock);
      closedInstances.push(instance.instanceId);
    }
    if (closedInstances.length > 0) counters.resets += 1;
    return allow({ tick: clock, closedInstances: Object.freeze(closedInstances) });
  }

  function resolveRewardInput(input) {
    let namespace = null;
    let missionId = null;
    let definitionVersion = null;
    let rewardId = null;
    let rewardIdentity = null;
    let tick = clock;
    if (typeof input === 'string') {
      const parsed = parseRewardIdentity(input);
      if (!parsed) return rejectOptions(MISSION_REASONS.INVALID_REWARD_IDENTITY, 'rewardIdentity');
      return allow({ ...parsed, grantedTick: clock });
    }
    const inputInspected = inspectPlainRecord(input);
    if (!inputInspected.ok) return rejectOptions(inputInspected.reason, inputInspected.field);
    const allowed = ['namespace', 'missionId', 'definitionVersion', 'rewardId', 'rewardIdentity', 'tick'];
    for (const name of inputInspected.names) {
      if (!allowed.includes(name)) return rejectOptions(MISSION_REASONS.UNKNOWN_FIELD, name);
    }
    const fields = inputInspected.fields;
    if (fields.has('tick')) {
      const tickValue = fields.get('tick');
      if (!isNonNegativeSafeInteger(tickValue)) return rejectOptions(MISSION_REASONS.INVALID_TICK, 'tick');
      if (tickValue !== clock) return rejectOptions(MISSION_REASONS.TICK_MISMATCH, 'tick');
      tick = tickValue;
    }
    if (fields.has('rewardIdentity')) {
      rewardIdentity = fields.get('rewardIdentity');
      const parsed = typeof rewardIdentity === 'string' ? parseRewardIdentity(rewardIdentity) : null;
      if (!parsed) return rejectOptions(MISSION_REASONS.INVALID_REWARD_IDENTITY, 'rewardIdentity');
      namespace = parsed.namespace;
      missionId = parsed.missionId;
      definitionVersion = parsed.definitionVersion;
      rewardId = parsed.rewardId;
      if (fields.has('namespace') && fields.get('namespace') !== namespace) {
        return rejectOptions(MISSION_REASONS.IDENTITY_MISMATCH, 'namespace');
      }
      if (fields.has('missionId') && fields.get('missionId') !== missionId) {
        return rejectOptions(MISSION_REASONS.IDENTITY_MISMATCH, 'missionId');
      }
      if (fields.has('definitionVersion') && fields.get('definitionVersion') !== definitionVersion) {
        return rejectOptions(MISSION_REASONS.DEFINITION_VERSION_MISMATCH, 'definitionVersion');
      }
      if (fields.has('rewardId') && fields.get('rewardId') !== rewardId) {
        return rejectOptions(MISSION_REASONS.IDENTITY_MISMATCH, 'rewardId');
      }
      return allow({ namespace, missionId, definitionVersion, rewardId, rewardIdentity, grantedTick: tick });
    }
    namespace = fields.has('namespace') ? fields.get('namespace') : defaultNamespace;
    if (namespace === null) return rejectOptions(MISSION_REASONS.NAMESPACE_REQUIRED, 'namespace');
    if (!isBoundedId(namespace, MISSION_LIMITS.namespaceCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_NAMESPACE, 'namespace');
    }
    if (!fields.has('missionId')) return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'missionId');
    missionId = fields.get('missionId');
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    if (!fields.has('definitionVersion')) return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'definitionVersion');
    definitionVersion = fields.get('definitionVersion');
    if (!isPositiveSafeInteger(definitionVersion)) {
      return rejectOptions(MISSION_REASONS.INVALID_DEFINITION_VERSION, 'definitionVersion');
    }
    if (!fields.has('rewardId')) return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'rewardId');
    rewardId = fields.get('rewardId');
    if (!isBoundedId(rewardId, MISSION_LIMITS.rewardIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_REWARD_ID, 'rewardId');
    }
    try {
      rewardIdentity = missionRewardId(namespace, missionId, definitionVersion, rewardId);
    } catch (error) {
      return rejectOptions(error.reason ?? MISSION_REASONS.INVALID_REWARD_IDENTITY, 'rewardIdentity');
    }
    return allow({ namespace, missionId, definitionVersion, rewardId, rewardIdentity, grantedTick: tick });
  }

  function isRewardGranted(input) {
    const resolved = resolveRewardInput(input);
    if (!resolved.ok) return false;
    return rewardRegistry.has(resolved.rewardIdentity);
  }

  function grantReward(input) {
    const resolved = resolveRewardInput(input);
    if (!resolved.ok) {
      counters.rewardsRejected += 1;
      return refuse(resolved.reason, {
        granted: false,
        duplicate: false,
        status: resolved.reason,
        field: resolved.field,
      });
    }
    const { rewardIdentity } = resolved;
    const existingReward = rewardRegistry.get(rewardIdentity);
    if (existingReward) {
      counters.rewardsDuplicate += 1;
      return deepFreeze({
        ok: true,
        granted: false,
        duplicate: true,
        status: MISSION_EVENT_STATUS.DUPLICATE,
        reason: MISSION_REASONS.DUPLICATE,
        rewardIdentity,
        alreadyGranted: true,
        grantedTick: existingReward.grantedTick,
      });
    }
    if (rewardRegistry.size >= MISSION_LIMITS.maxRewardIdentities) {
      counters.rewardsRejected += 1;
      return refuse(MISSION_REASONS.REWARD_REGISTRY_FULL, {
        granted: false,
        duplicate: false,
        status: MISSION_REASONS.REWARD_REGISTRY_FULL,
        rewardIdentity,
      });
    }
    const entry = {
      rewardIdentity,
      namespace: resolved.namespace,
      missionId: resolved.missionId,
      definitionVersion: resolved.definitionVersion,
      rewardId: resolved.rewardId,
      grantedTick: resolved.grantedTick,
    };
    rewardRegistry.set(rewardIdentity, entry);
    rewardOrder.push(rewardIdentity);
    counters.rewardsGranted += 1;
    return deepFreeze({
      ok: true,
      granted: true,
      duplicate: false,
      status: 'GRANTED',
      reason: null,
      rewardIdentity,
      alreadyGranted: false,
      grantedTick: entry.grantedTick,
    });
  }

  function getInstance(input) {
    const inputCheck = validateOperationInput(input, ['missionId', 'namespace'], 'getInstance');
    if (!inputCheck.ok) return inputCheck;
    const fields = inputCheck.fields;
    if (!fields.has('missionId') || fields.get('missionId') === undefined) {
      return rejectOptions(MISSION_REASONS.MISSING_FIELD, 'missionId');
    }
    const missionId = fields.get('missionId');
    if (!isBoundedId(missionId, MISSION_LIMITS.missionIdCodeUnits)) {
      return rejectOptions(MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
    }
    const nsCheck = resolveNamespaceInput(input, true);
    if (!nsCheck.ok) return nsCheck;
    const instance = currentForMission(nsCheck.namespace, missionId);
    return deepFreeze({
      ok: true,
      reason: null,
      instance: instance ? instanceReadModel(instance) : null,
    });
  }

  function listInstances(filter) {
    let namespaceFilter = null;
    let missionFilter = null;
    let stateFilter = null;
    if (filter !== undefined) {
      const filterInspected = inspectPlainRecord(filter);
      if (!filterInspected.ok) {
        throw new MissionValidationError('listInstances filter must be a plain object', filterInspected.reason, filterInspected.field);
      }
      for (const name of filterInspected.names) {
        if (!['namespace', 'missionId', 'state'].includes(name)) {
          throw new MissionValidationError(`unknown listInstances filter "${name}"`, MISSION_REASONS.UNKNOWN_FIELD, name);
        }
      }
      if (filterInspected.fields.has('namespace')) {
        namespaceFilter = filterInspected.fields.get('namespace');
        if (!isBoundedId(namespaceFilter, MISSION_LIMITS.namespaceCodeUnits)) {
          throw new MissionValidationError('invalid namespace filter', MISSION_REASONS.INVALID_NAMESPACE, 'namespace');
        }
      }
      if (filterInspected.fields.has('missionId')) {
        missionFilter = filterInspected.fields.get('missionId');
        if (!isBoundedId(missionFilter, MISSION_LIMITS.missionIdCodeUnits)) {
          throw new MissionValidationError('invalid missionId filter', MISSION_REASONS.INVALID_MISSION_ID, 'missionId');
        }
      }
      if (filterInspected.fields.has('state')) {
        stateFilter = filterInspected.fields.get('state');
        if (!MISSION_STATE_SET.has(stateFilter)) {
          throw new MissionValidationError('invalid state filter', MISSION_REASONS.INVALID_FIELD, 'state');
        }
      }
    }
    const out = [];
    for (const instance of retained) {
      if (namespaceFilter !== null && instance.namespace !== namespaceFilter) continue;
      if (missionFilter !== null && instance.missionId !== missionFilter) continue;
      if (stateFilter !== null && instance.state !== stateFilter) continue;
      out.push(instanceReadModel(instance));
    }
    return deepFreeze(out);
  }

  function listDefinitions() {
    return catalog.definitions;
  }

  function getDefinition(missionId) {
    if (typeof missionId !== 'string') return null;
    return catalog.byMissionId.get(missionId) ?? null;
  }

  function snapshot() {
    return encodeSnapshot({
      clock,
      lastEventTick,
      attempts,
      retained,
      eventRegistry,
      rewardRegistry,
      rewardOrder,
      counters,
    }, catalog);
  }

  function restore(snapshotInput) {
    const decoded = decodeSnapshot(snapshotInput, catalog, { minimumTick: clock });
    if (!decoded.ok) {
      return refuse(decoded.reason, {
        restored: false,
        field: decoded.field,
      });
    }
    const next = decoded.decoded;
    clock = next.clock;
    lastEventTick = next.lastEventTick;
    attempts = next.attempts;
    retained = next.retained;
    eventRegistry = next.eventRegistry;
    eventCodeUnits = next.eventCodeUnits;
    rewardRegistry = next.rewardRegistry;
    rewardOrder = next.rewardOrder;
    for (const key of COUNTER_KEYS) counters[key] = next.counters[key];
    return allow({
      restored: true,
      tick: clock,
      instances: retained.length,
      eventIdentities: eventRegistry.size,
      rewardIdentities: rewardRegistry.size,
    });
  }

  function stats() {
    return deepFreeze({
      version: MISSIONS_VERSION,
      schemaVersion: MISSIONS_SCHEMA_VERSION,
      tickHz: MISSIONS_TICK_HZ,
      fixedDt: MISSIONS_FIXED_DT,
      tick: clock,
      lastEventTick,
      definitions: catalog.definitions.length,
      attemptCounters: attempts.size,
      activeInstances: activeCount(),
      retainedInstances: retained.length,
      eventRegistryEntries: eventRegistry.size,
      eventRegistryCodeUnits: eventCodeUnits,
      eventRegistryCapacity: MISSION_LIMITS.maxEventIdentities,
      eventRegistryCodeUnitsCapacity: MISSION_LIMITS.maxEventRegistryCodeUnits,
      rewardRegistryEntries: rewardRegistry.size,
      rewardRegistryCapacity: MISSION_LIMITS.maxRewardIdentities,
      counters: cloneCounters(counters),
    });
  }

  return Object.freeze({
    get namespace() { return defaultNamespace; },
    get tick() { return clock; },
    get catalogDigest() { return catalog.digest; },
    start,
    replay,
    advance,
    ingestEvent,
    ingest: ingestEvent,
    abandon,
    reset,
    grantReward,
    isRewardGranted,
    getInstance,
    listInstances,
    getDefinition,
    listDefinitions,
    snapshot,
    restore,
    stats,
  });
}

/**
 * Pure verified snapshot validation against a definition catalog. Accepts
 * `{ definitions, tick? }` options; `tick` is the minimum acceptable snapshot
 * tick (default 0). Returns `{ ok, reason, snapshot }` where the normalized
 * snapshot is deeply frozen and byte-equal in canonical form to a real tracker
 * snapshot. Never mutates or constructs live tracker state.
 */
export function validateMissionSnapshot(snapshot, options = {}) {
  const optionsInspected = inspectPlainRecord(options);
  if (!optionsInspected.ok) return refuse(MISSION_REASONS.INVALID_OPTIONS, { field: optionsInspected.field });
  for (const name of optionsInspected.names) {
    if (!['definitions', 'tick'].includes(name)) {
      return refuse(MISSION_REASONS.INVALID_OPTIONS, { field: name });
    }
  }
  if (!optionsInspected.fields.has('definitions')) {
    return refuse(MISSION_REASONS.INVALID_OPTIONS, { field: 'definitions' });
  }
  let minimumTick = 0;
  if (optionsInspected.fields.has('tick')) {
    minimumTick = optionsInspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(minimumTick)) {
      return refuse(MISSION_REASONS.INVALID_OPTIONS, { field: 'tick' });
    }
  }
  const catalogResult = buildCatalog(optionsInspected.fields.get('definitions'), false);
  if (!catalogResult.ok) {
    return refuse(catalogResult.reason, { field: catalogResult.field });
  }
  const decoded = decodeSnapshot(snapshot, catalogResult.catalog, { minimumTick });
  if (!decoded.ok) return refuse(decoded.reason, { field: decoded.field });
  const normalized = encodeSnapshot(decoded.decoded, catalogResult.catalog);
  return allow({ snapshot: normalized });
}

export const MISSION_FAILURE_REASON_VALUES = FAILURE_REASON_LIST;
export const MISSION_EVENT_TYPE_VALUES = EVENT_TYPE_LIST;
export const MISSION_CONTROL_MODE_VALUES = CONTROL_MODE_LIST;
export const MISSION_OBJECTIVE_MODE_VALUES = OBJECTIVE_MODE_FILTER_LIST;
