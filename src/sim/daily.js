/**
 * Pure daily mission calendar, deterministic three-mission generator, live
 * progress, day-boundary expiry and idempotent rewards (PBI 333).
 *
 * Invariants: pure CPU ES module with no DOM, renderer, wall clock, timer,
 * network or unseeded randomness dependency. All calendar facts are supplied
 * explicitly by the caller (IANA timezone name, local date, day start, day
 * length in 23/24/25 hours, UTC offset minutes and authoritative milliseconds).
 * Deterministic generation hashes `(playerId, dailyDate, generatorVersion,
 * templateCatalogVersion)` and draws with keyed `randomUint32`, producing
 * exactly three immutable daily mission instances for slots 1..3 with at
 * least one playable in `MANUAL` without learning. Capability snapshots report
 * closed gaps/excluded families and the generator falls back to realizable
 * combinations when fewer than three families are eligible. A day window is
 * half-open `[dayStartMs, expiresAtMs)`: the last millisecond is active and at
 * exactly `expiresAtMs` the set is expired and the next day is generated;
 * unsupported transitions report `supported: false` and use the maximum
 * supported 25-hour window without inventing a day.
 *
 * The calendar state keeps `highestObservedDate` monotone: rollback never
 * regenerates, reactivates or repays; forward jumps generate only the current
 * day, report skipped days and grant no offline/backlog XP. The pure progress
 * controller consumes validated mission events plus shared rating/comfort/
 * fleet-review aggregate facts, tracks PICKUP..DROPOFF ride intervals and
 * control modes (AUTO/MANUAL/LEARNING/MIXED), authoritative windows and
 * incident budgets, closes rows with closed reasons, grants
 * `dailyRewardId(playerId, instanceId)` at most once and stores bounded,
 * verified snapshots.
 */

import { TICK_HZ, FIXED_DT } from './events.js';
import { validateMissionEvent, MISSION_EVENT_TYPES } from './missions.js';
import { DEFAULT_DAILY_XP_MICRO, dailyRewardId } from './progress.js';
import {
  V1_PARAMETER_KEYS,
  isV1ParameterKey,
  isParameterImplemented,
} from './parameters.js';
import { FLEET_CLASS_IDS, randomUint32 } from './fleet-registry.js';
import { CHALLENGE_DAILY_BRIDGE } from './challenges.js';

export const DAILY_VERSION = '333-daily-v1';
export const DAILY_SCHEMA_VERSION = 1;
export const DAILY_UNITS = 'SI';
export const DAILY_TICK_HZ = TICK_HZ;
export const DAILY_FIXED_DT = FIXED_DT;
export const DAILY_GENERATOR_VERSION = 'daily-generator-v1';
export const DAILY_TEMPLATES_SCHEMA_VERSION = 'daily-templates-v1';
export const DAILY_TEMPLATE_CATALOG_VERSION = 'daily-catalog-v1';
export const DAILY_CALENDAR_SCHEMA_VERSION = 'daily-calendar-v1';
export const DAILY_SET_SCHEMA_VERSION = 1;
export const DAILY_SNAPSHOT_SCHEMA_VERSION = 1;
export const DAILY_SNAPSHOT_VERSION = '333-daily-snapshot-v1';
export const DAILY_SNAPSHOT_KIND = 'daily-missions-snapshot';
export const DAILY_SET_KIND = 'daily-mission-set';
export const DAILY_CAPABILITY_SNAPSHOT_KIND = 'daily-capability-snapshot';

export const DAILY_DAY_LENGTHS_MS = Object.freeze({
  SHORT: 82_800_000,
  STANDARD: 86_400_000,
  LONG: 90_000_000,
});
export const DAILY_SUPPORTED_DAY_LENGTHS_MS = Object.freeze([
  DAILY_DAY_LENGTHS_MS.SHORT,
  DAILY_DAY_LENGTHS_MS.STANDARD,
  DAILY_DAY_LENGTHS_MS.LONG,
]);
export const DAILY_MAX_DAY_MS = DAILY_DAY_LENGTHS_MS.LONG;
export const DAILY_SLOTS = 3;
export const DAILY_MAX_GENERATION_ATTEMPTS = 8;
export const DAILY_MISSION_XP_MICRO = DEFAULT_DAILY_XP_MICRO;
export const DAILY_EPOCH_DAY_MS = 86_400_000;

export const DAILY_CALENDAR_OUTCOMES = Object.freeze({
  NEW_DAY: 'NEW_DAY',
  SAME_DAY: 'SAME_DAY',
  ROLLBACK: 'ROLLBACK',
  FORWARD_JUMP: 'FORWARD_JUMP',
});
const CALENDAR_OUTCOME_SET = new Set(Object.values(DAILY_CALENDAR_OUTCOMES));

export const DAILY_SET_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  EXPIRED: 'EXPIRED',
  NONE: 'NONE',
});

export const DAILY_ROW_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
});
const ROW_STATE_SET = new Set(Object.values(DAILY_ROW_STATES));

export const DAILY_ROW_CLOSE_REASONS = Object.freeze({
  WINDOW_CLOSED: 'WINDOW_CLOSED',
  INCIDENT_BUDGET_EXCEEDED: 'INCIDENT_BUDGET_EXCEEDED',
  DAY_EXPIRED: 'DAY_EXPIRED',
});
const ROW_CLOSE_REASON_SET = new Set(Object.values(DAILY_ROW_CLOSE_REASONS));

export const DAILY_OBJECTIVE_TYPES = Object.freeze({
  DROPOFFS: 'DROPOFFS',
  MANUAL_DROPOFFS: 'MANUAL_DROPOFFS',
  CLEAN_DROPOFFS: 'CLEAN_DROPOFFS',
  LEARNING_ACTIVATIONS: 'LEARNING_ACTIVATIONS',
  FLEET_REVIEW: 'FLEET_REVIEW',
});
const OBJECTIVE_TYPE_SET = new Set(Object.values(DAILY_OBJECTIVE_TYPES));
const DROPOFF_OBJECTIVE_TYPES = new Set([
  DAILY_OBJECTIVE_TYPES.DROPOFFS,
  DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS,
  DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS,
]);

export const DAILY_CONTROL_REQUIREMENTS = Object.freeze({
  ANY: 'ANY',
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});
const CONTROL_REQUIREMENT_SET = new Set(Object.values(DAILY_CONTROL_REQUIREMENTS));

export const DAILY_CONTROL_MODES = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
  MIXED: 'MIXED',
});
const RIDE_MODE_SET = new Set(Object.values(DAILY_CONTROL_MODES));

export const DAILY_LEARNING_KEY_POLICIES = Object.freeze({
  NONE: 'NONE',
  IMPLEMENTED_KEY: 'IMPLEMENTED_KEY',
});
const LEARNING_KEY_POLICY_SET = new Set(Object.values(DAILY_LEARNING_KEY_POLICIES));

export const DAILY_ZONE_POLICIES = Object.freeze({
  NONE: 'NONE',
  OPTIONAL: 'OPTIONAL',
});
const ZONE_POLICY_SET = new Set(Object.values(DAILY_ZONE_POLICIES));

export const DAILY_SOURCES = Object.freeze({
  BASE: 'base',
  CHALLENGE_BRIDGE: 'challenge-bridge',
});
const SOURCE_SET = new Set(Object.values(DAILY_SOURCES));

export const DAILY_FAMILIES = Object.freeze({
  MANUAL_RIDES: 'manual-rides',
  CLEAN_PASSENGER: 'clean-passenger',
  SERVICE_WINDOW: 'service-window',
  LEARNING_DEPARTURES: 'learning-departures',
  FLEET_REVIEW: 'fleet-review',
  CHALLENGE_BRIDGE: 'challenge-bridge',
});
export const DAILY_FAMILY_IDS = Object.freeze(Object.values(DAILY_FAMILIES));
const FAMILY_ID_SET = new Set(DAILY_FAMILY_IDS);

export const DAILY_CAPABILITY_GAPS = Object.freeze({
  LEARNING_KEYS: 'LEARNING_KEYS',
  LEARNING_MODE: 'LEARNING_MODE',
  CAMPAIGN_PROGRESS: 'CAMPAIGN_PROGRESS',
  ZONES: 'ZONES',
});
export const DAILY_CAPABILITY_GAP_IDS = Object.freeze(Object.values(DAILY_CAPABILITY_GAPS));
const CAPABILITY_GAP_SET = new Set(DAILY_CAPABILITY_GAP_IDS);

export const DAILY_AGGREGATE_KINDS = Object.freeze({
  RIDE_RATING: 'RIDE_RATING',
  COMFORT_RESULT: 'COMFORT_RESULT',
  FLEET_REVIEW: 'FLEET_REVIEW',
});
const AGGREGATE_KIND_SET = new Set(Object.values(DAILY_AGGREGATE_KINDS));

export const DAILY_EVENT_STATUS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DUPLICATE: 'DUPLICATE',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  STALE_EPOCH: 'STALE_EPOCH',
  DAY_EXPIRED: 'DAY_EXPIRED',
  NO_ACTIVE_SET: 'NO_ACTIVE_SET',
  SESSION_NOT_BOUND: 'SESSION_NOT_BOUND',
});

export const DAILY_LIMITS = Object.freeze({
  playerIdCodeUnits: 128,
  timeZoneCodeUnits: 64,
  templateIdCodeUnits: 96,
  titleKeyCodeUnits: 160,
  zoneIdCodeUnits: 128,
  identityCodeUnits: 256,
  maxTemplates: 64,
  maxTargetsPerTemplate: 4,
  maxObjectiveTarget: 10000,
  maxWindowTicks: 10_368_000,
  maxIncidentBudget: 100,
  maxLearningKeys: 64,
  maxVehicleClasses: 8,
  maxCampaignIds: 64,
  maxZones: 64,
  maxEventIdentities: 8192,
  maxEventRegistryCodeUnits: 1_048_576,
  maxAggregateIdentities: 4096,
  maxAggregateRegistryCodeUnits: 524_288,
  maxRewards: 4096,
  maxHistoryDays: 32,
  maxOpenRides: 256,
  maxRecentRides: 512,
  maxRideAggregates: 512,
  maxTrackedVehicles: 256,
  maxCreditedRidesPerRow: 128,
  maxParameterKeysPerEvent: 16,
  maxRewardAmountMicroXp: 1_000_000_000_000,
  maxCodeUnitsForHistoryEntry: 65_536,
});

export const DAILY_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_PLAYER_ID: 'INVALID_PLAYER_ID',
  INVALID_TIME_ZONE: 'INVALID_TIME_ZONE',
  INVALID_LOCAL_DATE: 'INVALID_LOCAL_DATE',
  INVALID_DAY_START: 'INVALID_DAY_START',
  INVALID_DAY_LENGTH: 'INVALID_DAY_LENGTH',
  INVALID_OFFSET: 'INVALID_OFFSET',
  LOCAL_DATE_MISMATCH: 'LOCAL_DATE_MISMATCH',
  INVALID_TIMESTAMP: 'INVALID_TIMESTAMP',
  OBSERVED_BEFORE_DAY: 'OBSERVED_BEFORE_DAY',
  OBSERVED_AFTER_DAY: 'OBSERVED_AFTER_DAY',
  MANUAL_REQUIRED: 'MANUAL_REQUIRED',
  INVALID_CAPABILITIES: 'INVALID_CAPABILITIES',
  INVALID_CONTROL: 'INVALID_CONTROL',
  DUPLICATE_CONTROL: 'DUPLICATE_CONTROL',
  INVALID_VEHICLE_CLASS: 'INVALID_VEHICLE_CLASS',
  DUPLICATE_VEHICLE_CLASS: 'DUPLICATE_VEHICLE_CLASS',
  INVALID_LEARNING_KEY: 'INVALID_LEARNING_KEY',
  DUPLICATE_LEARNING_KEY: 'DUPLICATE_LEARNING_KEY',
  INVALID_CAMPAIGN_ID: 'INVALID_CAMPAIGN_ID',
  DUPLICATE_CAMPAIGN_ID: 'DUPLICATE_CAMPAIGN_ID',
  INVALID_ZONE: 'INVALID_ZONE',
  DUPLICATE_ZONE: 'DUPLICATE_ZONE',
  INVALID_CATALOG: 'INVALID_CATALOG',
  CATALOG_LIMIT: 'CATALOG_LIMIT',
  NO_MANUAL_TEMPLATE: 'NO_MANUAL_TEMPLATE',
  INVALID_TEMPLATE: 'INVALID_TEMPLATE',
  TEMPLATE_LIMIT: 'TEMPLATE_LIMIT',
  INVALID_TEMPLATE_ID: 'INVALID_TEMPLATE_ID',
  DUPLICATE_TEMPLATE_ID: 'DUPLICATE_TEMPLATE_ID',
  DUPLICATE_TITLE_KEY: 'DUPLICATE_TITLE_KEY',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_FAMILY: 'INVALID_FAMILY',
  UNKNOWN_FAMILY: 'UNKNOWN_FAMILY',
  MISSING_FAMILY: 'MISSING_FAMILY',
  INVALID_TITLE_KEY: 'INVALID_TITLE_KEY',
  INVALID_OBJECTIVE_TYPE: 'INVALID_OBJECTIVE_TYPE',
  INVALID_CONTROL_REQUIREMENT: 'INVALID_CONTROL_REQUIREMENT',
  INVALID_LEARNING_KEY_POLICY: 'INVALID_LEARNING_KEY_POLICY',
  MANUAL_FLAG_MISMATCH: 'MANUAL_FLAG_MISMATCH',
  INVALID_TARGETS: 'INVALID_TARGETS',
  TARGET_LIMIT: 'TARGET_LIMIT',
  INVALID_MIN_RATING: 'INVALID_MIN_RATING',
  INVALID_COMFORT_FLAG: 'INVALID_COMFORT_FLAG',
  INVALID_WINDOW: 'INVALID_WINDOW',
  INVALID_INCIDENT_BUDGET: 'INVALID_INCIDENT_BUDGET',
  INVALID_MIXED_PROPORTION: 'INVALID_MIXED_PROPORTION',
  INVALID_SOURCE: 'INVALID_SOURCE',
  BRIDGE_MISMATCH: 'BRIDGE_MISMATCH',
  MISSING_BRIDGE_TEMPLATE: 'MISSING_BRIDGE_TEMPLATE',
  NO_ELIGIBLE_TEMPLATES: 'NO_ELIGIBLE_TEMPLATES',
  MANUAL_TEMPLATE_UNAVAILABLE: 'MANUAL_TEMPLATE_UNAVAILABLE',
  INSUFFICIENT_OPTIONS: 'INSUFFICIENT_OPTIONS',
  INVALID_SET: 'INVALID_SET',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  INVALID_GENERATION_HASH: 'INVALID_GENERATION_HASH',
  SET_MISMATCH: 'SET_MISMATCH',
  NO_ACTIVE_SET: 'NO_ACTIVE_SET',
  STATE_INVALID: 'STATE_INVALID',
  DAY_EXPIRED: 'DAY_EXPIRED',
  ALREADY_BOUND: 'ALREADY_BOUND',
  SESSION_NOT_BOUND: 'SESSION_NOT_BOUND',
  INVALID_SESSION_ID: 'INVALID_SESSION_ID',
  INVALID_WORLD_EPOCH: 'INVALID_WORLD_EPOCH',
  INVALID_EVENT: 'INVALID_EVENT',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  STALE_EPOCH: 'STALE_EPOCH',
  DUPLICATE: 'DUPLICATE',
  EVENT_ID_CONFLICT: 'EVENT_ID_CONFLICT',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  FUTURE_TICK: 'FUTURE_TICK',
  STALE_TICK: 'STALE_TICK',
  OPEN_RIDE_LIMIT: 'OPEN_RIDE_LIMIT',
  REWARD_REGISTRY_FULL: 'REWARD_REGISTRY_FULL',
  INVALID_REWARD: 'INVALID_REWARD',
  REWARD_MISMATCH: 'REWARD_MISMATCH',
  REWARD_REGRESSION: 'REWARD_REGRESSION',
  STATE_REGRESSION: 'STATE_REGRESSION',
  INVALID_AGGREGATE: 'INVALID_AGGREGATE',
  AGGREGATE_ID_CONFLICT: 'AGGREGATE_ID_CONFLICT',
  AGGREGATE_LIMIT: 'AGGREGATE_LIMIT',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  PLAYER_MISMATCH: 'PLAYER_MISMATCH',
  CATALOG_MISMATCH: 'CATALOG_MISMATCH',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  TICK_MISMATCH: 'TICK_MISMATCH',
  ROW_MISMATCH: 'ROW_MISMATCH',
  INVALID_CALENDAR: 'INVALID_CALENDAR',
  CALENDAR_MISMATCH: 'CALENDAR_MISMATCH',
  REGISTRY_MISMATCH: 'REGISTRY_MISMATCH',
  COUNTER_MISMATCH: 'COUNTER_MISMATCH',
  HISTORY_LIMIT: 'HISTORY_LIMIT',
  HISTORY_MISMATCH: 'HISTORY_MISMATCH',
  SNAPSHOT_MISMATCH: 'SNAPSHOT_MISMATCH',
});

export class DailyValidationError extends Error {
  constructor(message, reason, field) {
    super(`${message} (${reason})${field ? `: ${field}` : ''}`);
    this.name = 'DailyValidationError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const HEX_16_PATTERN = /^[0-9a-f]{16}$/;
const V1_LEARNING_KEYS = Object.freeze(
  V1_PARAMETER_KEYS.filter((key) => isParameterImplemented(key)),
);
const CONTROLS_CLOSED = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const COUNTER_KEYS = Object.freeze([
  'daysGenerated', 'newDayEvents', 'sameDayEvents', 'rollbacks', 'forwardJumps',
  'skippedDays', 'rowsExpired', 'rowsCompleted', 'rowsFailed', 'rewardsGranted',
  'duplicateRewards', 'eventsAccepted', 'eventsDuplicate', 'eventsConflicted',
  'eventsRejected', 'foreignSessionEvents', 'staleEpochEvents',
  'modeMismatches', 'afterCompletionEvents', 'mixedIgnored',
  'aggregatesAccepted', 'aggregatesDuplicate', 'aggregatesConflicted',
  'aggregatesRejected', 'eventRegistryEvictions', 'aggregateRegistryEvictions',
  'historyEvictions', 'capabilityDrifts', 'activations', 'worldResets',
]);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortStrings(values) {
  return [...values].sort(compareCodeUnits);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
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
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNullableBoundedId(value, maxLength) {
  return value === null || isBoundedId(value, maxLength);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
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
    return { ok: false, reason: DAILY_REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: DAILY_REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: DAILY_REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: DAILY_REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: DAILY_REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: DAILY_REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) return { ok: false, reason: DAILY_REASONS.ACCESSOR_FIELD, field: name };
    if (!desc.enumerable) return { ok: false, reason: DAILY_REASONS.NON_ENUMERABLE_FIELD, field: name };
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkAllowedFields(inspected, allowedList) {
  const allowed = allowedList instanceof Set ? allowedList : new Set(allowedList);
  for (const name of inspected.names) {
    if (!allowed.has(name)) return { ok: false, reason: DAILY_REASONS.UNKNOWN_FIELD, field: name };
  }
  return { ok: true };
}

function checkRequiredFields(inspected, requiredNames) {
  for (const name of requiredNames) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: DAILY_REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true };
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
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
}

function joinField(path, field) {
  if (!path) return field;
  if (!field) return path;
  return field.startsWith('[') ? `${path}${field}` : `${path}.${field}`;
}

function throwDaily(message, reason, field) {
  throw new DailyValidationError(message, reason, field);
}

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

function addMode(modes, mode) {
  if (!modes.includes(mode)) modes.push(mode);
  modes.sort(compareCodeUnits);
}

/* -------------------------------------------------------------------------- */
/* Pure calendar fact helpers                                                 */
/* -------------------------------------------------------------------------- */

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function daysFromCivil(year, month, day) {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days) {
  let z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let year = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  year += month <= 2 ? 1 : 0;
  return { year, month, day };
}

function formatLocalDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseLocalDateResult(value) {
  if (typeof value !== 'string') {
    return { ok: false, reason: DAILY_REASONS.INVALID_LOCAL_DATE };
  }
  const match = LOCAL_DATE_PATTERN.exec(value);
  if (!match) return { ok: false, reason: DAILY_REASONS.INVALID_LOCAL_DATE };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12) {
    return { ok: false, reason: DAILY_REASONS.INVALID_LOCAL_DATE };
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return { ok: false, reason: DAILY_REASONS.INVALID_LOCAL_DATE };
  }
  return {
    ok: true,
    year,
    month,
    day,
    ordinal: daysFromCivil(year, month, day),
  };
}

/** Validate a format `YYYY-MM-DD` real civil calendar date. */
export function isValidLocalDate(value) {
  return parseLocalDateResult(value).ok;
}

/** Pure local civil date ordinal (days since 1970-01-01 in the local calendar). */
export function localDateOrdinal(value) {
  const parsed = parseLocalDateResult(value);
  if (!parsed.ok) {
    throwDaily('invalid local date', DAILY_REASONS.INVALID_LOCAL_DATE, 'localDate');
  }
  return parsed.ordinal;
}

/** Pure conversion from authoritative UTC milliseconds and offset minutes. */
export function localDateFromEpochMs(epochMs, utcOffsetMinutes) {
  if (!isNonNegativeSafeInteger(epochMs)) {
    throwDaily('epochMs must be a non-negative safe integer', DAILY_REASONS.INVALID_TIMESTAMP, 'epochMs');
  }
  if (!Number.isSafeInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
    throwDaily('utcOffsetMinutes must be an integer in -720..840', DAILY_REASONS.INVALID_OFFSET, 'utcOffsetMinutes');
  }
  const localMs = epochMs + utcOffsetMinutes * 60_000;
  const dayNumber = Math.floor(localMs / DAILY_EPOCH_DAY_MS);
  const civil = civilFromDays(dayNumber);
  return formatLocalDate(civil.year, civil.month, civil.day);
}

function validateTimeZone(value, field = 'timeZone') {
  if (!isBoundedId(value, DAILY_LIMITS.timeZoneCodeUnits)
    || !TIME_ZONE_PATTERN.test(value)
    || value.includes('..')) {
    return { ok: false, reason: DAILY_REASONS.INVALID_TIME_ZONE, field };
  }
  return { ok: true, value };
}

/**
 * Validate an explicit local calendar day fact supplied by the host:
 * `{ timeZone, localDate, dayStartMs, dayLengthMs, utcOffsetMinutes,
 * observedAtMs? }`. Day lengths other than 23/24/25 hours report
 * `supported: false` and clamp the effective window to the maximum supported
 * 25-hour window without inventing a day.
 */
export function validateDailyDay(raw, options = {}) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason, { field: inspected.field });
  }
  const allowed = checkAllowedFields(inspected, [
    'timeZone', 'localDate', 'dayStartMs', 'dayLengthMs', 'utcOffsetMinutes', 'observedAtMs',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const required = checkRequiredFields(inspected, [
    'timeZone', 'localDate', 'dayStartMs', 'dayLengthMs', 'utcOffsetMinutes',
  ]);
  if (!required.ok) return refuse(required.reason, { field: required.field });
  const fields = inspected.fields;

  const timeZoneCheck = validateTimeZone(fields.get('timeZone'));
  if (!timeZoneCheck.ok) return refuse(timeZoneCheck.reason, { field: 'timeZone' });
  const localDate = fields.get('localDate');
  const dateParsed = parseLocalDateResult(localDate);
  if (!dateParsed.ok) return refuse(DAILY_REASONS.INVALID_LOCAL_DATE, { field: 'localDate' });
  const dayStartMs = fields.get('dayStartMs');
  if (!isNonNegativeSafeInteger(dayStartMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_START, { field: 'dayStartMs' });
  }
  const declaredDayLengthMs = fields.get('dayLengthMs');
  if (!isPositiveSafeInteger(declaredDayLengthMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_LENGTH, { field: 'dayLengthMs' });
  }
  const utcOffsetMinutes = fields.get('utcOffsetMinutes');
  if (!Number.isSafeInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
    return refuse(DAILY_REASONS.INVALID_OFFSET, { field: 'utcOffsetMinutes' });
  }
  const derivedDate = localDateFromEpochMs(dayStartMs, utcOffsetMinutes);
  if (derivedDate !== localDate) {
    return refuse(DAILY_REASONS.LOCAL_DATE_MISMATCH, { field: 'localDate' });
  }
  const supported = DAILY_SUPPORTED_DAY_LENGTHS_MS.includes(declaredDayLengthMs);
  const dayLengthMs = supported ? declaredDayLengthMs : DAILY_MAX_DAY_MS;
  const expiresAtMs = dayStartMs + dayLengthMs;
  if (!Number.isSafeInteger(expiresAtMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_LENGTH, { field: 'dayLengthMs' });
  }
  const transitionReason = supported ? null : 'UNSUPPORTED_DAY_LENGTH';

  let observedAtMs = null;
  if (fields.has('observedAtMs') && fields.get('observedAtMs') !== null) {
    observedAtMs = fields.get('observedAtMs');
    if (!isNonNegativeSafeInteger(observedAtMs)) {
      return refuse(DAILY_REASONS.INVALID_TIMESTAMP, { field: 'observedAtMs' });
    }
    if (observedAtMs < dayStartMs) {
      return refuse(DAILY_REASONS.OBSERVED_BEFORE_DAY, { field: 'observedAtMs' });
    }
    if (observedAtMs >= expiresAtMs) {
      return refuse(DAILY_REASONS.OBSERVED_AFTER_DAY, { field: 'observedAtMs' });
    }
  } else if (options.requireObservedAt) {
    return refuse(DAILY_REASONS.MISSING_FIELD, { field: 'observedAtMs' });
  }

  const day = deepFreeze({
    timeZone: timeZoneCheck.value,
    localDate,
    dayOrdinal: dateParsed.ordinal,
    dayStartMs,
    dayLengthMs,
    declaredDayLengthMs,
    expiresAtMs,
    utcOffsetMinutes,
    supported,
    transitionReason,
  });
  return allow({ day, observedAtMs });
}

/* -------------------------------------------------------------------------- */
/* Stable identities and deterministic generation hashes                      */
/* -------------------------------------------------------------------------- */

function requireBoundedVersion(value, name) {
  if (!isBoundedId(value, DAILY_LIMITS.templateIdCodeUnits)) {
    throwDaily(`${name} must be a bounded identifier`, DAILY_REASONS.INVALID_VERSION, name);
  }
  return value;
}

function requireLocalDate(value) {
  const parsed = parseLocalDateResult(value);
  if (!parsed.ok) {
    throwDaily('invalid local date', DAILY_REASONS.INVALID_LOCAL_DATE, 'dailyDate');
  }
  return value;
}

function requirePlayerId(value) {
  if (!isBoundedId(value, DAILY_LIMITS.playerIdCodeUnits)) {
    throwDaily('playerId must be a bounded identifier', DAILY_REASONS.INVALID_PLAYER_ID, 'playerId');
  }
  return value;
}

/**
 * Deterministic 64-bit FNV-1a hex hash over `(playerId, dailyDate,
 * generatorVersion, templateCatalogVersion)`.
 */
export function dailyGenerationHash(
  playerId,
  dailyDate,
  generatorVersion = DAILY_GENERATOR_VERSION,
  templateCatalogVersion = DAILY_TEMPLATE_CATALOG_VERSION,
) {
  const player = requirePlayerId(playerId);
  const date = requireLocalDate(dailyDate);
  const genVersion = requireBoundedVersion(generatorVersion, 'generatorVersion');
  const catalogVersion = requireBoundedVersion(templateCatalogVersion, 'templateCatalogVersion');
  return fnv1a64Hex(canonicalStringify({ playerId: player, dailyDate: date, generatorVersion: genVersion, templateCatalogVersion: catalogVersion }));
}

/** Deterministic uint32 seed derived from the generation hash. */
export function dailySeedFor(
  playerId,
  dailyDate,
  generatorVersion = DAILY_GENERATOR_VERSION,
  templateCatalogVersion = DAILY_TEMPLATE_CATALOG_VERSION,
) {
  const hash = dailyGenerationHash(playerId, dailyDate, generatorVersion, templateCatalogVersion);
  const high = parseInt(hash.slice(0, 8), 16);
  const low = parseInt(hash.slice(8, 16), 16);
  return ((high ^ low) >>> 0);
}

/** Collision-free bounded daily mission instance identity for one slot. */
export function dailyMissionInstanceId(
  playerId,
  dailyDate,
  slot,
  templateId,
  generatorVersion = DAILY_GENERATOR_VERSION,
  templateCatalogVersion = DAILY_TEMPLATE_CATALOG_VERSION,
) {
  const player = requirePlayerId(playerId);
  const date = requireLocalDate(dailyDate);
  if (!isPositiveSafeInteger(slot) || slot > DAILY_SLOTS) {
    throwDaily('slot must be an integer in 1..3', DAILY_REASONS.INVALID_FIELD, 'slot');
  }
  if (!isBoundedId(templateId, DAILY_LIMITS.templateIdCodeUnits)) {
    throwDaily('invalid templateId', DAILY_REASONS.INVALID_TEMPLATE_ID, 'templateId');
  }
  const genVersion = requireBoundedVersion(generatorVersion, 'generatorVersion');
  const catalogVersion = requireBoundedVersion(templateCatalogVersion, 'templateCatalogVersion');
  const digest = fnv1a64Hex(canonicalStringify({
    playerId: player,
    dailyDate: date,
    slot,
    templateId,
    generatorVersion: genVersion,
    templateCatalogVersion: catalogVersion,
  }));
  const id = `dm1:${slot}:${date}:${digest}`;
  if (id.length > DAILY_LIMITS.identityCodeUnits) {
    throwDaily('daily mission instance identity exceeds limit', DAILY_REASONS.INVALID_SET, 'instanceId');
  }
  return id;
}

/* -------------------------------------------------------------------------- */
/* Template catalog                                                           */
/* -------------------------------------------------------------------------- */

const TEMPLATE_FIELDS = Object.freeze([
  'templateId', 'version', 'family', 'titleKey', 'descriptionKey', 'source',
  'bridgeTemplateId', 'objectiveType', 'controlRequirement', 'allowsManual',
  'learningKeyPolicy', 'targets', 'zonePolicy', 'minRating', 'requireComfort',
  'windowTicks', 'incidentBudget', 'mixedProportion', 'rewardAmountMicroXp',
]);
const CATALOG_FIELDS = Object.freeze(['schemaVersion', 'catalogId', 'templates']);

/**
 * Validate one daily template definition. Returns `{ ok, reason, field?,
 * template? }` with a deeply frozen normalized template.
 */
export function validateDailyTemplate(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === DAILY_REASONS.NON_PLAIN_OBJECT
      ? DAILY_REASONS.INVALID_TEMPLATE
      : inspected.reason, { field: inspected.field });
  }
  const allowed = checkAllowedFields(inspected, TEMPLATE_FIELDS);
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const required = checkRequiredFields(inspected, [
    'templateId', 'version', 'family', 'titleKey', 'descriptionKey', 'source',
    'bridgeTemplateId', 'objectiveType', 'controlRequirement', 'allowsManual',
    'learningKeyPolicy', 'targets', 'zonePolicy',
  ]);
  if (!required.ok) return refuse(required.reason, { field: required.field });
  const fields = inspected.fields;

  const templateId = fields.get('templateId');
  if (!isBoundedId(templateId, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_TEMPLATE_ID, { field: 'templateId' });
  }
  const version = fields.get('version');
  if (!isPositiveSafeInteger(version)) {
    return refuse(DAILY_REASONS.INVALID_VERSION, { field: 'version' });
  }
  const family = fields.get('family');
  if (typeof family !== 'string' || !FAMILY_ID_SET.has(family)) {
    return refuse(DAILY_REASONS.UNKNOWN_FAMILY, { field: 'family' });
  }
  const titleKey = fields.get('titleKey');
  if (!isBoundedId(titleKey, DAILY_LIMITS.titleKeyCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_TITLE_KEY, { field: 'titleKey' });
  }
  const descriptionKey = fields.get('descriptionKey');
  if (!isBoundedId(descriptionKey, DAILY_LIMITS.titleKeyCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_TITLE_KEY, { field: 'descriptionKey' });
  }
  const source = fields.get('source');
  if (typeof source !== 'string' || !SOURCE_SET.has(source)) {
    return refuse(DAILY_REASONS.INVALID_SOURCE, { field: 'source' });
  }
  const bridgeTemplateId = fields.get('bridgeTemplateId');
  if (!isNullableBoundedId(bridgeTemplateId, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.BRIDGE_MISMATCH, { field: 'bridgeTemplateId' });
  }
  const objectiveType = fields.get('objectiveType');
  if (typeof objectiveType !== 'string' || !OBJECTIVE_TYPE_SET.has(objectiveType)) {
    return refuse(DAILY_REASONS.INVALID_OBJECTIVE_TYPE, { field: 'objectiveType' });
  }
  if (source === DAILY_SOURCES.BASE) {
    if (bridgeTemplateId !== null) {
      return refuse(DAILY_REASONS.BRIDGE_MISMATCH, { field: 'bridgeTemplateId' });
    }
  } else {
    if (bridgeTemplateId === null) {
      return refuse(DAILY_REASONS.BRIDGE_MISMATCH, { field: 'bridgeTemplateId' });
    }
    if (family !== DAILY_FAMILIES.CHALLENGE_BRIDGE) {
      return refuse(DAILY_REASONS.BRIDGE_MISMATCH, { field: 'family' });
    }
    const bridgeEntry = CHALLENGE_DAILY_BRIDGE.entries.find((entry) => entry.templateId === bridgeTemplateId);
    if (!bridgeEntry || bridgeEntry.objectiveType !== objectiveType) {
      return refuse(DAILY_REASONS.BRIDGE_MISMATCH, { field: 'objectiveType' });
    }
  }
  const controlRequirement = fields.get('controlRequirement');
  if (typeof controlRequirement !== 'string' || !CONTROL_REQUIREMENT_SET.has(controlRequirement)) {
    return refuse(DAILY_REASONS.INVALID_CONTROL_REQUIREMENT, { field: 'controlRequirement' });
  }
  const learningKeyPolicy = fields.get('learningKeyPolicy');
  if (typeof learningKeyPolicy !== 'string' || !LEARNING_KEY_POLICY_SET.has(learningKeyPolicy)) {
    return refuse(DAILY_REASONS.INVALID_LEARNING_KEY_POLICY, { field: 'learningKeyPolicy' });
  }
  if (objectiveType === DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS) {
    if (learningKeyPolicy !== DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY
      || controlRequirement !== DAILY_CONTROL_REQUIREMENTS.LEARNING) {
      return refuse(DAILY_REASONS.INVALID_LEARNING_KEY_POLICY, { field: 'learningKeyPolicy' });
    }
  } else if (learningKeyPolicy !== DAILY_LEARNING_KEY_POLICIES.NONE
    || controlRequirement === DAILY_CONTROL_REQUIREMENTS.LEARNING) {
    return refuse(DAILY_REASONS.INVALID_LEARNING_KEY_POLICY, { field: 'learningKeyPolicy' });
  }
  if (objectiveType === DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS
    && controlRequirement !== DAILY_CONTROL_REQUIREMENTS.MANUAL) {
    return refuse(DAILY_REASONS.INVALID_CONTROL_REQUIREMENT, { field: 'controlRequirement' });
  }
  if (objectiveType === DAILY_OBJECTIVE_TYPES.FLEET_REVIEW
    && controlRequirement !== DAILY_CONTROL_REQUIREMENTS.ANY) {
    return refuse(DAILY_REASONS.INVALID_CONTROL_REQUIREMENT, { field: 'controlRequirement' });
  }
  const allowsManual = fields.get('allowsManual');
  if (typeof allowsManual !== 'boolean') {
    return refuse(DAILY_REASONS.MANUAL_FLAG_MISMATCH, { field: 'allowsManual' });
  }
  const derivedAllowsManual = learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.NONE
    && (controlRequirement === DAILY_CONTROL_REQUIREMENTS.ANY
      || controlRequirement === DAILY_CONTROL_REQUIREMENTS.MANUAL);
  if (allowsManual !== derivedAllowsManual) {
    return refuse(DAILY_REASONS.MANUAL_FLAG_MISMATCH, { field: 'allowsManual' });
  }
  const rawTargets = fields.get('targets');
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return refuse(DAILY_REASONS.INVALID_TARGETS, { field: 'targets' });
  }
  if (rawTargets.length > DAILY_LIMITS.maxTargetsPerTemplate) {
    return refuse(DAILY_REASONS.TARGET_LIMIT, { field: 'targets' });
  }
  const targets = [];
  for (let index = 0; index < rawTargets.length; index += 1) {
    if (!hasOwn(rawTargets, index)) {
      return refuse(DAILY_REASONS.INVALID_TARGETS, { field: `targets[${index}]` });
    }
    const target = rawTargets[index];
    if (!isPositiveSafeInteger(target) || target > DAILY_LIMITS.maxObjectiveTarget) {
      return refuse(DAILY_REASONS.TARGET_LIMIT, { field: `targets[${index}]` });
    }
    if (targets.includes(target)) {
      return refuse(DAILY_REASONS.INVALID_TARGETS, { field: `targets[${index}]` });
    }
    targets.push(target);
  }
  targets.sort((a, b) => a - b);
  const zonePolicy = fields.get('zonePolicy');
  if (typeof zonePolicy !== 'string' || !ZONE_POLICY_SET.has(zonePolicy)) {
    return refuse(DAILY_REASONS.INVALID_FIELD, { field: 'zonePolicy' });
  }
  let minRating = null;
  if (fields.has('minRating') && fields.get('minRating') !== null) {
    minRating = fields.get('minRating');
    if (!isFiniteNumber(minRating) || minRating < 0 || minRating > 5) {
      return refuse(DAILY_REASONS.INVALID_MIN_RATING, { field: 'minRating' });
    }
    if (objectiveType !== DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
      return refuse(DAILY_REASONS.INVALID_MIN_RATING, { field: 'minRating' });
    }
    minRating = cleanZero(minRating);
  }
  let requireComfort = false;
  if (fields.has('requireComfort') && fields.get('requireComfort') !== undefined) {
    requireComfort = fields.get('requireComfort');
    if (typeof requireComfort !== 'boolean') {
      return refuse(DAILY_REASONS.INVALID_COMFORT_FLAG, { field: 'requireComfort' });
    }
    if (requireComfort && objectiveType !== DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
      return refuse(DAILY_REASONS.INVALID_COMFORT_FLAG, { field: 'requireComfort' });
    }
  }
  let windowTicks = null;
  if (fields.has('windowTicks') && fields.get('windowTicks') !== null) {
    windowTicks = fields.get('windowTicks');
    if (!isPositiveSafeInteger(windowTicks) || windowTicks > DAILY_LIMITS.maxWindowTicks) {
      return refuse(DAILY_REASONS.INVALID_WINDOW, { field: 'windowTicks' });
    }
    if (objectiveType === DAILY_OBJECTIVE_TYPES.FLEET_REVIEW) {
      return refuse(DAILY_REASONS.INVALID_WINDOW, { field: 'windowTicks' });
    }
  }
  let incidentBudget = null;
  if (fields.has('incidentBudget') && fields.get('incidentBudget') !== null) {
    incidentBudget = fields.get('incidentBudget');
    if (!isNonNegativeSafeInteger(incidentBudget) || incidentBudget > DAILY_LIMITS.maxIncidentBudget) {
      return refuse(DAILY_REASONS.INVALID_INCIDENT_BUDGET, { field: 'incidentBudget' });
    }
  }
  let mixedProportion = null;
  if (fields.has('mixedProportion') && fields.get('mixedProportion') !== null) {
    mixedProportion = fields.get('mixedProportion');
    if (!isFiniteNumber(mixedProportion) || mixedProportion < 0 || mixedProportion > 1) {
      return refuse(DAILY_REASONS.INVALID_MIXED_PROPORTION, { field: 'mixedProportion' });
    }
    if (!DROPOFF_OBJECTIVE_TYPES.has(objectiveType)) {
      return refuse(DAILY_REASONS.INVALID_MIXED_PROPORTION, { field: 'mixedProportion' });
    }
    mixedProportion = cleanZero(mixedProportion);
  }
  let rewardAmountMicroXp = DAILY_MISSION_XP_MICRO;
  if (fields.has('rewardAmountMicroXp') && fields.get('rewardAmountMicroXp') !== undefined) {
    rewardAmountMicroXp = fields.get('rewardAmountMicroXp');
    if (!isPositiveSafeInteger(rewardAmountMicroXp)
      || rewardAmountMicroXp > DAILY_LIMITS.maxRewardAmountMicroXp) {
      return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'rewardAmountMicroXp' });
    }
  }

  return allow({
    template: deepFreeze({
      templateId,
      version,
      family,
      titleKey,
      descriptionKey,
      source,
      bridgeTemplateId,
      objectiveType,
      controlRequirement,
      allowsManual,
      learningKeyPolicy,
      targets: Object.freeze(targets),
      zonePolicy,
      minRating,
      requireComfort,
      windowTicks,
      incidentBudget,
      mixedProportion,
      rewardAmountMicroXp,
    }),
  });
}

export function createDailyTemplate(raw) {
  const result = validateDailyTemplate(raw);
  if (!result.ok) {
    throwDaily('invalid daily template', result.reason, result.field);
  }
  return result.template;
}

export function validateDailyTemplateCatalog(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === DAILY_REASONS.NON_PLAIN_OBJECT
      ? DAILY_REASONS.INVALID_CATALOG
      : inspected.reason, { field: inspected.field });
  }
  const allowed = checkAllowedFields(inspected, CATALOG_FIELDS);
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const required = checkRequiredFields(inspected, CATALOG_FIELDS);
  if (!required.ok) return refuse(required.reason, { field: required.field });
  const fields = inspected.fields;
  if (fields.get('schemaVersion') !== DAILY_TEMPLATES_SCHEMA_VERSION) {
    return refuse(DAILY_REASONS.INVALID_CATALOG, { field: 'schemaVersion' });
  }
  const catalogId = fields.get('catalogId');
  if (!isBoundedId(catalogId, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_CATALOG, { field: 'catalogId' });
  }
  const rawTemplates = fields.get('templates');
  if (!Array.isArray(rawTemplates) || rawTemplates.length === 0) {
    return refuse(DAILY_REASONS.INVALID_CATALOG, { field: 'templates' });
  }
  if (rawTemplates.length > DAILY_LIMITS.maxTemplates) {
    return refuse(DAILY_REASONS.CATALOG_LIMIT, { field: 'templates' });
  }
  const templates = [];
  const templateIds = new Set();
  const titleKeys = new Set();
  for (let index = 0; index < rawTemplates.length; index += 1) {
    if (!hasOwn(rawTemplates, index)) {
      return refuse(DAILY_REASONS.INVALID_CATALOG, { field: `templates[${index}]` });
    }
    const parsed = validateDailyTemplate(rawTemplates[index]);
    if (!parsed.ok) {
      return refuse(parsed.reason, {
        field: parsed.field ? `templates[${index}].${parsed.field}` : `templates[${index}]`,
      });
    }
    const template = parsed.template;
    if (templateIds.has(template.templateId)) {
      return refuse(DAILY_REASONS.DUPLICATE_TEMPLATE_ID, { field: `templates[${index}].templateId` });
    }
    if (titleKeys.has(template.titleKey)) {
      return refuse(DAILY_REASONS.DUPLICATE_TITLE_KEY, { field: `templates[${index}].titleKey` });
    }
    templateIds.add(template.templateId);
    titleKeys.add(template.titleKey);
    templates.push(template);
  }
  if (!templates.some((template) => template.allowsManual
    && template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.NONE)) {
    return refuse(DAILY_REASONS.NO_MANUAL_TEMPLATE, { field: 'templates' });
  }
  if (catalogId === DAILY_TEMPLATE_CATALOG_VERSION) {
    for (const family of DAILY_FAMILY_IDS) {
      if (!templates.some((template) => template.family === family)) {
        return refuse(DAILY_REASONS.MISSING_FAMILY, { field: 'templates' });
      }
    }
    for (const entry of CHALLENGE_DAILY_BRIDGE.entries) {
      const bridged = templates.filter((template) => template.source === DAILY_SOURCES.CHALLENGE_BRIDGE
        && template.bridgeTemplateId === entry.templateId);
      if (bridged.length !== 1 || bridged[0].objectiveType !== entry.objectiveType) {
        return refuse(DAILY_REASONS.MISSING_BRIDGE_TEMPLATE, { field: 'templates' });
      }
    }
  }
  templates.sort((a, b) => compareCodeUnits(a.templateId, b.templateId));
  const frozenTemplates = Object.freeze(templates);
  const digest = fnv1a64Hex(canonicalStringify({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId,
    templates: frozenTemplates,
  }));
  return allow({
    catalog: deepFreeze({
      schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
      catalogId,
      templates: frozenTemplates,
      digest,
    }),
  });
}

export function createDailyTemplateCatalog(raw) {
  const result = validateDailyTemplateCatalog(raw);
  if (!result.ok) {
    throwDaily('invalid daily template catalog', result.reason, result.field);
  }
  return result.catalog;
}

function buildDefaultRawTemplates() {
  const bridgeMeta = Object.freeze({
    'challenge-maternity-run': Object.freeze({
      templateId: 'daily-bridge-maternity-run',
      titleKey: 'daily.bridge.maternityRun.title',
      descriptionKey: 'daily.bridge.maternityRun.description',
      targets: [1, 2, 3],
    }),
    'challenge-last-minute-airport': Object.freeze({
      templateId: 'daily-bridge-last-minute-airport',
      titleKey: 'daily.bridge.lastMinuteAirport.title',
      descriptionKey: 'daily.bridge.lastMinuteAirport.description',
      targets: [1, 2, 3],
    }),
    'challenge-city-copies-me': Object.freeze({
      templateId: 'daily-bridge-city-copies-me',
      titleKey: 'daily.bridge.cityCopiesMe.title',
      descriptionKey: 'daily.bridge.cityCopiesMe.description',
      targets: [1],
    }),
  });
  const templates = [
    {
      templateId: 'daily-manual-two-rides',
      version: 1,
      family: DAILY_FAMILIES.MANUAL_RIDES,
      titleKey: 'daily.manualRides.title',
      descriptionKey: 'daily.manualRides.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.MANUAL,
      allowsManual: true,
      learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.NONE,
      targets: [2, 3, 4],
      zonePolicy: DAILY_ZONE_POLICIES.OPTIONAL,
      minRating: null,
      requireComfort: false,
      windowTicks: null,
      incidentBudget: null,
      mixedProportion: null,
      rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
    },
    {
      templateId: 'daily-clean-rating-ride',
      version: 1,
      family: DAILY_FAMILIES.CLEAN_PASSENGER,
      titleKey: 'daily.cleanPassenger.title',
      descriptionKey: 'daily.cleanPassenger.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.NONE,
      targets: [1, 2, 3],
      zonePolicy: DAILY_ZONE_POLICIES.OPTIONAL,
      minRating: 4,
      requireComfort: false,
      windowTicks: null,
      incidentBudget: null,
      mixedProportion: null,
      rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
    },
    {
      templateId: 'daily-service-window',
      version: 1,
      family: DAILY_FAMILIES.SERVICE_WINDOW,
      titleKey: 'daily.serviceWindow.title',
      descriptionKey: 'daily.serviceWindow.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.NONE,
      targets: [2, 3, 4],
      zonePolicy: DAILY_ZONE_POLICIES.OPTIONAL,
      minRating: null,
      requireComfort: false,
      windowTicks: 3600,
      incidentBudget: 1,
      mixedProportion: null,
      rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
    },
    {
      templateId: 'daily-learning-departures',
      version: 1,
      family: DAILY_FAMILIES.LEARNING_DEPARTURES,
      titleKey: 'daily.learningDepartures.title',
      descriptionKey: 'daily.learningDepartures.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.LEARNING,
      allowsManual: false,
      learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY,
      targets: [2],
      zonePolicy: DAILY_ZONE_POLICIES.NONE,
      minRating: null,
      requireComfort: false,
      windowTicks: null,
      incidentBudget: null,
      mixedProportion: null,
      rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
    },
    {
      templateId: 'daily-fleet-review',
      version: 1,
      family: DAILY_FAMILIES.FLEET_REVIEW,
      titleKey: 'daily.fleetReview.title',
      descriptionKey: 'daily.fleetReview.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.FLEET_REVIEW,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.NONE,
      targets: [1],
      zonePolicy: DAILY_ZONE_POLICIES.NONE,
      minRating: null,
      requireComfort: false,
      windowTicks: null,
      incidentBudget: null,
      mixedProportion: null,
      rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
    },
  ];
  for (const entry of CHALLENGE_DAILY_BRIDGE.entries) {
    const meta = bridgeMeta[entry.templateId];
    if (!meta) continue;
    if (entry.objectiveType === DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS) {
      templates.push({
        templateId: meta.templateId,
        version: 1,
        family: DAILY_FAMILIES.CHALLENGE_BRIDGE,
        titleKey: meta.titleKey,
        descriptionKey: meta.descriptionKey,
        source: DAILY_SOURCES.CHALLENGE_BRIDGE,
        bridgeTemplateId: entry.templateId,
        objectiveType: DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS,
        controlRequirement: DAILY_CONTROL_REQUIREMENTS.LEARNING,
        allowsManual: false,
        learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY,
        targets: meta.targets,
        zonePolicy: DAILY_ZONE_POLICIES.NONE,
        minRating: null,
        requireComfort: false,
        windowTicks: null,
        incidentBudget: null,
        mixedProportion: null,
        rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
      });
    } else {
      templates.push({
        templateId: meta.templateId,
        version: 1,
        family: DAILY_FAMILIES.CHALLENGE_BRIDGE,
        titleKey: meta.titleKey,
        descriptionKey: meta.descriptionKey,
        source: DAILY_SOURCES.CHALLENGE_BRIDGE,
        bridgeTemplateId: entry.templateId,
        objectiveType: DAILY_OBJECTIVE_TYPES.DROPOFFS,
        controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
        allowsManual: true,
        learningKeyPolicy: DAILY_LEARNING_KEY_POLICIES.NONE,
        targets: meta.targets,
        zonePolicy: DAILY_ZONE_POLICIES.OPTIONAL,
        minRating: null,
        requireComfort: false,
        windowTicks: null,
        incidentBudget: 1,
        mixedProportion: null,
        rewardAmountMicroXp: DAILY_MISSION_XP_MICRO,
      });
    }
  }
  return templates;
}

export const DAILY_TEMPLATE_CATALOG = createDailyTemplateCatalog({
  schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
  catalogId: DAILY_TEMPLATE_CATALOG_VERSION,
  templates: buildDefaultRawTemplates(),
});

export const DAILY_TEMPLATES = DAILY_TEMPLATE_CATALOG.templates;

export function getDailyTemplate(templateId, catalog = DAILY_TEMPLATE_CATALOG) {
  if (typeof templateId !== 'string' || !catalog || !Array.isArray(catalog.templates)) return null;
  return catalog.templates.find((template) => template.templateId === templateId) ?? null;
}

/* -------------------------------------------------------------------------- */
/* Capability snapshot                                                        */
/* -------------------------------------------------------------------------- */

const CAPABILITY_SNAPSHOT_FIELDS = Object.freeze([
  'kind', 'schemaVersion', 'templateCatalogVersion', 'templateCatalogDigest',
  'controls', 'vehicleClasses', 'learningKeys', 'campaignCompleted', 'zones',
  'capabilities', 'capabilityGaps', 'excludedFamilies', 'excludedTemplates',
  'snapshotDigest',
]);
const CAPABILITY_INPUT_FIELDS = Object.freeze([
  'controls', 'vehicleClasses', 'learningKeys', 'campaignCompleted', 'zones',
]);

function normalizeStringList(raw, path, options) {
  if (!Array.isArray(raw)) {
    return refuse(options.invalidReason, { field: path });
  }
  if (raw.length > options.max) {
    return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: path });
  }
  const values = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!hasOwn(raw, index)) return refuse(options.invalidReason, { field: `${path}[${index}]` });
    const value = raw[index];
    if (!isBoundedId(value, options.maxLength ?? DAILY_LIMITS.zoneIdCodeUnits)) {
      return refuse(options.invalidReason, { field: `${path}[${index}]` });
    }
    if (seen.has(value)) return refuse(options.duplicateReason, { field: `${path}[${index}]` });
    seen.add(value);
    values.push(value);
  }
  values.sort(compareCodeUnits);
  return allow({ values });
}

function templateEligible(template, core) {
  if (template.controlRequirement === DAILY_CONTROL_REQUIREMENTS.MANUAL
    || template.controlRequirement === DAILY_CONTROL_REQUIREMENTS.AUTO
    || template.controlRequirement === DAILY_CONTROL_REQUIREMENTS.LEARNING) {
    if (!core.controls.includes(template.controlRequirement)) return false;
  }
  if (template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY) {
    if (!core.capabilities.learningMode || core.learningKeys.length === 0) return false;
  }
  return true;
}

function buildCapabilitySnapshotFromCore(raw, catalog) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, CAPABILITY_INPUT_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: allowed.field });
  const fields = inspected.fields;
  if (!fields.has('controls')) {
    return refuse(DAILY_REASONS.MISSING_FIELD, { field: 'controls' });
  }
  const rawControls = fields.get('controls');
  if (!Array.isArray(rawControls)) {
    return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'controls' });
  }
  const controls = [];
  const controlSeen = new Set();
  for (let index = 0; index < rawControls.length; index += 1) {
    const control = rawControls[index];
    if (typeof control !== 'string' || !CONTROLS_CLOSED.includes(control)) {
      return refuse(DAILY_REASONS.INVALID_CONTROL, { field: `controls[${index}]` });
    }
    if (controlSeen.has(control)) {
      return refuse(DAILY_REASONS.DUPLICATE_CONTROL, { field: `controls[${index}]` });
    }
    controlSeen.add(control);
    controls.push(control);
  }
  if (!controlSeen.has('MANUAL')) {
    return refuse(DAILY_REASONS.MANUAL_REQUIRED, { field: 'controls' });
  }
  controls.sort(compareCodeUnits);

  let vehicleClasses = [];
  if (fields.has('vehicleClasses') && fields.get('vehicleClasses') !== undefined) {
    const rawClasses = fields.get('vehicleClasses');
    if (!Array.isArray(rawClasses)) {
      return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'vehicleClasses' });
    }
    if (rawClasses.length > DAILY_LIMITS.maxVehicleClasses) {
      return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'vehicleClasses' });
    }
    const seen = new Set();
    for (let index = 0; index < rawClasses.length; index += 1) {
      const classId = rawClasses[index];
      if (typeof classId !== 'string' || !FLEET_CLASS_IDS.includes(classId)) {
        return refuse(DAILY_REASONS.INVALID_VEHICLE_CLASS, { field: `vehicleClasses[${index}]` });
      }
      if (seen.has(classId)) {
        return refuse(DAILY_REASONS.DUPLICATE_VEHICLE_CLASS, { field: `vehicleClasses[${index}]` });
      }
      seen.add(classId);
      vehicleClasses.push(classId);
    }
    vehicleClasses.sort(compareCodeUnits);
  }

  let learningKeys = [];
  if (fields.has('learningKeys') && fields.get('learningKeys') !== undefined) {
    const rawKeys = fields.get('learningKeys');
    if (!Array.isArray(rawKeys)) {
      return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'learningKeys' });
    }
    if (rawKeys.length > DAILY_LIMITS.maxLearningKeys) {
      return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'learningKeys' });
    }
    const seen = new Set();
    for (let index = 0; index < rawKeys.length; index += 1) {
      const key = rawKeys[index];
      if (typeof key !== 'string' || !isV1ParameterKey(key) || !isParameterImplemented(key)) {
        return refuse(DAILY_REASONS.INVALID_LEARNING_KEY, { field: `learningKeys[${index}]` });
      }
      if (seen.has(key)) {
        return refuse(DAILY_REASONS.DUPLICATE_LEARNING_KEY, { field: `learningKeys[${index}]` });
      }
      seen.add(key);
      learningKeys.push(key);
    }
    learningKeys.sort(compareCodeUnits);
  }

  let campaignCompleted = [];
  if (fields.has('campaignCompleted') && fields.get('campaignCompleted') !== undefined) {
    const normalized = normalizeStringList(fields.get('campaignCompleted'), 'campaignCompleted', {
      max: DAILY_LIMITS.maxCampaignIds,
      maxLength: 128,
      invalidReason: DAILY_REASONS.INVALID_CAMPAIGN_ID,
      duplicateReason: DAILY_REASONS.DUPLICATE_CAMPAIGN_ID,
    });
    if (!normalized.ok) return normalized;
    campaignCompleted = normalized.values;
  }
  let zones = [];
  if (fields.has('zones') && fields.get('zones') !== undefined) {
    const normalized = normalizeStringList(fields.get('zones'), 'zones', {
      max: DAILY_LIMITS.maxZones,
      maxLength: DAILY_LIMITS.zoneIdCodeUnits,
      invalidReason: DAILY_REASONS.INVALID_ZONE,
      duplicateReason: DAILY_REASONS.DUPLICATE_ZONE,
    });
    if (!normalized.ok) return normalized;
    zones = normalized.values;
  }

  const capabilities = {
    learningKeys: learningKeys.length > 0,
    learningMode: controls.includes('LEARNING'),
    campaignProgress: campaignCompleted.length > 0,
    zones: zones.length > 0,
  };
  const capabilityGaps = [];
  if (!capabilities.learningKeys) capabilityGaps.push(DAILY_CAPABILITY_GAPS.LEARNING_KEYS);
  if (!capabilities.learningMode) capabilityGaps.push(DAILY_CAPABILITY_GAPS.LEARNING_MODE);
  if (!capabilities.campaignProgress) capabilityGaps.push(DAILY_CAPABILITY_GAPS.CAMPAIGN_PROGRESS);
  if (!capabilities.zones) capabilityGaps.push(DAILY_CAPABILITY_GAPS.ZONES);

  const core = {
    controls,
    vehicleClasses,
    learningKeys,
    campaignCompleted,
    zones,
    capabilities,
  };
  const excludedTemplates = [];
  for (const template of catalog.templates) {
    if (!templateEligible(template, core)) excludedTemplates.push(template.templateId);
  }
  excludedTemplates.sort(compareCodeUnits);
  const excludedFamilies = [];
  for (const family of DAILY_FAMILY_IDS) {
    const familyTemplates = catalog.templates.filter((template) => template.family === family);
    if (familyTemplates.length > 0
      && familyTemplates.every((template) => excludedTemplates.includes(template.templateId))) {
      excludedFamilies.push(family);
    }
  }
  const payload = {
    kind: DAILY_CAPABILITY_SNAPSHOT_KIND,
    schemaVersion: 1,
    templateCatalogVersion: catalog.catalogId,
    templateCatalogDigest: catalog.digest,
    controls,
    vehicleClasses,
    learningKeys,
    campaignCompleted,
    zones,
    capabilities,
    capabilityGaps,
    excludedFamilies,
    excludedTemplates,
  };
  const snapshotDigest = fnv1a64Hex(canonicalStringify(payload));
  const snapshot = deepFreeze({ ...payload, snapshotDigest });
  return allow({ snapshot });
}

/**
 * Validate and normalize a capability snapshot input (or re-verify an already
 * built snapshot against the catalog). A snapshot without `MANUAL` is refused.
 */
export function validateDailyCapabilities(raw, options = {}) {
  const catalog = options.catalog ?? DAILY_TEMPLATE_CATALOG;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: inspected.field });
  }
  if (inspected.fields.has('kind') && inspected.fields.get('kind') === DAILY_CAPABILITY_SNAPSHOT_KIND) {
    const allowed = checkAllowedFields(inspected, CAPABILITY_SNAPSHOT_FIELDS);
    if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
    const required = checkRequiredFields(inspected, CAPABILITY_SNAPSHOT_FIELDS);
    if (!required.ok) return refuse(required.reason, { field: required.field });
    const fields = inspected.fields;
    if (fields.get('schemaVersion') !== 1) {
      return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'schemaVersion' });
    }
    if (fields.get('templateCatalogVersion') !== catalog.catalogId
      || fields.get('templateCatalogDigest') !== catalog.digest) {
      return refuse(DAILY_REASONS.CATALOG_MISMATCH, { field: 'templateCatalogDigest' });
    }
    const coreInput = {
      controls: fields.get('controls'),
      vehicleClasses: fields.get('vehicleClasses'),
      learningKeys: fields.get('learningKeys'),
      campaignCompleted: fields.get('campaignCompleted'),
      zones: fields.get('zones'),
    };
    const rebuilt = buildCapabilitySnapshotFromCore(coreInput, catalog);
    if (!rebuilt.ok) return rebuilt;
    if (canonicalStringify(rebuilt.snapshot) !== canonicalStringify(raw)) {
      return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: 'snapshotDigest' });
    }
    return rebuilt;
  }
  return buildCapabilitySnapshotFromCore(raw, catalog);
}

export function createDailyCapabilitySnapshot(raw, options = {}) {
  const result = validateDailyCapabilities(raw, options);
  if (!result.ok) {
    throwDaily('invalid daily capability snapshot', result.reason, result.field);
  }
  return result.snapshot;
}

function listDiff(previous, next) {
  const prevSet = new Set(previous);
  const nextSet = new Set(next);
  return {
    added: next.filter((value) => !prevSet.has(value)),
    removed: previous.filter((value) => !nextSet.has(value)),
  };
}

function diffCapabilitySnapshots(previous, next) {
  const changes = {
    controls: listDiff(previous.controls, next.controls),
    vehicleClasses: listDiff(previous.vehicleClasses, next.vehicleClasses),
    learningKeys: listDiff(previous.learningKeys, next.learningKeys),
    campaignCompleted: listDiff(previous.campaignCompleted, next.campaignCompleted),
    zones: listDiff(previous.zones, next.zones),
  };
  const capabilitiesChanged = Object.keys(previous.capabilities)
    .some((key) => previous.capabilities[key] !== next.capabilities[key]);
  const changed = capabilitiesChanged
    || Object.values(changes).some((change) => change.added.length > 0 || change.removed.length > 0);
  return deepFreeze({
    drifted: changed,
    changes,
    gapsAdded: next.capabilityGaps.filter((gap) => !previous.capabilityGaps.includes(gap)),
    gapsRemoved: previous.capabilityGaps.filter((gap) => !next.capabilityGaps.includes(gap)),
    newlyExcludedTemplates: next.excludedTemplates.filter((id) => !previous.excludedTemplates.includes(id)),
    newlyEligibleTemplates: previous.excludedTemplates.filter((id) => !next.excludedTemplates.includes(id)),
  });
}

/* -------------------------------------------------------------------------- */
/* Daily set validation and deterministic generator                           */
/* -------------------------------------------------------------------------- */

const OBJECTIVE_FIELDS = Object.freeze([
  'type', 'target', 'threshold', 'zone', 'controlRequirement', 'learningKey',
  'allowsManual', 'minRating', 'requireComfort', 'windowTicks', 'incidentBudget',
  'mixedProportion',
]);
const INSTANCE_FIELDS = Object.freeze([
  'instanceId', 'slot', 'templateId', 'templateVersion', 'family', 'source',
  'bridgeTemplateId', 'missionId', 'definitionVersion', 'titleKey',
  'descriptionKey', 'objectiveType', 'target', 'controlRequirement',
  'allowsManual', 'learningKey', 'zone', 'objective', 'reward', 'fallback',
  'fallbackReason',
]);
const SET_FIELDS = Object.freeze([
  'kind', 'schemaVersion', 'playerId', 'dailyDate', 'calendarTimeZone',
  'utcOffsetMinutes', 'dayStartMs', 'dayLengthMs', 'declaredDayLengthMs',
  'expiresAt', 'calendarSupported', 'transitionReason', 'generatorVersion',
  'templateCatalogVersion', 'templateCatalogDigest', 'generationHash', 'seed',
  'generatedAt', 'capabilitySnapshot', 'enabledManualMissionCount',
  'fallbacks', 'fallbackCount', 'distinctFromPrevious', 'attemptsUsed',
  'selectionKey', 'signature', 'instances',
]);
const REWARD_DESC_FIELDS = Object.freeze(['rewardId', 'type', 'amountMicroXp']);
const FALLBACK_FIELDS = Object.freeze(['slot', 'templateId', 'family', 'target', 'zone', 'reason']);

function objectiveSelectionKey(instance) {
  const objective = instance.objective;
  return {
    slot: instance.slot,
    templateId: instance.templateId,
    objective: {
      type: objective.type,
      target: objective.target,
      zone: objective.zone,
      controlRequirement: objective.controlRequirement,
      learningKey: objective.learningKey,
      minRating: objective.minRating,
      requireComfort: objective.requireComfort,
      windowTicks: objective.windowTicks,
      incidentBudget: objective.incidentBudget,
      mixedProportion: objective.mixedProportion,
    },
  };
}

function computeSelectionKey(instances) {
  return fnv1a64Hex(canonicalStringify(instances.map(objectiveSelectionKey)));
}

function computeSetSignature(set) {
  return fnv1a64Hex(canonicalStringify({
    dailyDate: set.dailyDate,
    calendarTimeZone: set.calendarTimeZone,
    utcOffsetMinutes: set.utcOffsetMinutes,
    dayStartMs: set.dayStartMs,
    dayLengthMs: set.dayLengthMs,
    declaredDayLengthMs: set.declaredDayLengthMs,
    expiresAt: set.expiresAt,
    calendarSupported: set.calendarSupported,
    generatorVersion: set.generatorVersion,
    templateCatalogVersion: set.templateCatalogVersion,
    templateCatalogDigest: set.templateCatalogDigest,
    generationHash: set.generationHash,
    seed: set.seed,
    generatedAt: set.generatedAt,
    capabilitySnapshotDigest: set.capabilitySnapshot.snapshotDigest,
    enabledManualMissionCount: set.enabledManualMissionCount,
    fallbackCount: set.fallbackCount,
    distinctFromPrevious: set.distinctFromPrevious,
    attemptsUsed: set.attemptsUsed,
    selectionKey: set.selectionKey,
    instances: set.instances,
  }));
}

function validateObjectiveShape(raw, path, template, snapshot, catalog) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: path });
  const allowed = checkAllowedFields(inspected, OBJECTIVE_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.${allowed.field}` });
  const required = checkRequiredFields(inspected, OBJECTIVE_FIELDS);
  if (!required.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.${required.field}` });
  const fields = inspected.fields;
  const objective = {
    type: fields.get('type'),
    target: fields.get('target'),
    threshold: fields.get('threshold'),
    zone: fields.get('zone'),
    controlRequirement: fields.get('controlRequirement'),
    learningKey: fields.get('learningKey'),
    allowsManual: fields.get('allowsManual'),
    minRating: fields.get('minRating'),
    requireComfort: fields.get('requireComfort'),
    windowTicks: fields.get('windowTicks'),
    incidentBudget: fields.get('incidentBudget'),
    mixedProportion: fields.get('mixedProportion'),
  };
  if (objective.type !== template.objectiveType) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.type` });
  }
  if (!isPositiveSafeInteger(objective.target) || !template.targets.includes(objective.target)) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.target` });
  }
  if (objective.threshold !== null) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.threshold` });
  }
  if (objective.zone !== null && !isBoundedId(objective.zone, DAILY_LIMITS.zoneIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.zone` });
  }
  if (template.zonePolicy === DAILY_ZONE_POLICIES.NONE && objective.zone !== null) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.zone` });
  }
  if (objective.zone !== null && !snapshot.zones.includes(objective.zone)) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.zone` });
  }
  if (objective.controlRequirement !== template.controlRequirement) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.controlRequirement` });
  }
  if (template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.NONE) {
    if (objective.learningKey !== null) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.learningKey` });
    }
  } else if (typeof objective.learningKey !== 'string'
    || !isV1ParameterKey(objective.learningKey)
    || !isParameterImplemented(objective.learningKey)
    || !snapshot.learningKeys.includes(objective.learningKey)
    || !snapshot.controls.includes('LEARNING')) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.learningKey` });
  }
  if (objective.allowsManual !== template.allowsManual) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.allowsManual` });
  }
  if (objective.minRating !== template.minRating
    || objective.requireComfort !== template.requireComfort
    || objective.windowTicks !== template.windowTicks
    || objective.incidentBudget !== template.incidentBudget
    || objective.mixedProportion !== template.mixedProportion) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: path });
  }
  if (template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY
    && !catalog.templates.some((entry) => entry.templateId === template.templateId)) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: path });
  }
  return allow({
    objective: deepFreeze({
      type: objective.type,
      target: objective.target,
      threshold: null,
      zone: objective.zone,
      controlRequirement: objective.controlRequirement,
      learningKey: objective.learningKey,
      allowsManual: objective.allowsManual,
      minRating: objective.minRating,
      requireComfort: objective.requireComfort,
      windowTicks: objective.windowTicks,
      incidentBudget: objective.incidentBudget,
      mixedProportion: objective.mixedProportion,
    }),
  });
}

/**
 * Verify a DailyMissionSet against its catalog, capability snapshot, computed
 * hashes and derivations. Returns `{ ok, reason, field?, set? }`.
 */
export function validateDailySet(raw, options = {}) {
  const catalog = options.catalog ?? DAILY_TEMPLATE_CATALOG;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, SET_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.UNKNOWN_FIELD, { field: allowed.field });
  const required = checkRequiredFields(inspected, SET_FIELDS);
  if (!required.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: required.field });
  const fields = inspected.fields;
  if (fields.get('kind') !== DAILY_SET_KIND) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'kind' });
  }
  if (fields.get('schemaVersion') !== DAILY_SET_SCHEMA_VERSION) {
    return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'schemaVersion' });
  }
  const playerId = fields.get('playerId');
  if (!isBoundedId(playerId, DAILY_LIMITS.playerIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_PLAYER_ID, { field: 'playerId' });
  }
  if (options.expectedPlayerId !== undefined && playerId !== options.expectedPlayerId) {
    return refuse(DAILY_REASONS.PLAYER_MISMATCH, { field: 'playerId' });
  }
  const dailyDate = fields.get('dailyDate');
  const dateParsed = parseLocalDateResult(dailyDate);
  if (!dateParsed.ok) return refuse(DAILY_REASONS.INVALID_LOCAL_DATE, { field: 'dailyDate' });
  const timeZoneCheck = validateTimeZone(fields.get('calendarTimeZone'), 'calendarTimeZone');
  if (!timeZoneCheck.ok) return refuse(timeZoneCheck.reason, { field: 'calendarTimeZone' });
  const utcOffsetMinutes = fields.get('utcOffsetMinutes');
  if (!Number.isSafeInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
    return refuse(DAILY_REASONS.INVALID_OFFSET, { field: 'utcOffsetMinutes' });
  }
  const dayStartMs = fields.get('dayStartMs');
  if (!isNonNegativeSafeInteger(dayStartMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_START, { field: 'dayStartMs' });
  }
  if (localDateFromEpochMs(dayStartMs, utcOffsetMinutes) !== dailyDate) {
    return refuse(DAILY_REASONS.LOCAL_DATE_MISMATCH, { field: 'dailyDate' });
  }
  const declaredDayLengthMs = fields.get('declaredDayLengthMs');
  if (!isPositiveSafeInteger(declaredDayLengthMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_LENGTH, { field: 'declaredDayLengthMs' });
  }
  const expectedSupported = DAILY_SUPPORTED_DAY_LENGTHS_MS.includes(declaredDayLengthMs);
  const expectedDayLength = expectedSupported ? declaredDayLengthMs : DAILY_MAX_DAY_MS;
  const dayLengthMs = fields.get('dayLengthMs');
  const calendarSupported = fields.get('calendarSupported');
  const transitionReason = fields.get('transitionReason');
  if (dayLengthMs !== expectedDayLength
    || calendarSupported !== expectedSupported
    || transitionReason !== (expectedSupported ? null : 'UNSUPPORTED_DAY_LENGTH')) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'dayLengthMs' });
  }
  const expiresAt = fields.get('expiresAt');
  if (expiresAt !== dayStartMs + dayLengthMs) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'expiresAt' });
  }
  const generatorVersion = fields.get('generatorVersion');
  const templateCatalogVersion = fields.get('templateCatalogVersion');
  if (!isBoundedId(generatorVersion, DAILY_LIMITS.templateIdCodeUnits)
    || !isBoundedId(templateCatalogVersion, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_VERSION, { field: 'generatorVersion' });
  }
  if (options.expectedGeneratorVersion !== undefined
    && generatorVersion !== options.expectedGeneratorVersion) {
    return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'generatorVersion' });
  }
  if (templateCatalogVersion !== catalog.catalogId
    || fields.get('templateCatalogDigest') !== catalog.digest) {
    return refuse(DAILY_REASONS.CATALOG_MISMATCH, { field: 'templateCatalogDigest' });
  }
  if (options.expectedTemplateCatalogVersion !== undefined
    && templateCatalogVersion !== options.expectedTemplateCatalogVersion) {
    return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'templateCatalogVersion' });
  }
  const generationHash = fields.get('generationHash');
  const expectedHash = dailyGenerationHash(playerId, dailyDate, generatorVersion, templateCatalogVersion);
  if (generationHash !== expectedHash) {
    return refuse(DAILY_REASONS.INVALID_GENERATION_HASH, { field: 'generationHash' });
  }
  const seed = fields.get('seed');
  if (!isNonNegativeSafeInteger(seed) || seed > 0xffffffff
    || seed !== dailySeedFor(playerId, dailyDate, generatorVersion, templateCatalogVersion)) {
    return refuse(DAILY_REASONS.INVALID_GENERATION_HASH, { field: 'seed' });
  }
  const generatedAt = fields.get('generatedAt');
  if (!isNonNegativeSafeInteger(generatedAt) || generatedAt < dayStartMs || generatedAt >= expiresAt) {
    return refuse(DAILY_REASONS.INVALID_TIMESTAMP, { field: 'generatedAt' });
  }
  const capResult = validateDailyCapabilities(fields.get('capabilitySnapshot'), { catalog });
  if (!capResult.ok) {
    return refuse(DAILY_REASONS.INVALID_CAPABILITIES, { field: `capabilitySnapshot.${capResult.field ?? ''}`.replace(/\.$/, '') });
  }
  const snapshot = capResult.snapshot;
  if (snapshot.templateCatalogVersion !== templateCatalogVersion
    || snapshot.templateCatalogDigest !== catalog.digest) {
    return refuse(DAILY_REASONS.CATALOG_MISMATCH, { field: 'capabilitySnapshot' });
  }
  const rawInstances = fields.get('instances');
  if (!Array.isArray(rawInstances) || rawInstances.length !== DAILY_SLOTS) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'instances' });
  }
  const instances = [];
  const seenInstanceIds = new Set();
  const seenCombos = new Set();
  const seenSlots = new Set();
  const usedFamilies = new Set();
  let manualCount = 0;
  let fallbackCount = 0;
  for (let index = 0; index < rawInstances.length; index += 1) {
    if (!hasOwn(rawInstances, index)) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `instances[${index}]` });
    }
    const path = `instances[${index}]`;
    const instInspected = inspectPlainRecord(rawInstances[index]);
    if (!instInspected.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: path });
    const instAllowed = checkAllowedFields(instInspected, INSTANCE_FIELDS);
    if (!instAllowed.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.${instAllowed.field}` });
    const instRequired = checkRequiredFields(instInspected, INSTANCE_FIELDS);
    if (!instRequired.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.${instRequired.field}` });
    const inst = instInspected.fields;
    const slot = inst.get('slot');
    if (!isPositiveSafeInteger(slot) || slot > DAILY_SLOTS || seenSlots.has(slot)) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.slot` });
    }
    seenSlots.add(slot);
    if (slot !== index + 1) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.slot` });
    }
    const instanceId = inst.get('instanceId');
    if (!isBoundedId(instanceId, DAILY_LIMITS.identityCodeUnits)
      || seenInstanceIds.has(instanceId)) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.instanceId` });
    }
    seenInstanceIds.add(instanceId);
    const templateId = inst.get('templateId');
    const template = getDailyTemplate(templateId, catalog);
    if (!template) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.templateId` });
    }
    if (inst.get('templateVersion') !== template.version
      || inst.get('family') !== template.family
      || inst.get('titleKey') !== template.titleKey
      || inst.get('descriptionKey') !== template.descriptionKey
      || inst.get('source') !== template.source
      || inst.get('bridgeTemplateId') !== template.bridgeTemplateId
      || inst.get('missionId') !== template.templateId
      || inst.get('definitionVersion') !== template.version
      || inst.get('objectiveType') !== template.objectiveType) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.templateId` });
    }
    const expectedInstanceId = dailyMissionInstanceId(
      playerId, dailyDate, slot, templateId, generatorVersion, templateCatalogVersion,
    );
    if (instanceId !== expectedInstanceId) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.instanceId` });
    }
    const objectiveParsed = validateObjectiveShape(inst.get('objective'), `${path}.objective`, template, snapshot, catalog);
    if (!objectiveParsed.ok) return objectiveParsed;
    const objective = objectiveParsed.objective;
    if (inst.get('target') !== objective.target
      || inst.get('controlRequirement') !== objective.controlRequirement
      || inst.get('allowsManual') !== objective.allowsManual
      || inst.get('learningKey') !== objective.learningKey
      || inst.get('zone') !== objective.zone) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.objective` });
    }
    const rewardInspected = inspectPlainRecord(inst.get('reward'));
    if (!rewardInspected.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.reward` });
    const rewardAllowed = checkAllowedFields(rewardInspected, REWARD_DESC_FIELDS);
    if (!rewardAllowed.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.reward.${rewardAllowed.field}` });
    const rewardRequired = checkRequiredFields(rewardInspected, REWARD_DESC_FIELDS);
    if (!rewardRequired.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.reward.${rewardRequired.field}` });
    if (rewardInspected.fields.get('rewardId') !== 'xp'
      || rewardInspected.fields.get('type') !== 'XP'
      || rewardInspected.fields.get('amountMicroXp') !== template.rewardAmountMicroXp) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.reward` });
    }
    if (templateEligible(template, snapshot) === false) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.templateId` });
    }
    const combo = `${template.family}|${objective.target}|${objective.zone === null ? 'null' : objective.zone}`;
    if (seenCombos.has(combo)) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.objective` });
    }
    seenCombos.add(combo);
    const fallback = inst.get('fallback');
    const fallbackReason = inst.get('fallbackReason');
    if (typeof fallback !== 'boolean') {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.fallback` });
    }
    if (slot === 1 && fallback) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.fallback` });
    }
    if (fallback) {
      if (fallbackReason !== 'INSUFFICIENT_FAMILIES' || !usedFamilies.has(template.family)) {
        return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.fallback` });
      }
      fallbackCount += 1;
    } else if (fallbackReason !== null) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.fallbackReason` });
    }
    if (usedFamilies.has(template.family) && !fallback) {
      return refuse(DAILY_REASONS.INVALID_SET, { field: `${path}.fallback` });
    }
    usedFamilies.add(template.family);
    if (template.allowsManual && template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.NONE
      && objective.learningKey === null) {
      manualCount += 1;
    }
    instances.push(deepFreeze({
      instanceId,
      slot,
      templateId,
      templateVersion: template.version,
      family: template.family,
      source: template.source,
      bridgeTemplateId: template.bridgeTemplateId,
      missionId: template.templateId,
      definitionVersion: template.version,
      titleKey: template.titleKey,
      descriptionKey: template.descriptionKey,
      objectiveType: template.objectiveType,
      target: objective.target,
      controlRequirement: objective.controlRequirement,
      allowsManual: objective.allowsManual,
      learningKey: objective.learningKey,
      zone: objective.zone,
      objective,
      reward: deepFreeze({
        rewardId: 'xp',
        type: 'XP',
        amountMicroXp: template.rewardAmountMicroXp,
      }),
      fallback,
      fallbackReason,
    }));
  }
  if (manualCount < 1) {
    return refuse(DAILY_REASONS.NO_MANUAL_TEMPLATE, { field: 'instances' });
  }
  if (fields.get('enabledManualMissionCount') !== manualCount) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'enabledManualMissionCount' });
  }
  if (fields.get('fallbackCount') !== fallbackCount) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'fallbackCount' });
  }
  const rawFallbacks = fields.get('fallbacks');
  if (!Array.isArray(rawFallbacks) || rawFallbacks.length !== fallbackCount) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'fallbacks' });
  }
  for (let index = 0; index < rawFallbacks.length; index += 1) {
    const fallbackInspected = inspectPlainRecord(rawFallbacks[index]);
    if (!fallbackInspected.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `fallbacks[${index}]` });
    const fallbackAllowed = checkAllowedFields(fallbackInspected, FALLBACK_FIELDS);
    if (!fallbackAllowed.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `fallbacks[${index}].${fallbackAllowed.field}` });
    const fallbackRequired = checkRequiredFields(fallbackInspected, FALLBACK_FIELDS);
    if (!fallbackRequired.ok) return refuse(DAILY_REASONS.INVALID_SET, { field: `fallbacks[${index}].${fallbackRequired.field}` });
  }
  const expectedFallbacks = instances.filter((instance) => instance.fallback).map((instance) => ({
    slot: instance.slot,
    templateId: instance.templateId,
    family: instance.family,
    target: instance.target,
    zone: instance.zone,
    reason: 'INSUFFICIENT_FAMILIES',
  }));
  if (canonicalStringify(rawFallbacks) !== canonicalStringify(expectedFallbacks)) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'fallbacks' });
  }
  const distinctFromPrevious = fields.get('distinctFromPrevious');
  if (typeof distinctFromPrevious !== 'boolean') {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'distinctFromPrevious' });
  }
  const attemptsUsed = fields.get('attemptsUsed');
  if (!isPositiveSafeInteger(attemptsUsed) || attemptsUsed > DAILY_MAX_GENERATION_ATTEMPTS) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'attemptsUsed' });
  }
  if (distinctFromPrevious === false && attemptsUsed !== DAILY_MAX_GENERATION_ATTEMPTS) {
    return refuse(DAILY_REASONS.INVALID_SET, { field: 'attemptsUsed' });
  }
  const selectionKey = fields.get('selectionKey');
  if (selectionKey !== computeSelectionKey(instances)) {
    return refuse(DAILY_REASONS.INVALID_SIGNATURE, { field: 'selectionKey' });
  }
  const set = deepFreeze({
    kind: DAILY_SET_KIND,
    schemaVersion: DAILY_SET_SCHEMA_VERSION,
    playerId,
    dailyDate,
    calendarTimeZone: timeZoneCheck.value,
    utcOffsetMinutes,
    dayStartMs,
    dayLengthMs,
    declaredDayLengthMs,
    expiresAt,
    calendarSupported,
    transitionReason,
    generatorVersion,
    templateCatalogVersion,
    templateCatalogDigest: catalog.digest,
    generationHash,
    seed,
    generatedAt,
    capabilitySnapshot: snapshot,
    enabledManualMissionCount: manualCount,
    fallbacks: deepFreeze(expectedFallbacks),
    fallbackCount,
    distinctFromPrevious,
    attemptsUsed,
    selectionKey,
    signature: fields.get('signature'),
    instances: Object.freeze(instances),
  });
  const computedSignature = computeSetSignature(set);
  if (set.signature !== computedSignature) {
    return refuse(DAILY_REASONS.INVALID_SIGNATURE, { field: 'signature' });
  }
  return allow({ set });
}

function buildGenerationOptions(catalog, snapshot, seed, attempt) {
  const options = [];
  for (const template of catalog.templates) {
    if (!templateEligible(template, snapshot)) continue;
    let learningKey = null;
    if (template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.IMPLEMENTED_KEY) {
      const draw = randomUint32(seed, `daily-learning-key:${template.templateId}`, attempt);
      learningKey = snapshot.learningKeys[draw % snapshot.learningKeys.length];
    }
    const zoneChoices = template.zonePolicy === DAILY_ZONE_POLICIES.OPTIONAL
      ? [null, ...snapshot.zones]
      : [null];
    for (const target of template.targets) {
      for (const zone of zoneChoices) {
        const zoneKey = zone === null ? 'null' : zone;
        const comboKey = `${template.templateId}|${target}|${zoneKey}|${learningKey ?? 'null'}`;
        const familyCombo = `${template.family}|${target}|${zoneKey}`;
        const rank = randomUint32(seed, `daily-option:${template.templateId}:${target}:${zoneKey}`, attempt);
        options.push({
          template,
          target,
          zone,
          learningKey,
          comboKey,
          familyCombo,
          rank,
          family: template.family,
          allowsManual: template.allowsManual,
        });
      }
    }
  }
  options.sort((a, b) => (a.rank - b.rank) || compareCodeUnits(a.comboKey, b.comboKey));
  return options;
}

function selectAttempt(options, seed, attempt) {
  void seed;
  void attempt;
  const manualOptions = options.filter((option) => option.allowsManual
    && option.template.learningKeyPolicy === DAILY_LEARNING_KEY_POLICIES.NONE);
  if (manualOptions.length === 0) {
    return refuse(DAILY_REASONS.MANUAL_TEMPLATE_UNAVAILABLE);
  }
  const selected = [];
  const usedFamilies = new Set();
  const usedFamilyCombos = new Set();
  const first = manualOptions[0];
  selected.push({ ...first, fallback: false, fallbackReason: null });
  usedFamilies.add(first.family);
  usedFamilyCombos.add(first.familyCombo);
  for (let slot = 2; slot <= DAILY_SLOTS; slot += 1) {
    let pool = options.filter((option) => !usedFamilyCombos.has(option.familyCombo)
      && !usedFamilies.has(option.family));
    let fallback = false;
    if (pool.length === 0) {
      pool = options.filter((option) => !usedFamilyCombos.has(option.familyCombo));
      fallback = true;
    }
    if (pool.length === 0) {
      return refuse(DAILY_REASONS.INSUFFICIENT_OPTIONS);
    }
    const next = pool[0];
    selected.push({ ...next, fallback, fallbackReason: fallback ? 'INSUFFICIENT_FAMILIES' : null });
    usedFamilies.add(next.family);
    usedFamilyCombos.add(next.familyCombo);
    void slot;
  }
  return allow({ selected, fallbackCount: selected.filter((entry) => entry.fallback).length });
}

function generateFromNormalized(input) {
  const {
    playerId, day, snapshot, generatedAtMs, previousSet, catalog,
    generatorVersion, templateCatalogVersion,
  } = input;
  if (previousSet && validateDailySet(previousSet, { catalog, expectedPlayerId: playerId }).ok === false) {
    return refuse(DAILY_REASONS.SET_MISMATCH, { field: 'previousSet' });
  }
  const eligibleCount = catalog.templates.filter((template) => templateEligible(template, snapshot)).length;
  if (eligibleCount === 0) {
    return refuse(DAILY_REASONS.NO_ELIGIBLE_TEMPLATES);
  }
  const seed = dailySeedFor(playerId, day.localDate, generatorVersion, templateCatalogVersion);
  const generationHash = dailyGenerationHash(playerId, day.localDate, generatorVersion, templateCatalogVersion);
  const previousKey = previousSet ? previousSet.selectionKey : null;
  let chosen = null;
  let attemptsUsed = 0;
  let distinctFromPrevious = true;
  for (let attempt = 0; attempt < DAILY_MAX_GENERATION_ATTEMPTS; attempt += 1) {
    attemptsUsed = attempt + 1;
    const options = buildGenerationOptions(catalog, snapshot, seed, attempt);
    const result = selectAttempt(options, seed, attempt);
    if (!result.ok) return result;
    const selectionKey = computeSelectionKey(result.selected.map((option, index) => ({
      slot: index + 1,
      templateId: option.template.templateId,
      objective: {
        type: option.template.objectiveType,
        target: option.target,
        zone: option.zone,
        controlRequirement: option.template.controlRequirement,
        learningKey: option.learningKey,
        minRating: option.template.minRating,
        requireComfort: option.template.requireComfort,
        windowTicks: option.template.windowTicks,
        incidentBudget: option.template.incidentBudget,
        mixedProportion: option.template.mixedProportion,
      },
    })));
    chosen = { result, selectionKey };
    if (previousKey === null || selectionKey !== previousKey) {
      distinctFromPrevious = true;
      break;
    }
    distinctFromPrevious = false;
  }
  if (previousKey !== null && chosen && chosen.selectionKey !== previousKey) {
    distinctFromPrevious = true;
  }
  const instances = chosen.result.selected.map((option, index) => {
    const slot = index + 1;
    const template = option.template;
    const instanceId = dailyMissionInstanceId(
      playerId, day.localDate, slot, template.templateId, generatorVersion, templateCatalogVersion,
    );
    const objective = deepFreeze({
      type: template.objectiveType,
      target: option.target,
      threshold: null,
      zone: option.zone,
      controlRequirement: template.controlRequirement,
      learningKey: option.learningKey,
      allowsManual: template.allowsManual,
      minRating: template.minRating,
      requireComfort: template.requireComfort,
      windowTicks: template.windowTicks,
      incidentBudget: template.incidentBudget,
      mixedProportion: template.mixedProportion,
    });
    return deepFreeze({
      instanceId,
      slot,
      templateId: template.templateId,
      templateVersion: template.version,
      family: template.family,
      source: template.source,
      bridgeTemplateId: template.bridgeTemplateId,
      missionId: template.templateId,
      definitionVersion: template.version,
      titleKey: template.titleKey,
      descriptionKey: template.descriptionKey,
      objectiveType: template.objectiveType,
      target: objective.target,
      controlRequirement: objective.controlRequirement,
      allowsManual: objective.allowsManual,
      learningKey: objective.learningKey,
      zone: objective.zone,
      objective,
      reward: deepFreeze({
        rewardId: 'xp',
        type: 'XP',
        amountMicroXp: template.rewardAmountMicroXp,
      }),
      fallback: option.fallback,
      fallbackReason: option.fallbackReason,
    });
  });
  const fallbacks = instances.filter((instance) => instance.fallback).map((instance) => ({
    slot: instance.slot,
    templateId: instance.templateId,
    family: instance.family,
    target: instance.target,
    zone: instance.zone,
    reason: 'INSUFFICIENT_FAMILIES',
  }));
  const manualCount = instances.filter((instance) => instance.allowsManual
    && instance.objective.learningKey === null).length;
  if (manualCount < 1) {
    return refuse(DAILY_REASONS.NO_MANUAL_TEMPLATE);
  }
  const selectionKey = chosen.selectionKey;
  const baseSet = deepFreeze({
    kind: DAILY_SET_KIND,
    schemaVersion: DAILY_SET_SCHEMA_VERSION,
    playerId,
    dailyDate: day.localDate,
    calendarTimeZone: day.timeZone,
    utcOffsetMinutes: day.utcOffsetMinutes,
    dayStartMs: day.dayStartMs,
    dayLengthMs: day.dayLengthMs,
    declaredDayLengthMs: day.declaredDayLengthMs,
    expiresAt: day.expiresAtMs,
    calendarSupported: day.supported,
    transitionReason: day.transitionReason,
    generatorVersion,
    templateCatalogVersion,
    templateCatalogDigest: catalog.digest,
    generationHash,
    seed,
    generatedAt: generatedAtMs,
    capabilitySnapshot: snapshot,
    enabledManualMissionCount: manualCount,
    fallbacks: deepFreeze(fallbacks),
    fallbackCount: fallbacks.length,
    distinctFromPrevious,
    attemptsUsed,
    selectionKey,
    signature: '0'.repeat(16),
    instances: Object.freeze(instances),
  });
  const signature = computeSetSignature(baseSet);
  const set = deepFreeze({ ...baseSet, signature });
  const validation = validateDailySet(set, { catalog });
  if (!validation.ok) return validation;
  return allow({ set: validation.set });
}

/**
 * Pure deterministic daily set generation from `(playerId, day, capabilities,
 * versions)`. Returns the frozen validated DailyMissionSet or throws
 * `DailyValidationError`.
 */
export function validateDailyGeneration(input) {
  const inspected = inspectPlainRecord(input);
  if (!inspected.ok) return refuse(inspected.reason, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, [
    'playerId', 'day', 'capabilities', 'generatedAtMs', 'previousSet',
    'catalog', 'generatorVersion', 'templateCatalogVersion',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
  const required = checkRequiredFields(inspected, ['playerId', 'day', 'capabilities']);
  if (!required.ok) return refuse(required.reason, { field: required.field });
  const fields = inspected.fields;
  const playerId = fields.get('playerId');
  if (!isBoundedId(playerId, DAILY_LIMITS.playerIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_PLAYER_ID, { field: 'playerId' });
  }
  const catalog = fields.has('catalog') ? fields.get('catalog') : DAILY_TEMPLATE_CATALOG;
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.templates)
    || typeof catalog.catalogId !== 'string' || typeof catalog.digest !== 'string') {
    return refuse(DAILY_REASONS.INVALID_CATALOG, { field: 'catalog' });
  }
  const generatorVersion = fields.has('generatorVersion') ? fields.get('generatorVersion') : DAILY_GENERATOR_VERSION;
  if (!isBoundedId(generatorVersion, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_VERSION, { field: 'generatorVersion' });
  }
  let templateCatalogVersion = fields.has('templateCatalogVersion')
    ? fields.get('templateCatalogVersion')
    : catalog.catalogId;
  if (!isBoundedId(templateCatalogVersion, DAILY_LIMITS.templateIdCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_VERSION, { field: 'templateCatalogVersion' });
  }
  if (templateCatalogVersion !== catalog.catalogId) {
    return refuse(DAILY_REASONS.CATALOG_MISMATCH, { field: 'templateCatalogVersion' });
  }
  const dayResult = validateDailyDay(fields.get('day'));
  if (!dayResult.ok) return dayResult;
  const day = dayResult.day;
  let generatedAtMs = fields.has('generatedAtMs') ? fields.get('generatedAtMs') : dayResult.observedAtMs;
  if (generatedAtMs === null || generatedAtMs === undefined) generatedAtMs = day.dayStartMs;
  if (!isNonNegativeSafeInteger(generatedAtMs)) {
    return refuse(DAILY_REASONS.INVALID_TIMESTAMP, { field: 'generatedAtMs' });
  }
  if (generatedAtMs < day.dayStartMs) {
    return refuse(DAILY_REASONS.OBSERVED_BEFORE_DAY, { field: 'generatedAtMs' });
  }
  if (generatedAtMs >= day.expiresAtMs) {
    return refuse(DAILY_REASONS.OBSERVED_AFTER_DAY, { field: 'generatedAtMs' });
  }
  const capResult = validateDailyCapabilities(fields.get('capabilities'), { catalog });
  if (!capResult.ok) return capResult;
  let previousSet = null;
  if (fields.has('previousSet') && fields.get('previousSet') !== null) {
    previousSet = fields.get('previousSet');
    const prevValidation = validateDailySet(previousSet, { catalog, expectedPlayerId: playerId });
    if (!prevValidation.ok) return prevValidation;
  }
  return generateFromNormalized({
    playerId,
    day,
    snapshot: capResult.snapshot,
    generatedAtMs,
    previousSet,
    catalog,
    generatorVersion,
    templateCatalogVersion,
  });
}

export function generateDailySet(input) {
  const result = validateDailyGeneration(input);
  if (!result.ok) {
    throwDaily('invalid daily generation input', result.reason, result.field);
  }
  return result.set;
}

/* -------------------------------------------------------------------------- */
/* Calendar advance                                                           */
/* -------------------------------------------------------------------------- */

const CALENDAR_DAY_FIELDS = Object.freeze([
  'timeZone', 'localDate', 'dayOrdinal', 'dayStartMs', 'dayLengthMs',
  'declaredDayLengthMs', 'expiresAtMs', 'utcOffsetMinutes', 'supported',
  'transitionReason',
]);
const CALENDAR_FIELDS = Object.freeze([
  'schemaVersion', 'timeZone', 'highestObservedDate', 'activeDate', 'day',
]);

function validateNormalizedCalendarDay(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, CALENDAR_DAY_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: allowed.field });
  const required = checkRequiredFields(inspected, CALENDAR_DAY_FIELDS);
  if (!required.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: required.field });
  const fields = inspected.fields;
  const timeZoneCheck = validateTimeZone(fields.get('timeZone'));
  if (!timeZoneCheck.ok) return refuse(timeZoneCheck.reason, { field: 'timeZone' });
  const localDate = fields.get('localDate');
  const dateParsed = parseLocalDateResult(localDate);
  if (!dateParsed.ok) return refuse(DAILY_REASONS.INVALID_LOCAL_DATE, { field: 'localDate' });
  if (fields.get('dayOrdinal') !== dateParsed.ordinal) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'dayOrdinal' });
  }
  const dayStartMs = fields.get('dayStartMs');
  if (!isNonNegativeSafeInteger(dayStartMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_START, { field: 'dayStartMs' });
  }
  const declaredDayLengthMs = fields.get('declaredDayLengthMs');
  if (!isPositiveSafeInteger(declaredDayLengthMs)) {
    return refuse(DAILY_REASONS.INVALID_DAY_LENGTH, { field: 'declaredDayLengthMs' });
  }
  const supported = DAILY_SUPPORTED_DAY_LENGTHS_MS.includes(declaredDayLengthMs);
  const dayLengthMs = fields.get('dayLengthMs');
  if (dayLengthMs !== (supported ? declaredDayLengthMs : DAILY_MAX_DAY_MS)) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'dayLengthMs' });
  }
  if (fields.get('supported') !== supported
    || fields.get('transitionReason') !== (supported ? null : 'UNSUPPORTED_DAY_LENGTH')) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'supported' });
  }
  const utcOffsetMinutes = fields.get('utcOffsetMinutes');
  if (!Number.isSafeInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
    return refuse(DAILY_REASONS.INVALID_OFFSET, { field: 'utcOffsetMinutes' });
  }
  if (localDateFromEpochMs(dayStartMs, utcOffsetMinutes) !== localDate) {
    return refuse(DAILY_REASONS.LOCAL_DATE_MISMATCH, { field: 'localDate' });
  }
  const expiresAtMs = fields.get('expiresAtMs');
  if (expiresAtMs !== dayStartMs + dayLengthMs) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'expiresAtMs' });
  }
  return allow({
    day: deepFreeze({
      timeZone: timeZoneCheck.value,
      localDate,
      dayOrdinal: dateParsed.ordinal,
      dayStartMs,
      dayLengthMs,
      declaredDayLengthMs,
      expiresAtMs,
      utcOffsetMinutes,
      supported,
      transitionReason: supported ? null : 'UNSUPPORTED_DAY_LENGTH',
    }),
  });
}

function validateCalendarState(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, CALENDAR_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: allowed.field });
  const required = checkRequiredFields(inspected, CALENDAR_FIELDS);
  if (!required.ok) return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: required.field });
  const fields = inspected.fields;
  if (fields.get('schemaVersion') !== DAILY_CALENDAR_SCHEMA_VERSION) {
    return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'schemaVersion' });
  }
  const timeZoneCheck = validateTimeZone(fields.get('timeZone'));
  if (!timeZoneCheck.ok) return refuse(timeZoneCheck.reason, { field: 'timeZone' });
  const highestObservedDate = fields.get('highestObservedDate');
  const highestParsed = parseLocalDateResult(highestObservedDate);
  if (!highestParsed.ok) return refuse(DAILY_REASONS.INVALID_LOCAL_DATE, { field: 'highestObservedDate' });
  const activeDate = fields.get('activeDate');
  const activeParsed = parseLocalDateResult(activeDate);
  if (!activeParsed.ok) return refuse(DAILY_REASONS.INVALID_LOCAL_DATE, { field: 'activeDate' });
  if (activeParsed.ordinal > highestParsed.ordinal) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'activeDate' });
  }
  const dayResult = validateNormalizedCalendarDay(fields.get('day'));
  if (!dayResult.ok) return dayResult;
  const day = dayResult.day;
  if (day.localDate !== activeDate || day.timeZone !== timeZoneCheck.value) {
    return refuse(DAILY_REASONS.INVALID_CALENDAR, { field: 'day' });
  }
  return allow({
    calendar: deepFreeze({
      schemaVersion: DAILY_CALENDAR_SCHEMA_VERSION,
      timeZone: timeZoneCheck.value,
      highestObservedDate,
      activeDate,
      day,
    }),
  });
}

const CLOCK_EXPLANATION_KEYS = Object.freeze({
  NEW_DAY: 'daily.calendar.newDay',
  SAME_DAY: 'daily.calendar.sameDay',
  ROLLBACK: 'daily.calendar.rollback',
  FORWARD_JUMP: 'daily.calendar.forwardJump',
});

/**
 * Pure calendar transition. The caller supplies an explicit day descriptor
 * including `observedAtMs`. Returns a frozen result with `outcome` one of
 * NEW_DAY/SAME_DAY/ROLLBACK/FORWARD_JUMP, the monotone next `calendar` state,
 * `skippedDays`, `pendingTimeZoneChange` and a local-clock note that never
 * claims server verification.
 */
export function advanceDailyCalendar(state, rawDay) {
  const dayResult = validateDailyDay(rawDay, { requireObservedAt: true });
  if (!dayResult.ok) return dayResult;
  const day = dayResult.day;
  const observedAtMs = dayResult.observedAtMs;
  let previous = null;
  if (state !== null && state !== undefined) {
    const stateResult = validateCalendarState(state);
    if (!stateResult.ok) return stateResult;
    previous = stateResult.calendar;
  }
  const buildResult = (outcome, calendar, extras = {}) => allow({
    outcome,
    calendar,
    day,
    observedAtMs,
    previousDate: extras.previousDate ?? null,
    currentDate: calendar.activeDate,
    skippedDays: extras.skippedDays ?? 0,
    generatedDate: extras.generatedDate ?? false,
    timeZoneChanged: extras.timeZoneChanged ?? false,
    pendingTimeZoneChange: extras.pendingTimeZoneChange ?? false,
    clockChange: deepFreeze({
      outcome,
      explanationKey: CLOCK_EXPLANATION_KEYS[outcome],
      skippedDays: extras.skippedDays ?? 0,
      serverVerified: false,
      localClockManipulable: true,
    }),
  });
  if (previous === null) {
    const calendar = deepFreeze({
      schemaVersion: DAILY_CALENDAR_SCHEMA_VERSION,
      timeZone: day.timeZone,
      highestObservedDate: day.localDate,
      activeDate: day.localDate,
      day,
    });
    return buildResult(DAILY_CALENDAR_OUTCOMES.NEW_DAY, calendar, {
      previousDate: null,
      skippedDays: 0,
      generatedDate: true,
      timeZoneChanged: false,
      pendingTimeZoneChange: false,
    });
  }
  const highestOrdinal = parseLocalDateResult(previous.highestObservedDate).ordinal;
  if (day.dayOrdinal < highestOrdinal) {
    return buildResult(DAILY_CALENDAR_OUTCOMES.ROLLBACK, previous, {
      previousDate: previous.highestObservedDate,
      skippedDays: 0,
      generatedDate: false,
      timeZoneChanged: false,
      pendingTimeZoneChange: day.timeZone !== previous.timeZone,
    });
  }
  if (day.dayOrdinal === highestOrdinal) {
    return buildResult(DAILY_CALENDAR_OUTCOMES.SAME_DAY, previous, {
      previousDate: previous.activeDate,
      skippedDays: 0,
      generatedDate: false,
      timeZoneChanged: false,
      pendingTimeZoneChange: day.timeZone !== previous.timeZone,
    });
  }
  const difference = day.dayOrdinal - highestOrdinal;
  const outcome = difference === 1
    ? DAILY_CALENDAR_OUTCOMES.NEW_DAY
    : DAILY_CALENDAR_OUTCOMES.FORWARD_JUMP;
  const skippedDays = Math.max(0, difference - 1);
  const calendar = deepFreeze({
    schemaVersion: DAILY_CALENDAR_SCHEMA_VERSION,
    timeZone: day.timeZone,
    highestObservedDate: day.localDate,
    activeDate: day.localDate,
    day,
  });
  return buildResult(outcome, calendar, {
    previousDate: previous.activeDate,
    skippedDays,
    generatedDate: true,
    timeZoneChanged: day.timeZone !== previous.timeZone,
    pendingTimeZoneChange: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Reward projection helpers                                                  */
/* -------------------------------------------------------------------------- */

const REWARD_ROW_FIELDS = Object.freeze([
  'rewardIdentity', 'playerId', 'instanceId', 'slot', 'dailyDate', 'templateId',
  'kind', 'type', 'status', 'amountMicroXp', 'tick',
]);

/**
 * Project a recorded daily reward row into the closed input accepted by
 * `PlayerProgress.creditDaily`.
 */
export function projectDailyRewardForProgress(rewardRow) {
  const inspected = inspectPlainRecord(rewardRow);
  if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_REWARD, { field: inspected.field });
  const allowed = checkAllowedFields(inspected, REWARD_ROW_FIELDS);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_REWARD, { field: allowed.field });
  const required = checkRequiredFields(inspected, REWARD_ROW_FIELDS);
  if (!required.ok) return refuse(DAILY_REASONS.INVALID_REWARD, { field: required.field });
  const fields = inspected.fields;
  const playerId = fields.get('playerId');
  const instanceId = fields.get('instanceId');
  if (!isBoundedId(playerId, DAILY_LIMITS.playerIdCodeUnits)
    || !isBoundedId(instanceId, DAILY_LIMITS.identityCodeUnits)) {
    return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'instanceId' });
  }
  let expectedIdentity;
  try {
    expectedIdentity = dailyRewardId(playerId, instanceId);
  } catch {
    return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'instanceId' });
  }
  if (fields.get('rewardIdentity') !== expectedIdentity) {
    return refuse(DAILY_REASONS.REWARD_MISMATCH, { field: 'rewardIdentity' });
  }
  if (fields.get('kind') !== 'XP' || fields.get('type') !== 'XP'
    || fields.get('status') !== 'GRANTED') {
    return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'status' });
  }
  const amountMicroXp = fields.get('amountMicroXp');
  if (!isPositiveSafeInteger(amountMicroXp)
    || amountMicroXp > DAILY_LIMITS.maxRewardAmountMicroXp) {
    return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'amountMicroXp' });
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return refuse(DAILY_REASONS.INVALID_REWARD, { field: 'tick' });
  }
  return allow({
    playerId,
    instanceId,
    kind: 'XP',
    type: 'XP',
    status: 'GRANTED',
    amountMicroXp,
    tick,
  });
}

/**
 * Credit a recorded daily reward row into a PBI 329 PlayerProgress ledger.
 * The row identity is verified and duplicates return zero XP.
 */
export function creditDailyReward(progress, rewardRow, options = {}) {
  if (!progress || typeof progress.creditDaily !== 'function') {
    return refuse(DAILY_REASONS.INVALID_OPTIONS, { field: 'progress' });
  }
  const projected = projectDailyRewardForProgress(rewardRow);
  if (!projected.ok) return projected;
  const input = {
    playerId: projected.playerId,
    instanceId: projected.instanceId,
    kind: projected.kind,
    type: projected.type,
    status: projected.status,
    amountMicroXp: projected.amountMicroXp,
    tick: projected.tick,
  };
  if (options.realTimeMs !== undefined && options.realTimeMs !== null) {
    input.realTimeMs = options.realTimeMs;
  }
  return progress.creditDaily(input);
}

/* -------------------------------------------------------------------------- */
/* Daily mission controller                                                   */
/* -------------------------------------------------------------------------- */

const ROW_SNAPSHOT_FIELDS = Object.freeze([
  'instanceId', 'slot', 'templateId', 'state', 'progress', 'mixedCounted',
  'startedTick', 'deadlineTick', 'completedTick', 'closedTick', 'closeReason',
  'incidents', 'expiredAtMs', 'lastRideDurationTicks', 'lastRide',
  'modeMismatches', 'creditedRideIds',
]);
const LAST_RIDE_FIELDS = Object.freeze([
  'rideId', 'vehicleId', 'pickupTick', 'dropoffTick', 'durationTicks', 'mode',
  'clean', 'zoneId',
]);
const OPEN_RIDE_FIELDS = Object.freeze([
  'rideId', 'vehicleId', 'pickupTick', 'pickupMode', 'startedManual',
  'modes', 'changed', 'collisions',
]);
const MANUAL_ENTRY_FIELDS = Object.freeze(['vehicleId', 'rideId', 'startedTick']);
const RECENT_RIDE_FIELDS = Object.freeze([
  'rideId', 'vehicleId', 'pickupTick', 'dropoffTick', 'durationTicks', 'mode',
  'clean', 'collisions', 'zoneId',
]);
const RIDE_AGGREGATE_FIELDS = Object.freeze([
  'rideId', 'rating', 'comfortPassed', 'ratingTick', 'comfortTick',
]);
const EVENT_REGISTRY_FIELDS = Object.freeze(['eventId', 'fingerprint', 'type', 'tick']);
const AGGREGATE_REGISTRY_FIELDS = Object.freeze(['aggregateId', 'fingerprint', 'kind', 'tick']);
const HISTORY_FIELDS = Object.freeze([
  'dailyDate', 'calendarTimeZone', 'seed', 'signature', 'generatedAt',
  'expiresAt', 'expiredIncomplete', 'completed', 'failed', 'rows',
  'entryDigest',
]);
const SNAPSHOT_FIELDS = Object.freeze([
  'version', 'schemaVersion', 'kind', 'tickHz', 'fixedDt', 'playerId',
  'catalogDigest', 'generatorVersion', 'templateCatalogVersion', 'clock',
  'lastEventTick', 'lastAggregateTick', 'lastObservedAtMs', 'binding',
  'calendar', 'set', 'rows', 'openRides', 'manualByVehicle', 'recentRides',
  'rideAggregates', 'eventRegistry', 'aggregateRegistry', 'rewardRegistry',
  'history', 'counters', 'capabilityDrift',
]);
const AGGREGATE_FACT_FIELDS = Object.freeze({
  RIDE_RATING: Object.freeze(['kind', 'aggregateId', 'tick', 'rideId', 'rating', 'sessionId', 'worldEpoch']),
  COMFORT_RESULT: Object.freeze(['kind', 'aggregateId', 'tick', 'rideId', 'passed', 'sessionId', 'worldEpoch']),
  FLEET_REVIEW: Object.freeze(['kind', 'aggregateId', 'tick', 'reviewId', 'sessionId', 'worldEpoch']),
});

function modeFromPayload(payload) {
  if (hasOwn(payload, 'controlMode')) return payload.controlMode;
  if (hasOwn(payload, 'mode')) return payload.mode;
  return null;
}

function payloadParameterKeys(payload) {
  const keys = [];
  if (hasOwn(payload, 'parameterKey')) {
    if (typeof payload.parameterKey !== 'string' || !isBoundedId(payload.parameterKey, 128)) {
      return { ok: false };
    }
    keys.push(payload.parameterKey);
  }
  if (hasOwn(payload, 'parameterKeys')) {
    if (!Array.isArray(payload.parameterKeys)
      || payload.parameterKeys.length === 0
      || payload.parameterKeys.length > DAILY_LIMITS.maxParameterKeysPerEvent) {
      return { ok: false };
    }
    for (let index = 0; index < payload.parameterKeys.length; index += 1) {
      if (!hasOwn(payload.parameterKeys, index)
        || typeof payload.parameterKeys[index] !== 'string'
        || !isBoundedId(payload.parameterKeys[index], 128)) {
        return { ok: false };
      }
      keys.push(payload.parameterKeys[index]);
    }
  }
  return { ok: true, keys };
}

function validateAggregateFact(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === DAILY_REASONS.NON_PLAIN_OBJECT
      ? DAILY_REASONS.INVALID_AGGREGATE
      : inspected.reason, { field: inspected.field });
  }
  const kind = inspected.fields.get('kind');
  if (typeof kind !== 'string' || !AGGREGATE_KIND_SET.has(kind)) {
    return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'kind' });
  }
  const allowed = checkAllowedFields(inspected, AGGREGATE_FACT_FIELDS[kind]);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: allowed.field });
  const fields = inspected.fields;
  const aggregateId = fields.get('aggregateId');
  if (!isBoundedId(aggregateId, 256)) {
    return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'aggregateId' });
  }
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) {
    return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'tick' });
  }
  let sessionId = null;
  if (fields.has('sessionId') && fields.get('sessionId') !== null) {
    sessionId = fields.get('sessionId');
    if (!isBoundedId(sessionId, 256)) {
      return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'sessionId' });
    }
  }
  let worldEpoch = null;
  if (fields.has('worldEpoch') && fields.get('worldEpoch') !== null) {
    worldEpoch = fields.get('worldEpoch');
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'worldEpoch' });
    }
  }
  const fact = { kind, aggregateId, tick, sessionId, worldEpoch };
  if (kind === DAILY_AGGREGATE_KINDS.RIDE_RATING) {
    const rideId = fields.get('rideId');
    const rating = fields.get('rating');
    if (!isBoundedId(rideId, 128)) return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'rideId' });
    if (!isFiniteNumber(rating) || rating < 0 || rating > 5) {
      return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'rating' });
    }
    fact.rideId = rideId;
    fact.rating = cleanZero(rating);
  } else if (kind === DAILY_AGGREGATE_KINDS.COMFORT_RESULT) {
    const rideId = fields.get('rideId');
    const passed = fields.get('passed');
    if (!isBoundedId(rideId, 128)) return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'rideId' });
    if (typeof passed !== 'boolean') return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'passed' });
    fact.rideId = rideId;
    fact.passed = passed;
  } else {
    const reviewId = fields.get('reviewId');
    if (!isBoundedId(reviewId, 128)) return refuse(DAILY_REASONS.INVALID_AGGREGATE, { field: 'reviewId' });
    fact.reviewId = reviewId;
  }
  const normalized = deepFreeze(fact);
  return allow({
    fact: normalized,
    fingerprint: fnv1a64Hex(canonicalStringify(normalized)),
  });
}

function validateDailyEventExtras(event) {
  if (event.type === MISSION_EVENT_TYPES.PROFILE_ACTIVATE) {
    const parsed = payloadParameterKeys(event.payload);
    if (!parsed.ok) {
      return refuse(DAILY_REASONS.INVALID_EVENT, { field: 'payload.parameterKey' });
    }
  }
  return allow({});
}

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

/**
 * Create the pure daily mission controller. Options: `{ playerId, catalog?,
 * generatorVersion?, templateCatalogVersion?, tick? }`. The controller owns
 * the latched daily set, calendar state, progress rows, event/aggregate
 * ledgers, reward registry, bounded history and verified snapshot/restore.
 */
export function createDailyMissions(options = {}) {
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) {
    throwDaily('daily options must be a plain object', inspected.reason, inspected.field);
  }
  const allowedOptions = checkAllowedFields(inspected, [
    'playerId', 'catalog', 'generatorVersion', 'templateCatalogVersion', 'tick',
  ]);
  if (!allowedOptions.ok) {
    throwDaily(`unknown daily option "${allowedOptions.field}"`, DAILY_REASONS.INVALID_OPTIONS, allowedOptions.field);
  }
  if (!inspected.fields.has('playerId')) {
    throwDaily('daily missions require playerId', DAILY_REASONS.MISSING_FIELD, 'playerId');
  }
  const playerId = inspected.fields.get('playerId');
  if (!isBoundedId(playerId, DAILY_LIMITS.playerIdCodeUnits)) {
    throwDaily('playerId must be a bounded identifier', DAILY_REASONS.INVALID_PLAYER_ID, 'playerId');
  }
  const catalog = inspected.fields.has('catalog') ? inspected.fields.get('catalog') : DAILY_TEMPLATE_CATALOG;
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.templates)
    || typeof catalog.catalogId !== 'string' || typeof catalog.digest !== 'string') {
    throwDaily('invalid daily catalog', DAILY_REASONS.INVALID_CATALOG, 'catalog');
  }
  const generatorVersion = inspected.fields.has('generatorVersion')
    ? inspected.fields.get('generatorVersion')
    : DAILY_GENERATOR_VERSION;
  if (!isBoundedId(generatorVersion, DAILY_LIMITS.templateIdCodeUnits)) {
    throwDaily('invalid generatorVersion', DAILY_REASONS.INVALID_VERSION, 'generatorVersion');
  }
  const templateCatalogVersion = inspected.fields.has('templateCatalogVersion')
    ? inspected.fields.get('templateCatalogVersion')
    : catalog.catalogId;
  if (!isBoundedId(templateCatalogVersion, DAILY_LIMITS.templateIdCodeUnits)) {
    throwDaily('invalid templateCatalogVersion', DAILY_REASONS.INVALID_VERSION, 'templateCatalogVersion');
  }
  if (templateCatalogVersion !== catalog.catalogId) {
    throwDaily('catalog version mismatch', DAILY_REASONS.CATALOG_MISMATCH, 'templateCatalogVersion');
  }
  let clock = 0;
  if (inspected.fields.has('tick')) {
    clock = inspected.fields.get('tick');
    if (!isNonNegativeSafeInteger(clock)) {
      throwDaily('tick must be a non-negative safe integer', DAILY_REASONS.INVALID_FIELD, 'tick');
    }
  }

  let calendarState = null;
  let currentSet = null;
  let rows = [];
  let openRides = new Map();
  let manualByVehicle = new Map();
  let recentRides = createBoundedMap(DAILY_LIMITS.maxRecentRides);
  let rideAggregates = createBoundedMap(DAILY_LIMITS.maxRideAggregates);
  let eventRegistry = new Map();
  let eventCodeUnits = 0;
  let aggregateRegistry = new Map();
  let aggregateCodeUnits = 0;
  let rewardRegistry = new Map();
  let rewardOrder = [];
  let history = [];
  let lastEventTick = null;
  let lastAggregateTick = null;
  let lastObservedAtMs = null;
  let lastCapabilityDrift = null;
  let binding = null;
  let counters = createCounters();

  function setBoundLookup(map, key, value, limit) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= limit) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
    map.set(key, value);
  }

  function currentSetActive() {
    if (!currentSet) return false;
    if (lastObservedAtMs !== null && lastObservedAtMs >= currentSet.expiresAt) return false;
    return true;
  }

  function requireActiveSet() {
    if (!currentSet) return refuse(DAILY_REASONS.NO_ACTIVE_SET);
    if (!currentSetActive()) return refuse(DAILY_REASONS.DAY_EXPIRED);
    return allow({});
  }

  function createRow(instance) {
    return {
      spec: instance,
      state: DAILY_ROW_STATES.ACTIVE,
      progress: 0,
      mixedCounted: 0,
      startedTick: null,
      deadlineTick: null,
      completedTick: null,
      closedTick: null,
      closeReason: null,
      incidents: 0,
      expiredAtMs: null,
      lastRideDurationTicks: null,
      lastRide: null,
      modeMismatches: 0,
      creditedRideIds: [],
    };
  }

  function rowSnapshotRecord(row) {
    return {
      instanceId: row.spec.instanceId,
      slot: row.spec.slot,
      templateId: row.spec.templateId,
      state: row.state,
      progress: row.progress,
      mixedCounted: row.mixedCounted,
      startedTick: row.startedTick,
      deadlineTick: row.deadlineTick,
      completedTick: row.completedTick,
      closedTick: row.closedTick,
      closeReason: row.closeReason,
      incidents: row.incidents,
      expiredAtMs: row.expiredAtMs,
      lastRideDurationTicks: row.lastRideDurationTicks,
      lastRide: row.lastRide,
      modeMismatches: row.modeMismatches,
      creditedRideIds: [...row.creditedRideIds],
    };
  }

  function rowReadModel(row) {
    const instance = row.spec;
    const objective = instance.objective;
    const rewardIdentity = dailyRewardId(playerId, instance.instanceId);
    const reward = rewardRegistry.get(rewardIdentity) ?? null;
    return deepFreeze({
      instanceId: instance.instanceId,
      slot: instance.slot,
      templateId: instance.templateId,
      family: instance.family,
      source: instance.source,
      bridgeTemplateId: instance.bridgeTemplateId,
      titleKey: instance.titleKey,
      descriptionKey: instance.descriptionKey,
      objectiveType: instance.objectiveType,
      target: objective.target,
      zone: objective.zone,
      controlRequirement: objective.controlRequirement,
      learningKey: objective.learningKey,
      allowsManual: objective.allowsManual,
      minRating: objective.minRating,
      requireComfort: objective.requireComfort,
      windowTicks: objective.windowTicks,
      incidentBudget: objective.incidentBudget,
      mixedProportion: objective.mixedProportion,
      objective,
      state: row.state,
      progress: row.progress,
      remaining: Math.max(0, objective.target - row.progress),
      completed: row.state === DAILY_ROW_STATES.COMPLETED,
      failed: row.state === DAILY_ROW_STATES.FAILED,
      expired: row.state === DAILY_ROW_STATES.EXPIRED,
      startedTick: row.startedTick,
      deadlineTick: row.deadlineTick,
      completedTick: row.completedTick,
      closedTick: row.closedTick,
      closeReason: row.closeReason,
      expiredAtMs: row.expiredAtMs,
      incidents: row.incidents,
      modeMismatches: row.modeMismatches,
      lastRideDurationTicks: row.lastRideDurationTicks,
      lastRide: row.lastRide,
      creditedRideIds: [...row.creditedRideIds],
      window: objective.windowTicks === null ? null : {
        windowTicks: objective.windowTicks,
        startedTick: row.startedTick,
        deadlineTick: row.deadlineTick,
        closed: row.state === DAILY_ROW_STATES.FAILED
          && row.closeReason === DAILY_ROW_CLOSE_REASONS.WINDOW_CLOSED,
      },
      rewardPromised: instance.reward,
      reward,
    });
  }

  function listRewardsInternal() {
    return rewardOrder.map((identity) => rewardRegistry.get(identity));
  }

  function grantReward(row, tick) {
    const identity = dailyRewardId(playerId, row.spec.instanceId);
    if (rewardRegistry.has(identity)) {
      counters.duplicateRewards += 1;
      return null;
    }
    if (rewardRegistry.size >= DAILY_LIMITS.maxRewards) {
      return null;
    }
    const reward = deepFreeze({
      rewardIdentity: identity,
      playerId,
      instanceId: row.spec.instanceId,
      slot: row.spec.slot,
      dailyDate: currentSet.dailyDate,
      templateId: row.spec.templateId,
      kind: 'XP',
      type: 'XP',
      status: 'GRANTED',
      amountMicroXp: row.spec.reward.amountMicroXp,
      tick,
    });
    rewardRegistry.set(identity, reward);
    rewardOrder.push(identity);
    counters.rewardsGranted += 1;
    return reward;
  }

  function completeRow(row, tick, completedList, rewardsList) {
    if (row.state !== DAILY_ROW_STATES.ACTIVE) return;
    row.progress = row.spec.objective.target;
    row.state = DAILY_ROW_STATES.COMPLETED;
    row.completedTick = tick;
    row.closedTick = tick;
    row.closeReason = null;
    counters.rowsCompleted += 1;
    const reward = grantReward(row, tick);
    if (reward) rewardsList.push(reward);
    completedList.push({ instanceId: row.spec.instanceId, slot: row.spec.slot, tick, reward });
  }

  function failRow(row, reason, tick, failedList) {
    if (row.state !== DAILY_ROW_STATES.ACTIVE) return;
    row.state = DAILY_ROW_STATES.FAILED;
    row.closeReason = reason;
    row.closedTick = tick;
    counters.rowsFailed += 1;
    failedList.push({ instanceId: row.spec.instanceId, slot: row.spec.slot, reason, closedTick: tick });
  }

  function closeExpiredWindowsAt(tick, failedList) {
    for (const row of rows) {
      if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
      if (row.deadlineTick !== null && tick >= row.deadlineTick) {
        failRow(row, DAILY_ROW_CLOSE_REASONS.WINDOW_CLOSED, row.deadlineTick, failedList);
      }
    }
  }

  function rowCreditsRide(row, rideId) {
    if (row.creditedRideIds.includes(rideId)) return false;
    if (row.creditedRideIds.length >= DAILY_LIMITS.maxCreditedRidesPerRow) return false;
    return true;
  }

  function mixedShareAllowed(row) {
    const objective = row.spec.objective;
    if (objective.mixedProportion === null) return false;
    if (objective.mixedProportion <= 0) return false;
    const totalAfter = row.progress + 1;
    const mixedAfter = row.mixedCounted + 1;
    return mixedAfter / totalAfter <= objective.mixedProportion + 1e-12;
  }

  function recordRideModeChange(vehicleId, rideIdFilter, mode) {
    for (const ride of openRides.values()) {
      if (ride.vehicleId !== vehicleId) continue;
      if (rideIdFilter !== null && ride.rideId !== rideIdFilter) continue;
      addMode(ride.modes, mode);
      if (mode !== ride.pickupMode) ride.changed = true;
    }
  }

  function isManualActiveForRide(vehicleId, rideId) {
    const entry = manualByVehicle.get(vehicleId);
    if (!entry) return false;
    return entry.rideId === null || entry.rideId === rideId;
  }

  function startWindowIfNeeded(row, tick) {
    if (row.spec.objective.windowTicks !== null && row.startedTick === null) {
      row.startedTick = tick;
      row.deadlineTick = tick + row.spec.objective.windowTicks;
    }
  }

  function currentVehicleMode(vehicleId, explicitMode) {
    if (explicitMode !== null) return explicitMode;
    return manualByVehicle.has(vehicleId) ? DAILY_CONTROL_MODES.MANUAL : DAILY_CONTROL_MODES.AUTO;
  }

  function zoneMatchesObjective(objective, payloadZone) {
    if (objective.zone === null) return true;
    return typeof payloadZone === 'string' && payloadZone === objective.zone;
  }

  function controlRequirementMatches(controlRequirement, rideMode) {
    if (controlRequirement === DAILY_CONTROL_REQUIREMENTS.ANY) return true;
    return rideMode === controlRequirement;
  }

  function applyRowProgress(row, tick, ride, completedList, rewardsList) {
    if (row.state !== DAILY_ROW_STATES.ACTIVE) return false;
    if (row.spec.objective.mixedProportion !== null || ride.mode === DAILY_CONTROL_MODES.MIXED) {
      if (ride.mode === DAILY_CONTROL_MODES.MIXED) {
        if (!mixedShareAllowed(row)) {
          counters.mixedIgnored += 1;
          return false;
        }
        row.mixedCounted += 1;
      }
    }
    row.progress += 1;
    row.lastRideDurationTicks = ride.durationTicks;
    row.lastRide = deepFreeze({
      rideId: ride.rideId,
      vehicleId: ride.vehicleId,
      pickupTick: ride.pickupTick,
      dropoffTick: ride.dropoffTick,
      durationTicks: ride.durationTicks,
      mode: ride.mode,
      clean: ride.clean,
      zoneId: ride.zoneId,
    });
    if (rowCreditsRide(row, ride.rideId)) row.creditedRideIds.push(ride.rideId);
    if (row.progress >= row.spec.objective.target) {
      completeRow(row, tick, completedList, rewardsList);
    }
    return true;
  }

  function rowNeedsAggregates(objective) {
    return objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS
      && (objective.minRating !== null || objective.requireComfort === true);
  }

  function aggregatesSatisfy(objective, aggregates) {
    if (objective.minRating !== null) {
      if (!aggregates || aggregates.rating === null) return { ok: false, pending: true };
      if (aggregates.rating < objective.minRating) return { ok: false, pending: false };
    }
    if (objective.requireComfort === true) {
      if (!aggregates || aggregates.comfortPassed === null) return { ok: false, pending: true };
      if (aggregates.comfortPassed !== true) return { ok: false, pending: false };
    }
    return { ok: true, pending: false };
  }

  function evaluateCleanRideRow(row, ride, tick, completedList, rewardsList, mismatchList) {
    if (row.state !== DAILY_ROW_STATES.ACTIVE) return;
    const objective = row.spec.objective;
    if (objective.type !== DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) return;
    if (!zoneMatchesObjective(objective, ride.zoneId)) return;
    if (!ride.clean) return;
    if (ride.mode === DAILY_CONTROL_MODES.MIXED) {
      if (objective.controlRequirement !== DAILY_CONTROL_REQUIREMENTS.ANY) {
        row.modeMismatches += 1;
        counters.modeMismatches += 1;
        mismatchList.push({ instanceId: row.spec.instanceId, event: 'DROPOFF', mode: ride.mode });
        return;
      }
      if (objective.mixedProportion === null || objective.mixedProportion <= 0) {
        counters.mixedIgnored += 1;
        return;
      }
      if (!mixedShareAllowed(row)) {
        counters.mixedIgnored += 1;
        return;
      }
    } else if (!controlRequirementMatches(objective.controlRequirement, ride.mode)) {
      row.modeMismatches += 1;
      counters.modeMismatches += 1;
      mismatchList.push({ instanceId: row.spec.instanceId, event: 'DROPOFF', mode: ride.mode });
      return;
    }
    if (row.creditedRideIds.includes(ride.rideId)) return;
    const aggregates = rideAggregates.get(ride.rideId) ?? null;
    if (rowNeedsAggregates(objective)) {
      const satisfied = aggregatesSatisfy(objective, aggregates);
      if (!satisfied.ok) return;
    }
    applyRowProgress(row, tick, ride, completedList, rewardsList);
  }

  function evaluatePendingCleanRowsForRide(rideId, tick, completedList, rewardsList, mismatchList) {
    const ride = recentRides.get(rideId);
    if (!ride) return;
    for (const row of rows) {
      if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
      if (rowNeedsAggregates(row.spec.objective) === false) continue;
      if (row.creditedRideIds.includes(rideId)) continue;
      evaluateCleanRideRow(row, ride, tick, completedList, rewardsList, mismatchList);
    }
  }

  function evaluateDropoffRows(ride, payloadZone, tick, completedList, rewardsList, mismatchList) {
    const rideWithZone = { ...ride, zoneId: payloadZone };
    let touchedCompleted = false;
    for (const row of rows) {
      const objective = row.spec.objective;
      if (!DROPOFF_OBJECTIVE_TYPES.has(objective.type)) continue;
      if (row.state === DAILY_ROW_STATES.COMPLETED) {
        touchedCompleted = true;
        continue;
      }
      if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
      if (!zoneMatchesObjective(objective, payloadZone)) continue;
      if (objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
        recentRides.set(ride.rideId, rideWithZone);
        evaluateCleanRideRow(row, rideWithZone, tick, completedList, rewardsList, mismatchList);
        continue;
      }
      if (objective.type === DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS) {
        if (ride.mode !== DAILY_CONTROL_MODES.MANUAL) {
          row.modeMismatches += 1;
          counters.modeMismatches += 1;
          mismatchList.push({ instanceId: row.spec.instanceId, event: 'DROPOFF', mode: ride.mode });
          continue;
        }
      } else if (objective.type === DAILY_OBJECTIVE_TYPES.DROPOFFS) {
        if (ride.mode === DAILY_CONTROL_MODES.MIXED) {
          if (objective.controlRequirement !== DAILY_CONTROL_REQUIREMENTS.ANY) {
            row.modeMismatches += 1;
            counters.modeMismatches += 1;
            mismatchList.push({ instanceId: row.spec.instanceId, event: 'DROPOFF', mode: ride.mode });
            continue;
          }
          if (objective.mixedProportion === null || objective.mixedProportion <= 0) {
            counters.mixedIgnored += 1;
            continue;
          }
          if (!mixedShareAllowed(row)) {
            counters.mixedIgnored += 1;
            continue;
          }
        } else if (!controlRequirementMatches(objective.controlRequirement, ride.mode)) {
          row.modeMismatches += 1;
          counters.modeMismatches += 1;
          mismatchList.push({ instanceId: row.spec.instanceId, event: 'DROPOFF', mode: ride.mode });
          continue;
        }
      }
      if (!rowCreditsRide(row, ride.rideId)) continue;
      if (objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
        evaluateCleanRideRow(row, rideWithZone, tick, completedList, rewardsList, mismatchList);
      } else {
        applyRowProgress(row, tick, rideWithZone, completedList, rewardsList);
      }
    }
    if (touchedCompleted) counters.afterCompletionEvents += 1;
  }

  function applyEventToRows(event, resultBuckets) {
    const { completed, failed, rewards, mismatches } = resultBuckets;
    const { type, tick, payload } = event;
    const explicitMode = modeFromPayload(payload);

    if (type === MISSION_EVENT_TYPES.MANUAL_START) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId ?? null;
      setBoundLookup(manualByVehicle, vehicleId, { rideId, startedTick: tick }, DAILY_LIMITS.maxTrackedVehicles);
      recordRideModeChange(vehicleId, rideId, explicitMode ?? DAILY_CONTROL_MODES.MANUAL);
    } else if (type === MISSION_EVENT_TYPES.MANUAL_END) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId ?? null;
      const entry = manualByVehicle.get(vehicleId);
      if (entry && (rideId === null || entry.rideId === null || entry.rideId === rideId)) {
        manualByVehicle.delete(vehicleId);
        recordRideModeChange(vehicleId, entry.rideId, explicitMode ?? DAILY_CONTROL_MODES.AUTO);
      }
    } else if (type === MISSION_EVENT_TYPES.PICKUP) {
      const vehicleId = payload.vehicleId;
      const rideId = payload.rideId;
      const manualNow = isManualActiveForRide(vehicleId, rideId);
      const pickupMode = explicitMode ?? (manualNow ? DAILY_CONTROL_MODES.MANUAL : DAILY_CONTROL_MODES.AUTO);
      const ride = {
        rideId,
        vehicleId,
        pickupTick: tick,
        pickupMode,
        startedManual: manualNow,
        modes: [pickupMode],
        changed: false,
        collisions: 0,
      };
      openRides.set(rideId, ride);
      for (const row of rows) {
        if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
        if (!DROPOFF_OBJECTIVE_TYPES.has(row.spec.objective.type)) continue;
        if (row.spec.objective.windowTicks !== null && row.startedTick === null) {
          startWindowIfNeeded(row, tick);
        }
      }
    } else if (type === MISSION_EVENT_TYPES.COLLISION) {
      const vehicleId = payload.vehicleId;
      const otherVehicleId = typeof payload.otherVehicleId === 'string' ? payload.otherVehicleId : null;
      const rideId = typeof payload.rideId === 'string' ? payload.rideId : null;
      for (const ride of openRides.values()) {
        if ((rideId !== null && ride.rideId === rideId)
          || ride.vehicleId === vehicleId
          || (otherVehicleId !== null && ride.vehicleId === otherVehicleId)) {
          ride.collisions += 1;
        }
      }
      for (const row of rows) {
        if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
        if (row.spec.objective.incidentBudget === null) continue;
        if (row.spec.objective.windowTicks !== null && row.startedTick === null) continue;
        if (row.deadlineTick !== null && tick >= row.deadlineTick) continue;
        row.incidents += 1;
        if (row.incidents > row.spec.objective.incidentBudget) {
          failRow(row, DAILY_ROW_CLOSE_REASONS.INCIDENT_BUDGET_EXCEEDED, tick, failed);
        }
      }
    } else if (type === MISSION_EVENT_TYPES.DROPOFF) {
      const payloadVehicleId = payload.vehicleId;
      const rideId = payload.rideId;
      const ride = openRides.get(rideId);
      if (ride) {
        openRides.delete(rideId);
        const manualNow = isManualActiveForRide(ride.vehicleId, rideId);
        const endMode = explicitMode ?? (manualNow ? DAILY_CONTROL_MODES.MANUAL : DAILY_CONTROL_MODES.AUTO);
        addMode(ride.modes, endMode);
        if (endMode !== ride.pickupMode) ride.changed = true;
        let finalMode;
        if (ride.changed || ride.modes.length > 1 || ride.modes.includes(DAILY_CONTROL_MODES.MIXED)) {
          finalMode = DAILY_CONTROL_MODES.MIXED;
        } else {
          finalMode = ride.modes[0];
        }
        const durationTicks = tick - ride.pickupTick;
        const closedRide = {
          rideId,
          vehicleId: ride.vehicleId,
          pickupTick: ride.pickupTick,
          dropoffTick: tick,
          durationTicks,
          mode: finalMode,
          clean: ride.collisions === 0,
          collisions: ride.collisions,
          zoneId: typeof payload.zoneId === 'string' ? payload.zoneId : null,
        };
        const manualEntry = manualByVehicle.get(ride.vehicleId);
        if (manualEntry && manualEntry.rideId === rideId) manualEntry.rideId = null;
        evaluateDropoffRows(closedRide, closedRide.zoneId, tick, completed, failed, rewards, mismatches);
        if (finalMode === DAILY_CONTROL_MODES.MIXED) {
          for (const row of rows) {
            if (row.state === DAILY_ROW_STATES.ACTIVE
              && row.spec.objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
              const objective = row.spec.objective;
              if (zoneMatchesObjective(objective, closedRide.zoneId)
                && closedRide.clean
                && rowNeedsAggregates(objective)) {
                recentRides.set(rideId, closedRide);
              }
            }
          }
        }
        void payloadVehicleId;
      } else if (rows.some((row) => row.state === DAILY_ROW_STATES.COMPLETED
        && DROPOFF_OBJECTIVE_TYPES.has(row.spec.objective.type))) {
        counters.afterCompletionEvents += 1;
      }
    } else if (type === MISSION_EVENT_TYPES.PROFILE_ACTIVATE) {
      const parsedKeys = payloadParameterKeys(payload);
      const keys = parsedKeys.ok ? parsedKeys.keys : [];
      const explicitModeValue = explicitMode;
      let touchedCompleted = false;
      for (const row of rows) {
        const objective = row.spec.objective;
        if (objective.type !== DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS) continue;
        if (row.state === DAILY_ROW_STATES.COMPLETED) {
          touchedCompleted = true;
          continue;
        }
        if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
        if (explicitModeValue !== null && explicitModeValue !== DAILY_CONTROL_MODES.LEARNING) {
          row.modeMismatches += 1;
          counters.modeMismatches += 1;
          mismatches.push({ instanceId: row.spec.instanceId, event: 'PROFILE_ACTIVATE', mode: explicitModeValue });
          continue;
        }
        if (payload.learningEligible === false) {
          row.modeMismatches += 1;
          counters.modeMismatches += 1;
          mismatches.push({ instanceId: row.spec.instanceId, event: 'PROFILE_ACTIVATE', mode: 'INELIGIBLE' });
          continue;
        }
        if (objective.learningKey !== null) {
          if (keys.length === 0 || !keys.includes(objective.learningKey)) continue;
        }
        if (!rowCreditsRide(row, event.eventId)) continue;
        row.creditedRideIds.push(event.eventId);
        startWindowIfNeeded(row, tick);
        row.progress += 1;
        if (row.progress >= objective.target) completeRow(row, tick, completed, rewards);
      }
      if (touchedCompleted) counters.afterCompletionEvents += 1;
    }
  }

  function validateBindingInput(input, allowExisting) {
    const inspectedInput = inspectPlainRecord(input);
    if (!inspectedInput.ok) return refuse(inspectedInput.reason, { field: inspectedInput.field });
    const allowed = checkAllowedFields(inspectedInput, ['sessionId', 'worldEpoch']);
    if (!allowed.ok) return refuse(allowed.reason, { field: allowed.field });
    const required = checkRequiredFields(inspectedInput, ['sessionId', 'worldEpoch']);
    if (!required.ok) return refuse(required.reason, { field: required.field });
    const sessionId = inspectedInput.fields.get('sessionId');
    const worldEpoch = inspectedInput.fields.get('worldEpoch');
    if (!isBoundedId(sessionId, 256)) {
      return refuse(DAILY_REASONS.INVALID_SESSION_ID, { field: 'sessionId' });
    }
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      return refuse(DAILY_REASONS.INVALID_WORLD_EPOCH, { field: 'worldEpoch' });
    }
    if (!allowExisting && binding !== null
      && (binding.sessionId !== sessionId || binding.worldEpoch !== worldEpoch)) {
      return refuse(DAILY_REASONS.ALREADY_BOUND, { field: 'sessionId' });
    }
    return allow({ sessionId, worldEpoch });
  }

  function activate(input) {
    const checked = validateBindingInput(input, false);
    if (!checked.ok) return checked;
    if (binding !== null && binding.sessionId === checked.sessionId
      && binding.worldEpoch === checked.worldEpoch) {
      return allow({ activated: false, binding: { ...binding } });
    }
    binding = bindRecord(checked.sessionId, checked.worldEpoch);
    counters.activations += 1;
    return allow({ activated: true, binding: { ...binding } });
  }

  function worldReset(input) {
    const checked = validateBindingInput(input, true);
    if (!checked.ok) return checked;
    binding = bindRecord(checked.sessionId, checked.worldEpoch);
    openRides = new Map();
    manualByVehicle = new Map();
    recentRides = createBoundedMap(DAILY_LIMITS.maxRecentRides);
    rideAggregates = createBoundedMap(DAILY_LIMITS.maxRideAggregates);
    counters.worldResets += 1;
    return allow({ reset: true, binding: { ...binding } });
  }

  function bindRecord(sessionId, worldEpoch) {
    return deepFreeze({ sessionId, worldEpoch });
  }

  function duplicateEventResult(event, status) {
    return allow({
      accepted: false,
      duplicate: status === DAILY_EVENT_STATUS.DUPLICATE,
      status,
      eventId: event.eventId,
      fingerprint: event.fingerprint,
      tick: event.tick,
      appliedTo: [],
      completed: [],
      failed: [],
      grantedRewards: [],
      modeMismatches: [],
    });
  }

  function ingestEvent(raw) {
    const validation = validateMissionEvent(raw);
    if (!validation.ok) {
      counters.eventsRejected += 1;
      return refuse(DAILY_REASONS.INVALID_EVENT, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.INVALID_EVENT,
        validationReason: validation.reason,
        field: validation.field,
        completed: [],
        failed: [],
        grantedRewards: [],
        modeMismatches: [],
      });
    }
    const event = validation.event;
    const extrasCheck = validateDailyEventExtras(event);
    if (!extrasCheck.ok) {
      counters.eventsRejected += 1;
      return refuse(extrasCheck.reason, {
        accepted: false,
        duplicate: false,
        status: extrasCheck.reason,
        field: extrasCheck.field,
      });
    }
    const active = requireActiveSet();
    if (!active.ok) {
      counters.eventsRejected += 1;
      return refuse(active.reason, { accepted: false, duplicate: false, status: active.reason });
    }
    if (binding === null) {
      counters.eventsRejected += 1;
      return refuse(DAILY_REASONS.SESSION_NOT_BOUND, { accepted: false, duplicate: false, status: DAILY_EVENT_STATUS.SESSION_NOT_BOUND });
    }
    if (event.sessionId !== binding.sessionId) {
      counters.foreignSessionEvents += 1;
      return refuse(DAILY_REASONS.FOREIGN_SESSION, {
        accepted: false,
        duplicate: false,
        status: DAILY_EVENT_STATUS.FOREIGN_SESSION,
        eventId: event.eventId,
        tick: event.tick,
      });
    }
    if (event.worldEpoch !== binding.worldEpoch) {
      counters.staleEpochEvents += 1;
      return refuse(DAILY_REASONS.STALE_EPOCH, {
        accepted: false,
        duplicate: false,
        status: DAILY_EVENT_STATUS.STALE_EPOCH,
        eventId: event.eventId,
        tick: event.tick,
      });
    }
    const existing = eventRegistry.get(event.eventId);
    if (existing) {
      if (existing.fingerprint === event.fingerprint) {
        counters.eventsDuplicate += 1;
        return duplicateEventResult(event, DAILY_EVENT_STATUS.DUPLICATE);
      }
      counters.eventsConflicted += 1;
      return refuse(DAILY_REASONS.EVENT_ID_CONFLICT, {
        accepted: false,
        duplicate: false,
        status: DAILY_EVENT_STATUS.EVENT_ID_CONFLICT,
        eventId: event.eventId,
        fingerprint: event.fingerprint,
      });
    }
    if (event.tick > clock) {
      counters.eventsRejected += 1;
      return refuse(DAILY_REASONS.FUTURE_TICK, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.FUTURE_TICK,
        field: 'tick',
        eventId: event.eventId,
      });
    }
    if (lastEventTick !== null && event.tick < lastEventTick) {
      counters.eventsRejected += 1;
      return refuse(DAILY_REASONS.OUT_OF_ORDER, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.OUT_OF_ORDER,
        field: 'tick',
        eventId: event.eventId,
      });
    }
    if (event.type === MISSION_EVENT_TYPES.PICKUP && !openRides.has(event.payload.rideId)
      && openRides.size >= DAILY_LIMITS.maxOpenRides) {
      counters.eventsRejected += 1;
      return refuse(DAILY_REASONS.OPEN_RIDE_LIMIT, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.OPEN_RIDE_LIMIT,
      });
    }
    const cost = event.eventId.length + event.fingerprint.length + event.type.length;
    while (eventRegistry.size >= DAILY_LIMITS.maxEventIdentities
      || (eventRegistry.size > 0
        && eventCodeUnits + cost > DAILY_LIMITS.maxEventRegistryCodeUnits)) {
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

    const completed = [];
    const failed = [];
    const rewards = [];
    const mismatches = [];
    closeExpiredWindowsAt(event.tick, failed);
    applyEventToRows(event, { completed, failed, rewards, mismatches });
    return allow({
      accepted: true,
      duplicate: false,
      status: DAILY_EVENT_STATUS.ACCEPTED,
      eventId: event.eventId,
      fingerprint: event.fingerprint,
      tick: event.tick,
      appliedTo: rows.filter((row) => row.state === DAILY_ROW_STATES.ACTIVE
        || row.completedTick === event.tick
        || row.closedTick === event.tick).map((row) => row.spec.instanceId),
      completed,
      failed,
      grantedRewards: rewards,
      modeMismatches: mismatches,
    });
  }

  function validateAggregateBinding(fact) {
    if (binding === null) {
      return refuse(DAILY_REASONS.SESSION_NOT_BOUND, { status: DAILY_EVENT_STATUS.SESSION_NOT_BOUND });
    }
    if (fact.sessionId !== null && fact.sessionId !== binding.sessionId) {
      counters.foreignSessionEvents += 1;
      return refuse(DAILY_REASONS.FOREIGN_SESSION, { status: DAILY_EVENT_STATUS.FOREIGN_SESSION });
    }
    if (fact.worldEpoch !== null && fact.worldEpoch !== binding.worldEpoch) {
      counters.staleEpochEvents += 1;
      return refuse(DAILY_REASONS.STALE_EPOCH, { status: DAILY_EVENT_STATUS.STALE_EPOCH });
    }
    return allow({});
  }

  function applyAggregateToRows(fact, completed, failed, rewards, mismatches, extra) {
    const { tick } = fact;
    if (fact.kind === DAILY_AGGREGATE_KINDS.RIDE_RATING
      || fact.kind === DAILY_AGGREGATE_KINDS.COMFORT_RESULT) {
      const rideId = fact.rideId;
      const aggregates = rideAggregates.get(rideId) ?? {
        rideId,
        rating: null,
        comfortPassed: null,
        ratingTick: null,
        comfortTick: null,
      };
      if (fact.kind === DAILY_AGGREGATE_KINDS.RIDE_RATING) {
        aggregates.rating = fact.rating;
        aggregates.ratingTick = tick;
      } else {
        aggregates.comfortPassed = fact.passed;
        aggregates.comfortTick = tick;
      }
      rideAggregates.set(rideId, aggregates);
      const knownRide = recentRides.get(rideId);
      if (knownRide && knownRide.clean
        && rows.some((row) => row.state === DAILY_ROW_STATES.COMPLETED
          && row.spec.objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS
          && zoneMatchesObjective(row.spec.objective, knownRide.zoneId))) {
        counters.afterCompletionEvents += 1;
      }
      evaluatePendingCleanRowsForRide(rideId, tick, completed, rewards, mismatches);
      void failed;
      void extra;
      return;
    }
    let touchedCompleted = false;
    for (const row of rows) {
      const objective = row.spec.objective;
      if (objective.type !== DAILY_OBJECTIVE_TYPES.FLEET_REVIEW) continue;
      if (row.state === DAILY_ROW_STATES.COMPLETED) {
        touchedCompleted = true;
        continue;
      }
      if (row.state !== DAILY_ROW_STATES.ACTIVE) continue;
      if (!rowCreditsRide(row, fact.aggregateId)) continue;
      row.creditedRideIds.push(fact.aggregateId);
      startWindowIfNeeded(row, tick);
      row.progress += 1;
      if (row.progress >= objective.target) completeRow(row, tick, completed, rewards);
    }
    if (touchedCompleted) counters.afterCompletionEvents += 1;
  }

  function ingestAggregate(raw) {
    const validation = validateAggregateFact(raw);
    if (!validation.ok) {
      counters.aggregatesRejected += 1;
      return refuse(validation.reason, {
        accepted: false,
        duplicate: false,
        status: validation.reason,
        field: validation.field,
        completed: [],
        failed: [],
        grantedRewards: [],
        modeMismatches: [],
      });
    }
    const fact = validation.fact;
    const active = requireActiveSet();
    if (!active.ok) {
      counters.aggregatesRejected += 1;
      return refuse(active.reason, { accepted: false, duplicate: false, status: active.reason });
    }
    const bindingCheck = validateAggregateBinding(fact);
    if (!bindingCheck.ok) {
      counters.aggregatesRejected += 1;
      return bindingCheck;
    }
    const existing = aggregateRegistry.get(fact.aggregateId);
    if (existing) {
      if (existing.fingerprint === validation.fingerprint) {
        counters.aggregatesDuplicate += 1;
        return allow({
          accepted: false,
          duplicate: true,
          status: DAILY_EVENT_STATUS.DUPLICATE,
          aggregateId: fact.aggregateId,
          fingerprint: validation.fingerprint,
          tick: fact.tick,
          appliedTo: [],
          completed: [],
          failed: [],
          grantedRewards: [],
          modeMismatches: [],
        });
      }
      counters.aggregatesConflicted += 1;
      return refuse(DAILY_REASONS.AGGREGATE_ID_CONFLICT, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.AGGREGATE_ID_CONFLICT,
        aggregateId: fact.aggregateId,
      });
    }
    if (fact.tick > clock) {
      counters.aggregatesRejected += 1;
      return refuse(DAILY_REASONS.FUTURE_TICK, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.FUTURE_TICK,
        field: 'tick',
        aggregateId: fact.aggregateId,
      });
    }
    if (lastAggregateTick !== null && fact.tick < lastAggregateTick) {
      counters.aggregatesRejected += 1;
      return refuse(DAILY_REASONS.OUT_OF_ORDER, {
        accepted: false,
        duplicate: false,
        status: DAILY_REASONS.OUT_OF_ORDER,
        field: 'tick',
        aggregateId: fact.aggregateId,
      });
    }
    const cost = fact.aggregateId.length + validation.fingerprint.length + fact.kind.length;
    while (aggregateRegistry.size >= DAILY_LIMITS.maxAggregateIdentities
      || (aggregateRegistry.size > 0
        && aggregateCodeUnits + cost > DAILY_LIMITS.maxAggregateRegistryCodeUnits)) {
      const oldestId = aggregateRegistry.keys().next().value;
      const oldest = aggregateRegistry.get(oldestId);
      aggregateRegistry.delete(oldestId);
      aggregateCodeUnits -= oldest.aggregateId.length + oldest.fingerprint.length + oldest.kind.length;
      counters.aggregateRegistryEvictions += 1;
    }
    aggregateRegistry.set(fact.aggregateId, {
      aggregateId: fact.aggregateId,
      fingerprint: validation.fingerprint,
      kind: fact.kind,
      tick: fact.tick,
    });
    aggregateCodeUnits += cost;
    lastAggregateTick = fact.tick;
    counters.aggregatesAccepted += 1;
    const completed = [];
    const failed = [];
    const rewards = [];
    const mismatches = [];
    closeExpiredWindowsAt(fact.tick, failed);
    applyAggregateToRows(fact, completed, failed, rewards, mismatches);
    return allow({
      accepted: true,
      duplicate: false,
      status: DAILY_EVENT_STATUS.ACCEPTED,
      aggregateId: fact.aggregateId,
      fingerprint: validation.fingerprint,
      tick: fact.tick,
      appliedTo: rows.map((row) => row.spec.instanceId),
      completed,
      failed,
      grantedRewards: rewards,
      modeMismatches: mismatches,
    });
  }

  function advance(tick) {
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(DAILY_REASONS.INVALID_FIELD, { field: 'tick' });
    }
    if (tick < clock) return refuse(DAILY_REASONS.STALE_TICK, { field: 'tick' });
    clock = tick;
    const failed = [];
    const active = requireActiveSet();
    if (active.ok) {
      closeExpiredWindowsAt(tick, failed);
    }
    return allow({ tick, failed, rows: rows.map(rowSnapshotRecord) });
  }

  function buildHistoryEntry(set, rowRecords) {
    const base = {
      dailyDate: set.dailyDate,
      calendarTimeZone: set.calendarTimeZone,
      seed: set.seed,
      signature: set.signature,
      generatedAt: set.generatedAt,
      expiresAt: set.expiresAt,
      expiredIncomplete: rowRecords.filter((row) => row.state === DAILY_ROW_STATES.EXPIRED).length,
      completed: rowRecords.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length,
      failed: rowRecords.filter((row) => row.state === DAILY_ROW_STATES.FAILED).length,
      rows: rowRecords,
    };
    return {
      ...base,
      entryDigest: fnv1a64Hex(canonicalStringify(base)),
    };
  }

  function expirePreviousDay(expiredRows) {
    if (!currentSet) return;
    const rowRecords = [];
    for (const row of rows) {
      if (row.state === DAILY_ROW_STATES.ACTIVE) {
        row.state = DAILY_ROW_STATES.EXPIRED;
        row.closeReason = DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED;
        row.closedTick = clock;
        row.expiredAtMs = currentSet.expiresAt;
        counters.rowsExpired += 1;
        expiredRows.push({
          instanceId: row.spec.instanceId,
          slot: row.spec.slot,
          reason: DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED,
          expiredAtMs: currentSet.expiresAt,
        });
      }
      rowRecords.push(rowSnapshotRecord(row));
    }
    history.push(buildHistoryEntry(currentSet, rowRecords));
    while (history.length > DAILY_LIMITS.maxHistoryDays) {
      history.shift();
      counters.historyEvictions += 1;
    }
  }

  function advanceCalendar(rawDay, rawCapabilities) {
    const capResult = validateDailyCapabilities(rawCapabilities, { catalog });
    if (!capResult.ok) return capResult;
    const snapshot = capResult.snapshot;
    const calendarResult = advanceDailyCalendar(calendarState, rawDay);
    if (!calendarResult.ok) return calendarResult;
    const { outcome, calendar, day, observedAtMs, skippedDays, pendingTimeZoneChange } = calendarResult;

    if (calendarState !== null && currentSet === null) {
      return refuse(DAILY_REASONS.STATE_INVALID, { field: 'set' });
    }

    if (outcome === DAILY_CALENDAR_OUTCOMES.ROLLBACK) {
      counters.rollbacks += 1;
      return allow({
        outcome,
        generated: false,
        set: currentSet,
        rows: rows.map(rowReadModel),
        calendar,
        day,
        observedAtMs,
        skippedDays: 0,
        expiredRows: [],
        grantedRewards: [],
        xpGranted: 0,
        capabilityDrift: null,
        pendingTimeZoneChange,
        clockChange: calendarResult.clockChange,
      });
    }

    if (outcome === DAILY_CALENDAR_OUTCOMES.SAME_DAY) {
      counters.sameDayEvents += 1;
      if (currentSet === null || currentSet.dailyDate !== calendar.activeDate) {
        return refuse(DAILY_REASONS.STATE_INVALID, { field: 'set' });
      }
      const drift = diffCapabilitySnapshots(currentSet.capabilitySnapshot, snapshot);
      if (drift.drifted) {
        counters.capabilityDrifts += 1;
        lastCapabilityDrift = drift;
      }
      if (observedAtMs >= currentSet.dayStartMs
        && observedAtMs < currentSet.expiresAt
        && observedAtMs > (lastObservedAtMs ?? -1)) {
        lastObservedAtMs = observedAtMs;
      }
      return allow({
        outcome,
        generated: false,
        set: currentSet,
        rows: rows.map(rowReadModel),
        calendar: calendarState,
        day: calendar.day,
        observedAtMs,
        skippedDays: 0,
        expiredRows: [],
        grantedRewards: [],
        xpGranted: 0,
        capabilityDrift: drift,
        pendingTimeZoneChange,
        clockChange: calendarResult.clockChange,
      });
    }

    if (rewardOrder.length + DAILY_SLOTS > DAILY_LIMITS.maxRewards) {
      return refuse(DAILY_REASONS.REWARD_REGISTRY_FULL);
    }

    const previousSet = currentSet;
    const generated = generateFromNormalized({
      playerId,
      day: calendar.day,
      snapshot,
      generatedAtMs: observedAtMs,
      previousSet,
      catalog,
      generatorVersion,
      templateCatalogVersion,
    });
    if (!generated.ok) return generated;

    const expiredRows = [];
    if (currentSet !== null) {
      expirePreviousDay(expiredRows);
    }
    currentSet = generated.set;
    rows = currentSet.instances.map(createRow);
    openRides = new Map();
    manualByVehicle = new Map();
    recentRides = createBoundedMap(DAILY_LIMITS.maxRecentRides);
    rideAggregates = createBoundedMap(DAILY_LIMITS.maxRideAggregates);
    calendarState = calendar;
    if (observedAtMs > (lastObservedAtMs ?? -1)) lastObservedAtMs = observedAtMs;
    lastCapabilityDrift = null;
    counters.daysGenerated += 1;
    if (outcome === DAILY_CALENDAR_OUTCOMES.FORWARD_JUMP) {
      counters.forwardJumps += 1;
      counters.skippedDays += skippedDays;
    } else {
      counters.newDayEvents += 1;
    }
    return allow({
      outcome,
      generated: true,
      set: currentSet,
      rows: rows.map(rowReadModel),
      calendar,
      day: calendar.day,
      observedAtMs,
      skippedDays,
      expiredRows,
      grantedRewards: [],
      xpGranted: 0,
      capabilityDrift: null,
      pendingTimeZoneChange: false,
      clockChange: calendarResult.clockChange,
    });
  }

  function setStateAt(observedAtMs) {
    if (!isNonNegativeSafeInteger(observedAtMs)) {
      throwDaily('observedAtMs must be a non-negative safe integer', DAILY_REASONS.INVALID_TIMESTAMP, 'observedAtMs');
    }
    if (!currentSet) return DAILY_SET_STATES.NONE;
    return observedAtMs >= currentSet.expiresAt ? DAILY_SET_STATES.EXPIRED : DAILY_SET_STATES.ACTIVE;
  }

  function readModel() {
    const dayState = !currentSet
      ? DAILY_SET_STATES.NONE
      : (lastObservedAtMs !== null && lastObservedAtMs >= currentSet.expiresAt
        ? DAILY_SET_STATES.EXPIRED
        : DAILY_SET_STATES.ACTIVE);
    return deepFreeze({
      version: DAILY_VERSION,
      schemaVersion: DAILY_SCHEMA_VERSION,
      playerId,
      catalogDigest: catalog.digest,
      generatorVersion,
      templateCatalogVersion,
      tick: clock,
      calendar: calendarState,
      calendarTimeZone: currentSet ? currentSet.calendarTimeZone : (calendarState ? calendarState.timeZone : null),
      resetAtMs: currentSet ? currentSet.expiresAt : null,
      utcOffsetMinutes: currentSet ? currentSet.utcOffsetMinutes : null,
      dayState,
      set: currentSet,
      rows: rows.map(rowReadModel),
      openRides: [...openRides.values()]
        .sort((a, b) => compareCodeUnits(a.rideId, b.rideId))
        .map((ride) => deepFreeze({
          rideId: ride.rideId,
          vehicleId: ride.vehicleId,
          pickupTick: ride.pickupTick,
          pickupMode: ride.pickupMode,
          startedManual: ride.startedManual,
          modes: [...ride.modes],
          changed: ride.changed,
          collisions: ride.collisions,
        })),
      rewards: listRewardsInternal(),
      history: history.map((entry) => deepFreeze({
        dailyDate: entry.dailyDate,
        calendarTimeZone: entry.calendarTimeZone,
        seed: entry.seed,
        signature: entry.signature,
        generatedAt: entry.generatedAt,
        expiresAt: entry.expiresAt,
        expiredIncomplete: entry.expiredIncomplete,
        completed: entry.completed,
        failed: entry.failed,
        rows: entry.rows,
        entryDigest: entry.entryDigest,
      })),
      binding,
      counters: cloneCounters(counters),
      capabilityDrift: lastCapabilityDrift,
      historyDays: history.length,
      localClock: {
        serverVerified: false,
        manipulable: true,
        explanationKey: 'daily.clock.localTime',
      },
      capabilityGaps: currentSet ? currentSet.capabilitySnapshot.capabilityGaps : [],
    });
  }

  function getSet() {
    return currentSet;
  }

  function getRows() {
    return deepFreeze(rows.map(rowReadModel));
  }

  function getHistory() {
    return deepFreeze(history.map((entry) => ({
      dailyDate: entry.dailyDate,
      calendarTimeZone: entry.calendarTimeZone,
      seed: entry.seed,
      signature: entry.signature,
      generatedAt: entry.generatedAt,
      expiresAt: entry.expiresAt,
      expiredIncomplete: entry.expiredIncomplete,
      completed: entry.completed,
      failed: entry.failed,
      rows: entry.rows,
      entryDigest: entry.entryDigest,
    })));
  }

  function getRewards() {
    return deepFreeze(listRewardsInternal());
  }

  function getReward(instanceId) {
    if (!isBoundedId(instanceId, DAILY_LIMITS.identityCodeUnits)) return null;
    try {
      return rewardRegistry.get(dailyRewardId(playerId, instanceId)) ?? null;
    } catch {
      return null;
    }
  }

  function getRewardCreditInput(instanceId) {
    const reward = getReward(instanceId);
    if (!reward) return null;
    const projected = projectDailyRewardForProgress(reward);
    if (!projected.ok) return null;
    return deepFreeze({
      playerId: projected.playerId,
      instanceId: projected.instanceId,
      kind: projected.kind,
      type: projected.type,
      status: projected.status,
      amountMicroXp: projected.amountMicroXp,
      tick: projected.tick,
    });
  }

  function creditRewards(progress, options = {}) {
    if (!progress || typeof progress.creditDaily !== 'function') {
      return refuse(DAILY_REASONS.INVALID_OPTIONS, { field: 'progress' });
    }
    if (!inspectPlainRecord(options).ok) {
      return refuse(DAILY_REASONS.INVALID_OPTIONS, { field: 'options' });
    }
    const results = [];
    for (const reward of listRewardsInternal()) {
      results.push(creditDailyReward(progress, reward, options));
    }
    return deepFreeze(results);
  }

  /* ------------------------------------------------------------------------ */
  /* Snapshot / restore                                                       */
  /* ------------------------------------------------------------------------ */

  function encodeSnapshot() {
    return deepFreeze({
      version: DAILY_SNAPSHOT_VERSION,
      schemaVersion: DAILY_SNAPSHOT_SCHEMA_VERSION,
      kind: DAILY_SNAPSHOT_KIND,
      tickHz: DAILY_TICK_HZ,
      fixedDt: DAILY_FIXED_DT,
      playerId,
      catalogDigest: catalog.digest,
      generatorVersion,
      templateCatalogVersion,
      clock,
      lastEventTick,
      lastAggregateTick,
      lastObservedAtMs,
      binding,
      calendar: calendarState,
      set: currentSet,
      rows: rows.map(rowSnapshotRecord),
      openRides: [...openRides.values()]
        .sort((a, b) => compareCodeUnits(a.rideId, b.rideId))
        .map((ride) => ({
          rideId: ride.rideId,
          vehicleId: ride.vehicleId,
          pickupTick: ride.pickupTick,
          pickupMode: ride.pickupMode,
          startedManual: ride.startedManual,
          modes: [...ride.modes],
          changed: ride.changed,
          collisions: ride.collisions,
        })),
      manualByVehicle: [...manualByVehicle.entries()]
        .sort((a, b) => compareCodeUnits(a[0], b[0]))
        .map(([vehicleId, entry]) => ({ vehicleId, rideId: entry.rideId, startedTick: entry.startedTick })),
      recentRides: [...recentRides.map.values()]
        .sort((a, b) => compareCodeUnits(a.rideId, b.rideId))
        .map((ride) => ({ ...ride })),
      rideAggregates: [...rideAggregates.map.values()]
        .sort((a, b) => compareCodeUnits(a.rideId, b.rideId))
        .map((entry) => ({ ...entry })),
      eventRegistry: [...eventRegistry.values()].map((entry) => ({ ...entry })),
      aggregateRegistry: [...aggregateRegistry.values()].map((entry) => ({ ...entry })),
      rewardRegistry: rewardOrder.map((identity) => rewardRegistry.get(identity)),
      history: history.map((entry) => ({
        ...entry,
        rows: entry.rows.map((row) => ({ ...row, creditedRideIds: [...row.creditedRideIds] })),
      })),
      counters: cloneCounters(counters),
      capabilityDrift: lastCapabilityDrift,
    });
  }

  function decodeSnapshotInternal(raw, options = {}) {
    const inspected = inspectPlainRecord(raw);
    if (!inspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: inspected.field });
    const allowed = checkAllowedFields(inspected, SNAPSHOT_FIELDS);
    if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: allowed.field });
    const required = checkRequiredFields(inspected, SNAPSHOT_FIELDS);
    if (!required.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: required.field });
    const fields = inspected.fields;
    if (fields.get('version') !== DAILY_SNAPSHOT_VERSION
      || fields.get('schemaVersion') !== DAILY_SNAPSHOT_SCHEMA_VERSION
      || fields.get('kind') !== DAILY_SNAPSHOT_KIND
      || fields.get('tickHz') !== DAILY_TICK_HZ
      || fields.get('fixedDt') !== DAILY_FIXED_DT) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT);
    }
    const snapPlayerId = fields.get('playerId');
    if (!isBoundedId(snapPlayerId, DAILY_LIMITS.playerIdCodeUnits)) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'playerId' });
    }
    if (options.playerId !== undefined && snapPlayerId !== options.playerId) {
      return refuse(DAILY_REASONS.PLAYER_MISMATCH, { field: 'playerId' });
    }
    const snapCatalogDigest = fields.get('catalogDigest');
    if (options.catalog && snapCatalogDigest !== options.catalog.digest) {
      return refuse(DAILY_REASONS.CATALOG_MISMATCH, { field: 'catalogDigest' });
    }
    const snapGeneratorVersion = fields.get('generatorVersion');
    const snapCatalogVersion = fields.get('templateCatalogVersion');
    if (options.generatorVersion !== undefined && snapGeneratorVersion !== options.generatorVersion) {
      return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'generatorVersion' });
    }
    if (options.templateCatalogVersion !== undefined && snapCatalogVersion !== options.templateCatalogVersion) {
      return refuse(DAILY_REASONS.VERSION_MISMATCH, { field: 'templateCatalogVersion' });
    }
    const snapClock = fields.get('clock');
    if (!isNonNegativeSafeInteger(snapClock)) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'clock' });
    }
    if (options.minimumTick !== undefined && snapClock < options.minimumTick) {
      return refuse(DAILY_REASONS.STALE_TICK, { field: 'clock' });
    }
    const lastEventTick = fields.get('lastEventTick');
    const lastAggregateTick = fields.get('lastAggregateTick');
    if ((lastEventTick !== null && !isNonNegativeSafeInteger(lastEventTick))
      || (lastAggregateTick !== null && !isNonNegativeSafeInteger(lastAggregateTick))) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'lastEventTick' });
    }
    if ((lastEventTick !== null && lastEventTick > snapClock)
      || (lastAggregateTick !== null && lastAggregateTick > snapClock)) {
      return refuse(DAILY_REASONS.STALE_TICK, { field: 'lastEventTick' });
    }
    const lastObservedAtMs = fields.get('lastObservedAtMs');
    if (lastObservedAtMs !== null && !isNonNegativeSafeInteger(lastObservedAtMs)) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'lastObservedAtMs' });
    }
    const bindingRaw = fields.get('binding');
    let decodedBinding = null;
    if (bindingRaw !== null) {
      const bindingInspected = inspectPlainRecord(bindingRaw);
      if (!bindingInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'binding' });
      const bindingAllowed = checkAllowedFields(bindingInspected, ['sessionId', 'worldEpoch']);
      if (!bindingAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'binding' });
      const bindingRequired = checkRequiredFields(bindingInspected, ['sessionId', 'worldEpoch']);
      if (!bindingRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'binding' });
      const sessionId = bindingInspected.fields.get('sessionId');
      const worldEpoch = bindingInspected.fields.get('worldEpoch');
      if (!isBoundedId(sessionId, 256) || !isNonNegativeSafeInteger(worldEpoch)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'binding' });
      }
      decodedBinding = { sessionId, worldEpoch };
    }

    let decodedCalendar = null;
    if (fields.get('calendar') !== null) {
      const calResult = validateCalendarState(fields.get('calendar'));
      if (!calResult.ok) return refuse(DAILY_REASONS.CALENDAR_MISMATCH, { field: 'calendar' });
      decodedCalendar = calResult.calendar;
    }
    let decodedSet = null;
    if (fields.get('set') !== null) {
      const setResult = validateDailySet(fields.get('set'), {
        catalog: options.catalog,
        expectedPlayerId: snapPlayerId,
        expectedGeneratorVersion: snapGeneratorVersion,
        expectedTemplateCatalogVersion: snapCatalogVersion,
      });
      if (!setResult.ok) return refuse(setResult.reason, { field: 'set' });
      decodedSet = setResult.set;
    }
    if ((decodedCalendar === null) !== (decodedSet === null)) {
      return refuse(DAILY_REASONS.STATE_INVALID, { field: 'set' });
    }
    if (decodedSet) {
      if (decodedCalendar.activeDate !== decodedSet.dailyDate
        || decodedCalendar.timeZone !== decodedSet.calendarTimeZone
        || decodedCalendar.day.localDate !== decodedSet.dailyDate
        || decodedCalendar.day.dayStartMs !== decodedSet.dayStartMs
        || decodedCalendar.day.expiresAtMs !== decodedSet.expiresAt) {
        return refuse(DAILY_REASONS.CALENDAR_MISMATCH, { field: 'calendar' });
      }
      if (lastObservedAtMs === null
        || lastObservedAtMs < decodedSet.dayStartMs
        || lastObservedAtMs >= decodedSet.expiresAt) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'lastObservedAtMs' });
      }
    } else if (lastObservedAtMs !== null) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'lastObservedAtMs' });
    }

    const rawRows = fields.get('rows');
    if (!Array.isArray(rawRows) || rawRows.length !== (decodedSet ? DAILY_SLOTS : 0)) {
      return refuse(DAILY_REASONS.ROW_MISMATCH, { field: 'rows' });
    }
    const decodedRows = [];
    const setInstanceBySlot = new Map();
    if (decodedSet) {
      for (const instance of decodedSet.instances) setInstanceBySlot.set(instance.slot, instance);
    }
    for (let index = 0; index < rawRows.length; index += 1) {
      const path = `rows[${index}]`;
      const rowInspected = inspectPlainRecord(rawRows[index]);
      if (!rowInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const rowAllowed = checkAllowedFields(rowInspected, ROW_SNAPSHOT_FIELDS);
      if (!rowAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${rowAllowed.field}` });
      const rowRequired = checkRequiredFields(rowInspected, ROW_SNAPSHOT_FIELDS);
      if (!rowRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${rowRequired.field}` });
      const rf = rowInspected.fields;
      const slot = rf.get('slot');
      const instance = setInstanceBySlot.get(slot);
      if (!instance || index + 1 !== slot) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.slot` });
      }
      if (rf.get('instanceId') !== instance.instanceId || rf.get('templateId') !== instance.templateId) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.instanceId` });
      }
      const state = rf.get('state');
      if (typeof state !== 'string' || !ROW_STATE_SET.has(state)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.state` });
      }
      const progress = rf.get('progress');
      if (!isNonNegativeSafeInteger(progress) || progress > instance.objective.target) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.progress` });
      }
      const mixedCounted = rf.get('mixedCounted');
      if (!isNonNegativeSafeInteger(mixedCounted) || mixedCounted > progress) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.mixedCounted` });
      }
      const startedTick = rf.get('startedTick');
      const deadlineTick = rf.get('deadlineTick');
      if ((startedTick !== null && !isNonNegativeSafeInteger(startedTick))
        || (deadlineTick !== null && !isNonNegativeSafeInteger(deadlineTick))) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.startedTick` });
      }
      if ((startedTick === null) !== (deadlineTick === null)
        || (startedTick !== null && deadlineTick !== startedTick + instance.objective.windowTicks)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.deadlineTick` });
      }
      if (instance.objective.windowTicks === null && startedTick !== null) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.startedTick` });
      }
      const completedTick = rf.get('completedTick');
      const closedTick = rf.get('closedTick');
      const closeReason = rf.get('closeReason');
      const expiredAtMs = rf.get('expiredAtMs');
      if (completedTick !== null && !isNonNegativeSafeInteger(completedTick)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.completedTick` });
      }
      if (closedTick !== null && !isNonNegativeSafeInteger(closedTick)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.closedTick` });
      }
      if (expiredAtMs !== null && !isNonNegativeSafeInteger(expiredAtMs)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.expiredAtMs` });
      }
      if (state === DAILY_ROW_STATES.ACTIVE) {
        if (progress >= instance.objective.target
          || completedTick !== null || closedTick !== null || closeReason !== null || expiredAtMs !== null) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: path });
        }
      } else if (state === DAILY_ROW_STATES.COMPLETED) {
        if (progress !== instance.objective.target || completedTick === null
          || closedTick !== completedTick || closeReason !== null) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: path });
        }
      } else if (state === DAILY_ROW_STATES.FAILED) {
        if (closeReason === null || !ROW_CLOSE_REASON_SET.has(closeReason)
          || closeReason === DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED
          || closedTick === null || completedTick !== null) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: path });
        }
      } else if (state === DAILY_ROW_STATES.EXPIRED) {
        if (closeReason !== DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED
          || closedTick === null || completedTick !== null || expiredAtMs === null) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: path });
        }
      }
      const incidents = rf.get('incidents');
      const modeMismatches = rf.get('modeMismatches');
      if (!isNonNegativeSafeInteger(incidents) || !isNonNegativeSafeInteger(modeMismatches)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.incidents` });
      }
      const lastRideDurationTicks = rf.get('lastRideDurationTicks');
      if (lastRideDurationTicks !== null && !isNonNegativeSafeInteger(lastRideDurationTicks)) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.lastRideDurationTicks` });
      }
      let lastRide = null;
      if (rf.get('lastRide') !== null) {
        const lrInspected = inspectPlainRecord(rf.get('lastRide'));
        if (!lrInspected.ok) return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.lastRide` });
        const lrAllowed = checkAllowedFields(lrInspected, LAST_RIDE_FIELDS);
        if (!lrAllowed.ok) return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.lastRide` });
        const lrRequired = checkRequiredFields(lrInspected, LAST_RIDE_FIELDS);
        if (!lrRequired.ok) return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.lastRide` });
        const lrf = lrInspected.fields;
        if (!isBoundedId(lrf.get('rideId'), 128)
          || !isBoundedId(lrf.get('vehicleId'), 128)
          || !isNonNegativeSafeInteger(lrf.get('pickupTick'))
          || !isNonNegativeSafeInteger(lrf.get('dropoffTick'))
          || lrf.get('dropoffTick') < lrf.get('pickupTick')
          || lrf.get('durationTicks') !== lrf.get('dropoffTick') - lrf.get('pickupTick')
          || !RIDE_MODE_SET.has(lrf.get('mode'))
          || typeof lrf.get('clean') !== 'boolean'
          || !isNullableBoundedId(lrf.get('zoneId'), 128)) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.lastRide` });
        }
        lastRide = deepFreeze({ ...Object.fromEntries(lrf.entries()) });
      }
      const rawCredited = rf.get('creditedRideIds');
      if (!Array.isArray(rawCredited)
        || rawCredited.length > DAILY_LIMITS.maxCreditedRidesPerRow) {
        return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.creditedRideIds` });
      }
      const creditedRideIds = [];
      for (let cr = 0; cr < rawCredited.length; cr += 1) {
        if (!isBoundedId(rawCredited[cr], 256) || creditedRideIds.includes(rawCredited[cr])) {
          return refuse(DAILY_REASONS.ROW_MISMATCH, { field: `${path}.creditedRideIds` });
        }
        creditedRideIds.push(rawCredited[cr]);
      }
      const decodedRow = {
        spec: instance,
        state,
        progress,
        mixedCounted,
        startedTick,
        deadlineTick,
        completedTick,
        closedTick,
        closeReason,
        incidents,
        expiredAtMs,
        lastRideDurationTicks,
        lastRide,
        modeMismatches,
        creditedRideIds,
      };
      if (state === DAILY_ROW_STATES.COMPLETED) {
        const rewardIdentity = dailyRewardId(snapPlayerId, instance.instanceId);
        if (!rewardRegistryHasRaw(fields.get('rewardRegistry'), rewardIdentity)) {
          return refuse(DAILY_REASONS.REWARD_MISMATCH, { field: 'rewardRegistry' });
        }
      }
      decodedRows.push(decodedRow);
    }

    const decodedOpenRides = new Map();
    const rawOpenRides = fields.get('openRides');
    if (!Array.isArray(rawOpenRides) || rawOpenRides.length > DAILY_LIMITS.maxOpenRides) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'openRides' });
    }
    for (let index = 0; index < rawOpenRides.length; index += 1) {
      const path = `openRides[${index}]`;
      const itemInspected = inspectPlainRecord(rawOpenRides[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, OPEN_RIDE_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, OPEN_RIDE_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const of = itemInspected.fields;
      const rideId = of.get('rideId');
      const vehicleId = of.get('vehicleId');
      const pickupTick = of.get('pickupTick');
      const pickupMode = of.get('pickupMode');
      const startedManual = of.get('startedManual');
      const modes = of.get('modes');
      const changed = of.get('changed');
      const collisions = of.get('collisions');
      if (!isBoundedId(rideId, 128) || decodedOpenRides.has(rideId)
        || !isBoundedId(vehicleId, 128)
        || !isNonNegativeSafeInteger(pickupTick)
        || typeof pickupMode !== 'string' || !RIDE_MODE_SET.has(pickupMode)
        || typeof startedManual !== 'boolean'
        || !Array.isArray(modes) || modes.length === 0 || modes.length > 4
        || !modes.every((mode) => typeof mode === 'string' && RIDE_MODE_SET.has(mode))
        || new Set(modes).size !== modes.length
        || typeof changed !== 'boolean'
        || !isNonNegativeSafeInteger(collisions)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedOpenRides.set(rideId, {
        rideId,
        vehicleId,
        pickupTick,
        pickupMode,
        startedManual,
        modes: [...modes].sort(compareCodeUnits),
        changed,
        collisions,
      });
    }

    const decodedManual = new Map();
    const rawManual = fields.get('manualByVehicle');
    if (!Array.isArray(rawManual) || rawManual.length > DAILY_LIMITS.maxTrackedVehicles) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'manualByVehicle' });
    }
    for (let index = 0; index < rawManual.length; index += 1) {
      const path = `manualByVehicle[${index}]`;
      const itemInspected = inspectPlainRecord(rawManual[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, MANUAL_ENTRY_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, MANUAL_ENTRY_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const vehicleId = itemInspected.fields.get('vehicleId');
      const rideId = itemInspected.fields.get('rideId');
      const startedTick = itemInspected.fields.get('startedTick');
      if (!isBoundedId(vehicleId, 128) || decodedManual.has(vehicleId)
        || !isNullableBoundedId(rideId, 128)
        || !isNonNegativeSafeInteger(startedTick)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedManual.set(vehicleId, { rideId, startedTick });
    }

    const decodedRecentRides = createBoundedMap(DAILY_LIMITS.maxRecentRides);
    const rawRecent = fields.get('recentRides');
    if (!Array.isArray(rawRecent) || rawRecent.length > DAILY_LIMITS.maxRecentRides) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'recentRides' });
    }
    for (let index = 0; index < rawRecent.length; index += 1) {
      const path = `recentRides[${index}]`;
      const itemInspected = inspectPlainRecord(rawRecent[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, RECENT_RIDE_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, RECENT_RIDE_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const rf = itemInspected.fields;
      const rideId = rf.get('rideId');
      if (!isBoundedId(rideId, 128) || decodedRecentRides.has(rideId)
        || !isBoundedId(rf.get('vehicleId'), 128)
        || !isNonNegativeSafeInteger(rf.get('pickupTick'))
        || !isNonNegativeSafeInteger(rf.get('dropoffTick'))
        || rf.get('dropoffTick') < rf.get('pickupTick')
        || rf.get('durationTicks') !== rf.get('dropoffTick') - rf.get('pickupTick')
        || !RIDE_MODE_SET.has(rf.get('mode'))
        || typeof rf.get('clean') !== 'boolean'
        || !isNonNegativeSafeInteger(rf.get('collisions'))
        || !isNullableBoundedId(rf.get('zoneId'), 128)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedRecentRides.set(rideId, {
        rideId,
        vehicleId: rf.get('vehicleId'),
        pickupTick: rf.get('pickupTick'),
        dropoffTick: rf.get('dropoffTick'),
        durationTicks: rf.get('durationTicks'),
        mode: rf.get('mode'),
        clean: rf.get('clean'),
        collisions: rf.get('collisions'),
        zoneId: rf.get('zoneId'),
      });
    }

    const decodedRideAggregates = createBoundedMap(DAILY_LIMITS.maxRideAggregates);
    const rawAggregates = fields.get('rideAggregates');
    if (!Array.isArray(rawAggregates) || rawAggregates.length > DAILY_LIMITS.maxRideAggregates) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'rideAggregates' });
    }
    for (let index = 0; index < rawAggregates.length; index += 1) {
      const path = `rideAggregates[${index}]`;
      const itemInspected = inspectPlainRecord(rawAggregates[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, RIDE_AGGREGATE_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, RIDE_AGGREGATE_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const af = itemInspected.fields;
      const rideId = af.get('rideId');
      if (!isBoundedId(rideId, 128) || decodedRideAggregates.has(rideId)
        || (af.get('rating') !== null && (!isFiniteNumber(af.get('rating')) || af.get('rating') < 0 || af.get('rating') > 5))
        || (af.get('comfortPassed') !== null && typeof af.get('comfortPassed') !== 'boolean')
        || (af.get('ratingTick') !== null && !isNonNegativeSafeInteger(af.get('ratingTick')))
        || (af.get('comfortTick') !== null && !isNonNegativeSafeInteger(af.get('comfortTick')))) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedRideAggregates.set(rideId, {
        rideId,
        rating: af.get('rating') === null ? null : cleanZero(af.get('rating')),
        comfortPassed: af.get('comfortPassed'),
        ratingTick: af.get('ratingTick'),
        comfortTick: af.get('comfortTick'),
      });
    }

    const decodedEventRegistry = new Map();
    let decodedEventCodeUnits = 0;
    const rawEventRegistry = fields.get('eventRegistry');
    if (!Array.isArray(rawEventRegistry)
      || rawEventRegistry.length > DAILY_LIMITS.maxEventIdentities) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'eventRegistry' });
    }
    for (let index = 0; index < rawEventRegistry.length; index += 1) {
      const path = `eventRegistry[${index}]`;
      const itemInspected = inspectPlainRecord(rawEventRegistry[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, EVENT_REGISTRY_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, EVENT_REGISTRY_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const ef = itemInspected.fields;
      const eventId = ef.get('eventId');
      const fingerprint = ef.get('fingerprint');
      const type = ef.get('type');
      const tick = ef.get('tick');
      if (!isBoundedId(eventId, 256) || decodedEventRegistry.has(eventId)
        || typeof fingerprint !== 'string' || !HEX_16_PATTERN.test(fingerprint)
        || !isBoundedId(type, 64) || !isNonNegativeSafeInteger(tick)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedEventRegistry.set(eventId, { eventId, fingerprint, type, tick });
      decodedEventCodeUnits += eventId.length + fingerprint.length + type.length;
    }
    if (decodedEventCodeUnits > DAILY_LIMITS.maxEventRegistryCodeUnits) {
      return refuse(DAILY_REASONS.REGISTRY_MISMATCH, { field: 'eventRegistry' });
    }

    const decodedAggregateRegistry = new Map();
    let decodedAggregateCodeUnits = 0;
    const rawAggregateRegistry = fields.get('aggregateRegistry');
    if (!Array.isArray(rawAggregateRegistry)
      || rawAggregateRegistry.length > DAILY_LIMITS.maxAggregateIdentities) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'aggregateRegistry' });
    }
    for (let index = 0; index < rawAggregateRegistry.length; index += 1) {
      const path = `aggregateRegistry[${index}]`;
      const itemInspected = inspectPlainRecord(rawAggregateRegistry[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, AGGREGATE_REGISTRY_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, AGGREGATE_REGISTRY_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const af = itemInspected.fields;
      const aggregateId = af.get('aggregateId');
      const fingerprint = af.get('fingerprint');
      const kind = af.get('kind');
      const tick = af.get('tick');
      if (!isBoundedId(aggregateId, 256) || decodedAggregateRegistry.has(aggregateId)
        || typeof fingerprint !== 'string' || !HEX_16_PATTERN.test(fingerprint)
        || typeof kind !== 'string' || !AGGREGATE_KIND_SET.has(kind)
        || !isNonNegativeSafeInteger(tick)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      decodedAggregateRegistry.set(aggregateId, { aggregateId, fingerprint, kind, tick });
      decodedAggregateCodeUnits += aggregateId.length + fingerprint.length + kind.length;
    }
    if (decodedAggregateCodeUnits > DAILY_LIMITS.maxAggregateRegistryCodeUnits) {
      return refuse(DAILY_REASONS.REGISTRY_MISMATCH, { field: 'aggregateRegistry' });
    }

    const decodedRewardRegistry = new Map();
    const decodedRewardOrder = [];
    const rawRewardRegistry = fields.get('rewardRegistry');
    if (!Array.isArray(rawRewardRegistry)
      || rawRewardRegistry.length > DAILY_LIMITS.maxRewards) {
      return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'rewardRegistry' });
    }
    for (let index = 0; index < rawRewardRegistry.length; index += 1) {
      const path = `rewardRegistry[${index}]`;
      const itemInspected = inspectPlainRecord(rawRewardRegistry[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, REWARD_ROW_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, REWARD_ROW_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const projected = projectDailyRewardForProgress(rawRewardRegistry[index]);
      if (!projected.ok) return refuse(projected.reason, { field: path });
      const rf = itemInspected.fields;
      const rewardIdentity = rf.get('rewardIdentity');
      if (decodedRewardRegistry.has(rewardIdentity)
        || rf.get('playerId') !== snapPlayerId
        || !isPositiveSafeInteger(rf.get('slot')) || rf.get('slot') > DAILY_SLOTS
        || !isBoundedId(rf.get('dailyDate'), 16)
        || !isNonNegativeSafeInteger(rf.get('tick'))) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      }
      if (!isBoundedId(rf.get('templateId'), DAILY_LIMITS.templateIdCodeUnits)) {
        return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.templateId` });
      }
      const reward = deepFreeze({ ...Object.fromEntries(rf.entries()) });
      decodedRewardRegistry.set(rewardIdentity, reward);
      decodedRewardOrder.push(rewardIdentity);
    }
    if (decodedSet) {
      for (const row of decodedRows) {
        if (row.state !== DAILY_ROW_STATES.COMPLETED) continue;
        const rewardIdentity = dailyRewardId(snapPlayerId, row.spec.instanceId);
        const reward = decodedRewardRegistry.get(rewardIdentity);
        if (!reward
          || reward.slot !== row.spec.slot
          || reward.templateId !== row.spec.templateId
          || reward.dailyDate !== decodedSet.dailyDate
          || reward.amountMicroXp !== row.spec.reward.amountMicroXp
          || reward.tick !== row.completedTick) {
          return refuse(DAILY_REASONS.REWARD_MISMATCH, { field: 'rewardRegistry' });
        }
      }
    }

    const decodedHistory = [];
    const rawHistory = fields.get('history');
    if (!Array.isArray(rawHistory) || rawHistory.length > DAILY_LIMITS.maxHistoryDays) {
      return refuse(DAILY_REASONS.HISTORY_LIMIT, { field: 'history' });
    }
    for (let index = 0; index < rawHistory.length; index += 1) {
      const path = `history[${index}]`;
      const itemInspected = inspectPlainRecord(rawHistory[index]);
      if (!itemInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: path });
      const itemAllowed = checkAllowedFields(itemInspected, HISTORY_FIELDS);
      if (!itemAllowed.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemAllowed.field}` });
      const itemRequired = checkRequiredFields(itemInspected, HISTORY_FIELDS);
      if (!itemRequired.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: `${path}.${itemRequired.field}` });
      const hf = itemInspected.fields;
      const entryDigest = hf.get('entryDigest');
      const entryBase = {
        dailyDate: hf.get('dailyDate'),
        calendarTimeZone: hf.get('calendarTimeZone'),
        seed: hf.get('seed'),
        signature: hf.get('signature'),
        generatedAt: hf.get('generatedAt'),
        expiresAt: hf.get('expiresAt'),
        expiredIncomplete: hf.get('expiredIncomplete'),
        completed: hf.get('completed'),
        failed: hf.get('failed'),
        rows: hf.get('rows'),
      };
      if (typeof entryDigest !== 'string' || !HEX_16_PATTERN.test(entryDigest)
        || entryDigest !== fnv1a64Hex(canonicalStringify(entryBase))) {
        return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: `${path}.entryDigest` });
      }
      if (!isValidLocalDate(entryBase.dailyDate)
        || !validateTimeZone(entryBase.calendarTimeZone).ok
        || !isNonNegativeSafeInteger(entryBase.seed) || entryBase.seed > 0xffffffff
        || typeof entryBase.signature !== 'string' || !HEX_16_PATTERN.test(entryBase.signature)
        || !isNonNegativeSafeInteger(entryBase.generatedAt)
        || !isNonNegativeSafeInteger(entryBase.expiresAt)
        || entryBase.generatedAt >= entryBase.expiresAt
        || !isNonNegativeSafeInteger(entryBase.expiredIncomplete)
        || !isNonNegativeSafeInteger(entryBase.completed)
        || !isNonNegativeSafeInteger(entryBase.failed)
        || !Array.isArray(entryBase.rows) || entryBase.rows.length !== DAILY_SLOTS) {
        return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: path });
      }
      const historyRowSlots = new Set();
      const historyRowStates = { EXPIRED: 0, COMPLETED: 0, FAILED: 0 };
      for (let rowIndex = 0; rowIndex < entryBase.rows.length; rowIndex += 1) {
        const rowPath = `${path}.rows[${rowIndex}]`;
        const rowInspected = inspectPlainRecord(entryBase.rows[rowIndex]);
        if (!rowInspected.ok) return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: rowPath });
        const rowAllowed = checkAllowedFields(rowInspected, ROW_SNAPSHOT_FIELDS);
        if (!rowAllowed.ok) return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: rowPath });
        const rowRequired = checkRequiredFields(rowInspected, ROW_SNAPSHOT_FIELDS);
        if (!rowRequired.ok) return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: rowPath });
        const hrf = rowInspected.fields;
        const slot = hrf.get('slot');
        const state = hrf.get('state');
        if (!isPositiveSafeInteger(slot) || slot > DAILY_SLOTS || historyRowSlots.has(slot)
          || typeof state !== 'string' || !['EXPIRED', 'COMPLETED', 'FAILED'].includes(state)
          || !isBoundedId(hrf.get('instanceId'), DAILY_LIMITS.identityCodeUnits)
          || !isBoundedId(hrf.get('templateId'), DAILY_LIMITS.templateIdCodeUnits)
          || !isNonNegativeSafeInteger(hrf.get('progress'))
          || !isNonNegativeSafeInteger(hrf.get('incidents'))
          || !isNonNegativeSafeInteger(hrf.get('modeMismatches'))) {
          return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: rowPath });
        }
        historyRowSlots.add(slot);
        historyRowStates[state] += 1;
      }
      if (historyRowStates.EXPIRED !== entryBase.expiredIncomplete
        || historyRowStates.COMPLETED !== entryBase.completed
        || historyRowStates.FAILED !== entryBase.failed) {
        return refuse(DAILY_REASONS.HISTORY_MISMATCH, { field: path });
      }
      const entry = {
        ...entryBase,
        rows: entryBase.rows.map((row) => ({ ...row, creditedRideIds: [...row.creditedRideIds] })),
        entryDigest,
      };
      decodedHistory.push(entry);
    }

    const rawCounters = fields.get('counters');
    const countersInspected = inspectPlainRecord(rawCounters);
    if (!countersInspected.ok || countersInspected.names.length !== COUNTER_KEYS.length) {
      return refuse(DAILY_REASONS.COUNTER_MISMATCH, { field: 'counters' });
    }
    const decodedCounters = createCounters();
    for (const key of COUNTER_KEYS) {
      if (!countersInspected.fields.has(key)
        || !isNonNegativeSafeInteger(countersInspected.fields.get(key))) {
        return refuse(DAILY_REASONS.COUNTER_MISMATCH, { field: `counters.${key}` });
      }
      decodedCounters[key] = countersInspected.fields.get(key);
    }
    if (decodedCounters.rewardsGranted !== decodedRewardOrder.length) {
      return refuse(DAILY_REASONS.COUNTER_MISMATCH, { field: 'counters.rewardsGranted' });
    }
    let capabilityDrift = null;
    if (fields.get('capabilityDrift') !== null) {
      const driftRaw = fields.get('capabilityDrift');
      const driftInspected = inspectPlainRecord(driftRaw);
      if (!driftInspected.ok) return refuse(DAILY_REASONS.INVALID_SNAPSHOT, { field: 'capabilityDrift' });
      capabilityDrift = deepFreeze(JSON.parse(JSON.stringify(driftRaw)));
    }

    return {
      ok: true,
      reason: null,
      decoded: {
        clock: snapClock,
        lastEventTick,
        lastAggregateTick,
        lastObservedAtMs,
        binding: decodedBinding,
        calendar: decodedCalendar,
        set: decodedSet,
        rows: decodedRows,
        openRides: decodedOpenRides,
        manualByVehicle: decodedManual,
        recentRides: decodedRecentRides,
        rideAggregates: decodedRideAggregates,
        eventRegistry: decodedEventRegistry,
        eventCodeUnits: decodedEventCodeUnits,
        aggregateRegistry: decodedAggregateRegistry,
        aggregateCodeUnits: decodedAggregateCodeUnits,
        rewardRegistry: decodedRewardRegistry,
        rewardOrder: decodedRewardOrder,
        history: decodedHistory,
        counters: decodedCounters,
        capabilityDrift,
      },
    };
  }

  function rewardRegistryHasRaw(rawRegistry, rewardIdentity) {
    if (!Array.isArray(rawRegistry)) return false;
    return rawRegistry.some((entry) => entry && typeof entry === 'object'
      && entry.rewardIdentity === rewardIdentity);
  }

  function restore(raw) {
    const decoded = decodeSnapshotInternal(raw, {
      catalog,
      playerId,
      generatorVersion,
      templateCatalogVersion,
      minimumTick: clock,
    });
    if (!decoded.ok) {
      return refuse(decoded.reason, { restored: false, field: decoded.field });
    }
    const next = decoded.decoded;
    if (calendarState !== null && next.calendar !== null) {
      const currentHighest = localDateOrdinal(calendarState.highestObservedDate);
      const nextHighest = localDateOrdinal(next.calendar.highestObservedDate);
      if (nextHighest < currentHighest) {
        return refuse(DAILY_REASONS.STATE_REGRESSION, { restored: false, field: 'calendar.highestObservedDate' });
      }
    }
    if (next.calendar === null && calendarState !== null) {
      return refuse(DAILY_REASONS.STATE_REGRESSION, { restored: false, field: 'calendar' });
    }
    for (const identity of rewardOrder) {
      if (!next.rewardRegistry.has(identity)) {
        return refuse(DAILY_REASONS.REWARD_REGRESSION, { restored: false, field: 'rewardRegistry' });
      }
    }
    if (next.set === null && currentSet !== null) {
      return refuse(DAILY_REASONS.STATE_REGRESSION, { restored: false, field: 'set' });
    }
    const previousState = {
      clock,
      lastEventTick,
      lastAggregateTick,
      lastObservedAtMs,
      binding,
      calendarState,
      currentSet,
      rows,
      openRides,
      manualByVehicle,
      recentRides,
      rideAggregates,
      eventRegistry,
      eventCodeUnits,
      aggregateRegistry,
      aggregateCodeUnits,
      rewardRegistry,
      rewardOrder,
      history,
      counters,
      lastCapabilityDrift,
    };
    clock = next.clock;
    lastEventTick = next.lastEventTick;
    lastAggregateTick = next.lastAggregateTick;
    lastObservedAtMs = next.lastObservedAtMs;
    binding = next.binding === null ? null : deepFreeze({ ...next.binding });
    calendarState = next.calendar;
    currentSet = next.set;
    rows = next.rows;
    openRides = next.openRides;
    manualByVehicle = next.manualByVehicle;
    recentRides = next.recentRides;
    rideAggregates = next.rideAggregates;
    eventRegistry = next.eventRegistry;
    eventCodeUnits = next.eventCodeUnits;
    aggregateRegistry = next.aggregateRegistry;
    aggregateCodeUnits = next.aggregateCodeUnits;
    rewardRegistry = next.rewardRegistry;
    rewardOrder = next.rewardOrder;
    history = next.history;
    counters = next.counters;
    lastCapabilityDrift = next.capabilityDrift;
    const normalized = encodeSnapshot();
    if (canonicalStringify(normalized) !== canonicalStringify(raw)) {
      clock = previousState.clock;
      lastEventTick = previousState.lastEventTick;
      lastAggregateTick = previousState.lastAggregateTick;
      lastObservedAtMs = previousState.lastObservedAtMs;
      binding = previousState.binding;
      calendarState = previousState.calendarState;
      currentSet = previousState.currentSet;
      rows = previousState.rows;
      openRides = previousState.openRides;
      manualByVehicle = previousState.manualByVehicle;
      recentRides = previousState.recentRides;
      rideAggregates = previousState.rideAggregates;
      eventRegistry = previousState.eventRegistry;
      eventCodeUnits = previousState.eventCodeUnits;
      aggregateRegistry = previousState.aggregateRegistry;
      aggregateCodeUnits = previousState.aggregateCodeUnits;
      rewardRegistry = previousState.rewardRegistry;
      rewardOrder = previousState.rewardOrder;
      history = previousState.history;
      counters = previousState.counters;
      lastCapabilityDrift = previousState.lastCapabilityDrift;
      return refuse(DAILY_REASONS.SNAPSHOT_MISMATCH, { restored: false });
    }
    return allow({
      restored: true,
      tick: clock,
      dailyDate: currentSet ? currentSet.dailyDate : null,
      rewards: rewardOrder.length,
      rows: rows.length,
    });
  }

  return Object.freeze({
    get playerId() { return playerId; },
    get tick() { return clock; },
    get catalogDigest() { return catalog.digest; },
    get generatorVersion() { return generatorVersion; },
    get templateCatalogVersion() { return templateCatalogVersion; },
    activate,
    worldReset,
    advanceCalendar,
    advance,
    ingestEvent,
    ingest: ingestEvent,
    ingestAggregate,
    setStateAt,
    readModel,
    getSet,
    getRows,
    getHistory,
    getRewards,
    getReward,
    getRewardCreditInput,
    creditRewards,
    snapshot: encodeSnapshot,
    restore,
  });
}

/**
 * Pure validated snapshot verification for daily mission state. Options accept
 * `{ catalog?, playerId?, generatorVersion?, templateCatalogVersion?, tick? }`.
 * Returns `{ ok, reason, field?, snapshot? }` with a frozen verified snapshot.
 */
export function validateDailySnapshot(snapshot, options = {}) {
  const opts = inspectPlainRecord(options);
  if (!opts.ok) return refuse(DAILY_REASONS.INVALID_OPTIONS, { field: opts.field });
  const allowed = checkAllowedFields(opts, [
    'catalog', 'playerId', 'generatorVersion', 'templateCatalogVersion', 'tick',
  ]);
  if (!allowed.ok) return refuse(DAILY_REASONS.INVALID_OPTIONS, { field: allowed.field });
  const catalog = opts.fields.has('catalog') ? opts.fields.get('catalog') : DAILY_TEMPLATE_CATALOG;
  const temp = createDailyMissions({
    playerId: opts.fields.has('playerId')
      ? opts.fields.get('playerId')
      : (snapshot && typeof snapshot === 'object' && typeof snapshot.playerId === 'string' ? snapshot.playerId : 'snapshot-validator'),
    catalog,
    ...(opts.fields.has('generatorVersion') && typeof opts.fields.get('generatorVersion') === 'string'
      ? { generatorVersion: opts.fields.get('generatorVersion') } : {}),
    ...(opts.fields.has('templateCatalogVersion') && typeof opts.fields.get('templateCatalogVersion') === 'string'
      ? { templateCatalogVersion: opts.fields.get('templateCatalogVersion') } : {}),
    ...(opts.fields.has('tick') && isNonNegativeSafeInteger(opts.fields.get('tick'))
      ? { tick: opts.fields.get('tick') } : {}),
  });
  const decoded = temp.restore(snapshot);
  if (!decoded.ok) return decodeRefusal(decoded);
  const normalized = temp.snapshot();
  if (canonicalStringify(normalized) !== canonicalStringify(snapshot)) {
    return refuse(DAILY_REASONS.SNAPSHOT_MISMATCH);
  }
  return allow({ snapshot: normalized });
}

function decodeRefusal(result) {
  return refuse(result.reason, result.field !== undefined ? { field: result.field } : undefined);
}

export const DAILY_OBJECTIVE_TYPE_VALUES = Object.freeze(Object.values(DAILY_OBJECTIVE_TYPES));
export const DAILY_CONTROL_REQUIREMENT_VALUES = Object.freeze(Object.values(DAILY_CONTROL_REQUIREMENTS));
export const DAILY_FAMILY_VALUES = DAILY_FAMILY_IDS;
export const DAILY_CAPABILITY_GAP_VALUES = DAILY_CAPABILITY_GAP_IDS;
export const DAILY_CALENDAR_OUTCOME_VALUES = Object.freeze(Object.values(DAILY_CALENDAR_OUTCOMES));
export const DAILY_SUPPORTED_TIME_ZONE_NOTE = 'IANA timezone name validated syntactically; day offsets/lengths are supplied explicitly by the caller';
