/**
 * Pure challenge director: offer lifecycle, acceptance/decline, expiry,
 * active instances, anti-repetition, personal records, family/day reward
 * settlement, fast retry, deterministic reactions and verified snapshots
 * (PBI 335).
 *
 * Contract: `createChallengeDirector(options)` is a pure state machine over
 * the validated V1 (or composed V2) challenge catalog from
 * `src/sim/challenges.js`, explicit world snapshots and a bounded route port.
 * It has no wall clock, DOM, renderer, dispatcher ownership or XP ledger.
 *
 * Schemas: director `challenge-director-v1`, snapshot
 * `challenge-director-state-v1`, experience `challenge-experience-v1`,
 * experience snapshot `challenge-experience-state-v1` and panel read model
 * `challenge-panel-v1`.
 *
 * Lifecycle: attempts move `OFFERED -> ACCEPTED -> ACTIVE ->
 * COMPLETED/FAILED/CANCELLED` plus `OFFERED -> DECLINED/EXPIRED` and
 * `ACCEPTED -> CANCELLED` for session/world cancellation. Terminal states
 * never revive; invalid transitions return `INVALID_STATE`. Requesting an
 * offer is on demand; `advance` never plans or probes routes and only
 * performs bounded time/deadline/offer-window bookkeeping. Offers require
 * 15 s (1,800 ticks) of active simulation, a free player taxi and a clear
 * session, use a 45 s (5,400 tick) visible window, a 3 min (21,600 tick)
 * cooldown after any terminal result, a deterministic single-pass candidate
 * scan from a seed-derived index, anti-repetition over the last three
 * templates, an 8-attempt cap per template and at most 8 route probes per
 * offer. Each offer carries a uint32 seed, attempt number, objective snapshot
 * (validated PBI 334 plan), deadline, sessionId and worldEpoch.
 *
 * Read-only offer contract: offers never mutate the world and echo the seen
 * ride/passenger with `rideCancelled: false`, `assignmentChanged: false` and
 * `passengerMoved: false`. Acceptance requires a free taxi: passenger aboard
 * refuses `PASSENGER_ABOARD`, a dispatch claim refuses `TAXI_ASSIGNED` or a
 * changed player taxi refuses `BOUND_TO_TAXI`, leaving the offer/passenger
 * untouched. Acceptance binds a real caller-provided `rideRequestId` and
 * reserves the player taxi (`dispatchSuspended: true`) with pickup at the
 * player's real zone and dropoff at the first objective zone or declared
 * fallback.
 *
 * Experience: personal records are keyed by `(templateId, templateVersion)`
 * and compare lexicographically `progress`, relative time
 * `completedAtTick - activatedAtTick`, incidents and family quality (valid
 * drift ticks, distinct destroyed objects, comfort peaks, order violations
 * or LEARNING observation); only COMPLETED results are eligible and only a
 * strictly better rank vector replaces a record. Challenge rewards use the
 * stable family/day identity `challenge-reward(family,dailyDate)` credited
 * through the injected PBI 329 `PlayerProgress.creditMission` path; the same
 * family and local day pays once, Xp entries are never negative and
 * decline/offer expiry/failure/cancel/reset never call the ledger. Terminal
 * calendar resolution reuses PBI 333 `advanceDailyCalendar` with explicit
 * timezone/observedAtMs/offset/day length; rollback (including a timezone
 * moving backward) never opens a new credit. Chaos completions are local
 * records only (`LOCAL_RECORD_ONLY`). Fast retry delegates to director
 * restart only for a FAILED instance and produces a new identity/seed/
 * attempt with `newIdentity: true`, `xpDelta: 0` and the same family/day
 * reward identity. Reactions use authored template or closed system lines
 * with `tone`/`effect` in `CELEBRATION`/`COMMISERATION`/`SHRUG`/`NEUTRAL`,
 * `xpDelta: 0`, `penalty: 'NONE'`, bounded to 240 UTF-16 code units and
 * validated against external-upload, XP-loss-promise and insult patterns.
 *
 * Budgets: 8 attempts per template, 24 history entries / 4,096 UTF-16 code
 * units, 32 retained attempts, 32 record rows, 64 reward keys (oldest evicted
 * with a counter while the PBI 329 ledger still deduplicates), 240 UTF-16
 * code units per reaction and 8 route probes per offer. `snapshot()` returns
 * a frozen, digest-protected `challenge-director-state-v1` document;
 * `restore()` and `validateChallengeDirectorSnapshot()` reject forged,
 * tampered, foreign-identity, catalog-mismatched, stale or internally
 * inconsistent snapshots (`SNAPSHOT_INVALID`) without mutating state.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network or unseeded randomness; all returned data is deeply frozen; same
 * inputs produce byte-identical canonical output.
 *
 * Exports: `createChallengeDirector()`, `challengeFastRetry()`,
 * `parseChallengeReaction()`, `validateChallengeDirectorSnapshot()`,
 * `challengeDirectorSnapshotDigest()`, `challengeRewardId()`,
 * `challengeOfferId()`, `challengeInstanceId()`, `challengeRecordKey()`,
 * `challengeXpMicroForFamily()`, `challengeRankVector()`,
 * `compareChallengeRankVectors()`, `ChallengeDirectorError`, constants and
 * closed vocabularies (`CHALLENGE_DIRECTOR_VERSION`,
 * `CHALLENGE_DIRECTOR_SCHEMA_VERSION`,
 * `CHALLENGE_DIRECTOR_SNAPSHOT_VERSION`, `CHALLENGE_EXPERIENCE_SCHEMA_VERSION`,
 * `CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION`, `CHALLENGE_PANEL_SCHEMA_VERSION`,
 * `CHALLENGE_DIRECTOR_TICK_HZ`, `CHALLENGE_DIRECTOR_TIMINGS`,
 * `CHALLENGE_DIRECTOR_LIMITS`, `CHALLENGE_DIRECTOR_STATES`,
 * `CHALLENGE_STATE_LIST`, `CHALLENGE_LIVE_STATES`,
 * `CHALLENGE_TERMINAL_STATES`, `CHALLENGE_ACCEPTED_STATES`,
 * `CHALLENGE_STATE_TRANSITIONS`, `CHALLENGE_CANCELLATION_REASONS`,
 * `CHALLENGE_OFFER_CLOSE_REASONS`, `CHALLENGE_ATTEMPT_ORIGINS`,
 * `CHALLENGE_REWARD_STATUSES`, `CHALLENGE_REWARD_SKIP_REASONS`,
 * `CHALLENGE_RECORD_COMPARISONS`, `CHALLENGE_RECORD_OUTCOMES`,
 * `CHALLENGE_REACTION_TONES`, `CHALLENGE_SYSTEM_REACTIONS`,
 * `CHALLENGE_XP_CALIBRATION`, `CHALLENGE_DEFAULT_XP`,
 * `CHALLENGE_REWARD_XP_MICRO`, `CHALLENGE_DIRECTOR_REASONS`,
 * `CHALLENGE_WORLD_EFFECT_NONE`).
 */
import { TICK_HZ, FIXED_DT } from './events.js';
import {
  CHALLENGE_CAPABILITIES,
  CHALLENGE_CATALOG_VERSION,
  CHALLENGE_EVALUATORS_VERSION,
  CHALLENGE_LIMITS,
  CHALLENGE_OBJECTIVE_KINDS,
  CHALLENGE_PREFLIGHT_REASONS,
  CHALLENGE_SESSIONS,
  CHALLENGE_VERDICT_REASONS,
  CHALLENGE_VERDICT_STATUSES,
  CHALLENGE_ZONE_TYPES,
  ChallengeValidationError,
  V1_CHALLENGE_CATALOG,
  evaluateChallenge,
  planChallengeAttempt,
  preflightChallenge,
  validateChallengeCatalog,
  validateChallengePlan,
} from './challenges.js';
import {
  DAILY_CALENDAR_OUTCOMES,
  advanceDailyCalendar,
  isValidLocalDate,
  localDateOrdinal,
  validateDailyDay,
} from './daily.js';
import { randomUint32 } from './fleet-registry.js';
import {
  MISSION_REWARD_STATUS,
  MISSION_REWARD_TYPES,
  XP_CAUSE_TYPES,
  XP_MICRO_PER_XP,
} from './progress.js';

export const CHALLENGE_DIRECTOR_VERSION = '335-challenge-director-v1';
export const CHALLENGE_DIRECTOR_SCHEMA_VERSION = 'challenge-director-v1';
export const CHALLENGE_DIRECTOR_SNAPSHOT_VERSION = 'challenge-director-state-v1';
export const CHALLENGE_EXPERIENCE_SCHEMA_VERSION = 'challenge-experience-v1';
export const CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION = 'challenge-experience-state-v1';
export const CHALLENGE_PANEL_SCHEMA_VERSION = 'challenge-panel-v1';
export const CHALLENGE_DIRECTOR_TICK_HZ = TICK_HZ;
export const CHALLENGE_DIRECTOR_FIXED_DT = FIXED_DT;

/** Scheduler timings at 120 Hz (Docs/MISSIONS.md 8.3). */
export const CHALLENGE_DIRECTOR_TIMINGS = Object.freeze({
  initialOfferDelayTicks: TICK_HZ * 15,
  offerWindowTicks: TICK_HZ * 45,
  cooldownTicks: TICK_HZ * 3 * 60,
  scheduleCadenceTicks: TICK_HZ / 10,
  maxRouteProbesPerOffer: 8,
});

export const CHALLENGE_DIRECTOR_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxAttemptsPerTemplate: 8,
  maxRouteProbesPerOffer: 8,
  maxHistoryEntries: 24,
  maxHistoryCodeUnits: 4096,
  maxRetainedAttempts: 32,
  maxRecordRows: 32,
  maxRewardKeys: 64,
  maxReactionCodeUnits: 240,
  playerIdCodeUnits: 128,
  directorIdCodeUnits: 96,
  identityCodeUnits: 256,
  familyCodeUnits: 64,
  dailyDateCodeUnits: 10,
  maxWorkZones: 256,
  snapshotMaxDepth: 16,
  snapshotMaxNodes: 8192,
  snapshotMaxArrayLength: 2048,
  snapshotMaxStringCodeUnits: 2048,
});

export const CHALLENGE_DIRECTOR_STATES = Object.freeze({
  OFFERED: 'OFFERED',
  ACCEPTED: 'ACCEPTED',
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  DECLINED: 'DECLINED',
  EXPIRED: 'EXPIRED',
});
export const CHALLENGE_STATE_LIST = Object.freeze(Object.values(CHALLENGE_DIRECTOR_STATES));
export const CHALLENGE_LIVE_STATES = Object.freeze(['OFFERED', 'ACCEPTED', 'ACTIVE']);
export const CHALLENGE_ACCEPTED_STATES = Object.freeze(['ACCEPTED', 'ACTIVE']);
export const CHALLENGE_TERMINAL_STATES = Object.freeze([
  'COMPLETED', 'FAILED', 'CANCELLED', 'DECLINED', 'EXPIRED',
]);
export const CHALLENGE_STATE_TRANSITIONS = Object.freeze({
  OFFERED: Object.freeze(['ACCEPTED', 'DECLINED', 'EXPIRED']),
  ACCEPTED: Object.freeze(['ACTIVE', 'CANCELLED']),
  ACTIVE: Object.freeze(['COMPLETED', 'FAILED', 'CANCELLED']),
  COMPLETED: Object.freeze([]),
  FAILED: Object.freeze([]),
  CANCELLED: Object.freeze([]),
  DECLINED: Object.freeze([]),
  EXPIRED: Object.freeze([]),
});
const STATE_VALUES = new Set(CHALLENGE_STATE_LIST);
const TERMINAL_STATE_SET = new Set(CHALLENGE_TERMINAL_STATES);
const ACCEPTED_STATE_SET = new Set(CHALLENGE_ACCEPTED_STATES);

export const CHALLENGE_CANCELLATION_REASONS = Object.freeze({
  RESTART: 'RESTART',
  SCENARIO_RESET: 'SCENARIO_RESET',
  SESSION_LEFT: 'SESSION_LEFT',
});
const CANCELLATION_REASON_SET = new Set(Object.values(CHALLENGE_CANCELLATION_REASONS));

export const CHALLENGE_OFFER_CLOSE_REASONS = Object.freeze({
  DECLINED: 'DECLINED',
  OFFER_WINDOW_EXPIRED: 'OFFER_WINDOW_EXPIRED',
  OFFERS_DISABLED: 'OFFERS_DISABLED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  SESSION_LEFT: 'SESSION_LEFT',
});
const OFFER_CLOSE_REASON_SET = new Set(Object.values(CHALLENGE_OFFER_CLOSE_REASONS));

export const CHALLENGE_ATTEMPT_ORIGINS = Object.freeze({
  OFFER: 'OFFER',
  RESTART: 'RESTART',
  FAST_RETRY: 'FAST_RETRY',
});
const ORIGIN_SET = new Set(Object.values(CHALLENGE_ATTEMPT_ORIGINS));

export const CHALLENGE_REWARD_STATUSES = Object.freeze({
  GRANTED: 'GRANTED',
  DUPLICATE: 'DUPLICATE',
  SKIPPED: 'SKIPPED',
});
const REWARD_STATUS_SET = new Set(Object.values(CHALLENGE_REWARD_STATUSES));
export const CHALLENGE_REWARD_SKIP_REASONS = Object.freeze({
  NOT_COMPLETED: 'NOT_COMPLETED',
  LOCAL_RECORD_ONLY: 'LOCAL_RECORD_ONLY',
  ROLLBACK: 'ROLLBACK',
  PROGRESS_UNAVAILABLE: 'PROGRESS_UNAVAILABLE',
  PROGRESS_REFUSED: 'PROGRESS_REFUSED',
});
const REWARD_SKIP_REASON_SET = new Set(Object.values(CHALLENGE_REWARD_SKIP_REASONS));

export const CHALLENGE_RECORD_COMPARISONS = Object.freeze({
  BETTER: 'BETTER',
  EQUAL: 'EQUAL',
  WORSE: 'WORSE',
});
export const CHALLENGE_RECORD_OUTCOMES = Object.freeze({
  NEW_RECORD: 'NEW_RECORD',
  EQUAL: 'EQUAL',
  WORSE: 'WORSE',
  SKIPPED: 'SKIPPED',
});
const RECORD_COMPARISON_SET = new Set(Object.values(CHALLENGE_RECORD_COMPARISONS));
const RECORD_OUTCOME_SET = new Set(Object.values(CHALLENGE_RECORD_OUTCOMES));

export const CHALLENGE_REACTION_TONES = Object.freeze({
  CELEBRATION: 'CELEBRATION',
  COMMISERATION: 'COMMISERATION',
  SHRUG: 'SHRUG',
  NEUTRAL: 'NEUTRAL',
});
const REACTION_TONE_VALUES = Object.freeze(Object.values(CHALLENGE_REACTION_TONES));
const REACTION_TONE_SET = new Set(REACTION_TONE_VALUES);

export const CHALLENGE_SYSTEM_REACTIONS = Object.freeze({
  DECLINED: Object.freeze({
    key: 'challenge.system.declined',
    text: 'Offer declined. No XP is lost.',
    tone: 'NEUTRAL',
    effect: 'NEUTRAL',
  }),
  EXPIRED: Object.freeze({
    key: 'challenge.system.expired',
    text: 'The offer expired. No XP is lost.',
    tone: 'SHRUG',
    effect: 'SHRUG',
  }),
  CANCELLED: Object.freeze({
    key: 'challenge.system.cancelled',
    text: 'Challenge cancelled. No XP is lost.',
    tone: 'NEUTRAL',
    effect: 'NEUTRAL',
  }),
  OFFERS_DISABLED: Object.freeze({
    key: 'challenge.system.offersDisabled',
    text: 'Offers are paused. No XP is lost.',
    tone: 'SHRUG',
    effect: 'SHRUG',
  }),
});
const SYSTEM_REACTION_LIST = Object.freeze(Object.values(CHALLENGE_SYSTEM_REACTIONS));
const SYSTEM_REACTION_BY_KEY = new Map(SYSTEM_REACTION_LIST.map((entry) => [entry.key, entry]));

/**
 * Authored nominal challenge XP amounts in whole XP (calibration proposals,
 * not measured values). Chaos-only families pay 0 XP.
 */
export const CHALLENGE_XP_CALIBRATION = Object.freeze({
  efficiency: 100,
  exploration: 90,
  discipline: 90,
  precision: 100,
  'controlled-destruction': 0,
  experiment: 110,
});
export const CHALLENGE_DEFAULT_XP = 100;
export const CHALLENGE_REWARD_XP_MICRO = Object.freeze(
  Object.fromEntries(Object.entries(CHALLENGE_XP_CALIBRATION).map(([family, xp]) => [family, xp * XP_MICRO_PER_XP])),
);

export const CHALLENGE_WORLD_EFFECT_NONE = Object.freeze({
  rideCancelled: false,
  assignmentChanged: false,
  passengerMoved: false,
});

export const CHALLENGE_DIRECTOR_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_ID: 'INVALID_ID',
  INVALID_SEED: 'INVALID_SEED',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  INVALID_WORLD: 'INVALID_WORLD',
  INVALID_CATALOG: 'INVALID_CATALOG',
  INVALID_ROUTE_PORT: 'INVALID_ROUTE_PORT',
  INVALID_OBSERVATIONS: 'INVALID_OBSERVATIONS',
  INVALID_CALENDAR_DAY: 'INVALID_CALENDAR_DAY',
  CALENDAR_DAY_REQUIRED: 'CALENDAR_DAY_REQUIRED',
  OFFERS_DISABLED: 'OFFERS_DISABLED',
  OFFER_ALREADY_ACTIVE: 'OFFER_ALREADY_ACTIVE',
  INSTANCE_ALREADY_ACTIVE: 'INSTANCE_ALREADY_ACTIVE',
  ACTIVE_PLAY_REQUIRED: 'ACTIVE_PLAY_REQUIRED',
  COOLDOWN_ACTIVE: 'COOLDOWN_ACTIVE',
  NO_FREE_TAXI: 'NO_FREE_TAXI',
  ATTEMPT_LIMIT: 'ATTEMPT_LIMIT',
  NO_OFFER: 'NO_OFFER',
  NO_ACTIVE_INSTANCE: 'NO_ACTIVE_INSTANCE',
  OFFER_EXPIRED: 'OFFER_EXPIRED',
  OFFER_NOT_ACTIVE: 'OFFER_NOT_ACTIVE',
  INVALID_STATE: 'INVALID_STATE',
  DUPLICATE: 'DUPLICATE',
  NOT_FOUND: 'NOT_FOUND',
  NO_ELIGIBLE_TEMPLATE: 'NO_ELIGIBLE_TEMPLATE',
  SESSION_INVALID: 'SESSION_INVALID',
  SESSION_TRANSFER_IN_PROGRESS: 'SESSION_TRANSFER_IN_PROGRESS',
  SESSION_CHANGED: 'SESSION_CHANGED',
  SESSION_LEFT: 'SESSION_LEFT',
  SCENARIO_RESET: 'SCENARIO_RESET',
  TAXI_ASSIGNED: 'TAXI_ASSIGNED',
  PASSENGER_ABOARD: 'PASSENGER_ABOARD',
  BOUND_TO_TAXI: 'BOUND_TO_TAXI',
  UNCHANGED: 'UNCHANGED',
  RIDE_REQUEST_REQUIRED: 'RIDE_REQUEST_REQUIRED',
  PICKUP_ZONE_UNAVAILABLE: 'PICKUP_ZONE_UNAVAILABLE',
  NO_DROPOFF_ZONE: 'NO_DROPOFF_ZONE',
  ROUTE_UNREACHABLE: 'ROUTE_UNREACHABLE',
  DEADLINE_INFEASIBLE: 'DEADLINE_INFEASIBLE',
  CAPABILITY_MISSING: 'CAPABILITY_MISSING',
  CONTROL_UNAVAILABLE: 'CONTROL_UNAVAILABLE',
  VEHICLE_CLASS_UNAVAILABLE: 'VEHICLE_CLASS_UNAVAILABLE',
  LEARNING_KEY_UNAVAILABLE: 'LEARNING_KEY_UNAVAILABLE',
  CAMPAIGN_LOCKED: 'CAMPAIGN_LOCKED',
  ZONE_UNAVAILABLE: 'ZONE_UNAVAILABLE',
  OBJECTIVE_IMPOSSIBLE: 'OBJECTIVE_IMPOSSIBLE',
  EVALUATOR_UNAVAILABLE: 'EVALUATOR_UNAVAILABLE',
  SESSION_NOT_ALLOWED: 'SESSION_NOT_ALLOWED',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  INVALID_PLAN: 'INVALID_PLAN',
  NOT_COMPLETED: 'NOT_COMPLETED',
  LOCAL_RECORD_ONLY: 'LOCAL_RECORD_ONLY',
  ROLLBACK: 'ROLLBACK',
  PROGRESS_UNAVAILABLE: 'PROGRESS_UNAVAILABLE',
  PROGRESS_REFUSED: 'PROGRESS_REFUSED',
  RECORD_LIMIT: 'RECORD_LIMIT',
  RESTART: 'RESTART',
  NOT_FAILED: 'NOT_FAILED',
  RETRY_NOT_ALLOWED: 'RETRY_NOT_ALLOWED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  INVALID_REACTION: 'INVALID_REACTION',
  INVENTED_REACTION: 'INVENTED_REACTION',
  WRONG_TONE: 'WRONG_TONE',
  REACTION_TOO_LONG: 'REACTION_TOO_LONG',
  EXTERNAL_UPLOAD_PROMISE: 'EXTERNAL_UPLOAD_PROMISE',
  XP_LOSS_PROMISE: 'XP_LOSS_PROMISE',
  INSULT: 'INSULT',
  INVALID_TEXT: 'INVALID_TEXT',
  OFFER_WINDOW_EXPIRED: 'OFFER_WINDOW_EXPIRED',
});
const R = CHALLENGE_DIRECTOR_REASONS;
const REASONS_SET = new Set(Object.values(R));

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX_16_PATTERN = /^[0-9a-f]{16}$/;
const FAMILY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const REWARD_KEY_PATTERN = /^challenge-reward\(([^,()]+),(\d{4}-\d{2}-\d{2})\)$/;
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const WORLD_FIELDS = Object.freeze([
  'sessionId', 'sessionKind', 'worldEpoch', 'sessionTransferInProgress',
  'playerTaxiId', 'playerTaxi', 'dispatchClaim', 'passenger', 'rideRequestId',
  'pickupZone', 'zones', 'serviceZones', 'capabilities', 'evaluators',
  'controls', 'vehicleClasses', 'learningKeys', 'parameterKeys', 'campaignCompleted',
  'fallbackDropoffZoneId',
]);
const TAXI_FIELDS = Object.freeze(['vehicleId', 'driverKind', 'status', 'controlMode', 'classId']);
const CLAIM_FIELDS = Object.freeze(['requestId', 'taxiId', 'assignmentId']);
const PASSENGER_FIELDS = Object.freeze(['aboard', 'rideId', 'rideRequestId']);
const ZONE_FIELDS = Object.freeze(['zoneId', 'zoneType', 'kind', 'accessible', 'capacity', 'headingRad']);
const ROUTE_PLAN_FIELDS = Object.freeze(['status', 'laneCount', 'costSeconds']);
const VERDICT_STATUS_VALUES = new Set(Object.values(CHALLENGE_VERDICT_STATUSES));
const ZONE_TYPE_VALUES = new Set(Object.values(CHALLENGE_ZONE_TYPES));
const ZONE_KIND_VALUES = new Set(['PICKUP', 'DROPOFF', 'BOTH']);
const TAXI_DRIVER_KINDS = new Set(['TAXI', 'CIVILIAN']);
const TAXI_STATUSES = new Set(['AVAILABLE', 'ASSIGNED', 'BLOCKED', 'DAMAGED', 'OFFLINE']);
const CONTROL_MODES = new Set(['AUTO', 'MANUAL', 'LEARNING']);
const SESSION_KINDS = new Set(Object.values(CHALLENGE_SESSIONS));

export class ChallengeDirectorError extends Error {
  constructor(message, reason = R.INVALID_OPTIONS, field) {
    super(`${message} (${reason})${field ? `: ${field}` : ''}`);
    this.name = 'ChallengeDirectorError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

/* -------------------------------------------------------------------------- */
/* Generic pure helpers                                                       */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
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
    return { ok: false, reason: R.INVALID_OPTIONS };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: R.INVALID_OPTIONS };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: R.INVALID_OPTIONS };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: R.INVALID_OPTIONS };
  }
  if (symbols.length > 0) return { ok: false, reason: R.INVALID_OPTIONS };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: R.INVALID_OPTIONS, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) return { ok: false, reason: R.INVALID_OPTIONS, field: name };
    if (!desc.enumerable) return { ok: false, reason: R.INVALID_OPTIONS, field: name };
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkAllowedFields(inspected, allowedList) {
  const allowed = allowedList instanceof Set ? allowedList : new Set(allowedList);
  for (const name of inspected.names) {
    if (!allowed.has(name)) return { ok: false, field: name };
  }
  return { ok: true };
}

function checkRequiredFields(inspected, requiredNames) {
  for (const name of requiredNames) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, field: name };
    }
  }
  return { ok: true };
}

function refusal(reason, extras) {
  const out = { ok: false, reason };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
}

function success(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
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
      if (!hasOwn(value, index)) throw new TypeError('canonical array must be dense');
      parts.push(canonicalStringify(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareCodeUnits);
    const parts = [];
    for (const key of keys) {
      const child = value[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(child)}`);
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

function clonePlainJson(value, options = {}) {
  const maxDepth = options.maxDepth ?? CHALLENGE_DIRECTOR_LIMITS.snapshotMaxDepth;
  const maxNodes = options.maxNodes ?? CHALLENGE_DIRECTOR_LIMITS.snapshotMaxNodes;
  const maxArray = options.maxArray ?? CHALLENGE_DIRECTOR_LIMITS.snapshotMaxArrayLength;
  const maxString = options.maxString ?? CHALLENGE_DIRECTOR_LIMITS.snapshotMaxStringCodeUnits;
  const state = { nodes: 0 };
  const walk = (current, depth) => {
    if (state.nodes >= maxNodes) return { ok: false, reason: 'NODE_LIMIT' };
    state.nodes += 1;
    if (depth > maxDepth) return { ok: false, reason: 'DEPTH_LIMIT' };
    if (current === null) return { ok: true, value: null };
    const kind = typeof current;
    if (kind === 'boolean') return { ok: true, value: current };
    if (kind === 'number') {
      if (!Number.isFinite(current)) return { ok: false, reason: 'INVALID_NUMBER' };
      return { ok: true, value: cleanZero(current) };
    }
    if (kind === 'string') {
      if (current.length > maxString) return { ok: false, reason: 'STRING_LIMIT' };
      return { ok: true, value: current };
    }
    if (kind !== 'object') return { ok: false, reason: 'INVALID_VALUE' };
    if (Array.isArray(current)) {
      if (current.length > maxArray) return { ok: false, reason: 'ARRAY_LIMIT' };
      const out = [];
      for (let index = 0; index < current.length; index += 1) {
        if (!hasOwn(current, index)) return { ok: false, reason: 'SPARSE_ARRAY' };
        const child = walk(current[index], depth + 1);
        if (!child.ok) return child;
        out.push(child.value);
      }
      return { ok: true, value: out };
    }
    const inspected = inspectPlainRecord(current);
    if (!inspected.ok) return { ok: false, reason: 'NON_PLAIN' };
    const out = {};
    for (const name of inspected.names) {
      if (RESERVED_KEYS.has(name)) return { ok: false, reason: 'RESERVED_KEY' };
      const child = walk(inspected.fields.get(name), depth + 1);
      if (!child.ok) return child;
      setOwn(out, name, child.value);
    }
    return { ok: true, value: out };
  };
  return walk(value, 0);
}

/* -------------------------------------------------------------------------- */
/* Identities, XP calibration, rank vectors and reactions                     */
/* -------------------------------------------------------------------------- */

export function challengeRewardId(family, dailyDate) {
  if (typeof family !== 'string' || !FAMILY_PATTERN.test(family)
    || !isBoundedId(family, CHALLENGE_DIRECTOR_LIMITS.familyCodeUnits)) {
    throw new ChallengeDirectorError('invalid challenge family', R.INVALID_ID, 'family');
  }
  if (typeof dailyDate !== 'string' || !isValidLocalDate(dailyDate)) {
    throw new ChallengeDirectorError('invalid challenge daily date', R.INVALID_ID, 'dailyDate');
  }
  return `challenge-reward(${family},${dailyDate})`;
}

export function challengeOfferId(directorId, offerIndex, attempt) {
  if (!isBoundedId(directorId, CHALLENGE_DIRECTOR_LIMITS.directorIdCodeUnits)) {
    throw new ChallengeDirectorError('invalid directorId', R.INVALID_ID, 'directorId');
  }
  if (!isPositiveSafeInteger(offerIndex)) {
    throw new ChallengeDirectorError('invalid offerIndex', R.INVALID_ID, 'offerIndex');
  }
  if (!isPositiveSafeInteger(attempt) || attempt > CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
    throw new ChallengeDirectorError('invalid attempt', R.INVALID_ID, 'attempt');
  }
  const id = `challenge-offer(${directorId},${offerIndex},${attempt})`;
  if (!isBoundedId(id, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    throw new ChallengeDirectorError('offer identity exceeds limit', R.INVALID_ID, 'offerId');
  }
  return id;
}

export function challengeInstanceId(directorId, offerIndex, attempt) {
  if (!isBoundedId(directorId, CHALLENGE_DIRECTOR_LIMITS.directorIdCodeUnits)) {
    throw new ChallengeDirectorError('invalid directorId', R.INVALID_ID, 'directorId');
  }
  if (!isPositiveSafeInteger(offerIndex)) {
    throw new ChallengeDirectorError('invalid offerIndex', R.INVALID_ID, 'offerIndex');
  }
  if (!isPositiveSafeInteger(attempt) || attempt > CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
    throw new ChallengeDirectorError('invalid attempt', R.INVALID_ID, 'attempt');
  }
  const id = `challenge-instance(${directorId},${offerIndex},${attempt})`;
  if (!isBoundedId(id, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    throw new ChallengeDirectorError('instance identity exceeds limit', R.INVALID_ID, 'instanceId');
  }
  return id;
}

export function challengeRecordKey(templateId, templateVersion) {
  if (!isBoundedId(templateId, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
    throw new ChallengeDirectorError('invalid templateId', R.INVALID_ID, 'templateId');
  }
  if (!isPositiveSafeInteger(templateVersion) || templateVersion > 1000) {
    throw new ChallengeDirectorError('invalid templateVersion', R.INVALID_ID, 'templateVersion');
  }
  return `${templateId}@v${templateVersion}`;
}

export function challengeXpMicroForFamily(family) {
  if (Object.prototype.hasOwnProperty.call(CHALLENGE_REWARD_XP_MICRO, family)) {
    return CHALLENGE_REWARD_XP_MICRO[family];
  }
  return CHALLENGE_DEFAULT_XP * XP_MICRO_PER_XP;
}

function expectedQualityKeys(objectiveKind, criteria) {
  switch (objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT:
      return ['validDriftTicks'];
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
      return ['distinctObjects'];
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT:
      return ['peakAccelerationMps2', 'peakJerkMps3'];
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF:
      return criteria && criteria.requiresComfort === true
        ? ['peakAccelerationMps2', 'peakJerkMps3']
        : [];
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS:
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER:
      return ['orderViolations'];
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING:
      return ['learningObservation'];
    default:
      return [];
  }
}

function deriveFamilyQuality(verdict) {
  const details = verdict.details ?? {};
  switch (verdict.objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT:
      return { validDriftTicks: isFiniteNumber(details.driftTicks) ? details.driftTicks : 0 };
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
      return { distinctObjects: isFiniteNumber(details.distinctObjects) ? details.distinctObjects : 0 };
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT:
      return {
        peakAccelerationMps2: isFiniteNumber(details.peakAccelerationMps2) ? details.peakAccelerationMps2 : 0,
        peakJerkMps3: isFiniteNumber(details.peakJerkMps3) ? details.peakJerkMps3 : 0,
      };
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF:
      if (details.comfort && typeof details.comfort === 'object') {
        return {
          peakAccelerationMps2: isFiniteNumber(details.comfort.peakAccelerationMps2)
            ? details.comfort.peakAccelerationMps2 : 0,
          peakJerkMps3: isFiniteNumber(details.comfort.peakJerkMps3)
            ? details.comfort.peakJerkMps3 : 0,
        };
      }
      return {};
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS:
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER:
      return { orderViolations: isFiniteNumber(details.orderViolations) ? details.orderViolations : 0 };
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING:
      return { learningObservation: details.effectObserved === true ? 1 : 0 };
    default:
      return {};
  }
}

function qualityRankComponents(objectiveKind, quality) {
  switch (objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT:
      return [quality.validDriftTicks];
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
      return [quality.distinctObjects];
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT:
      return [-quality.peakAccelerationMps2, -quality.peakJerkMps3];
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF:
      if (hasOwn(quality, 'peakAccelerationMps2')) {
        return [-quality.peakAccelerationMps2, -quality.peakJerkMps3];
      }
      return [];
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS:
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER:
      return [-quality.orderViolations];
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING:
      return [quality.learningObservation];
    default:
      return [];
  }
}

/** Deterministic lexicographic rank vector (higher values are better). */
export function challengeRankVector({
  objectiveKind,
  progress,
  relativeTimeTicks,
  incidents,
  familyQuality,
}) {
  return Object.freeze([
    cleanZero(progress),
    cleanZero(-relativeTimeTicks),
    cleanZero(-incidents),
    ...qualityRankComponents(objectiveKind, familyQuality).map(cleanZero),
  ]);
}

/** Lexicographic comparison of rank vectors; returns 1 better, 0 equal, -1 worse. */
export function compareChallengeRankVectors(a, b) {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = index < a.length ? a[index] : 0;
    const right = index < b.length ? b[index] : 0;
    if (left > right) return 1;
    if (left < right) return -1;
  }
  return 0;
}

const FORBIDDEN_UPLOAD_PATTERN = /\b(upload|youtube|tiktok|instagram|stream(?:ing)?|go viral|social media|share online)\b/i;
const FORBIDDEN_XP_LOSS_PATTERN = /\b(xp|experience\s+points?)\b/i;
const XP_NEGATIVE_TERMS_PATTERN = /\b(lose|loses|lost|forfeiting|forfeit|forfeited|deduct|deducts|deducted|penalt(?:y|ies)|penalized|subtract|subtracts|subtracted|remove|removes|removed|drop|drops|dropped)\b/i;
const XP_NEGATION_PATTERN = /\b(no|not|never|without|zero|none|unchanged|unaffected|safe)\b/i;
const INSULT_PATTERN = /\b(idiot|stupid|moron|loser|dumb|trash|worthless|incompetent|clown|fool|shut\s+up)\b/i;

function reactionTextIssue(text) {
  if (typeof text !== 'string' || text.length === 0
    || text.length > CHALLENGE_DIRECTOR_LIMITS.maxReactionCodeUnits
    || CONTROL_CHARS.test(text) || text.trim().length === 0) {
    return { ok: false, reason: text && text.length > CHALLENGE_DIRECTOR_LIMITS.maxReactionCodeUnits ? R.REACTION_TOO_LONG : R.INVALID_TEXT };
  }
  if (FORBIDDEN_UPLOAD_PATTERN.test(text)) {
    return { ok: false, reason: R.EXTERNAL_UPLOAD_PROMISE };
  }
  if (INSULT_PATTERN.test(text)) {
    return { ok: false, reason: R.INSULT };
  }
  const sentences = text.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (FORBIDDEN_XP_LOSS_PATTERN.test(sentence) && XP_NEGATIVE_TERMS_PATTERN.test(sentence)) {
      if (!XP_NEGATION_PATTERN.test(sentence)) return { ok: false, reason: R.XP_LOSS_PROMISE };
    }
  }
  if (/\b(?:lose|loses|forfeit|deduct)\s+(?:\d+\s+)?(?:xp|experience\s+points?)\b/i.test(text)) {
    return { ok: false, reason: R.XP_LOSS_PROMISE };
  }
  return { ok: true };
}

function resolveCatalogInput(rawCatalog, reasonOnFail = R.INVALID_CATALOG) {
  if (rawCatalog === undefined || rawCatalog === null) {
    return { ok: true, catalog: V1_CHALLENGE_CATALOG };
  }
  if (typeof rawCatalog === 'object'
    && typeof rawCatalog.template === 'function'
    && typeof rawCatalog.templatesByFamily === 'function'
    && typeof rawCatalog.snapshot === 'function'
    && Array.isArray(rawCatalog.templates)
    && typeof rawCatalog.digest === 'string'
    && typeof rawCatalog.catalogId === 'string') {
    return { ok: true, catalog: rawCatalog };
  }
  const validated = validateChallengeCatalog(rawCatalog);
  if (!validated.ok) {
    return { ok: false, reason: reasonOnFail, field: validated.field };
  }
  return { ok: true, catalog: validated.catalog };
}

function resolveReactionCatalog(options) {
  if (options === undefined) return { ok: true, catalog: V1_CHALLENGE_CATALOG };
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) return { ok: false, reason: R.INVALID_OPTIONS };
  const allowed = checkAllowedFields(inspected, ['catalog']);
  if (!allowed.ok) return { ok: false, reason: R.INVALID_OPTIONS, field: allowed.field };
  if (!inspected.fields.has('catalog')) return { ok: true, catalog: V1_CHALLENGE_CATALOG };
  return resolveCatalogInput(inspected.fields.get('catalog'));
}

function findTemplateLine(catalog, key, templateIdHint) {
  for (const template of catalog.templates) {
    if (templateIdHint !== undefined && templateIdHint !== null && template.templateId !== templateIdHint) continue;
    for (const lineName of ['offer', 'progress', 'success', 'failure']) {
      const line = template.dialogueKeys[lineName];
      if (line.key === key) return { template, lineName, line };
    }
  }
  return null;
}

const EXPECTED_LINE_TONES = Object.freeze({
  offer: 'NEUTRAL',
  progress: 'NEUTRAL',
  success: 'CELEBRATION',
  failure: 'COMMISERATION',
  system: null,
});

/**
 * Validate a closed deterministic challenge reaction. Rejects invented keys
 * or text, wrong tones/effects, non-zero `xpDelta`, penalties other than
 * `NONE`, text over 240 UTF-16 code units, external upload promises, XP-loss
 * promises and insults.
 */
export function parseChallengeReaction(raw, options = {}) {
  const catalogResult = resolveReactionCatalog(options);
  if (!catalogResult.ok) return refusal(catalogResult.reason, { field: catalogResult.field });
  const catalog = catalogResult.catalog;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refusal(R.INVALID_REACTION, { field: inspected.field });
  const fields = ['key', 'text', 'tone', 'effect', 'xpDelta', 'penalty', 'templateId', 'line', 'observationEvent'];
  const allowed = checkAllowedFields(inspected, fields);
  if (!allowed.ok) return refusal(R.INVALID_REACTION, { field: allowed.field });
  const required = checkRequiredFields(inspected, fields);
  if (!required.ok) return refusal(R.INVALID_REACTION, { field: required.field });
  const key = inspected.fields.get('key');
  const text = inspected.fields.get('text');
  const tone = inspected.fields.get('tone');
  const effect = inspected.fields.get('effect');
  const xpDelta = inspected.fields.get('xpDelta');
  const penalty = inspected.fields.get('penalty');
  const templateId = inspected.fields.get('templateId');
  const line = inspected.fields.get('line');
  const observationEvent = inspected.fields.get('observationEvent');
  if (!isBoundedId(key, 160)) return refusal(R.INVENTED_REACTION, { field: 'key' });
  if (xpDelta !== 0) return refusal(R.INVALID_REACTION, { field: 'xpDelta' });
  if (penalty !== 'NONE') return refusal(R.INVALID_REACTION, { field: 'penalty' });
  if (typeof tone !== 'string' || !REACTION_TONE_SET.has(tone)) {
    return refusal(R.WRONG_TONE, { field: 'tone' });
  }
  if (typeof effect !== 'string' || !REACTION_TONE_SET.has(effect)) {
    return refusal(R.WRONG_TONE, { field: 'effect' });
  }
  if (typeof text !== 'string' || text.length > CHALLENGE_DIRECTOR_LIMITS.maxReactionCodeUnits) {
    return refusal(text && text.length > CHALLENGE_DIRECTOR_LIMITS.maxReactionCodeUnits
      ? R.REACTION_TOO_LONG : R.INVALID_TEXT, { field: 'text' });
  }
  const textCheck = reactionTextIssue(text);
  if (!textCheck.ok) return refusal(textCheck.reason, { field: 'text' });
  const system = SYSTEM_REACTION_BY_KEY.get(key);
  let expected;
  if (system) {
    if (line !== 'system' || templateId !== null || observationEvent !== null) {
      return refusal(R.INVENTED_REACTION, { field: 'key' });
    }
    expected = {
      text: system.text,
      tone: system.tone,
      effect: system.effect,
      templateId: null,
      observationEvent: null,
    };
  } else {
    if (typeof line !== 'string' || !['offer', 'progress', 'success', 'failure'].includes(line)) {
      return refusal(R.INVENTED_REACTION, { field: 'line' });
    }
    if (typeof templateId !== 'string' || !isBoundedId(templateId, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
      return refusal(R.INVENTED_REACTION, { field: 'templateId' });
    }
    const found = findTemplateLine(catalog, key, templateId);
    if (!found || found.lineName !== line) return refusal(R.INVENTED_REACTION, { field: 'key' });
    expected = {
      text: found.line.text,
      tone: EXPECTED_LINE_TONES[line],
      effect: EXPECTED_LINE_TONES[line],
      templateId: found.template.templateId,
      observationEvent: found.line.observationEvent,
    };
  }
  if (text !== expected.text || observationEvent !== expected.observationEvent
    || templateId !== expected.templateId) {
    return refusal(R.INVENTED_REACTION, { field: 'text' });
  }
  if (tone !== expected.tone || effect !== expected.effect) {
    return refusal(R.WRONG_TONE, { field: 'tone' });
  }
  return success({
    reaction: deepFreeze({
      key,
      text,
      tone,
      effect,
      xpDelta: 0,
      penalty: 'NONE',
      templateId: expected.templateId,
      line,
      observationEvent: expected.observationEvent,
    }),
  });
}

function makeTemplateReaction(template, lineName) {
  const line = template.dialogueKeys[lineName];
  const expectedTone = EXPECTED_LINE_TONES[lineName];
  return deepFreeze({
    key: line.key,
    text: line.text,
    tone: expectedTone,
    effect: expectedTone,
    xpDelta: 0,
    penalty: 'NONE',
    templateId: template.templateId,
    line: lineName,
    observationEvent: line.observationEvent,
  });
}

function makeSystemReaction(kind) {
  const entry = CHALLENGE_SYSTEM_REACTIONS[kind];
  return deepFreeze({
    key: entry.key,
    text: entry.text,
    tone: entry.tone,
    effect: entry.effect,
    xpDelta: 0,
    penalty: 'NONE',
    templateId: null,
    line: 'system',
    observationEvent: null,
  });
}

/* -------------------------------------------------------------------------- */
/* World snapshot normalization and taxi availability                         */
/* -------------------------------------------------------------------------- */

function normalizeBoundedList(raw, field, maxLength = 256) {
  if (!Array.isArray(raw) || raw.length > maxLength) {
    return { ok: false, reason: R.INVALID_WORLD, field };
  }
  const list = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!hasOwn(raw, index)) return { ok: false, reason: R.INVALID_WORLD, field: `${field}[${index}]` };
    const value = raw[index];
    if (!isBoundedId(value, CHALLENGE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `${field}[${index}]` };
    }
    if (seen.has(value)) continue;
    seen.add(value);
    list.push(value);
  }
  return { ok: true, list: Object.freeze(list) };
}

function normalizeZoneDescriptor(raw, path) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: R.INVALID_WORLD, field: path };
  const allowed = checkAllowedFields(inspected, ZONE_FIELDS);
  if (!allowed.ok) return { ok: false, reason: R.INVALID_WORLD, field: `${path}.${allowed.field}` };
  const zoneId = inspected.fields.get('zoneId');
  if (!isBoundedId(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
    return { ok: false, reason: R.INVALID_WORLD, field: `${path}.zoneId` };
  }
  let zoneType = CHALLENGE_ZONE_TYPES.SERVICE;
  if (inspected.fields.has('zoneType') && inspected.fields.get('zoneType') !== undefined
    && inspected.fields.get('zoneType') !== null) {
    zoneType = inspected.fields.get('zoneType');
    if (typeof zoneType !== 'string' || !ZONE_TYPE_VALUES.has(zoneType)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `${path}.zoneType` };
    }
  }
  let kind = null;
  if (inspected.fields.has('kind') && inspected.fields.get('kind') !== undefined
    && inspected.fields.get('kind') !== null) {
    kind = inspected.fields.get('kind');
    if (typeof kind !== 'string' || !ZONE_KIND_VALUES.has(kind)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `${path}.kind` };
    }
  }
  let accessible = true;
  if (inspected.fields.has('accessible') && inspected.fields.get('accessible') !== undefined) {
    accessible = inspected.fields.get('accessible');
    if (typeof accessible !== 'boolean') {
      return { ok: false, reason: R.INVALID_WORLD, field: `${path}.accessible` };
    }
  }
  let capacity = null;
  if (inspected.fields.has('capacity') && inspected.fields.get('capacity') !== undefined
    && inspected.fields.get('capacity') !== null) {
    capacity = inspected.fields.get('capacity');
    if (!isNonNegativeSafeInteger(capacity) || capacity > CHALLENGE_LIMITS.maxTargetCapacity) {
      return { ok: false, reason: R.INVALID_WORLD, field: `${path}.capacity` };
    }
  }
  let headingRad = null;
  if (inspected.fields.has('headingRad') && inspected.fields.get('headingRad') !== undefined
    && inspected.fields.get('headingRad') !== null) {
    headingRad = inspected.fields.get('headingRad');
    if (!isFiniteNumber(headingRad)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `${path}.headingRad` };
    }
    headingRad = cleanZero(headingRad);
  }
  return {
    ok: true,
    zone: deepFreeze({ zoneId, zoneType, kind, accessible, capacity, headingRad }),
  };
}

function normalizeZones(raw) {
  if (!Array.isArray(raw) || raw.length > CHALLENGE_DIRECTOR_LIMITS.maxWorkZones) {
    return { ok: false, reason: R.INVALID_WORLD, field: 'zones' };
  }
  const zones = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!hasOwn(raw, index)) return { ok: false, reason: R.INVALID_WORLD, field: `zones[${index}]` };
    const parsed = normalizeZoneDescriptor(raw[index], `zones[${index}]`);
    if (!parsed.ok) return parsed;
    if (seen.has(parsed.zone.zoneId)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `zones[${index}].zoneId` };
    }
    seen.add(parsed.zone.zoneId);
    zones.push(parsed.zone);
  }
  zones.sort((a, b) => compareCodeUnits(a.zoneId, b.zoneId));
  return { ok: true, zones: Object.freeze(zones) };
}

function adaptServiceZoneDomain(domain) {
  if (domain === null || typeof domain !== 'object' || typeof domain.zones !== 'function') {
    return { ok: false, reason: R.INVALID_WORLD, field: 'serviceZones' };
  }
  let source;
  try {
    source = domain.zones();
  } catch {
    return { ok: false, reason: R.INVALID_WORLD, field: 'serviceZones' };
  }
  if (!Array.isArray(source) || source.length > CHALLENGE_DIRECTOR_LIMITS.maxWorkZones) {
    return { ok: false, reason: R.INVALID_WORLD, field: 'serviceZones' };
  }
  const zones = [];
  const seen = new Set();
  for (let index = 0; index < source.length; index += 1) {
    const entry = source[index];
    if (entry === null || typeof entry !== 'object') {
      return { ok: false, reason: R.INVALID_WORLD, field: `serviceZones[${index}]` };
    }
    const zoneId = entry.zoneId;
    if (!isBoundedId(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: `serviceZones[${index}].zoneId` };
    }
    if (seen.has(zoneId)) return { ok: false, reason: R.INVALID_WORLD, field: `serviceZones[${index}].zoneId` };
    seen.add(zoneId);
    zones.push(deepFreeze({
      zoneId,
      zoneType: CHALLENGE_ZONE_TYPES.SERVICE,
      kind: ZONE_KIND_VALUES.has(entry.kind) ? entry.kind : null,
      accessible: true,
      capacity: null,
      headingRad: null,
    }));
  }
  zones.sort((a, b) => compareCodeUnits(a.zoneId, b.zoneId));
  return { ok: true, zones: Object.freeze(zones) };
}

function normalizePickupZone(raw) {
  if (raw === undefined || raw === null) return { ok: true, zone: null };
  if (typeof raw === 'string') {
    if (!isBoundedId(raw, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'pickupZone' };
    }
    return {
      ok: true,
      zone: deepFreeze({
        zoneId: raw,
        zoneType: CHALLENGE_ZONE_TYPES.SERVICE,
        kind: null,
        accessible: true,
        capacity: null,
        headingRad: null,
      }),
    };
  }
  const parsed = normalizeZoneDescriptor(raw, 'pickupZone');
  if (!parsed.ok) return parsed;
  return { ok: true, zone: parsed.zone };
}

function normalizePlayerTaxi(raw, playerTaxiId) {
  if (raw === undefined) {
    if (playerTaxiId === null) return { ok: true, taxi: null };
    return {
      ok: true,
      taxi: deepFreeze({ driverKind: 'TAXI', status: 'AVAILABLE', controlMode: 'AUTO', classId: null }),
    };
  }
  if (raw === null) return { ok: true, taxi: null };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi' };
  const allowed = checkAllowedFields(inspected, TAXI_FIELDS);
  if (!allowed.ok) return { ok: false, reason: R.INVALID_WORLD, field: `playerTaxi.${allowed.field}` };
  let vehicleId = null;
  if (inspected.fields.has('vehicleId') && inspected.fields.get('vehicleId') !== null) {
    vehicleId = inspected.fields.get('vehicleId');
    if (!isBoundedId(vehicleId, CHALLENGE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi.vehicleId' };
    }
  }
  let driverKind = 'TAXI';
  if (inspected.fields.has('driverKind') && inspected.fields.get('driverKind') !== undefined) {
    driverKind = inspected.fields.get('driverKind');
    if (typeof driverKind !== 'string' || !TAXI_DRIVER_KINDS.has(driverKind)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi.driverKind' };
    }
  }
  let status = 'AVAILABLE';
  if (inspected.fields.has('status') && inspected.fields.get('status') !== undefined) {
    status = inspected.fields.get('status');
    if (typeof status !== 'string' || !TAXI_STATUSES.has(status)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi.status' };
    }
  }
  let controlMode = 'AUTO';
  if (inspected.fields.has('controlMode') && inspected.fields.get('controlMode') !== undefined) {
    controlMode = inspected.fields.get('controlMode');
    if (typeof controlMode !== 'string' || !CONTROL_MODES.has(controlMode)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi.controlMode' };
    }
  }
  let classId = null;
  if (inspected.fields.has('classId') && inspected.fields.get('classId') !== null
    && inspected.fields.get('classId') !== undefined) {
    classId = inspected.fields.get('classId');
    if (!isBoundedId(classId, 64)) return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxi.classId' };
  }
  return {
    ok: true,
    taxi: deepFreeze({ vehicleId, driverKind, status, controlMode, classId }),
  };
}

/**
 * Normalize an explicit world snapshot. All recognized fields are validated
 * fail-closed; unsupported fields are refused. `sessionKind`/`sessionId`
 * failures return `SESSION_INVALID`.
 */
function normalizeWorld(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, reason: R.INVALID_WORLD };
  const allowed = checkAllowedFields(inspected, WORLD_FIELDS);
  if (!allowed.ok) return { ok: false, reason: R.INVALID_WORLD, field: allowed.field };
  const fields = inspected.fields;
  if (!fields.has('sessionId') || !isBoundedId(fields.get('sessionId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: R.SESSION_INVALID, field: 'sessionId' };
  }
  const sessionId = fields.get('sessionId');
  const sessionKind = fields.get('sessionKind');
  if (typeof sessionKind !== 'string' || !SESSION_KINDS.has(sessionKind)) {
    return { ok: false, reason: R.SESSION_INVALID, field: 'sessionKind' };
  }
  let worldEpoch = 0;
  if (fields.has('worldEpoch') && fields.get('worldEpoch') !== undefined) {
    worldEpoch = fields.get('worldEpoch');
    if (!isNonNegativeSafeInteger(worldEpoch)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'worldEpoch' };
    }
  }
  let sessionTransferInProgress = false;
  if (fields.has('sessionTransferInProgress') && fields.get('sessionTransferInProgress') !== undefined) {
    sessionTransferInProgress = fields.get('sessionTransferInProgress');
    if (typeof sessionTransferInProgress !== 'boolean') {
      return { ok: false, reason: R.INVALID_WORLD, field: 'sessionTransferInProgress' };
    }
  }
  let playerTaxiId = null;
  if (fields.has('playerTaxiId') && fields.get('playerTaxiId') !== undefined && fields.get('playerTaxiId') !== null) {
    playerTaxiId = fields.get('playerTaxiId');
    if (!isBoundedId(playerTaxiId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'playerTaxiId' };
    }
  }
  const taxiResult = normalizePlayerTaxi(fields.get('playerTaxi'), playerTaxiId);
  if (!taxiResult.ok) return taxiResult;
  let dispatchClaim = null;
  if (fields.has('dispatchClaim') && fields.get('dispatchClaim') !== undefined && fields.get('dispatchClaim') !== null) {
    const claimInspected = inspectPlainRecord(fields.get('dispatchClaim'));
    if (!claimInspected.ok) return { ok: false, reason: R.INVALID_WORLD, field: 'dispatchClaim' };
    const claimAllowed = checkAllowedFields(claimInspected, CLAIM_FIELDS);
    if (!claimAllowed.ok) return { ok: false, reason: R.INVALID_WORLD, field: `dispatchClaim.${claimAllowed.field}` };
    const requestId = claimInspected.fields.get('requestId');
    if (!isBoundedId(requestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'dispatchClaim.requestId' };
    }
    let taxiId = null;
    if (claimInspected.fields.has('taxiId') && claimInspected.fields.get('taxiId') !== undefined
      && claimInspected.fields.get('taxiId') !== null) {
      taxiId = claimInspected.fields.get('taxiId');
      if (!isBoundedId(taxiId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return { ok: false, reason: R.INVALID_WORLD, field: 'dispatchClaim.taxiId' };
      }
    }
    let assignmentId = null;
    if (claimInspected.fields.has('assignmentId') && claimInspected.fields.get('assignmentId') !== undefined
      && claimInspected.fields.get('assignmentId') !== null) {
      assignmentId = claimInspected.fields.get('assignmentId');
      if (!isBoundedId(assignmentId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return { ok: false, reason: R.INVALID_WORLD, field: 'dispatchClaim.assignmentId' };
      }
    }
    dispatchClaim = deepFreeze({ requestId, taxiId, assignmentId });
  }
  let passenger = null;
  if (fields.has('passenger') && fields.get('passenger') !== undefined && fields.get('passenger') !== null) {
    const passInspected = inspectPlainRecord(fields.get('passenger'));
    if (!passInspected.ok) return { ok: false, reason: R.INVALID_WORLD, field: 'passenger' };
    const passAllowed = checkAllowedFields(passInspected, PASSENGER_FIELDS);
    if (!passAllowed.ok) return { ok: false, reason: R.INVALID_WORLD, field: `passenger.${passAllowed.field}` };
    const aboard = passInspected.fields.get('aboard');
    if (typeof aboard !== 'boolean') return { ok: false, reason: R.INVALID_WORLD, field: 'passenger.aboard' };
    let rideId = null;
    if (passInspected.fields.has('rideId') && passInspected.fields.get('rideId') !== undefined
      && passInspected.fields.get('rideId') !== null) {
      rideId = passInspected.fields.get('rideId');
      if (!isBoundedId(rideId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return { ok: false, reason: R.INVALID_WORLD, field: 'passenger.rideId' };
      }
    }
    let rideRequestId = null;
    if (passInspected.fields.has('rideRequestId') && passInspected.fields.get('rideRequestId') !== undefined
      && passInspected.fields.get('rideRequestId') !== null) {
      rideRequestId = passInspected.fields.get('rideRequestId');
      if (!isBoundedId(rideRequestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return { ok: false, reason: R.INVALID_WORLD, field: 'passenger.rideRequestId' };
      }
    }
    passenger = deepFreeze({ aboard, rideId, rideRequestId });
  }
  let rideRequestId = null;
  if (fields.has('rideRequestId') && fields.get('rideRequestId') !== undefined && fields.get('rideRequestId') !== null) {
    rideRequestId = fields.get('rideRequestId');
    if (!isBoundedId(rideRequestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'rideRequestId' };
    }
  }
  const pickupResult = normalizePickupZone(fields.get('pickupZone'));
  if (!pickupResult.ok) return pickupResult;
  if (fields.has('zones') && fields.has('serviceZones')) {
    return { ok: false, reason: R.INVALID_WORLD, field: 'zones' };
  }
  let zones = Object.freeze([]);
  if (fields.has('zones')) {
    const zoneResult = normalizeZones(fields.get('zones'));
    if (!zoneResult.ok) return zoneResult;
    zones = zoneResult.zones;
  } else if (fields.has('serviceZones')) {
    const zoneResult = adaptServiceZoneDomain(fields.get('serviceZones'));
    if (!zoneResult.ok) return zoneResult;
    zones = zoneResult.zones;
  }
  let capabilities = Object.freeze([]);
  if (fields.has('capabilities') && fields.get('capabilities') !== undefined) {
    const listResult = normalizeBoundedList(fields.get('capabilities'), 'capabilities');
    if (!listResult.ok) return listResult;
    capabilities = listResult.list;
  }
  const optionalLists = {};
  for (const name of [
    'evaluators', 'controls', 'vehicleClasses', 'learningKeys', 'parameterKeys', 'campaignCompleted',
  ]) {
    if (fields.has(name) && fields.get(name) !== undefined && fields.get(name) !== null) {
      const listResult = normalizeBoundedList(fields.get(name), name);
      if (!listResult.ok) return listResult;
      optionalLists[name] = listResult.list;
    } else {
      optionalLists[name] = null;
    }
  }
  let fallbackDropoffZoneId = null;
  if (fields.has('fallbackDropoffZoneId') && fields.get('fallbackDropoffZoneId') !== undefined
    && fields.get('fallbackDropoffZoneId') !== null) {
    fallbackDropoffZoneId = fields.get('fallbackDropoffZoneId');
    if (!isBoundedId(fallbackDropoffZoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return { ok: false, reason: R.INVALID_WORLD, field: 'fallbackDropoffZoneId' };
    }
  }
  const world = deepFreeze({
    sessionId,
    sessionKind,
    worldEpoch,
    sessionTransferInProgress,
    playerTaxiId,
    playerTaxi: taxiResult.taxi,
    dispatchClaim,
    passenger,
    rideRequestId,
    pickupZone: pickupResult.zone,
    zones,
    capabilities,
    evaluators: optionalLists.evaluators,
    controls: optionalLists.controls,
    vehicleClasses: optionalLists.vehicleClasses,
    learningKeys: optionalLists.learningKeys,
    parameterKeys: optionalLists.parameterKeys,
    campaignCompleted: optionalLists.campaignCompleted,
    fallbackDropoffZoneId,
  });
  return { ok: true, world };
}

function claimAppliesToPlayer(world) {
  if (world.dispatchClaim === null) return false;
  if (world.dispatchClaim.taxiId === null || world.playerTaxiId === null) return true;
  return world.dispatchClaim.taxiId === world.playerTaxiId;
}

function freeTaxiIssue(world, ignoreRideRequestId = null) {
  if (world.playerTaxiId === null || world.playerTaxi === null) return R.NO_FREE_TAXI;
  if (world.playerTaxi.driverKind !== 'TAXI') return R.NO_FREE_TAXI;
  const passengerAboard = world.passenger !== null && world.passenger.aboard === true;
  if (passengerAboard) {
    const matchesOwn = ignoreRideRequestId !== null
      && (world.passenger.rideRequestId === ignoreRideRequestId
        || world.passenger.rideId === ignoreRideRequestId);
    if (!matchesOwn) return R.PASSENGER_ABOARD;
  }
  if (claimAppliesToPlayer(world)) {
    const matchesOwn = ignoreRideRequestId !== null
      && world.dispatchClaim.requestId === ignoreRideRequestId;
    if (!matchesOwn) return R.TAXI_ASSIGNED;
  }
  const ownAssignedClaimIgnored = ignoreRideRequestId !== null
    && claimAppliesToPlayer(world)
    && world.dispatchClaim.requestId === ignoreRideRequestId;
  if (world.playerTaxi.status !== 'AVAILABLE'
    && !(ownAssignedClaimIgnored && world.playerTaxi.status === 'ASSIGNED')) {
    return R.NO_FREE_TAXI;
  }
  return null;
}

function worldEffectFlags() {
  return {
    rideCancelled: false,
    assignmentChanged: false,
    passengerMoved: false,
  };
}

function zoneDescriptorForChallenge(zone) {
  const out = {
    zoneId: zone.zoneId,
    zoneType: zone.zoneType,
    accessible: zone.accessible,
  };
  if (zone.kind !== null) out.kind = zone.kind;
  if (zone.capacity !== null) out.capacity = zone.capacity;
  if (zone.headingRad !== null) out.headingRad = zone.headingRad;
  return deepFreeze(out);
}

function preflightContextBase(world) {
  const context = {
    sessionKind: world.sessionKind,
    capabilities: [...world.capabilities],
    zones: world.zones.map(zoneDescriptorForChallenge),
  };
  for (const name of [
    'evaluators', 'controls', 'vehicleClasses', 'learningKeys', 'parameterKeys', 'campaignCompleted',
  ]) {
    if (world[name] !== null) context[name] = [...world[name]];
  }
  return context;
}

function normalizeRoutePlan(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return null;
  const status = inspected.fields.get('status');
  if (typeof status !== 'string' || !isBoundedId(status, 64)) return null;
  let laneCount = inspected.fields.get('laneCount');
  if (!Number.isSafeInteger(laneCount) || laneCount < 0 || laneCount > 256) {
    laneCount = null;
  }
  if (laneCount === null) {
    const rawPath = inspected.fields.get('path') ?? inspected.fields.get('laneIds');
    if (Array.isArray(rawPath)) laneCount = rawPath.length;
    else laneCount = 0;
  }
  let costSeconds = inspected.fields.get('costSeconds');
  if (!isFiniteNumber(costSeconds) || costSeconds < 0 || costSeconds > 1e7) {
    if (status === 'READY') return null;
    costSeconds = 0;
  }
  return deepFreeze({ status, laneCount, costSeconds: cleanZero(costSeconds) });
}

function resolveRoutePort(port) {
  if (port === undefined || port === null) return { ok: true, invoke: null };
  if (typeof port === 'function') {
    return { ok: true, invoke: (request) => port(request) };
  }
  if (typeof port === 'object' && !Array.isArray(port)) {
    for (const name of ['probeRoute', 'estimateRoute', 'probe', 'estimate', 'routePlan']) {
      let candidate;
      try {
        candidate = port[name];
      } catch {
        candidate = null;
      }
      if (typeof candidate === 'function') {
        return { ok: true, invoke: (request) => candidate.call(port, request) };
      }
    }
  }
  return { ok: false, reason: R.INVALID_ROUTE_PORT };
}

function callRoutePort(invoke, request) {
  if (invoke === null) return { probed: false, routePlan: null };
  let rawResult;
  try {
    rawResult = invoke(request);
  } catch {
    return { probed: true, routePlan: null };
  }
  if (rawResult !== null && typeof rawResult === 'object' && typeof rawResult.then === 'function') {
    return { probed: true, routePlan: null };
  }
  return { probed: true, routePlan: normalizeRoutePlan(rawResult) };
}

function createCounters() {
  return {
    offersCreated: 0,
    offersAccepted: 0,
    offersActivated: 0,
    offersDeclined: 0,
    offersExpired: 0,
    offersRetracted: 0,
    instancesCompleted: 0,
    instancesFailed: 0,
    instancesCancelled: 0,
    evaluations: 0,
    incompleteEvaluations: 0,
    duplicateAccepts: 0,
    duplicateEvaluations: 0,
    restarts: 0,
    fastRetries: 0,
    routeProbes: 0,
    historyDropped: 0,
    attemptsDropped: 0,
    rewardsGranted: 0,
    rewardDuplicates: 0,
    rewardsSkipped: 0,
    rewardKeysEvicted: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsEqual: 0,
    recordsWorse: 0,
    recordSkipped: 0,
  };
}

const COUNTER_KEYS = Object.freeze(Object.keys(createCounters()));

/* -------------------------------------------------------------------------- */
/* Calendar and reward helpers                                                */
/* -------------------------------------------------------------------------- */

function resolveTerminalCalendar(calendarState, rawDay) {
  if (rawDay === undefined || rawDay === null) {
    return { ok: false, reason: R.CALENDAR_DAY_REQUIRED };
  }
  const result = advanceDailyCalendar(calendarState, rawDay);
  if (!result.ok) {
    return { ok: false, reason: R.INVALID_CALENDAR_DAY, dailyReason: result.reason, field: result.field };
  }
  let dailyOutcome = result.outcome;
  let calendar = result.calendar;
  if (calendarState !== null && dailyOutcome === DAILY_CALENDAR_OUTCOMES.SAME_DAY) {
    const previousDay = calendarState.day;
    const nextDay = result.day;
    if (nextDay.timeZone !== previousDay.timeZone
      && (nextDay.utcOffsetMinutes < previousDay.utcOffsetMinutes
        || nextDay.dayStartMs < previousDay.dayStartMs)) {
      dailyOutcome = DAILY_CALENDAR_OUTCOMES.ROLLBACK;
      calendar = calendarState;
    }
  }
  let outcome;
  if (dailyOutcome === DAILY_CALENDAR_OUTCOMES.ROLLBACK) outcome = 'ROLLBACK';
  else if (dailyOutcome === DAILY_CALENDAR_OUTCOMES.SAME_DAY) outcome = 'SAME_DAY';
  else outcome = 'NEW_DAY';
  return {
    ok: true,
    outcome,
    dailyOutcome,
    calendar,
    day: result.day,
    localDate: calendar.activeDate,
    skippedDays: result.skippedDays,
    timeZoneChanged: result.timeZoneChanged,
  };
}

function makeSkippedReward(skipReason, progressReason = null) {
  return deepFreeze({
    status: CHALLENGE_REWARD_STATUSES.SKIPPED,
    reason: skipReason,
    rewardKey: null,
    rewardGranted: false,
    duplicate: false,
    creditedMicroXp: 0,
    creditedXp: 0,
    xpDelta: 0,
    entryId: null,
    xpBalance: null,
    level: null,
    progressReason: progressReason ?? null,
  });
}

function xpStatementFor(attemptState, reward, terminalReason) {
  if (attemptState === 'DECLINED') return 'Offer declined; no XP was deducted.';
  if (attemptState === 'EXPIRED') {
    return terminalReason === 'OFFERS_DISABLED'
      ? 'Offers paused; no XP was deducted.'
      : 'Offer expired; no XP was deducted.';
  }
  if (attemptState === 'CANCELLED') return 'Challenge cancelled; no XP was deducted.';
  if (reward.status === CHALLENGE_REWARD_STATUSES.GRANTED) {
    return 'Challenge XP granted once for this family and day.';
  }
  if (reward.status === CHALLENGE_REWARD_STATUSES.DUPLICATE) {
    return 'Reward already granted for this family and day; no additional XP.';
  }
  if (reward.reason === CHALLENGE_REWARD_SKIP_REASONS.LOCAL_RECORD_ONLY) {
    return 'Local record only; no Academy XP.';
  }
  if (reward.reason === CHALLENGE_REWARD_SKIP_REASONS.ROLLBACK) {
    return 'Day rollback; local record only, no XP was added.';
  }
  if (reward.reason === CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_REFUSED
    || reward.reason === CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_UNAVAILABLE) {
    return 'Reward could not be credited; no XP was added.';
  }
  return 'Challenge not completed; no XP was deducted.';
}

/* -------------------------------------------------------------------------- */
/* Snapshot decoding and digest                                               */
/* -------------------------------------------------------------------------- */

export function challengeDirectorSnapshotDigest(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new ChallengeDirectorError('snapshot must be a plain object', R.SNAPSHOT_INVALID);
  }
  const body = {};
  for (const key of Object.keys(snapshot)) {
    if (key === 'snapshotDigest') continue;
    setOwn(body, key, snapshot[key]);
  }
  return fnv1a64Hex(canonicalStringify(body));
}

const SNAPSHOT_FIELDS = Object.freeze([
  'schemaVersion', 'experienceSchemaVersion', 'directorVersion',
  'directorId', 'playerId', 'seed', 'catalogId', 'catalogDigest',
  'hostTick', 'simulatedTick', 'offersEnabled', 'cooldownUntilTick', 'offerIndex',
  'attemptsByTemplate', 'history', 'historyCodeUnits', 'historyDropped',
  'activeOffer', 'activeInstance', 'retainedAttempts', 'attemptsDropped',
  'rewardKeys', 'rewardKeysEvicted', 'records', 'calendar', 'counters',
  'snapshotDigest',
]);
const ATTEMPT_FIELDS = Object.freeze([
  'offerId', 'instanceId', 'offerIndex', 'seed', 'attempt', 'origin',
  'templateId', 'templateVersion', 'family', 'objectiveKind', 'objectiveSignature', 'evaluatorId',
  'sessionId', 'sessionKind', 'worldEpoch', 'state', 'plan',
  'offeredAtTick', 'expiresAtTick', 'deadlineTick', 'remainingTicks',
  'acceptedAtTick', 'activatedAtTick', 'completedAtTick', 'terminalReason',
  'taxiId', 'rideRequestId', 'pickupZoneId', 'dropoffZoneId', 'dispatchSuspended',
  'seenRide', 'seenPassenger', 'verdict', 'reward', 'recordOutcome', 'calendarOutcome',
]);
const SEEN_RIDE_FIELDS = Object.freeze([
  'rideRequestId', 'rideId', 'assignmentId', 'dispatched', 'passengerAboard', 'pickupZoneId',
]);
const SEEN_PASSENGER_FIELDS = Object.freeze(['aboard', 'rideId', 'rideRequestId']);
const REWARD_FIELDS = Object.freeze([
  'status', 'reason', 'rewardKey', 'rewardGranted', 'duplicate',
  'creditedMicroXp', 'creditedXp', 'xpDelta', 'entryId', 'xpBalance', 'level', 'progressReason',
]);
const RECORD_OUTCOME_FIELDS = Object.freeze([
  'comparison', 'outcome', 'updated', 'improved', 'reason', 'recordKey', 'recordLimitReached',
]);
const REWARD_KEY_ROW_FIELDS = Object.freeze([
  'rewardKey', 'family', 'dailyDate', 'templateId', 'templateVersion', 'instanceId',
  'sessionId', 'sessionKind', 'status', 'creditedMicroXp', 'creditedXp', 'xpDelta',
  'tick', 'entryId', 'progressReason',
]);
const RECORD_BEST_FIELDS = Object.freeze([
  'recordKey', 'templateId', 'templateVersion', 'family', 'objectiveKind', 'objectiveSignature',
  'instanceId', 'offerId', 'attempt', 'seed', 'sessionId', 'sessionKind',
  'activatedAtTick', 'completedAtTick', 'relativeTimeTicks', 'progress', 'incidents',
  'incidentBudget', 'measuredValue', 'target', 'familyQuality', 'rankVector',
  'verdictFingerprint', 'rewardKey', 'xpEligible', 'status', 'success',
]);
const HISTORY_ENTRY_FIELDS = Object.freeze([
  'templateId', 'templateVersion', 'offerIndex', 'seed', 'origin',
]);

function decodeSnapshotAttempt(raw, context) {
  const {
    directorId, catalog, simulatedTick, attemptsByTemplate,
  } = context;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, detail: 'ATTEMPT_INVALID', field: inspected.field };
  const allowed = checkAllowedFields(inspected, ATTEMPT_FIELDS);
  if (!allowed.ok) return { ok: false, detail: 'ATTEMPT_FIELD', field: allowed.field };
  const required = checkRequiredFields(inspected, ATTEMPT_FIELDS);
  if (!required.ok) return { ok: false, detail: 'ATTEMPT_MISSING', field: required.field };
  const f = inspected.fields;

  const templateId = f.get('templateId');
  const template = typeof templateId === 'string' ? catalog.template(templateId) : null;
  if (!template) return { ok: false, detail: 'ATTEMPT_TEMPLATE' };
  const templateVersion = f.get('templateVersion');
  if (templateVersion !== template.version) return { ok: false, detail: 'ATTEMPT_TEMPLATE_VERSION' };
  const offerId = f.get('offerId');
  const instanceId = f.get('instanceId');
  const offerIndex = f.get('offerIndex');
  const seed = f.get('seed');
  const attempt = f.get('attempt');
  if (!isPositiveSafeInteger(offerIndex) || offerIndex > 0x7fffffff) {
    return { ok: false, detail: 'ATTEMPT_OFFER_INDEX' };
  }
  if (!isPositiveSafeInteger(attempt) || attempt > CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
    return { ok: false, detail: 'ATTEMPT_NUMBER' };
  }
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    return { ok: false, detail: 'ATTEMPT_SEED' };
  }
  if (offerId !== challengeOfferId(directorId, offerIndex, attempt)
    || instanceId !== challengeInstanceId(directorId, offerIndex, attempt)) {
    return { ok: false, detail: 'ATTEMPT_IDENTITY' };
  }
  const origin = f.get('origin');
  if (typeof origin !== 'string' || !ORIGIN_SET.has(origin)) {
    return { ok: false, detail: 'ATTEMPT_ORIGIN' };
  }
  const state = f.get('state');
  if (typeof state !== 'string' || !STATE_VALUES.has(state)) {
    return { ok: false, detail: 'ATTEMPT_STATE' };
  }
  if ((state === 'OFFERED' || state === 'DECLINED' || state === 'EXPIRED')
    && origin !== CHALLENGE_ATTEMPT_ORIGINS.OFFER) {
    return { ok: false, detail: 'ATTEMPT_ORIGIN_STATE' };
  }
  if ((origin === CHALLENGE_ATTEMPT_ORIGINS.RESTART || origin === CHALLENGE_ATTEMPT_ORIGINS.FAST_RETRY)
    && (state === 'OFFERED' || state === 'DECLINED' || state === 'EXPIRED')) {
    return { ok: false, detail: 'ATTEMPT_ORIGIN_STATE' };
  }
  if (f.get('family') !== template.family || f.get('objectiveKind') !== template.objectiveKind
    || f.get('objectiveSignature') !== template.objectiveSignature
    || f.get('evaluatorId') !== template.evaluatorId) {
    return { ok: false, detail: 'ATTEMPT_TEMPLATE_MISMATCH' };
  }
  const planResult = validateChallengePlan(f.get('plan'));
  if (!planResult.ok) return { ok: false, detail: 'ATTEMPT_PLAN', field: planResult.field };
  const plan = planResult.plan;
  if (plan.templateId !== template.templateId || plan.templateVersion !== template.version
    || plan.family !== template.family || plan.objectiveKind !== template.objectiveKind
    || plan.objectiveSignature !== template.objectiveSignature
    || plan.evaluatorId !== template.evaluatorId
    || plan.catalogId !== catalog.catalogId) {
    return { ok: false, detail: 'ATTEMPT_PLAN_MISMATCH' };
  }
  const sessionId = f.get('sessionId');
  const sessionKind = f.get('sessionKind');
  const worldEpoch = f.get('worldEpoch');
  if (!isBoundedId(sessionId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    return { ok: false, detail: 'ATTEMPT_SESSION' };
  }
  if (typeof sessionKind !== 'string' || !SESSION_KINDS.has(sessionKind)) {
    return { ok: false, detail: 'ATTEMPT_SESSION_KIND' };
  }
  if (plan.sessionKind !== sessionKind) return { ok: false, detail: 'ATTEMPT_PLAN_SESSION' };
  if (!isNonNegativeSafeInteger(worldEpoch)) return { ok: false, detail: 'ATTEMPT_WORLD_EPOCH' };

  const offeredAtTick = f.get('offeredAtTick');
  const expiresAtTick = f.get('expiresAtTick');
  const deadlineTick = f.get('deadlineTick');
  const remainingTicks = f.get('remainingTicks');
  if (!isNonNegativeSafeInteger(offeredAtTick) || offeredAtTick !== plan.startTick) {
    return { ok: false, detail: 'ATTEMPT_OFFERED_TICK' };
  }
  if (!isNonNegativeSafeInteger(expiresAtTick)
    || expiresAtTick !== offeredAtTick + CHALLENGE_DIRECTOR_TIMINGS.offerWindowTicks) {
    return { ok: false, detail: 'ATTEMPT_EXPIRES_TICK' };
  }
  if (!isNonNegativeSafeInteger(deadlineTick) || deadlineTick !== plan.deadlineTick) {
    return { ok: false, detail: 'ATTEMPT_DEADLINE' };
  }
  const acceptedAtTick = f.get('acceptedAtTick');
  const activatedAtTick = f.get('activatedAtTick');
  const completedAtTick = f.get('completedAtTick');
  const terminalReason = f.get('terminalReason');
  const isAcceptedFamily = ACCEPTED_STATE_SET.has(state)
    || state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED';
  const isLiveOffer = state === 'OFFERED';
  const isClosedOffer = state === 'DECLINED' || state === 'EXPIRED';
  if (isLiveOffer || isClosedOffer) {
    if (acceptedAtTick !== null || activatedAtTick !== null) {
      return { ok: false, detail: 'ATTEMPT_ACCEPTED_FIELDS' };
    }
  }
  if (isAcceptedFamily) {
    if (!isNonNegativeSafeInteger(acceptedAtTick) || acceptedAtTick < offeredAtTick) {
      return { ok: false, detail: 'ATTEMPT_ACCEPTED_TICK' };
    }
  } else if (acceptedAtTick !== null) {
    return { ok: false, detail: 'ATTEMPT_ACCEPTED_TICK' };
  }
  if (state === 'ACTIVE' || state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED') {
    if (!isNonNegativeSafeInteger(activatedAtTick) || activatedAtTick < acceptedAtTick) {
      return { ok: false, detail: 'ATTEMPT_ACTIVATED_TICK' };
    }
  } else if (activatedAtTick !== null) {
    return { ok: false, detail: 'ATTEMPT_ACTIVATED_TICK' };
  }
  if (state === 'ACTIVE') {
    if (activatedAtTick > simulatedTick) return { ok: false, detail: 'ATTEMPT_ACTIVATED_FUTURE' };
  }
  if (state === 'ACCEPTED' || state === 'ACTIVE' || state === 'OFFERED') {
    if (completedAtTick !== null || terminalReason !== null) {
      return { ok: false, detail: 'ATTEMPT_LIVE_TERMINAL_FIELDS' };
    }
  } else {
    if (!isNonNegativeSafeInteger(completedAtTick) || completedAtTick < offeredAtTick) {
      return { ok: false, detail: 'ATTEMPT_COMPLETED_TICK' };
    }
    if (typeof terminalReason !== 'string' || !isBoundedId(terminalReason, 96)) {
      return { ok: false, detail: 'ATTEMPT_TERMINAL_REASON' };
    }
  }

  let expectedRemaining;
  if (state === 'OFFERED') expectedRemaining = Math.max(0, expiresAtTick - simulatedTick);
  else if (state === 'ACCEPTED' || state === 'ACTIVE') expectedRemaining = Math.max(0, deadlineTick - simulatedTick);
  else expectedRemaining = 0;
  if (remainingTicks !== expectedRemaining) return { ok: false, detail: 'ATTEMPT_REMAINING' };

  const taxiId = f.get('taxiId');
  const rideRequestId = f.get('rideRequestId');
  const pickupZoneId = f.get('pickupZoneId');
  const dropoffZoneId = f.get('dropoffZoneId');
  const dispatchSuspended = f.get('dispatchSuspended');
  if (typeof dispatchSuspended !== 'boolean') return { ok: false, detail: 'ATTEMPT_DISPATCH_FLAG' };
  if (!isBoundedId(taxiId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    return { ok: false, detail: 'ATTEMPT_TAXI' };
  }
  if (isAcceptedFamily) {
    if (!isBoundedId(rideRequestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
      || !isBoundedId(pickupZoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)
      || !isBoundedId(dropoffZoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return { ok: false, detail: 'ATTEMPT_BINDING' };
    }
  } else if (rideRequestId !== null || pickupZoneId !== null || dropoffZoneId !== null) {
    return { ok: false, detail: 'ATTEMPT_BINDING' };
  }
  if (dispatchSuspended !== (state === 'ACCEPTED' || state === 'ACTIVE')) {
    return { ok: false, detail: 'ATTEMPT_DISPATCH_FLAG' };
  }

  const seenRide = inspectPlainRecord(f.get('seenRide'));
  if (!seenRide.ok || !checkAllowedFields(seenRide, SEEN_RIDE_FIELDS).ok
    || !checkRequiredFields(seenRide, SEEN_RIDE_FIELDS).ok) {
    return { ok: false, detail: 'ATTEMPT_SEEN_RIDE' };
  }
  const srf = seenRide.fields;
  if (!isNullableBoundedId(srf.get('rideRequestId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isNullableBoundedId(srf.get('rideId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isNullableBoundedId(srf.get('assignmentId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || typeof srf.get('dispatched') !== 'boolean'
    || typeof srf.get('passengerAboard') !== 'boolean'
    || !isNullableBoundedId(srf.get('pickupZoneId'), CHALLENGE_LIMITS.zoneIdCodeUnits)) {
    return { ok: false, detail: 'ATTEMPT_SEEN_RIDE' };
  }
  const seenPassenger = inspectPlainRecord(f.get('seenPassenger'));
  if (!seenPassenger.ok || !checkAllowedFields(seenPassenger, SEEN_PASSENGER_FIELDS).ok
    || !checkRequiredFields(seenPassenger, SEEN_PASSENGER_FIELDS).ok) {
    return { ok: false, detail: 'ATTEMPT_SEEN_PASSENGER' };
  }
  const spf = seenPassenger.fields;
  if (typeof spf.get('aboard') !== 'boolean'
    || !isNullableBoundedId(spf.get('rideId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isNullableBoundedId(spf.get('rideRequestId'), CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
    return { ok: false, detail: 'ATTEMPT_SEEN_PASSENGER' };
  }

  let verdict = null;
  const rawVerdict = f.get('verdict');
  if (rawVerdict !== null) {
    const clonedVerdict = clonePlainJson(rawVerdict);
    if (!clonedVerdict.ok) return { ok: false, detail: 'ATTEMPT_VERDICT' };
    const v = clonedVerdict.value;
    if (v === null || typeof v !== 'object' || Array.isArray(v)
      || v.schemaVersion !== CHALLENGE_EVALUATORS_VERSION
      || v.templateId !== template.templateId || v.templateVersion !== template.version
      || v.family !== template.family || v.objectiveKind !== template.objectiveKind
      || v.objectiveSignature !== template.objectiveSignature || v.evaluatorId !== template.evaluatorId
      || v.sessionKind !== sessionKind || v.deadlineTick !== plan.deadlineTick
      || typeof v.status !== 'string' || !VERDICT_STATUS_VALUES.has(v.status)
      || typeof v.reason !== 'string' || !isBoundedId(v.reason, 96)
      || !isFiniteNumber(v.progress) || v.progress < 0 || v.progress > 1
      || !isFiniteNumber(v.measuredValue) || v.measuredValue < 0
      || v.target !== plan.target || typeof v.xpEligible !== 'boolean'
      || typeof v.fingerprint !== 'string' || !HEX_16_PATTERN.test(v.fingerprint)
      || !Array.isArray(v.explanations) || !v.details || typeof v.details !== 'object') {
      return { ok: false, detail: 'ATTEMPT_VERDICT' };
    }
    verdict = deepFreeze(v);
  }
  if (state === 'COMPLETED') {
    if (!verdict || verdict.status !== 'COMPLETED' || terminalReason !== 'COMPLETED') {
      return { ok: false, detail: 'ATTEMPT_COMPLETED_VERDICT' };
    }
  } else if (state === 'FAILED') {
    if (!verdict || verdict.status !== 'FAILED' || terminalReason !== verdict.reason) {
      return { ok: false, detail: 'ATTEMPT_FAILED_VERDICT' };
    }
  } else if (state === 'ACTIVE') {
    if (verdict !== null && verdict.status !== 'INCOMPLETE') {
      return { ok: false, detail: 'ATTEMPT_ACTIVE_VERDICT' };
    }
  } else if (verdict !== null) {
    return { ok: false, detail: 'ATTEMPT_VERDICT_STATE' };
  }

  let reward = null;
  const rawReward = f.get('reward');
  if (rawReward !== null) {
    if (!TERMINAL_STATE_SET.has(state)) return { ok: false, detail: 'ATTEMPT_REWARD_STATE' };
    const decodedReward = decodeRewardResult(rawReward, template, state);
    if (!decodedReward.ok) return decodedReward;
    reward = decodedReward.reward;
  } else if (TERMINAL_STATE_SET.has(state)) {
    return { ok: false, detail: 'ATTEMPT_REWARD_MISSING' };
  }

  let recordOutcome = null;
  const rawOutcome = f.get('recordOutcome');
  if (rawOutcome !== null) {
    if (state !== 'COMPLETED') return { ok: false, detail: 'ATTEMPT_RECORD_STATE' };
    const oi = inspectPlainRecord(rawOutcome);
    if (!oi.ok || !checkAllowedFields(oi, RECORD_OUTCOME_FIELDS).ok
      || !checkRequiredFields(oi, RECORD_OUTCOME_FIELDS).ok) {
      return { ok: false, detail: 'ATTEMPT_RECORD_OUTCOME' };
    }
    const of = oi.fields;
    const comparison = of.get('comparison');
    const outcome = of.get('outcome');
    const updated = of.get('updated');
    const improved = of.get('improved');
    const reason = of.get('reason');
    const recordKey = of.get('recordKey');
    const recordLimitReached = of.get('recordLimitReached');
    if (!(comparison === null || RECORD_COMPARISON_SET.has(comparison))
      || !RECORD_OUTCOME_SET.has(outcome)
      || typeof updated !== 'boolean' || typeof improved !== 'boolean'
      || !(reason === null || reason === R.RECORD_LIMIT)
      || typeof recordKey !== 'string' || !isBoundedId(recordKey, 256)
      || typeof recordLimitReached !== 'boolean') {
      return { ok: false, detail: 'ATTEMPT_RECORD_OUTCOME' };
    }
    if (recordKey !== challengeRecordKey(template.templateId, template.version)) {
      return { ok: false, detail: 'ATTEMPT_RECORD_OUTCOME' };
    }
    recordOutcome = deepFreeze({
      comparison, outcome, updated, improved, reason, recordKey, recordLimitReached,
    });
  } else if (state === 'COMPLETED') {
    return { ok: false, detail: 'ATTEMPT_RECORD_OUTCOME_MISSING' };
  }

  let calendarOutcome = f.get('calendarOutcome');
  if (calendarOutcome !== null) {
    if (!['SAME_DAY', 'NEW_DAY', 'ROLLBACK'].includes(calendarOutcome)) {
      return { ok: false, detail: 'ATTEMPT_CALENDAR_OUTCOME' };
    }
    if (state !== 'COMPLETED' && state !== 'FAILED') {
      return { ok: false, detail: 'ATTEMPT_CALENDAR_OUTCOME' };
    }
  }
  if (state === 'COMPLETED' && calendarOutcome === null) {
    return { ok: false, detail: 'ATTEMPT_CALENDAR_OUTCOME_MISSING' };
  }

  if (!attemptsByTemplate.has(templateId) || attemptsByTemplate.get(templateId) < attempt) {
    return { ok: false, detail: 'ATTEMPT_COUNT_MISMATCH' };
  }

  if (reward !== null) {
    if (state === 'COMPLETED') {
      if (calendarOutcome === 'ROLLBACK') {
        if (reward.status !== CHALLENGE_REWARD_STATUSES.SKIPPED
          || reward.reason !== CHALLENGE_REWARD_SKIP_REASONS.ROLLBACK) {
          return { ok: false, detail: 'ATTEMPT_REWARD_ROLLBACK' };
        }
      } else if (!reward.rewardGranted && reward.status === CHALLENGE_REWARD_STATUSES.SKIPPED) {
        if (![CHALLENGE_REWARD_SKIP_REASONS.LOCAL_RECORD_ONLY, CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_UNAVAILABLE,
          CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_REFUSED].includes(reward.reason)) {
          return { ok: false, detail: 'ATTEMPT_REWARD_SKIP' };
        }
      } else if (reward.status !== CHALLENGE_REWARD_STATUSES.GRANTED
        && reward.status !== CHALLENGE_REWARD_STATUSES.DUPLICATE) {
        return { ok: false, detail: 'ATTEMPT_REWARD_STATUS' };
      }
    } else if (reward.status !== CHALLENGE_REWARD_STATUSES.SKIPPED
      || reward.reason !== CHALLENGE_REWARD_SKIP_REASONS.NOT_COMPLETED) {
      return { ok: false, detail: 'ATTEMPT_REWARD_STATE' };
    }
  }

  const normalized = {
    offerId,
    instanceId,
    offerIndex,
    seed,
    attempt,
    origin,
    templateId: template.templateId,
    templateVersion: template.version,
    family: template.family,
    objectiveKind: template.objectiveKind,
    objectiveSignature: template.objectiveSignature,
    evaluatorId: template.evaluatorId,
    sessionId,
    sessionKind,
    worldEpoch,
    state,
    plan,
    offeredAtTick,
    expiresAtTick,
    deadlineTick,
    acceptedAtTick,
    activatedAtTick,
    completedAtTick,
    terminalReason,
    taxiId,
    rideRequestId,
    pickupZoneId,
    dropoffZoneId,
    dispatchSuspended,
    seenRide: deepFreeze({
      rideRequestId: srf.get('rideRequestId'),
      rideId: srf.get('rideId'),
      assignmentId: srf.get('assignmentId'),
      dispatched: srf.get('dispatched'),
      passengerAboard: srf.get('passengerAboard'),
      pickupZoneId: srf.get('pickupZoneId'),
    }),
    seenPassenger: deepFreeze({
      aboard: spf.get('aboard'),
      rideId: spf.get('rideId'),
      rideRequestId: spf.get('rideRequestId'),
    }),
    verdict,
    reward,
    recordOutcome,
    calendarOutcome,
  };
  return { ok: true, attempt: deepFreeze(normalized) };
}

function decodeRewardResult(raw, template, state) {
  const ri = inspectPlainRecord(raw);
  if (!ri.ok || !checkAllowedFields(ri, REWARD_FIELDS).ok
    || !checkRequiredFields(ri, REWARD_FIELDS).ok) {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  const f = ri.fields;
  const status = f.get('status');
  const reason = f.get('reason');
  const rewardKey = f.get('rewardKey');
  const rewardGranted = f.get('rewardGranted');
  const duplicate = f.get('duplicate');
  const creditedMicroXp = f.get('creditedMicroXp');
  const creditedXp = f.get('creditedXp');
  const xpDelta = f.get('xpDelta');
  const entryId = f.get('entryId');
  const xpBalance = f.get('xpBalance');
  const level = f.get('level');
  const progressReason = f.get('progressReason');
  if (!REWARD_STATUS_SET.has(status)) return { ok: false, detail: 'ATTEMPT_REWARD' };
  if (!(reason === null || typeof reason === 'string' && (REWARD_SKIP_REASON_SET.has(reason) || reason === R.DUPLICATE))) {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  if (typeof rewardGranted !== 'boolean' || typeof duplicate !== 'boolean') {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  if (!isNonNegativeSafeInteger(creditedMicroXp) || !isFiniteNumber(creditedXp)
    || !isFiniteNumber(xpDelta)) {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  if (creditedMicroXp < 0 || creditedXp < 0 || xpDelta < 0) {
    return { ok: false, detail: 'ATTEMPT_REWARD_NEGATIVE' };
  }
  if (Math.abs(creditedXp - creditedMicroXp / XP_MICRO_PER_XP) > 1e-12
    || Math.abs(xpDelta - creditedXp) > 1e-12) {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  if (!(entryId === null || isBoundedId(entryId, 1024))) return { ok: false, detail: 'ATTEMPT_REWARD' };
  if (!(xpBalance === null || isNonNegativeSafeInteger(xpBalance))) return { ok: false, detail: 'ATTEMPT_REWARD' };
  if (!(level === null || isPositiveSafeInteger(level))) return { ok: false, detail: 'ATTEMPT_REWARD' };
  if (!(progressReason === null || isBoundedId(progressReason, 96))) return { ok: false, detail: 'ATTEMPT_REWARD' };
  if (status === CHALLENGE_REWARD_STATUSES.GRANTED) {
    if (reason !== null || typeof rewardKey !== 'string' || !rewardGranted || duplicate
      || creditedMicroXp <= 0 || entryId === null
      || creditedMicroXp !== challengeXpMicroForFamily(template.family)) {
      return { ok: false, detail: 'ATTEMPT_REWARD' };
    }
    const match = REWARD_KEY_PATTERN.exec(rewardKey);
    if (!match || match[1] !== template.family || !isValidLocalDate(match[2])) {
      return { ok: false, detail: 'ATTEMPT_REWARD_KEY' };
    }
  } else if (status === CHALLENGE_REWARD_STATUSES.DUPLICATE) {
    if (reason !== R.DUPLICATE || typeof rewardKey !== 'string' || rewardGranted || !duplicate
      || creditedMicroXp !== 0 || creditedXp !== 0 || xpDelta !== 0) {
      return { ok: false, detail: 'ATTEMPT_REWARD' };
    }
    const match = REWARD_KEY_PATTERN.exec(rewardKey);
    if (!match || match[1] !== template.family || !isValidLocalDate(match[2])) {
      return { ok: false, detail: 'ATTEMPT_REWARD_KEY' };
    }
  } else if (rewardGranted || duplicate || creditedMicroXp !== 0 || creditedXp !== 0 || xpDelta !== 0
    || rewardKey !== null) {
    return { ok: false, detail: 'ATTEMPT_REWARD' };
  }
  return {
    ok: true,
    reward: deepFreeze({
      status, reason, rewardKey, rewardGranted, duplicate,
      creditedMicroXp, creditedXp, xpDelta, entryId, xpBalance, level, progressReason,
    }),
  };
}

function validateRecordBest(raw, catalog) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, detail: 'RECORD_INVALID' };
  const allowed = checkAllowedFields(inspected, RECORD_BEST_FIELDS);
  if (!allowed.ok) return { ok: false, detail: 'RECORD_FIELD', field: allowed.field };
  const required = checkRequiredFields(inspected, RECORD_BEST_FIELDS);
  if (!required.ok) return { ok: false, detail: 'RECORD_MISSING', field: required.field };
  const f = inspected.fields;
  const templateId = f.get('templateId');
  const templateVersion = f.get('templateVersion');
  const template = typeof templateId === 'string' ? catalog.template(templateId) : null;
  if (!template || templateVersion !== template.version) {
    return { ok: false, detail: 'RECORD_TEMPLATE' };
  }
  const recordKey = challengeRecordKey(template.templateId, template.version);
  if (f.get('recordKey') !== recordKey
    || f.get('family') !== template.family
    || f.get('objectiveKind') !== template.objectiveKind
    || f.get('objectiveSignature') !== template.objectiveSignature) {
    return { ok: false, detail: 'RECORD_TEMPLATE_MISMATCH' };
  }
  if (f.get('status') !== 'COMPLETED' || f.get('success') !== true) {
    return { ok: false, detail: 'RECORD_WITHOUT_SUCCESS' };
  }
  const instanceId = f.get('instanceId');
  const offerId = f.get('offerId');
  const attempt = f.get('attempt');
  const seed = f.get('seed');
  const sessionId = f.get('sessionId');
  const sessionKind = f.get('sessionKind');
  if (!isBoundedId(instanceId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isBoundedId(offerId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isPositiveSafeInteger(attempt) || attempt > CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate
    || typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff
    || !isBoundedId(sessionId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || typeof sessionKind !== 'string' || !SESSION_KINDS.has(sessionKind)) {
    return { ok: false, detail: 'RECORD_IDENTITY' };
  }
  const activatedAtTick = f.get('activatedAtTick');
  const completedAtTick = f.get('completedAtTick');
  const relativeTimeTicks = f.get('relativeTimeTicks');
  if (!isNonNegativeSafeInteger(activatedAtTick) || !isNonNegativeSafeInteger(completedAtTick)
    || completedAtTick < activatedAtTick
    || !isNonNegativeSafeInteger(relativeTimeTicks)
    || relativeTimeTicks !== completedAtTick - activatedAtTick) {
    return { ok: false, detail: 'RECORD_RELATIVE_TIME' };
  }
  const progress = f.get('progress');
  const incidents = f.get('incidents');
  const incidentBudget = f.get('incidentBudget');
  const measuredValue = f.get('measuredValue');
  const target = f.get('target');
  if (!isFiniteNumber(progress) || progress < 0 || progress > 1
    || !isNonNegativeSafeInteger(incidents) || !isNonNegativeSafeInteger(incidentBudget)
    || !isFiniteNumber(measuredValue) || measuredValue < 0
    || !isPositiveSafeInteger(target)) {
    return { ok: false, detail: 'RECORD_METRICS' };
  }
  const quality = f.get('familyQuality');
  const qualityInspected = inspectPlainRecord(quality);
  if (!qualityInspected.ok) return { ok: false, detail: 'RECORD_QUALITY' };
  const expectedKeys = expectedQualityKeys(template.objectiveKind, template.criteria);
  if (qualityInspected.names.length !== expectedKeys.length) {
    return { ok: false, detail: 'RECORD_QUALITY' };
  }
  const normalizedQuality = {};
  for (const key of expectedKeys) {
    if (!qualityInspected.fields.has(key)) return { ok: false, detail: 'RECORD_QUALITY' };
    const value = qualityInspected.fields.get(key);
    if (!isFiniteNumber(value)) return { ok: false, detail: 'RECORD_QUALITY' };
    normalizedQuality[key] = cleanZero(value);
  }
  const rankVector = f.get('rankVector');
  if (!Array.isArray(rankVector)) return { ok: false, detail: 'RECORD_RANK' };
  const expectedRank = challengeRankVector({
    objectiveKind: template.objectiveKind,
    progress,
    relativeTimeTicks,
    incidents,
    familyQuality: normalizedQuality,
  });
  if (rankVector.length !== expectedRank.length) return { ok: false, detail: 'RECORD_RANK' };
  for (let index = 0; index < expectedRank.length; index += 1) {
    if (rankVector[index] !== expectedRank[index]) return { ok: false, detail: 'RECORD_RANK_MISMATCH' };
  }
  const verdictFingerprint = f.get('verdictFingerprint');
  if (typeof verdictFingerprint !== 'string' || !HEX_16_PATTERN.test(verdictFingerprint)) {
    return { ok: false, detail: 'RECORD_VERDICT' };
  }
  const rewardKey = f.get('rewardKey');
  if (rewardKey !== null) {
    if (typeof rewardKey !== 'string') return { ok: false, detail: 'RECORD_REWARD_KEY' };
    const match = REWARD_KEY_PATTERN.exec(rewardKey);
    if (!match || match[1] !== template.family || !isValidLocalDate(match[2])) {
      return { ok: false, detail: 'RECORD_REWARD_KEY' };
    }
  }
  if (typeof f.get('xpEligible') !== 'boolean') return { ok: false, detail: 'RECORD_XP' };
  const best = deepFreeze({
    recordKey: recordKey,
    templateId: template.templateId,
    templateVersion: template.version,
    family: template.family,
    objectiveKind: template.objectiveKind,
    objectiveSignature: template.objectiveSignature,
    instanceId,
    offerId,
    attempt,
    seed,
    sessionId,
    sessionKind,
    activatedAtTick,
    completedAtTick,
    relativeTimeTicks,
    progress: cleanZero(progress),
    incidents,
    incidentBudget,
    measuredValue: cleanZero(measuredValue),
    target,
    familyQuality: deepFreeze(normalizedQuality),
    rankVector: expectedRank,
    verdictFingerprint,
    rewardKey,
    xpEligible: f.get('xpEligible'),
    status: 'COMPLETED',
    success: true,
  });
  return { ok: true, best };
}

function decodeRewardKeyRow(raw, catalog) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, detail: 'REWARD_ROW_INVALID' };
  const allowed = checkAllowedFields(inspected, REWARD_KEY_ROW_FIELDS);
  if (!allowed.ok) return { ok: false, detail: 'REWARD_ROW_FIELD', field: allowed.field };
  const required = checkRequiredFields(inspected, REWARD_KEY_ROW_FIELDS);
  if (!required.ok) return { ok: false, detail: 'REWARD_ROW_MISSING', field: required.field };
  const f = inspected.fields;
  const family = f.get('family');
  const dailyDate = f.get('dailyDate');
  if (typeof family !== 'string' || !FAMILY_PATTERN.test(family)
    || typeof dailyDate !== 'string' || !isValidLocalDate(dailyDate)) {
    return { ok: false, detail: 'REWARD_ROW_KEY' };
  }
  const expectedKey = challengeRewardId(family, dailyDate);
  if (f.get('rewardKey') !== expectedKey) return { ok: false, detail: 'REWARD_ROW_KEY' };
  const templateId = f.get('templateId');
  const templateVersion = f.get('templateVersion');
  const template = typeof templateId === 'string' ? catalog.template(templateId) : null;
  if (!template || template.family !== family || templateVersion !== template.version) {
    return { ok: false, detail: 'REWARD_ROW_TEMPLATE' };
  }
  const instanceId = f.get('instanceId');
  const sessionId = f.get('sessionId');
  const sessionKind = f.get('sessionKind');
  if (!isBoundedId(instanceId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || !isBoundedId(sessionId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)
    || typeof sessionKind !== 'string' || !SESSION_KINDS.has(sessionKind)) {
    return { ok: false, detail: 'REWARD_ROW_IDENTITY' };
  }
  const status = f.get('status');
  if (status !== CHALLENGE_REWARD_STATUSES.GRANTED && status !== CHALLENGE_REWARD_STATUSES.DUPLICATE) {
    return { ok: false, detail: 'REWARD_ROW_STATUS' };
  }
  const creditedMicroXp = f.get('creditedMicroXp');
  const creditedXp = f.get('creditedXp');
  const xpDelta = f.get('xpDelta');
  const tick = f.get('tick');
  const entryId = f.get('entryId');
  const progressReason = f.get('progressReason');
  if (!isNonNegativeSafeInteger(creditedMicroXp) || !isFiniteNumber(creditedXp)
    || !isFiniteNumber(xpDelta) || !isNonNegativeSafeInteger(tick)
    || !(entryId === null || isBoundedId(entryId, 1024))
    || !(progressReason === null || isBoundedId(progressReason, 96))) {
    return { ok: false, detail: 'REWARD_ROW_FIELDS' };
  }
  if (Math.abs(creditedXp - creditedMicroXp / XP_MICRO_PER_XP) > 1e-12
    || Math.abs(xpDelta - creditedXp) > 1e-12) {
    return { ok: false, detail: 'REWARD_ROW_FIELDS' };
  }
  if (status === CHALLENGE_REWARD_STATUSES.GRANTED) {
    if (creditedMicroXp <= 0 || entryId === null || progressReason !== null
      || creditedMicroXp !== challengeXpMicroForFamily(family)) {
      return { ok: false, detail: 'REWARD_ROW_FIELDS' };
    }
  } else if (creditedMicroXp !== 0 || creditedXp !== 0 || xpDelta !== 0) {
    return { ok: false, detail: 'REWARD_ROW_FIELDS' };
  }
  return {
    ok: true,
    row: deepFreeze({
      rewardKey: expectedKey,
      family,
      dailyDate,
      templateId: template.templateId,
      templateVersion: template.version,
      instanceId,
      sessionId,
      sessionKind,
      status,
      creditedMicroXp,
      creditedXp,
      xpDelta,
      tick,
      entryId,
      progressReason,
    }),
  };
}

function decodeSnapshotCalendar(raw) {
  if (raw === null) return { ok: true, calendar: null };
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return { ok: false, detail: 'CALENDAR_INVALID' };
  const allowed = checkAllowedFields(inspected, ['schemaVersion', 'timeZone', 'highestObservedDate', 'activeDate', 'day']);
  if (!allowed.ok || !checkRequiredFields(inspected, ['schemaVersion', 'timeZone', 'highestObservedDate', 'activeDate', 'day']).ok) {
    return { ok: false, detail: 'CALENDAR_INVALID' };
  }
  const f = inspected.fields;
  if (f.get('schemaVersion') !== 'daily-calendar-v1') return { ok: false, detail: 'CALENDAR_INVALID' };
  const timeZone = f.get('timeZone');
  const highestObservedDate = f.get('highestObservedDate');
  const activeDate = f.get('activeDate');
  if (typeof timeZone !== 'string' || typeof highestObservedDate !== 'string'
    || typeof activeDate !== 'string' || !isValidLocalDate(highestObservedDate) || !isValidLocalDate(activeDate)) {
    return { ok: false, detail: 'CALENDAR_INVALID' };
  }
  if (localDateOrdinal(activeDate) > localDateOrdinal(highestObservedDate)) {
    return { ok: false, detail: 'CALENDAR_INVALID' };
  }
  const dayInspected = inspectPlainRecord(f.get('day'));
  if (!dayInspected.ok) return { ok: false, detail: 'CALENDAR_INVALID' };
  const dayFields = [
    'timeZone', 'localDate', 'dayOrdinal', 'dayStartMs', 'dayLengthMs',
    'declaredDayLengthMs', 'expiresAtMs', 'utcOffsetMinutes', 'supported', 'transitionReason',
  ];
  if (!checkAllowedFields(dayInspected, dayFields).ok
    || !checkRequiredFields(dayInspected, dayFields).ok) {
    return { ok: false, detail: 'CALENDAR_INVALID' };
  }
  const df = dayInspected.fields;
  const rawDay = {
    timeZone: df.get('timeZone'),
    localDate: df.get('localDate'),
    dayStartMs: df.get('dayStartMs'),
    dayLengthMs: df.get('declaredDayLengthMs'),
    utcOffsetMinutes: df.get('utcOffsetMinutes'),
  };
  const dayValidated = validateDailyDay(rawDay);
  if (!dayValidated.ok) return { ok: false, detail: 'CALENDAR_INVALID' };
  const normalizedDay = dayValidated.day;
  if (normalizedDay.timeZone !== timeZone || normalizedDay.localDate !== activeDate
    || normalizedDay.dayOrdinal !== df.get('dayOrdinal')
    || normalizedDay.dayLengthMs !== df.get('dayLengthMs')
    || normalizedDay.expiresAtMs !== df.get('expiresAtMs')
    || normalizedDay.supported !== df.get('supported')
    || normalizedDay.transitionReason !== df.get('transitionReason')) {
    return { ok: false, detail: 'CALENDAR_INVALID' };
  }
  const calendar = deepFreeze({
    schemaVersion: 'daily-calendar-v1',
    timeZone,
    highestObservedDate,
    activeDate,
    day: normalizedDay,
  });
  return { ok: true, calendar };
}

function encodeAttemptSnapshotBody(attempt, simulatedTick) {
  let remainingTicks;
  if (attempt.state === 'OFFERED') remainingTicks = Math.max(0, attempt.expiresAtTick - simulatedTick);
  else if (attempt.state === 'ACCEPTED' || attempt.state === 'ACTIVE') {
    remainingTicks = Math.max(0, attempt.deadlineTick - simulatedTick);
  } else remainingTicks = 0;
  return {
    offerId: attempt.offerId,
    instanceId: attempt.instanceId,
    offerIndex: attempt.offerIndex,
    seed: attempt.seed,
    attempt: attempt.attempt,
    origin: attempt.origin,
    templateId: attempt.templateId,
    templateVersion: attempt.templateVersion,
    family: attempt.family,
    objectiveKind: attempt.objectiveKind,
    objectiveSignature: attempt.objectiveSignature,
    evaluatorId: attempt.evaluatorId,
    sessionId: attempt.sessionId,
    sessionKind: attempt.sessionKind,
    worldEpoch: attempt.worldEpoch,
    state: attempt.state,
    plan: attempt.plan,
    offeredAtTick: attempt.offeredAtTick,
    expiresAtTick: attempt.expiresAtTick,
    deadlineTick: attempt.deadlineTick,
    remainingTicks,
    acceptedAtTick: attempt.acceptedAtTick,
    activatedAtTick: attempt.activatedAtTick,
    completedAtTick: attempt.completedAtTick,
    terminalReason: attempt.terminalReason,
    taxiId: attempt.taxiId,
    rideRequestId: attempt.rideRequestId,
    pickupZoneId: attempt.pickupZoneId,
    dropoffZoneId: attempt.dropoffZoneId,
    dispatchSuspended: attempt.dispatchSuspended,
    seenRide: attempt.seenRide,
    seenPassenger: attempt.seenPassenger,
    verdict: attempt.verdict,
    reward: attempt.reward,
    recordOutcome: attempt.recordOutcome,
    calendarOutcome: attempt.calendarOutcome,
  };
}

function encodeSnapshotBodyFromDecoded(decoded) {
  const attemptsMap = [...decoded.attemptsByTemplate.entries()]
    .map(([templateId, count]) => [templateId, count])
    .sort((a, b) => compareCodeUnits(a[0], b[0]));
  const recordRows = [...decoded.records.values()].sort((a, b) => compareCodeUnits(a.recordKey, b.recordKey));
  const body = {
    schemaVersion: CHALLENGE_DIRECTOR_SNAPSHOT_VERSION,
    experienceSchemaVersion: CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION,
    directorVersion: CHALLENGE_DIRECTOR_VERSION,
    directorId: decoded.directorId,
    playerId: decoded.playerId,
    seed: decoded.seed,
    catalogId: decoded.catalogId,
    catalogDigest: decoded.catalogDigest,
    hostTick: decoded.hostTick,
    simulatedTick: decoded.simulatedTick,
    offersEnabled: decoded.offersEnabled,
    cooldownUntilTick: decoded.cooldownUntilTick,
    offerIndex: decoded.offerIndex,
    attemptsByTemplate: attemptsMap,
    history: decoded.history.map((entry) => ({ ...entry })),
    historyCodeUnits: decoded.historyCodeUnits,
    historyDropped: decoded.historyDropped,
    activeOffer: decoded.activeOffer === null
      ? null : encodeAttemptSnapshotBody(decoded.activeOffer, decoded.simulatedTick),
    activeInstance: decoded.activeInstance === null
      ? null : encodeAttemptSnapshotBody(decoded.activeInstance, decoded.simulatedTick),
    retainedAttempts: decoded.retainedAttempts.map(
      (attempt) => encodeAttemptSnapshotBody(attempt, decoded.simulatedTick),
    ),
    attemptsDropped: decoded.attemptsDropped,
    rewardKeys: decoded.rewardOrder.map((key) => ({ ...decoded.rewardKeys.get(key) })),
    rewardKeysEvicted: decoded.rewardKeysEvicted,
    records: recordRows.map((best) => ({ ...best })),
    calendar: decoded.calendar,
    counters: { ...decoded.counters },
  };
  const snapshotDigest = fnv1a64Hex(canonicalStringify(body));
  return { ...body, snapshotDigest };
}

function decodeSnapshotState(raw, expected = {}) {
  const plain = clonePlainJson(raw, {
    maxDepth: CHALLENGE_DIRECTOR_LIMITS.snapshotMaxDepth,
    maxNodes: CHALLENGE_DIRECTOR_LIMITS.snapshotMaxNodes,
    maxArray: CHALLENGE_DIRECTOR_LIMITS.snapshotMaxArrayLength,
    maxString: CHALLENGE_DIRECTOR_LIMITS.snapshotMaxStringCodeUnits,
  });
  if (!plain.ok) return { ok: false, detail: 'NON_PLAIN_OR_LIMIT' };
  const snapshot = plain.value;
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { ok: false, detail: 'NOT_OBJECT' };
  }
  const names = Object.keys(snapshot);
  if (names.length !== SNAPSHOT_FIELDS.length) return { ok: false, detail: 'FIELD_SET' };
  for (const field of SNAPSHOT_FIELDS) {
    if (!hasOwn(snapshot, field)) return { ok: false, detail: 'FIELD_SET', field };
  }
  if (snapshot.schemaVersion !== CHALLENGE_DIRECTOR_SNAPSHOT_VERSION) {
    return { ok: false, detail: 'SCHEMA_VERSION' };
  }
  if (snapshot.experienceSchemaVersion !== CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION) {
    return { ok: false, detail: 'EXPERIENCE_VERSION' };
  }
  if (snapshot.directorVersion !== CHALLENGE_DIRECTOR_VERSION) {
    return { ok: false, detail: 'DIRECTOR_VERSION' };
  }
  if (typeof snapshot.snapshotDigest !== 'string' || !HEX_16_PATTERN.test(snapshot.snapshotDigest)) {
    return { ok: false, detail: 'DIGEST_FORMAT' };
  }
  let recomputedDigest;
  try {
    recomputedDigest = challengeDirectorSnapshotDigest(snapshot);
  } catch {
    return { ok: false, detail: 'DIGEST_INVALID' };
  }
  if (recomputedDigest !== snapshot.snapshotDigest) return { ok: false, detail: 'DIGEST_MISMATCH' };

  const catalogResult = resolveCatalogInput(expected.catalog ?? V1_CHALLENGE_CATALOG);
  if (!catalogResult.ok) return { ok: false, detail: 'CATALOG_INVALID' };
  const catalog = catalogResult.catalog;
  const directorId = snapshot.directorId;
  const playerId = snapshot.playerId;
  const seed = snapshot.seed;
  if (!isBoundedId(directorId, CHALLENGE_DIRECTOR_LIMITS.directorIdCodeUnits)
    || !isBoundedId(playerId, CHALLENGE_DIRECTOR_LIMITS.playerIdCodeUnits)) {
    return { ok: false, detail: 'IDENTITY_INVALID' };
  }
  if (expected.directorId !== undefined && expected.directorId !== null && expected.directorId !== directorId) {
    return { ok: false, detail: 'IDENTITY_MISMATCH' };
  }
  if (expected.playerId !== undefined && expected.playerId !== null && expected.playerId !== playerId) {
    return { ok: false, detail: 'IDENTITY_MISMATCH' };
  }
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    return { ok: false, detail: 'SEED_INVALID' };
  }
  if (expected.seed !== undefined && expected.seed !== null && expected.seed !== seed) {
    return { ok: false, detail: 'IDENTITY_MISMATCH' };
  }
  if (snapshot.catalogId !== catalog.catalogId || snapshot.catalogDigest !== catalog.digest) {
    return { ok: false, detail: 'CATALOG_MISMATCH' };
  }
  const hostTick = snapshot.hostTick;
  const simulatedTick = snapshot.simulatedTick;
  if (!isNonNegativeSafeInteger(hostTick) || !isNonNegativeSafeInteger(simulatedTick)
    || simulatedTick > hostTick) {
    return { ok: false, detail: 'TICK_INVALID' };
  }
  if (typeof snapshot.offersEnabled !== 'boolean') return { ok: false, detail: 'OFFERS_FLAG' };
  const cooldownUntilTick = snapshot.cooldownUntilTick;
  const offerIndex = snapshot.offerIndex;
  if (!isNonNegativeSafeInteger(cooldownUntilTick) || !isNonNegativeSafeInteger(offerIndex)) {
    return { ok: false, detail: 'COUNTER_INVALID' };
  }
  const attemptsByTemplate = new Map();
  const rawAttempts = snapshot.attemptsByTemplate;
  if (!Array.isArray(rawAttempts) || rawAttempts.length > catalog.templates.length) {
    return { ok: false, detail: 'ATTEMPTS_MAP' };
  }
  let previousTemplateId = null;
  for (let index = 0; index < rawAttempts.length; index += 1) {
    const entry = rawAttempts[index];
    if (!Array.isArray(entry) || entry.length !== 2) return { ok: false, detail: 'ATTEMPTS_MAP' };
    const [templateId, count] = entry;
    if (typeof templateId !== 'string' || !catalog.template(templateId)
      || !isPositiveSafeInteger(count) || count > CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
      return { ok: false, detail: 'ATTEMPTS_MAP' };
    }
    if (previousTemplateId !== null && compareCodeUnits(previousTemplateId, templateId) >= 0) {
      return { ok: false, detail: 'ATTEMPTS_MAP_ORDER' };
    }
    previousTemplateId = templateId;
    attemptsByTemplate.set(templateId, count);
  }

  const rawHistory = snapshot.history;
  if (!Array.isArray(rawHistory) || rawHistory.length > CHALLENGE_DIRECTOR_LIMITS.maxHistoryEntries) {
    return { ok: false, detail: 'HISTORY_INVALID' };
  }
  let codeUnits = 0;
  const history = [];
  let lastOfferIndex = 0;
  for (let index = 0; index < rawHistory.length; index += 1) {
    const hi = inspectPlainRecord(rawHistory[index]);
    if (!hi.ok || !checkAllowedFields(hi, HISTORY_ENTRY_FIELDS).ok
      || !checkRequiredFields(hi, HISTORY_ENTRY_FIELDS).ok) {
      return { ok: false, detail: 'HISTORY_INVALID' };
    }
    const hf = hi.fields;
    const templateId = hf.get('templateId');
    const templateVersion = hf.get('templateVersion');
    const entryOfferIndex = hf.get('offerIndex');
    const entrySeed = hf.get('seed');
    const origin = hf.get('origin');
    const template = typeof templateId === 'string' ? catalog.template(templateId) : null;
    if (!template || templateVersion !== template.version
      || !isPositiveSafeInteger(entryOfferIndex) || entryOfferIndex > offerIndex
      || entryOfferIndex < lastOfferIndex
      || typeof entrySeed !== 'number' || !Number.isInteger(entrySeed) || entrySeed < 0 || entrySeed > 0xffffffff
      || origin !== CHALLENGE_ATTEMPT_ORIGINS.OFFER) {
      return { ok: false, detail: 'HISTORY_INVALID' };
    }
    lastOfferIndex = entryOfferIndex;
    const entry = { templateId, templateVersion, offerIndex: entryOfferIndex, seed: entrySeed, origin };
    codeUnits += canonicalStringify(entry).length;
    history.push(deepFreeze(entry));
  }
  if (snapshot.historyCodeUnits !== codeUnits
    || codeUnits > CHALLENGE_DIRECTOR_LIMITS.maxHistoryCodeUnits) {
    return { ok: false, detail: 'HISTORY_UNITS' };
  }
  if (!isNonNegativeSafeInteger(snapshot.historyDropped)) {
    return { ok: false, detail: 'HISTORY_DROPPED' };
  }

  const attemptCounts = attemptsByTemplate;
  const decodeActive = (rawAttempt, allowedStates, slot) => {
    if (rawAttempt === null) return { ok: true, attempt: null };
    const decoded = decodeSnapshotAttempt(rawAttempt, {
      directorId, catalog, simulatedTick, attemptsByTemplate: attemptCounts,
    });
    if (!decoded.ok) return decoded;
    if (!allowedStates.includes(decoded.attempt.state)) return { ok: false, detail: 'ACTIVE_STATE' };
    if (slot === 'offer' && decoded.attempt.state !== 'OFFERED') return { ok: false, detail: 'ACTIVE_STATE' };
    if (slot === 'instance' && !ACCEPTED_STATE_SET.has(decoded.attempt.state)) {
      return { ok: false, detail: 'ACTIVE_STATE' };
    }
    return decoded;
  };
  const activeOfferDecoded = decodeActive(snapshot.activeOffer, ['OFFERED'], 'offer');
  if (!activeOfferDecoded.ok) return activeOfferDecoded;
  const activeInstanceDecoded = decodeActive(snapshot.activeInstance, ['ACCEPTED', 'ACTIVE'], 'instance');
  if (!activeInstanceDecoded.ok) return activeInstanceDecoded;
  if (activeOfferDecoded.attempt !== null && activeInstanceDecoded.attempt !== null) {
    return { ok: false, detail: 'ACTIVE_SLOTS' };
  }
  if (snapshot.activeOffer !== null && activeOfferDecoded.attempt === null) {
    return { ok: false, detail: 'ACTIVE_SLOTS' };
  }
  const rawRetained = snapshot.retainedAttempts;
  if (!Array.isArray(rawRetained)
    || rawRetained.length > CHALLENGE_DIRECTOR_LIMITS.maxRetainedAttempts) {
    return { ok: false, detail: 'RETAINED_LIMIT' };
  }
  const retained = [];
  const seenIds = new Set();
  let previousOfferIndex = 0;
  for (let index = 0; index < rawRetained.length; index += 1) {
    const decoded = decodeSnapshotAttempt(rawRetained[index], {
      directorId, catalog, simulatedTick, attemptsByTemplate: attemptCounts,
    });
    if (!decoded.ok) return decoded;
    if (!TERMINAL_STATE_SET.has(decoded.attempt.state)) {
      return { ok: false, detail: 'RETAINED_STATE' };
    }
    if (decoded.attempt.offerIndex < previousOfferIndex) {
      return { ok: false, detail: 'RETAINED_ORDER' };
    }
    previousOfferIndex = decoded.attempt.offerIndex;
    if (seenIds.has(decoded.attempt.offerId) || seenIds.has(decoded.attempt.instanceId)) {
      return { ok: false, detail: 'RETAINED_DUPLICATE' };
    }
    seenIds.add(decoded.attempt.offerId);
    seenIds.add(decoded.attempt.instanceId);
    retained.push(decoded.attempt);
  }
  for (const active of [activeOfferDecoded.attempt, activeInstanceDecoded.attempt]) {
    if (active === null) continue;
    if (seenIds.has(active.offerId) || seenIds.has(active.instanceId)) {
      return { ok: false, detail: 'ACTIVE_DUPLICATE' };
    }
    seenIds.add(active.offerId);
    seenIds.add(active.instanceId);
    if (active.offerIndex > offerIndex) return { ok: false, detail: 'ACTIVE_OFFER_INDEX' };
  }
  const attemptPairs = new Set();
  for (const attempt of [
    ...(() => (activeOfferDecoded.attempt ? [activeOfferDecoded.attempt] : []))(),
    ...(() => (activeInstanceDecoded.attempt ? [activeInstanceDecoded.attempt] : []))(),
    ...retained,
  ]) {
    if (attempt.offerIndex > offerIndex) return { ok: false, detail: 'ATTEMPT_OFFER_INDEX' };
    const pair = `${attempt.templateId}@${attempt.attempt}`;
    if (attemptPairs.has(pair)) return { ok: false, detail: 'ATTEMPT_DUPLICATE' };
    attemptPairs.add(pair);
    if (attemptsByTemplate.get(attempt.templateId) < attempt.attempt) {
      return { ok: false, detail: 'ATTEMPT_COUNT_MISMATCH' };
    }
  }
  if (!isNonNegativeSafeInteger(snapshot.attemptsDropped)) {
    return { ok: false, detail: 'ATTEMPTS_DROPPED' };
  }

  const rawRewardKeys = snapshot.rewardKeys;
  if (!Array.isArray(rawRewardKeys) || rawRewardKeys.length > CHALLENGE_DIRECTOR_LIMITS.maxRewardKeys) {
    return { ok: false, detail: 'REWARD_KEYS_LIMIT' };
  }
  const rewardKeys = new Map();
  const rewardOrder = [];
  for (let index = 0; index < rawRewardKeys.length; index += 1) {
    const decoded = decodeRewardKeyRow(rawRewardKeys[index], catalog);
    if (!decoded.ok) return decoded;
    if (rewardKeys.has(decoded.row.rewardKey)) return { ok: false, detail: 'REWARD_KEY_DUPLICATE' };
    rewardKeys.set(decoded.row.rewardKey, decoded.row);
    rewardOrder.push(decoded.row.rewardKey);
  }
  if (!isNonNegativeSafeInteger(snapshot.rewardKeysEvicted)) {
    return { ok: false, detail: 'REWARD_KEYS_EVICTED' };
  }

  const rawRecords = snapshot.records;
  if (!Array.isArray(rawRecords) || rawRecords.length > CHALLENGE_DIRECTOR_LIMITS.maxRecordRows) {
    return { ok: false, detail: 'RECORDS_LIMIT' };
  }
  const records = new Map();
  let previousRecordKey = null;
  for (let index = 0; index < rawRecords.length; index += 1) {
    const decoded = validateRecordBest(rawRecords[index], catalog);
    if (!decoded.ok) return decoded;
    const best = decoded.best;
    if (records.has(best.recordKey)) return { ok: false, detail: 'RECORD_DUPLICATE' };
    if (previousRecordKey !== null && compareCodeUnits(previousRecordKey, best.recordKey) >= 0) {
      return { ok: false, detail: 'RECORD_ORDER' };
    }
    previousRecordKey = best.recordKey;
    records.set(best.recordKey, best);
  }

  const calendarDecoded = decodeSnapshotCalendar(snapshot.calendar);
  if (!calendarDecoded.ok) return calendarDecoded;

  const rawCounters = snapshot.counters;
  const ci = inspectPlainRecord(rawCounters);
  if (!ci.ok || ci.names.length !== COUNTER_KEYS.length || ci.names.some((name) => !COUNTER_KEYS.includes(name))) {
    return { ok: false, detail: 'COUNTERS_INVALID' };
  }
  const counters = createCounters();
  for (const key of COUNTER_KEYS) {
    const value = ci.fields.get(key);
    if (!isNonNegativeSafeInteger(value)) return { ok: false, detail: 'COUNTERS_INVALID' };
    counters[key] = value;
  }

  const decoded = {
    directorId,
    playerId,
    seed,
    catalogId: catalog.catalogId,
    catalogDigest: catalog.digest,
    hostTick,
    simulatedTick,
    offersEnabled: snapshot.offersEnabled,
    cooldownUntilTick,
    offerIndex,
    attemptsByTemplate,
    history,
    historyCodeUnits: codeUnits,
    historyDropped: snapshot.historyDropped,
    activeOffer: activeOfferDecoded.attempt,
    activeInstance: activeInstanceDecoded.attempt,
    retainedAttempts: retained,
    attemptsDropped: snapshot.attemptsDropped,
    rewardKeys,
    rewardOrder,
    rewardKeysEvicted: snapshot.rewardKeysEvicted,
    records,
    calendar: calendarDecoded.calendar,
    counters,
    rawSnapshot: snapshot,
  };
  const reencoded = encodeSnapshotBodyFromDecoded(decoded);
  if (canonicalStringify(reencoded) !== canonicalStringify(snapshot)) {
    return { ok: false, detail: 'CANONICAL_MISMATCH' };
  }
  return { ok: true, decoded };
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure challenge director. Options are closed:
 * `{ directorId?, playerId, seed?, catalog?, routePort?, progress?, tick? }`.
 * `directorId` defaults to `playerId`. `routePort` is a function or an object
 * exposing `probeRoute(request)` (aliases supported); `progress` is a PBI 329
 * PlayerProgress (or compatible port exposing `creditMission`).
 */
export function createChallengeDirector(options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throw new ChallengeDirectorError('challenge director options must be a plain object', R.INVALID_OPTIONS, inspectedOptions.field);
  }
  const allowedOptions = checkAllowedFields(inspectedOptions, [
    'directorId', 'playerId', 'seed', 'catalog', 'routePort', 'progress', 'tick',
  ]);
  if (!allowedOptions.ok) {
    throw new ChallengeDirectorError(`unknown challenge director option "${allowedOptions.field}"`, R.INVALID_OPTIONS, allowedOptions.field);
  }
  const of = inspectedOptions.fields;
  if (!of.has('playerId') || !isBoundedId(of.get('playerId'), CHALLENGE_DIRECTOR_LIMITS.playerIdCodeUnits)) {
    throw new ChallengeDirectorError('challenge director requires a bounded playerId', R.INVALID_ID, 'playerId');
  }
  const playerId = of.get('playerId');
  let directorId = playerId;
  if (of.has('directorId') && of.get('directorId') !== undefined) {
    directorId = of.get('directorId');
    if (!isBoundedId(directorId, CHALLENGE_DIRECTOR_LIMITS.directorIdCodeUnits)) {
      throw new ChallengeDirectorError('directorId must be a bounded identifier', R.INVALID_ID, 'directorId');
    }
  }
  let directorSeed = 0;
  if (of.has('seed') && of.get('seed') !== undefined) {
    directorSeed = of.get('seed');
    if (typeof directorSeed !== 'number' || !Number.isInteger(directorSeed)
      || directorSeed < 0 || directorSeed > 0xffffffff) {
      throw new ChallengeDirectorError('seed must be a uint32', R.INVALID_SEED, 'seed');
    }
  }
  let initialTick = 0;
  if (of.has('tick') && of.get('tick') !== undefined) {
    initialTick = of.get('tick');
    if (!isNonNegativeSafeInteger(initialTick)) {
      throw new ChallengeDirectorError('tick must be a non-negative safe integer', R.INVALID_TICK, 'tick');
    }
  }
  const catalogResult = resolveCatalogInput(of.get('catalog'));
  if (!catalogResult.ok) {
    throw new ChallengeDirectorError('invalid challenge catalog', R.INVALID_CATALOG, catalogResult.field);
  }
  const catalog = catalogResult.catalog;
  const routeResult = resolveRoutePort(of.get('routePort'));
  if (!routeResult.ok) {
    throw new ChallengeDirectorError('routePort must be a function or route port object', R.INVALID_ROUTE_PORT, 'routePort');
  }
  const routeInvoke = routeResult.invoke;
  let progressPort = null;
  if (of.has('progress') && of.get('progress') !== undefined && of.get('progress') !== null) {
    progressPort = of.get('progress');
    let creditMethod = null;
    try {
      creditMethod = progressPort.creditMission;
    } catch {
      creditMethod = null;
    }
    if (typeof creditMethod !== 'function') {
      throw new ChallengeDirectorError('progress port must expose creditMission()', R.INVALID_OPTIONS, 'progress');
    }
  }

  const templatesSorted = Object.freeze(
    [...catalog.templates].sort((a, b) => compareCodeUnits(a.templateId, b.templateId)),
  );
  const catalogTemplateRows = Object.freeze(templatesSorted.map((template) => {
    const thresholdKey = template.criteria && typeof template.criteria.thresholdKey === 'string'
      ? template.criteria.thresholdKey : null;
    return deepFreeze({
      templateId: template.templateId,
      templateVersion: template.version,
      title: template.title,
      premise: template.premise,
      family: template.family,
      sessionKinds: [...template.sessionKinds],
      objectiveKind: template.objectiveKind,
      objectiveSignature: template.objectiveSignature,
      evaluatorId: template.evaluatorId,
      prerequisites: [...template.prerequisites],
      zones: { ...template.zones },
      thresholdKey,
      thresholdUnit: thresholdKey === null ? null : (template.criteria.thresholdUnit ?? null),
      thresholdDefault: thresholdKey === null ? null : (template.criteria.thresholdDefault ?? null),
      thresholdRange: thresholdKey === null ? null : { ...template.parameterRanges.threshold },
      xpEligible: template.rewardPolicy.xpEligible === true,
    });
  }));
  const catalogFamilies = Object.freeze([...catalog.families]);

  let hostTick = initialTick;
  let simulatedTick = initialTick;
  let offersEnabled = true;
  let cooldownUntilTick = 0;
  let offerIndex = 0;
  let activeOffer = null;
  let activeInstance = null;
  let retainedAttempts = [];
  let attemptsDropped = 0;
  let attemptsByTemplate = new Map();
  let history = [];
  let historyCodeUnits = 0;
  let historyDropped = 0;
  let rewardKeys = new Map();
  let rewardOrder = [];
  let rewardKeysEvicted = 0;
  let records = new Map();
  let calendarState = null;
  let counters = createCounters();

  function templateOf(attempt) {
    return catalog.template(attempt.templateId);
  }

  function attemptsUsed(templateId) {
    return attemptsByTemplate.get(templateId) ?? 0;
  }

  function latestRetained() {
    return retainedAttempts.length > 0 ? retainedAttempts[retainedAttempts.length - 1] : null;
  }

  function currentAttempt() {
    return activeInstance ?? activeOffer ?? latestRetained();
  }

  function appendRetained(attempt) {
    const next = [...retainedAttempts, attempt];
    while (next.length > CHALLENGE_DIRECTOR_LIMITS.maxRetainedAttempts) {
      next.shift();
      attemptsDropped += 1;
      counters.attemptsDropped += 1;
    }
    retainedAttempts = next;
  }

  function recordHistory(templateId, templateVersion, index, seed) {
    const entry = deepFreeze({
      templateId,
      templateVersion,
      offerIndex: index,
      seed,
      origin: CHALLENGE_ATTEMPT_ORIGINS.OFFER,
    });
    const next = [...history, entry];
    let dropped = 0;
    const unitsOf = (list) => list.reduce((sum, item) => sum + canonicalStringify(item).length, 0);
    let units = unitsOf(next);
    while (next.length > CHALLENGE_DIRECTOR_LIMITS.maxHistoryEntries
      || units > CHALLENGE_DIRECTOR_LIMITS.maxHistoryCodeUnits) {
      next.shift();
      dropped += 1;
      units = unitsOf(next);
    }
    history = next;
    historyCodeUnits = units;
    historyDropped += dropped;
    counters.historyDropped += dropped;
  }

  function rewardKeyForFamilyDay(family, dailyDate) {
    return challengeRewardId(family, dailyDate);
  }

  function addRewardRow(row) {
    if (rewardKeys.has(row.rewardKey)) return rewardKeys.get(row.rewardKey);
    if (rewardOrder.length >= CHALLENGE_DIRECTOR_LIMITS.maxRewardKeys) {
      const oldest = rewardOrder.shift();
      rewardKeys.delete(oldest);
      rewardKeysEvicted += 1;
      counters.rewardKeysEvicted += 1;
    }
    rewardKeys.set(row.rewardKey, row);
    rewardOrder.push(row.rewardKey);
    return row;
  }

  function rewardRowFor(attempt, template, day, status, creditedMicroXp, creditedXp, xpDelta, entryId, progressReason) {
    return deepFreeze({
      rewardKey: rewardKeyForFamilyDay(template.family, day),
      family: template.family,
      dailyDate: day,
      templateId: template.templateId,
      templateVersion: template.version,
      instanceId: attempt.instanceId,
      sessionId: attempt.sessionId,
      sessionKind: attempt.sessionKind,
      status,
      creditedMicroXp,
      creditedXp,
      xpDelta,
      tick: attempt.completedAtTick,
      entryId,
      progressReason,
    });
  }

  function settleCompletionReward(attempt, template, verdict, calendarResolution) {
    if (calendarResolution.outcome === 'ROLLBACK') {
      counters.rewardsSkipped += 1;
      return {
        reward: makeSkippedReward(CHALLENGE_REWARD_SKIP_REASONS.ROLLBACK),
        row: null,
      };
    }
    const dailyDate = calendarResolution.localDate;
    const xpEligible = attempt.sessionKind === CHALLENGE_SESSIONS.ACADEMY
      && template.rewardPolicy.xpEligible === true
      && verdict.xpEligible === true;
    if (!xpEligible) {
      counters.rewardsSkipped += 1;
      return {
        reward: makeSkippedReward(CHALLENGE_REWARD_SKIP_REASONS.LOCAL_RECORD_ONLY),
        row: null,
      };
    }
    const rewardKey = rewardKeyForFamilyDay(template.family, dailyDate);
    if (rewardKeys.has(rewardKey)) {
      counters.rewardDuplicates += 1;
      return {
        reward: deepFreeze({
          status: CHALLENGE_REWARD_STATUSES.DUPLICATE,
          reason: R.DUPLICATE,
          rewardKey,
          rewardGranted: false,
          duplicate: true,
          creditedMicroXp: 0,
          creditedXp: 0,
          xpDelta: 0,
          entryId: null,
          xpBalance: null,
          level: null,
          progressReason: null,
        }),
        row: null,
      };
    }
    if (progressPort === null) {
      counters.rewardsSkipped += 1;
      return {
        reward: makeSkippedReward(CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_UNAVAILABLE),
        row: null,
      };
    }
    const amountMicroXp = challengeXpMicroForFamily(template.family);
    let result;
    try {
      result = progressPort.creditMission({
        causeType: XP_CAUSE_TYPES.CHALLENGE,
        causeId: rewardKey,
        amountMicroXp,
        rewardKind: MISSION_REWARD_TYPES.XP,
        rewardStatus: MISSION_REWARD_STATUS.GRANTED,
        tick: attempt.completedAtTick,
        ...(calendarResolution.day && isNonNegativeSafeInteger(calendarResolution.day.observedAtMs)
          ? { realTimeMs: calendarResolution.day.observedAtMs } : {}),
        evidence: {
          templateId: template.templateId,
          templateVersion: template.version,
          family: template.family,
          dailyDate,
          instanceId: attempt.instanceId,
          offerId: attempt.offerId,
          attempt: attempt.attempt,
          seed: attempt.seed,
          sessionId: attempt.sessionId,
          sessionKind: attempt.sessionKind,
          objectiveKind: template.objectiveKind,
        },
      });
    } catch {
      result = null;
    }
    if (result !== null && typeof result === 'object') {
      if (result.ok === true && result.credited === true
        && Number.isSafeInteger(result.creditedMicroXp)
        && result.creditedMicroXp === amountMicroXp) {
        const creditedXp = amountMicroXp / XP_MICRO_PER_XP;
        const row = addRewardRow(rewardRowFor(
          attempt, template, dailyDate, CHALLENGE_REWARD_STATUSES.GRANTED,
          amountMicroXp, creditedXp, creditedXp,
          typeof result.entryId === 'string' ? result.entryId : null,
          null,
        ));
        counters.rewardsGranted += 1;
        return {
          reward: deepFreeze({
            status: CHALLENGE_REWARD_STATUSES.GRANTED,
            reason: null,
            rewardKey,
            rewardGranted: true,
            duplicate: false,
            creditedMicroXp: amountMicroXp,
            creditedXp,
            xpDelta: creditedXp,
            entryId: row.entryId,
            xpBalance: isNonNegativeSafeInteger(result.xpBalance) ? result.xpBalance : null,
            level: isPositiveSafeInteger(result.level) ? result.level : null,
            progressReason: null,
          }),
          row,
        };
      }
      if (result.ok === true && result.duplicate === true) {
        const row = addRewardRow(rewardRowFor(
          attempt, template, dailyDate, CHALLENGE_REWARD_STATUSES.DUPLICATE,
          0, 0, 0, null, null,
        ));
        counters.rewardDuplicates += 1;
        return {
          reward: deepFreeze({
            status: CHALLENGE_REWARD_STATUSES.DUPLICATE,
            reason: R.DUPLICATE,
            rewardKey,
            rewardGranted: false,
            duplicate: true,
            creditedMicroXp: 0,
            creditedXp: 0,
            xpDelta: 0,
            entryId: null,
            xpBalance: isNonNegativeSafeInteger(result.xpBalance) ? result.xpBalance : null,
            level: isPositiveSafeInteger(result.level) ? result.level : null,
            progressReason: null,
          }),
          row,
        };
      }
    }
    counters.rewardsSkipped += 1;
    const progressReason = result && typeof result === 'object' && typeof result.reason === 'string'
      && isBoundedId(result.reason, 96) ? result.reason : null;
    return {
      reward: makeSkippedReward(CHALLENGE_REWARD_SKIP_REASONS.PROGRESS_REFUSED, progressReason),
      row: null,
    };
  }

  function updateRecord(attempt, template, verdict, completedAtTick, reward) {
    const relativeTimeTicks = completedAtTick - attempt.activatedAtTick;
    const incidents = isNonNegativeSafeInteger(verdict.details && verdict.details.incidents)
      ? verdict.details.incidents : 0;
    const familyQuality = deriveFamilyQuality(verdict);
    const progress = cleanZero(verdict.progress);
    const rankVector = challengeRankVector({
      objectiveKind: template.objectiveKind,
      progress,
      relativeTimeTicks,
      incidents,
      familyQuality,
    });
    const recordKey = challengeRecordKey(template.templateId, template.version);
    const candidate = deepFreeze({
      recordKey,
      templateId: template.templateId,
      templateVersion: template.version,
      family: template.family,
      objectiveKind: template.objectiveKind,
      objectiveSignature: template.objectiveSignature,
      instanceId: attempt.instanceId,
      offerId: attempt.offerId,
      attempt: attempt.attempt,
      seed: attempt.seed,
      sessionId: attempt.sessionId,
      sessionKind: attempt.sessionKind,
      activatedAtTick: attempt.activatedAtTick,
      completedAtTick,
      relativeTimeTicks,
      progress,
      incidents,
      incidentBudget: attempt.plan.incidentBudget,
      measuredValue: cleanZero(verdict.measuredValue),
      target: attempt.plan.target,
      familyQuality: deepFreeze(familyQuality),
      rankVector,
      verdictFingerprint: verdict.fingerprint,
      rewardKey: reward.rewardKey,
      xpEligible: verdict.xpEligible === true,
      status: 'COMPLETED',
      success: true,
    });
    const existing = records.get(recordKey);
    if (!existing) {
      if (records.size >= CHALLENGE_DIRECTOR_LIMITS.maxRecordRows) {
        counters.recordSkipped += 1;
        return deepFreeze({
          comparison: null,
          outcome: CHALLENGE_RECORD_OUTCOMES.SKIPPED,
          updated: false,
          improved: false,
          reason: R.RECORD_LIMIT,
          recordKey,
          recordLimitReached: true,
        });
      }
      records.set(recordKey, candidate);
      counters.recordsCreated += 1;
      return deepFreeze({
        comparison: CHALLENGE_RECORD_COMPARISONS.BETTER,
        outcome: CHALLENGE_RECORD_OUTCOMES.NEW_RECORD,
        updated: true,
        improved: true,
        reason: null,
        recordKey,
        recordLimitReached: false,
      });
    }
    const cmp = compareChallengeRankVectors(candidate.rankVector, existing.rankVector);
    if (cmp > 0) {
      records.set(recordKey, candidate);
      counters.recordsUpdated += 1;
      return deepFreeze({
        comparison: CHALLENGE_RECORD_COMPARISONS.BETTER,
        outcome: CHALLENGE_RECORD_OUTCOMES.NEW_RECORD,
        updated: true,
        improved: true,
        reason: null,
        recordKey,
        recordLimitReached: false,
      });
    }
    if (cmp === 0) {
      counters.recordsEqual += 1;
      return deepFreeze({
        comparison: CHALLENGE_RECORD_COMPARISONS.EQUAL,
        outcome: CHALLENGE_RECORD_OUTCOMES.EQUAL,
        updated: false,
        improved: false,
        reason: null,
        recordKey,
        recordLimitReached: false,
      });
    }
    counters.recordsWorse += 1;
    return deepFreeze({
      comparison: CHALLENGE_RECORD_COMPARISONS.WORSE,
      outcome: CHALLENGE_RECORD_OUTCOMES.WORSE,
      updated: false,
      improved: false,
      reason: null,
      recordKey,
      recordLimitReached: false,
    });
  }

  function reactionForAttempt(attempt, template) {
    if (attempt.state === 'COMPLETED') return makeTemplateReaction(template, 'success');
    if (attempt.state === 'FAILED') return makeTemplateReaction(template, 'failure');
    if (attempt.state === 'DECLINED') return makeSystemReaction('DECLINED');
    if (attempt.state === 'CANCELLED') return makeSystemReaction('CANCELLED');
    if (attempt.state === 'EXPIRED') {
      return attempt.terminalReason === CHALLENGE_OFFER_CLOSE_REASONS.OFFERS_DISABLED
        ? makeSystemReaction('OFFERS_DISABLED')
        : makeSystemReaction('EXPIRED');
    }
    return null;
  }

  function attemptView(attempt) {
    if (attempt === null) return null;
    const template = templateOf(attempt);
    let remainingTicks = 0;
    if (attempt.state === 'OFFERED') remainingTicks = Math.max(0, attempt.expiresAtTick - simulatedTick);
    else if (attempt.state === 'ACCEPTED' || attempt.state === 'ACTIVE') {
      remainingTicks = Math.max(0, attempt.deadlineTick - simulatedTick);
    }
    const terminal = TERMINAL_STATE_SET.has(attempt.state);
    const reaction = terminal ? reactionForAttempt(attempt, template) : null;
    const reward = attempt.reward;
    const bestRecord = attempt.recordOutcome && attempt.recordOutcome.recordKey
      ? (records.get(attempt.recordOutcome.recordKey) ?? null) : null;
    const view = {
      offerId: attempt.offerId,
      instanceId: attempt.instanceId,
      offerIndex: attempt.offerIndex,
      seed: attempt.seed,
      attempt: attempt.attempt,
      origin: attempt.origin,
      templateId: attempt.templateId,
      templateVersion: attempt.templateVersion,
      family: attempt.family,
      objectiveKind: attempt.objectiveKind,
      objectiveSignature: attempt.objectiveSignature,
      title: template.title,
      premise: template.premise,
      sessionId: attempt.sessionId,
      sessionKind: attempt.sessionKind,
      worldEpoch: attempt.worldEpoch,
      state: attempt.state,
      plan: attempt.plan,
      target: attempt.plan.target,
      targetUnit: attempt.plan.targetUnit,
      incidentBudget: attempt.plan.incidentBudget,
      zones: attempt.plan.zones,
      thresholds: attempt.plan.thresholds,
      deadlineTick: attempt.deadlineTick,
      offeredAtTick: attempt.offeredAtTick,
      expiresAtTick: attempt.expiresAtTick,
      acceptedAtTick: attempt.acceptedAtTick,
      activatedAtTick: attempt.activatedAtTick,
      completedAtTick: attempt.completedAtTick,
      terminalReason: attempt.terminalReason,
      remainingTicks,
      rewardPolicy: template.rewardPolicy,
      rewardPreview: {
        family: template.family,
        xpMicro: challengeXpMicroForFamily(template.family),
        xpEligible: template.rewardPolicy.xpEligible === true,
        familyDayKey: true,
        keyRule: 'challenge-reward(family,dailyDate)',
      },
      dialogue: {
        offer: template.dialogueKeys.offer,
        progress: template.dialogueKeys.progress,
        success: template.dialogueKeys.success,
        failure: template.dialogueKeys.failure,
      },
      taxiId: attempt.taxiId,
      rideRequestId: attempt.rideRequestId,
      pickupZoneId: attempt.pickupZoneId,
      dropoffZoneId: attempt.dropoffZoneId,
      dispatchSuspended: attempt.dispatchSuspended,
      dispatchReleased: terminal && ACCEPTED_STATE_SET.has(attempt.state) ? true : terminal,
      seenRide: attempt.seenRide,
      seenPassenger: attempt.seenPassenger,
      readOnly: CHALLENGE_WORLD_EFFECT_NONE,
      rideCancelled: false,
      assignmentChanged: false,
      passengerMoved: false,
      verdict: attempt.verdict,
      verdictFingerprint: attempt.verdict ? attempt.verdict.fingerprint : null,
      progress: attempt.verdict ? attempt.verdict.progress : 0,
      reward,
      rewardGranted: reward ? reward.rewardGranted === true : false,
      rewardKey: reward ? reward.rewardKey : null,
      recordOutcome: attempt.recordOutcome,
      record: bestRecord,
      calendarOutcome: attempt.calendarOutcome,
      reaction,
      xpStatement: reward ? xpStatementFor(attempt.state, reward, attempt.terminalReason) : null,
    };
    return deepFreeze(view);
  }

  function offerView(attempt) {
    return attemptView(attempt);
  }

  function snapshotAttempt(attempt) {
    if (attempt === null) return null;
    return encodeAttemptSnapshotBody(attempt, simulatedTick);
  }

  function encodeSnapshot() {
    const attemptsMap = [...attemptsByTemplate.entries()]
      .map(([templateId, count]) => [templateId, count])
      .sort((a, b) => compareCodeUnits(a[0], b[0]));
    const recordRows = [...records.values()].sort((a, b) => compareCodeUnits(a.recordKey, b.recordKey));
    const body = {
      schemaVersion: CHALLENGE_DIRECTOR_SNAPSHOT_VERSION,
      experienceSchemaVersion: CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION,
      directorVersion: CHALLENGE_DIRECTOR_VERSION,
      directorId,
      playerId,
      seed: directorSeed,
      catalogId: catalog.catalogId,
      catalogDigest: catalog.digest,
      hostTick,
      simulatedTick,
      offersEnabled,
      cooldownUntilTick,
      offerIndex,
      attemptsByTemplate: attemptsMap,
      history: history.map((entry) => ({ ...entry })),
      historyCodeUnits,
      historyDropped,
      activeOffer: snapshotAttempt(activeOffer),
      activeInstance: snapshotAttempt(activeInstance),
      retainedAttempts: retainedAttempts.map(snapshotAttempt),
      attemptsDropped,
      rewardKeys: rewardOrder.map((key) => ({ ...rewardKeys.get(key) })),
      rewardKeysEvicted,
      records: recordRows.map((best) => ({ ...best })),
      calendar: calendarState,
      counters: { ...counters },
    };
    const snapshotDigest = fnv1a64Hex(canonicalStringify(body));
    return deepFreeze({ ...body, snapshotDigest });
  }

  function makeAttemptRecord(fields) {
    return deepFreeze({
      offerId: fields.offerId,
      instanceId: fields.instanceId,
      offerIndex: fields.offerIndex,
      seed: fields.seed,
      attempt: fields.attempt,
      origin: fields.origin,
      templateId: fields.templateId,
      templateVersion: fields.templateVersion,
      family: fields.family,
      objectiveKind: fields.objectiveKind,
      objectiveSignature: fields.objectiveSignature,
      evaluatorId: fields.evaluatorId,
      sessionId: fields.sessionId,
      sessionKind: fields.sessionKind,
      worldEpoch: fields.worldEpoch,
      state: fields.state,
      plan: fields.plan,
      offeredAtTick: fields.offeredAtTick,
      expiresAtTick: fields.expiresAtTick,
      deadlineTick: fields.plan.deadlineTick,
      acceptedAtTick: fields.acceptedAtTick ?? null,
      activatedAtTick: fields.activatedAtTick ?? null,
      completedAtTick: fields.completedAtTick ?? null,
      terminalReason: fields.terminalReason ?? null,
      taxiId: fields.taxiId,
      rideRequestId: fields.rideRequestId ?? null,
      pickupZoneId: fields.pickupZoneId ?? null,
      dropoffZoneId: fields.dropoffZoneId ?? null,
      dispatchSuspended: fields.dispatchSuspended === true,
      seenRide: fields.seenRide,
      seenPassenger: fields.seenPassenger,
      verdict: fields.verdict ?? null,
      reward: fields.reward ?? null,
      recordOutcome: fields.recordOutcome ?? null,
      calendarOutcome: fields.calendarOutcome ?? null,
    });
  }

  function seenFromWorld(world) {
    const observedRequestId = world.rideRequestId
      ?? (world.passenger ? world.passenger.rideRequestId : null)
      ?? (world.dispatchClaim ? world.dispatchClaim.requestId : null);
    const seenRide = deepFreeze({
      rideRequestId: observedRequestId,
      rideId: world.passenger ? world.passenger.rideId : null,
      assignmentId: world.dispatchClaim ? world.dispatchClaim.assignmentId : null,
      dispatched: world.dispatchClaim !== null,
      passengerAboard: world.passenger !== null && world.passenger.aboard === true,
      pickupZoneId: world.pickupZone ? world.pickupZone.zoneId : null,
    });
    const seenPassenger = deepFreeze({
      aboard: world.passenger !== null && world.passenger.aboard === true,
      rideId: world.passenger ? world.passenger.rideId : null,
      rideRequestId: world.passenger ? world.passenger.rideRequestId : null,
    });
    return { seenRide, seenPassenger };
  }

  function updateAttempt(attempt, patch) {
    return deepFreeze({ ...attempt, ...patch });
  }

  function preparePlanForTemplate({
    world, template, seed, candidateOfferIndex, probeCounter, invoke,
  }) {
    let plan;
    try {
      plan = planChallengeAttempt(template.templateId, seed, {
        startTick: simulatedTick,
        sessionKind: world.sessionKind,
        zones: world.zones.map(zoneDescriptorForChallenge),
        catalog,
      });
    } catch (error) {
      const reason = error instanceof ChallengeValidationError && typeof error.reason === 'string'
        ? error.reason : R.INVALID_PLAN;
      return {
        ok: false,
        reason,
        reasons: [reason],
        gaps: [],
        probesUsed: probeCounter.used - probeCounter.before,
        field: error && error.field,
      };
    }
    const baseContext = preflightContextBase(world);
    const baseResult = preflightChallenge(plan, baseContext);
    const baseProbeDelta = probeCounter.used - probeCounter.before;
    if (baseResult.ok) {
      return {
        ok: true,
        plan,
        preflight: baseResult,
        probesUsed: baseProbeDelta,
      };
    }
    const nonRouteReasons = baseResult.reasons.filter((reason) => reason !== CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);
    if (nonRouteReasons.length > 0) {
      return {
        ok: false,
        plan,
        preflight: baseResult,
        reason: baseResult.reason ?? nonRouteReasons[0],
        reasons: baseResult.reasons,
        gaps: baseResult.gaps,
        probesUsed: baseProbeDelta,
        checks: baseResult.checks,
      };
    }
    if (probeCounter.used >= CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer) {
      return {
        ok: false,
        plan,
        preflight: baseResult,
        reason: CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE,
        reasons: baseResult.reasons,
        gaps: baseResult.gaps,
        probesUsed: baseProbeDelta,
        probeLimitReached: true,
        checks: baseResult.checks,
      };
    }
    const dropoffZone = plan.zones.length > 0 ? plan.zones[0] : null;
    const routeRequest = deepFreeze({
      directorId,
      offerIndex: candidateOfferIndex,
      templateId: template.templateId,
      templateVersion: template.version,
      plan,
      pickupZone: world.pickupZone,
      dropoffZone,
      zoneIds: plan.zones.map((zone) => zone.zoneId),
      sessionId: world.sessionId,
      sessionKind: world.sessionKind,
      worldEpoch: world.worldEpoch,
    });
    const routeCall = callRoutePort(invoke, routeRequest);
    if (routeCall.probed) probeCounter.used += 1;
    if (routeCall.routePlan === null) {
      return {
        ok: false,
        plan,
        preflight: baseResult,
        reason: CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE,
        reasons: baseResult.reasons,
        gaps: baseResult.gaps,
        probesUsed: probeCounter.used - probeCounter.before,
        checks: baseResult.checks,
      };
    }
    const withRoute = preflightChallenge(plan, { ...baseContext, routePlan: routeCall.routePlan });
    if (withRoute.ok) {
      return {
        ok: true,
        plan,
        preflight: withRoute,
        probesUsed: probeCounter.used - probeCounter.before,
      };
    }
    return {
      ok: false,
      plan,
      preflight: withRoute,
      reason: withRoute.reason,
      reasons: withRoute.reasons,
      gaps: withRoute.gaps,
      probesUsed: probeCounter.used - probeCounter.before,
      checks: withRoute.checks,
    };
  }

  function timingBlockers() {
    const reasons = [];
    if (!offersEnabled) reasons.push(R.OFFERS_DISABLED);
    if (activeOffer !== null) reasons.push(R.OFFER_ALREADY_ACTIVE);
    if (activeInstance !== null) reasons.push(R.INSTANCE_ALREADY_ACTIVE);
    if (simulatedTick < CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks) reasons.push(R.ACTIVE_PLAY_REQUIRED);
    else if (simulatedTick < cooldownUntilTick) reasons.push(R.COOLDOWN_ACTIVE);
    return reasons;
  }

  function offerDue(worldInput) {
    const reasons = timingBlockers();
    let worldMessage = null;
    if (worldInput !== undefined) {
      const normalized = normalizeWorld(worldInput);
      if (!normalized.ok) {
        worldMessage = { reason: normalized.reason, field: normalized.field };
      } else {
        const world = normalized.world;
        if (world.sessionTransferInProgress) reasons.push(R.SESSION_TRANSFER_IN_PROGRESS);
        if (world.pickupZone === null) reasons.push(R.PICKUP_ZONE_UNAVAILABLE);
        const issue = freeTaxiIssue(world);
        if (issue !== null) reasons.push(R.NO_FREE_TAXI);
      }
    }
    const uniqueReasons = [];
    for (const reason of reasons) if (!uniqueReasons.includes(reason)) uniqueReasons.push(reason);
    const due = worldMessage === null && uniqueReasons.length === 0;
    const out = {
      ok: true,
      due,
      reason: worldMessage ? worldMessage.reason : (uniqueReasons.length > 0 ? uniqueReasons[0] : null),
      reasons: uniqueReasons,
      cooldownRemainingTicks: Math.max(0, cooldownUntilTick - simulatedTick),
      offerWindowTicks: CHALLENGE_DIRECTOR_TIMINGS.offerWindowTicks,
    };
    if (worldMessage && worldMessage.field) out.field = worldMessage.field;
    return deepFreeze(out);
  }

  function requestOffer(worldInput, options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field, ...worldEffectFlags() });
    }
    const optionsAllowed = checkAllowedFields(optionsInspect, ['seed']);
    if (!optionsAllowed.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field, ...worldEffectFlags() });
    }
    const explicitSeed = optionsInspect.fields.has('seed') && optionsInspect.fields.get('seed') !== undefined
      ? optionsInspect.fields.get('seed') : null;
    if (explicitSeed !== null
      && (typeof explicitSeed !== 'number' || !Number.isInteger(explicitSeed)
        || explicitSeed < 0 || explicitSeed > 0xffffffff)) {
      return refusal(R.INVALID_SEED, { field: 'seed', ...worldEffectFlags() });
    }
    const normalized = normalizeWorld(worldInput);
    if (!normalized.ok) {
      return refusal(normalized.reason, {
        field: normalized.field, candidates: [], probesUsed: 0, ...worldEffectFlags(),
      });
    }
    const world = normalized.world;
    if (!offersEnabled) {
      return refusal(R.OFFERS_DISABLED, { candidates: [], probesUsed: 0, ...worldEffectFlags() });
    }
    if (activeOffer !== null) {
      return refusal(R.OFFER_ALREADY_ACTIVE, {
        offerId: activeOffer.offerId,
        instanceId: activeOffer.instanceId,
        offer: offerView(activeOffer),
        candidates: [],
        probesUsed: 0,
        ...worldEffectFlags(),
      });
    }
    if (activeInstance !== null) {
      return refusal(R.INSTANCE_ALREADY_ACTIVE, {
        instanceId: activeInstance.instanceId,
        instance: attemptView(activeInstance),
        candidates: [],
        probesUsed: 0,
        ...worldEffectFlags(),
      });
    }
    if (simulatedTick < CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks) {
      return refusal(R.ACTIVE_PLAY_REQUIRED, {
        requiredTicks: CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks,
        simulatedTick,
        candidates: [],
        probesUsed: 0,
        ...worldEffectFlags(),
      });
    }
    if (simulatedTick < cooldownUntilTick) {
      return refusal(R.COOLDOWN_ACTIVE, {
        cooldownUntilTick,
        cooldownRemainingTicks: cooldownUntilTick - simulatedTick,
        candidates: [],
        probesUsed: 0,
        ...worldEffectFlags(),
      });
    }
    if (world.sessionKind !== CHALLENGE_SESSIONS.ACADEMY && world.sessionKind !== CHALLENGE_SESSIONS.CHAOS) {
      return refusal(R.SESSION_INVALID, { field: 'sessionKind', candidates: [], probesUsed: 0, ...worldEffectFlags() });
    }
    if (world.sessionTransferInProgress) {
      return refusal(R.SESSION_TRANSFER_IN_PROGRESS, {
        candidates: [], probesUsed: 0, ...worldEffectFlags(),
      });
    }
    const issue = freeTaxiIssue(world);
    if (issue !== null) {
      return refusal(R.NO_FREE_TAXI, {
        taxiIssue: issue,
        candidates: [],
        probesUsed: 0,
        ...worldEffectFlags(),
      });
    }
    if (world.pickupZone === null) {
      return refusal(R.PICKUP_ZONE_UNAVAILABLE, {
        candidates: [], probesUsed: 0, ...worldEffectFlags(),
      });
    }
    const available = templatesSorted.filter((template) => attemptsUsed(template.templateId)
      < CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate);
    if (available.length === 0) {
      return refusal(R.ATTEMPT_LIMIT, {
        candidates: [], probesUsed: 0, ...worldEffectFlags(),
      });
    }
    const recent = new Set(history.slice(-3).map((entry) => entry.templateId));
    const withoutRecent = available.filter((template) => !recent.has(template.templateId));
    const recentPool = available.filter((template) => recent.has(template.templateId));
    const candidateOfferIndex = offerIndex + 1;
    const candidateSeed = explicitSeed !== null
      ? explicitSeed
      : randomUint32(directorSeed, 'challenge-director:offer-seed', candidateOfferIndex);
    const rotatePool = (list) => {
      if (list.length === 0) return [];
      const start = randomUint32(candidateSeed, 'challenge-director:offer-select', 0) % list.length;
      return list.map((_, offset) => list[(start + offset) % list.length]);
    };
    const pool = [...rotatePool(withoutRecent), ...rotatePool(recentPool)];
    const startIndex = 0;
    const probeCounter = { used: 0, before: 0 };
    const failures = [];
    let chosen = null;
    let probeLimitReached = false;
    for (let offset = 0; offset < pool.length; offset += 1) {
      if (probeCounter.used >= CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer) {
        probeLimitReached = true;
        break;
      }
      const template = pool[(startIndex + offset) % pool.length];
      probeCounter.before = probeCounter.used;
      const prepared = preparePlanForTemplate({
        world,
        template,
        seed: candidateSeed,
        candidateOfferIndex,
        probeCounter,
        invoke: routeInvoke,
      });
      if (prepared.ok) {
        chosen = { template, plan: prepared.plan, preflight: prepared.preflight };
        break;
      }
      failures.push(deepFreeze({
        templateId: template.templateId,
        templateVersion: template.version,
        reason: prepared.reason ?? R.ROUTE_UNREACHABLE,
        reasons: prepared.reasons ?? [],
        gaps: prepared.gaps ?? [],
      }));
      if (probeCounter.used >= CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer) {
        if (offset < pool.length - 1) probeLimitReached = true;
        break;
      }
    }
    counters.routeProbes += probeCounter.used;
    if (chosen === null) {
      // If an exhausted template would otherwise pass prerequisite preflight,
      // report the attempt cap as the reason no new offer was produced.
      let exhaustedEligible = false;
      const baseContext = preflightContextBase(world);
      for (const template of templatesSorted) {
        if (attemptsUsed(template.templateId) < CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) continue;
        let plan;
        try {
          plan = planChallengeAttempt(template.templateId, candidateSeed, {
            startTick: simulatedTick,
            sessionKind: world.sessionKind,
            zones: world.zones.map(zoneDescriptorForChallenge),
            catalog,
          });
        } catch {
          continue;
        }
        const baseResult = preflightChallenge(plan, baseContext);
        const nonRoute = baseResult.reasons.filter(
          (reason) => reason !== CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE,
        );
        if (nonRoute.length === 0) {
          exhaustedEligible = true;
          failures.unshift(deepFreeze({
            templateId: template.templateId,
            templateVersion: template.version,
            reason: R.ATTEMPT_LIMIT,
            reasons: [R.ATTEMPT_LIMIT],
            gaps: [],
          }));
          break;
        }
      }
      const reasons = [];
      const gaps = [];
      for (const failure of failures) {
        for (const reason of failure.reasons.length > 0 ? failure.reasons : [failure.reason]) {
          if (!reasons.includes(reason)) reasons.push(reason);
        }
        for (const gap of failure.gaps) if (!gaps.includes(gap)) gaps.push(gap);
      }
      const primary = exhaustedEligible
        ? R.ATTEMPT_LIMIT
        : failures.length > 0
          ? failures[0].reason
          : (probeLimitReached ? CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE : R.NO_ELIGIBLE_TEMPLATE);
      return refusal(primary, {
        reasons,
        gaps,
        candidates: failures,
        probesUsed: probeCounter.used,
        probeLimitReached,
        ...worldEffectFlags(),
      });
    }
    const template = chosen.template;
    const plan = chosen.plan;
    const attemptNumber = attemptsUsed(template.templateId) + 1;
    const offerId = challengeOfferId(directorId, candidateOfferIndex, attemptNumber);
    const instanceId = challengeInstanceId(directorId, candidateOfferIndex, attemptNumber);
    const seen = seenFromWorld(world);
    const attempt = makeAttemptRecord({
      offerId,
      instanceId,
      offerIndex: candidateOfferIndex,
      seed: candidateSeed,
      attempt: attemptNumber,
      origin: CHALLENGE_ATTEMPT_ORIGINS.OFFER,
      templateId: template.templateId,
      templateVersion: template.version,
      family: template.family,
      objectiveKind: template.objectiveKind,
      objectiveSignature: template.objectiveSignature,
      evaluatorId: template.evaluatorId,
      sessionId: world.sessionId,
      sessionKind: world.sessionKind,
      worldEpoch: world.worldEpoch,
      state: CHALLENGE_DIRECTOR_STATES.OFFERED,
      plan,
      offeredAtTick: simulatedTick,
      expiresAtTick: simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.offerWindowTicks,
      taxiId: world.playerTaxiId,
      seenRide: seen.seenRide,
      seenPassenger: seen.seenPassenger,
    });
    activeOffer = attempt;
    offerIndex = candidateOfferIndex;
    attemptsByTemplate.set(template.templateId, attemptNumber);
    recordHistory(template.templateId, template.version, candidateOfferIndex, candidateSeed);
    counters.offersCreated += 1;
    return success({
      duplicate: false,
      offerId,
      instanceId,
      templateId: template.templateId,
      templateVersion: template.version,
      state: CHALLENGE_DIRECTOR_STATES.OFFERED,
      offer: offerView(attempt),
      plan,
      deadlineTick: plan.deadlineTick,
      expiresAtTick: attempt.expiresAtTick,
      remainingTicks: Math.max(0, attempt.expiresAtTick - simulatedTick),
      probesUsed: probeCounter.used,
      ...worldEffectFlags(),
    });
  }

  function acceptOffer(worldInput, options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field, ...worldEffectFlags() });
    }
    const optionsAllowed = checkAllowedFields(optionsInspect, ['offerId', 'rideRequestId']);
    if (!optionsAllowed.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field, ...worldEffectFlags() });
    }
    const optionOfferId = optionsInspect.fields.has('offerId') && optionsInspect.fields.get('offerId') !== undefined
      ? optionsInspect.fields.get('offerId') : null;
    if (optionOfferId !== null && !isBoundedId(optionOfferId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return refusal(R.INVALID_ID, { field: 'offerId', ...worldEffectFlags() });
    }
    if (activeOffer === null) {
      if (activeInstance !== null) {
        if (optionOfferId === null || optionOfferId === activeInstance.offerId) {
          counters.duplicateAccepts += 1;
          return success({
            duplicate: true,
            reason: R.DUPLICATE,
            offerId: activeInstance.offerId,
            instanceId: activeInstance.instanceId,
            state: activeInstance.state,
            dispatchSuspended: activeInstance.dispatchSuspended,
            rideRequestId: activeInstance.rideRequestId,
            taxiId: activeInstance.taxiId,
            pickupZoneId: activeInstance.pickupZoneId,
            dropoffZoneId: activeInstance.dropoffZoneId,
            instance: attemptView(activeInstance),
            ...worldEffectFlags(),
          });
        }
        return refusal(R.NOT_FOUND, { field: 'offerId', ...worldEffectFlags() });
      }
      if (optionOfferId !== null) {
        const found = findAttempt(optionOfferId);
        if (found !== null) return refusal(R.INVALID_STATE, { offerId: optionOfferId, ...worldEffectFlags() });
        return refusal(R.NO_OFFER, { ...worldEffectFlags() });
      }
      const latest = latestRetained();
      if (latest !== null && (latest.state === 'DECLINED' || latest.state === 'EXPIRED')) {
        return refusal(R.INVALID_STATE, {
          offerId: latest.offerId,
          state: latest.state,
          ...worldEffectFlags(),
        });
      }
      return refusal(R.NO_OFFER, { ...worldEffectFlags() });
    }
    if (optionOfferId !== null && optionOfferId !== activeOffer.offerId) {
      return refusal(R.NOT_FOUND, {
        offerId: activeOffer.offerId,
        ...worldEffectFlags(),
      });
    }
    const normalized = normalizeWorld(worldInput);
    if (!normalized.ok) {
      return refusal(normalized.reason, { field: normalized.field, ...worldEffectFlags() });
    }
    const world = normalized.world;
    if (simulatedTick >= activeOffer.expiresAtTick) {
      expireOfferInternal(activeOffer, CHALLENGE_OFFER_CLOSE_REASONS.OFFER_WINDOW_EXPIRED);
      return refusal(R.OFFER_EXPIRED, {
        offerId: activeOffer ? activeOffer.offerId : null,
        ...worldEffectFlags(),
      });
    }
    if (world.sessionTransferInProgress) {
      return refusal(R.SESSION_TRANSFER_IN_PROGRESS, { ...worldEffectFlags() });
    }
    if (world.sessionId !== activeOffer.sessionId || world.sessionKind !== activeOffer.sessionKind) {
      return refusal(R.SESSION_CHANGED, { ...worldEffectFlags() });
    }
    if (world.worldEpoch !== activeOffer.worldEpoch) {
      return refusal(R.SCENARIO_RESET, { ...worldEffectFlags() });
    }
    if (world.playerTaxiId !== activeOffer.taxiId) {
      return refusal(R.BOUND_TO_TAXI, {
        boundToTaxi: activeOffer.taxiId,
        taxiId: world.playerTaxiId,
        ...worldEffectFlags(),
      });
    }
    const issue = freeTaxiIssue(world);
    if (issue !== null) {
      return refusal(issue, {
        taxiIssue: issue,
        offerId: activeOffer.offerId,
        offer: offerView(activeOffer),
        ...worldEffectFlags(),
      });
    }
    let rideRequestId = optionsInspect.fields.has('rideRequestId') && optionsInspect.fields.get('rideRequestId') !== undefined
      ? optionsInspect.fields.get('rideRequestId') : world.rideRequestId;
    if (!isBoundedId(rideRequestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return refusal(R.RIDE_REQUEST_REQUIRED, { field: 'rideRequestId', ...worldEffectFlags() });
    }
    if (world.pickupZone === null) {
      return refusal(R.PICKUP_ZONE_UNAVAILABLE, { ...worldEffectFlags() });
    }
    const dropoffZoneId = activeOffer.plan.zones.length > 0
      ? activeOffer.plan.zones[0].zoneId
      : world.fallbackDropoffZoneId;
    if (!isBoundedId(dropoffZoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return refusal(R.NO_DROPOFF_ZONE, { ...worldEffectFlags() });
    }
    const pickupZoneId = world.pickupZone.zoneId;
    const accepted = updateAttempt(activeOffer, {
      state: CHALLENGE_DIRECTOR_STATES.ACCEPTED,
      acceptedAtTick: simulatedTick,
      rideRequestId,
      pickupZoneId,
      dropoffZoneId,
      dispatchSuspended: true,
    });
    activeOffer = null;
    activeInstance = accepted;
    counters.offersAccepted += 1;
    return success({
      duplicate: false,
      offerId: accepted.offerId,
      instanceId: accepted.instanceId,
      state: accepted.state,
      dispatchSuspended: true,
      taxiId: accepted.taxiId,
      rideRequestId: accepted.rideRequestId,
      pickupZoneId: accepted.pickupZoneId,
      dropoffZoneId: accepted.dropoffZoneId,
      acceptedAtTick: accepted.acceptedAtTick,
      deadlineTick: accepted.deadlineTick,
      remainingTicks: Math.max(0, accepted.deadlineTick - simulatedTick),
      instance: attemptView(accepted),
      ...worldEffectFlags(),
    });
  }

  function activateInstance(options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field });
    const optionsAllowed = checkAllowedFields(optionsInspect, ['instanceId']);
    if (!optionsAllowed.ok) return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field });
    if (optionsInspect.fields.has('instanceId') && optionsInspect.fields.get('instanceId') !== undefined) {
      const requested = optionsInspect.fields.get('instanceId');
      if (!isBoundedId(requested, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return refusal(R.INVALID_ID, { field: 'instanceId' });
      }
      if (activeInstance === null || activeInstance.instanceId !== requested) {
        const found = findAttempt(requested);
        return refusal(found !== null ? R.INVALID_STATE : R.NO_ACTIVE_INSTANCE, {
          instanceId: requested,
        });
      }
    }
    if (activeInstance === null) return refusal(R.NO_ACTIVE_INSTANCE, {});
    if (activeInstance.state !== CHALLENGE_DIRECTOR_STATES.ACCEPTED) {
      return refusal(R.INVALID_STATE, {
        instanceId: activeInstance.instanceId,
        state: activeInstance.state,
      });
    }
    const activated = updateAttempt(activeInstance, {
      state: CHALLENGE_DIRECTOR_STATES.ACTIVE,
      activatedAtTick: simulatedTick,
    });
    activeInstance = activated;
    counters.offersActivated += 1;
    return success({
      duplicate: false,
      offerId: activated.offerId,
      instanceId: activated.instanceId,
      state: activated.state,
      activatedAtTick: activated.activatedAtTick,
      deadlineTick: activated.deadlineTick,
      remainingTicks: Math.max(0, activated.deadlineTick - simulatedTick),
      dispatchSuspended: true,
      instance: attemptView(activated),
    });
  }

  function terminalRewardSkippedNotCompleted() {
    return makeSkippedReward(CHALLENGE_REWARD_SKIP_REASONS.NOT_COMPLETED);
  }

  function expireOfferInternal(attempt, reason) {
    const completedAtTick = simulatedTick;
    const terminal = updateAttempt(attempt, {
      state: CHALLENGE_DIRECTOR_STATES.EXPIRED,
      completedAtTick,
      terminalReason: reason,
      dispatchSuspended: false,
      reward: terminalRewardSkippedNotCompleted(),
      recordOutcome: null,
      calendarOutcome: null,
    });
    activeOffer = null;
    appendRetained(terminal);
    cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
    counters.offersExpired += 1;
    if (reason === CHALLENGE_OFFER_CLOSE_REASONS.OFFERS_DISABLED) counters.offersRetracted += 1;
    return terminal;
  }

  function expireOffer(options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field, ...worldEffectFlags() });
    const optionsAllowed = checkAllowedFields(optionsInspect, ['offerId', 'reason']);
    if (!optionsAllowed.ok) return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field, ...worldEffectFlags() });
    const reason = optionsInspect.fields.has('reason') && optionsInspect.fields.get('reason') !== undefined
      ? optionsInspect.fields.get('reason') : CHALLENGE_OFFER_CLOSE_REASONS.OFFER_WINDOW_EXPIRED;
    if (reason !== CHALLENGE_OFFER_CLOSE_REASONS.OFFER_WINDOW_EXPIRED
      && reason !== CHALLENGE_OFFER_CLOSE_REASONS.OFFERS_DISABLED
      && reason !== CHALLENGE_OFFER_CLOSE_REASONS.SCENARIO_RESET
      && reason !== CHALLENGE_OFFER_CLOSE_REASONS.SESSION_LEFT) {
      return refusal(R.INVALID_STATE, { field: 'reason', ...worldEffectFlags() });
    }
    if (optionsInspect.fields.has('offerId') && optionsInspect.fields.get('offerId') !== undefined) {
      const requested = optionsInspect.fields.get('offerId');
      if (!isBoundedId(requested, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return refusal(R.INVALID_ID, { field: 'offerId', ...worldEffectFlags() });
      }
      if (activeOffer === null || activeOffer.offerId !== requested) {
        const found = findAttempt(requested);
        return refusal(found !== null ? R.INVALID_STATE : R.NOT_FOUND, {
          offerId: requested,
          ...worldEffectFlags(),
        });
      }
    }
    if (activeOffer === null) {
      if (activeInstance !== null) {
        return refusal(R.INVALID_STATE, {
          instanceId: activeInstance.instanceId,
          state: activeInstance.state,
          ...worldEffectFlags(),
        });
      }
      return refusal(R.NO_OFFER, { ...worldEffectFlags() });
    }
    const terminal = expireOfferInternal(activeOffer, reason);
    const template = templateOf(terminal);
    const reaction = reactionForAttempt(terminal, template);
    return success({
      duplicate: false,
      offerId: terminal.offerId,
      instanceId: terminal.instanceId,
      state: terminal.state,
      terminalReason: terminal.terminalReason,
      penalty: 'NONE',
      xpDelta: 0,
      reputationDelta: 0,
      rewardGranted: false,
      rewardKey: null,
      reward: terminal.reward,
      reaction,
      xpStatement: xpStatementFor(terminal.state, terminal.reward, terminal.terminalReason),
      offer: offerView(terminal),
      ...worldEffectFlags(),
    });
  }

  function declineOffer(options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field, ...worldEffectFlags() });
    const optionsAllowed = checkAllowedFields(optionsInspect, ['offerId']);
    if (!optionsAllowed.ok) return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field, ...worldEffectFlags() });
    if (optionsInspect.fields.has('offerId') && optionsInspect.fields.get('offerId') !== undefined) {
      const requested = optionsInspect.fields.get('offerId');
      if (!isBoundedId(requested, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
        return refusal(R.INVALID_ID, { field: 'offerId', ...worldEffectFlags() });
      }
      if (activeOffer === null || activeOffer.offerId !== requested) {
        const found = findAttempt(requested);
        return refusal(found !== null ? R.INVALID_STATE : R.NOT_FOUND, {
          offerId: requested,
          ...worldEffectFlags(),
        });
      }
    }
    if (activeOffer === null) {
      if (activeInstance !== null) {
        return refusal(R.INVALID_STATE, {
          instanceId: activeInstance.instanceId,
          state: activeInstance.state,
          ...worldEffectFlags(),
        });
      }
      return refusal(R.NO_OFFER, { ...worldEffectFlags() });
    }
    const completedAtTick = simulatedTick;
    const reward = terminalRewardSkippedNotCompleted();
    const terminal = updateAttempt(activeOffer, {
      state: CHALLENGE_DIRECTOR_STATES.DECLINED,
      completedAtTick,
      terminalReason: CHALLENGE_OFFER_CLOSE_REASONS.DECLINED,
      dispatchSuspended: false,
      reward,
      recordOutcome: null,
      calendarOutcome: null,
    });
    activeOffer = null;
    appendRetained(terminal);
    cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
    counters.offersDeclined += 1;
    const template = templateOf(terminal);
    const reaction = reactionForAttempt(terminal, template);
    return success({
      duplicate: false,
      offerId: terminal.offerId,
      instanceId: terminal.instanceId,
      state: terminal.state,
      terminalReason: terminal.terminalReason,
      penalty: 'NONE',
      xpDelta: 0,
      reputationDelta: 0,
      rewardGranted: false,
      rewardKey: null,
      reward,
      reaction,
      xpStatement: xpStatementFor(terminal.state, reward, terminal.terminalReason),
      offer: offerView(terminal),
      ...worldEffectFlags(),
    });
  }

  function setOffersEnabled(enabled) {
    if (typeof enabled !== 'boolean') {
      return refusal(R.INVALID_OPTIONS, { field: 'enabled', ...worldEffectFlags() });
    }
    if (enabled) {
      offersEnabled = true;
      return success({
        offersEnabled: true,
        retracted: false,
        activeInstanceUntouched: activeInstance !== null,
        ...worldEffectFlags(),
      });
    }
    offersEnabled = false;
    if (activeOffer === null) {
      return success({
        offersEnabled: false,
        retracted: false,
        activeInstanceUntouched: activeInstance !== null,
        ...worldEffectFlags(),
      });
    }
    const terminal = expireOfferInternal(activeOffer, CHALLENGE_OFFER_CLOSE_REASONS.OFFERS_DISABLED);
    const template = templateOf(terminal);
    const reaction = reactionForAttempt(terminal, template);
    return success({
      duplicate: false,
      offersEnabled: false,
      retracted: true,
      activeInstanceUntouched: activeInstance !== null,
      offerId: terminal.offerId,
      instanceId: terminal.instanceId,
      state: terminal.state,
      terminalReason: terminal.terminalReason,
      penalty: 'NONE',
      xpDelta: 0,
      reputationDelta: 0,
      rewardGranted: false,
      rewardKey: null,
      reward: terminal.reward,
      reaction,
      xpStatement: xpStatementFor(terminal.state, terminal.reward, terminal.terminalReason),
      offer: offerView(terminal),
      ...worldEffectFlags(),
    });
  }

  function cancelInstanceInternal(reason) {
    if (activeInstance === null) return null;
    const completedAtTick = simulatedTick;
    const reward = terminalRewardSkippedNotCompleted();
    const terminal = updateAttempt(activeInstance, {
      state: CHALLENGE_DIRECTOR_STATES.CANCELLED,
      completedAtTick,
      terminalReason: reason,
      dispatchSuspended: false,
      verdict: null,
      reward,
      recordOutcome: null,
      calendarOutcome: null,
    });
    activeInstance = null;
    appendRetained(terminal);
    cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
    counters.instancesCancelled += 1;
    return terminal;
  }

  function cancelInstance(reasonInput = CHALLENGE_CANCELLATION_REASONS.SCENARIO_RESET) {
    let reason = reasonInput;
    if (reason !== null && typeof reason === 'object' && !Array.isArray(reason)) {
      const inspected = inspectPlainRecord(reason);
      if (!inspected.ok) return refusal(R.INVALID_OPTIONS, { field: inspected.field, ...worldEffectFlags() });
      const allowed = checkAllowedFields(inspected, ['reason']);
      if (!allowed.ok) return refusal(R.INVALID_OPTIONS, { field: allowed.field, ...worldEffectFlags() });
      reason = inspected.fields.has('reason') && inspected.fields.get('reason') !== undefined
        ? inspected.fields.get('reason') : CHALLENGE_CANCELLATION_REASONS.SCENARIO_RESET;
    }
    if (typeof reason !== 'string' || !CANCELLATION_REASON_SET.has(reason)) {
      return refusal(R.INVALID_STATE, { field: 'reason', ...worldEffectFlags() });
    }
    if (activeInstance === null) {
      return refusal(R.NO_ACTIVE_INSTANCE, { ...worldEffectFlags() });
    }
    const terminal = cancelInstanceInternal(reason);
    const template = templateOf(terminal);
    const reaction = reactionForAttempt(terminal, template);
    return success({
      duplicate: false,
      offerId: terminal.offerId,
      instanceId: terminal.instanceId,
      state: terminal.state,
      terminalReason: terminal.terminalReason,
      dispatchSuspended: false,
      dispatchReleased: true,
      penalty: 'NONE',
      xpDelta: 0,
      reputationDelta: 0,
      rewardGranted: false,
      rewardKey: null,
      reward: terminal.reward,
      reaction,
      xpStatement: xpStatementFor(terminal.state, terminal.reward, terminal.terminalReason),
      instance: attemptView(terminal),
      ...worldEffectFlags(),
    });
  }

  function failActiveByDeadline() {
    let instance = activeInstance;
    if (instance === null) return null;
    if (instance.state === CHALLENGE_DIRECTOR_STATES.ACCEPTED) {
      instance = updateAttempt(instance, {
        state: CHALLENGE_DIRECTOR_STATES.ACTIVE,
        activatedAtTick: instance.acceptedAtTick,
      });
      activeInstance = instance;
    }
    const deadlineVerdict = evaluateChallenge(instance.plan, [{
      kind: 'DEADLINE_EXPIRED',
      tick: instance.deadlineTick,
    }]);
    const template = templateOf(instance);
    const reward = terminalRewardSkippedNotCompleted();
    const terminal = updateAttempt(instance, {
      state: CHALLENGE_DIRECTOR_STATES.FAILED,
      completedAtTick: simulatedTick,
      terminalReason: deadlineVerdict.reason,
      dispatchSuspended: false,
      verdict: deadlineVerdict,
      reward,
      recordOutcome: null,
      calendarOutcome: null,
    });
    activeInstance = null;
    appendRetained(terminal);
    cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
    counters.instancesFailed += 1;
    const reaction = reactionForAttempt(terminal, template);
    return {
      attempt: terminal,
      reaction,
      xpStatement: xpStatementFor(terminal.state, reward, terminal.terminalReason),
    };
  }

  function evaluateInstance(observations, options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field });
    const optionsAllowed = checkAllowedFields(optionsInspect, ['instanceId', 'calendarDay']);
    if (!optionsAllowed.ok) return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field });
    const requestedId = optionsInspect.fields.has('instanceId') && optionsInspect.fields.get('instanceId') !== undefined
      ? optionsInspect.fields.get('instanceId') : null;
    if (requestedId !== null && !isBoundedId(requestedId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return refusal(R.INVALID_ID, { field: 'instanceId' });
    }
    const calendarDay = optionsInspect.fields.has('calendarDay')
      ? optionsInspect.fields.get('calendarDay') : undefined;

    if (activeInstance === null) {
      let target = null;
      if (requestedId !== null) {
        target = findAttempt(requestedId);
        if (target === null) return refusal(R.NOT_FOUND, { instanceId: requestedId });
      } else {
        target = latestRetained();
        if (target === null) {
          if (activeOffer !== null) {
            return refusal(R.INVALID_STATE, {
              offerId: activeOffer.offerId,
              state: activeOffer.state,
            });
          }
          return refusal(R.NO_ACTIVE_INSTANCE, {});
        }
      }
      if (TERMINAL_STATE_SET.has(target.state) && (target.state === 'COMPLETED' || target.state === 'FAILED')) {
        counters.duplicateEvaluations += 1;
        return duplicateEvaluateResult(target);
      }
      return refusal(R.INVALID_STATE, {
        instanceId: target.instanceId,
        state: target.state,
      });
    }
    if (requestedId !== null && activeInstance.instanceId !== requestedId) {
      const found = findAttempt(requestedId);
      if (found !== null && TERMINAL_STATE_SET.has(found.state)
        && (found.state === 'COMPLETED' || found.state === 'FAILED')) {
        counters.duplicateEvaluations += 1;
        return duplicateEvaluateResult(found);
      }
      if (found === null) return refusal(R.NOT_FOUND, { instanceId: requestedId });
      return refusal(R.INVALID_STATE, { instanceId: requestedId, state: found.state });
    }
    const instance = activeInstance;
    if (instance.state !== CHALLENGE_DIRECTOR_STATES.ACTIVE) {
      return refusal(R.INVALID_STATE, {
        instanceId: instance.instanceId,
        state: instance.state,
      });
    }
    const template = templateOf(instance);
    const verdict = evaluateChallenge(instance.plan, observations);
    if (verdict.status === CHALLENGE_VERDICT_STATUSES.EXCLUDED) {
      return refusal(verdict.reason, {
        status: verdict.status,
        verdict,
        state: instance.state,
        instanceId: instance.instanceId,
      });
    }
    counters.evaluations += 1;
    if (verdict.status === CHALLENGE_VERDICT_STATUSES.INCOMPLETE) {
      counters.incompleteEvaluations += 1;
      activeInstance = updateAttempt(instance, { verdict });
      return success({
        duplicate: false,
        status: verdict.status,
        state: activeInstance.state,
        instanceId: activeInstance.instanceId,
        offerId: activeInstance.offerId,
        verdict,
        verdictFingerprint: verdict.fingerprint,
        progress: verdict.progress,
        reward: null,
        recordOutcome: null,
        record: null,
        reaction: null,
        xpStatement: null,
        xpDelta: 0,
        calendarOutcome: null,
      });
    }
    if (verdict.status === CHALLENGE_VERDICT_STATUSES.COMPLETED) {
      if (calendarDay === undefined || calendarDay === null) {
        return refusal(R.CALENDAR_DAY_REQUIRED, {
          status: verdict.status,
          verdict,
          state: instance.state,
          instanceId: instance.instanceId,
        });
      }
      const calendarResolution = resolveTerminalCalendar(calendarState, calendarDay);
      if (!calendarResolution.ok) {
        return refusal(calendarResolution.reason, {
          field: calendarResolution.field,
          dailyReason: calendarResolution.dailyReason,
          status: verdict.status,
          verdict,
          state: instance.state,
          instanceId: instance.instanceId,
        });
      }
      const completedAtTick = simulatedTick;
      const terminalBase = updateAttempt(instance, {
        state: CHALLENGE_DIRECTOR_STATES.COMPLETED,
        completedAtTick,
        terminalReason: verdict.reason,
        dispatchSuspended: false,
        verdict,
        calendarOutcome: calendarResolution.outcome,
      });
      const rewardSettled = settleCompletionReward(terminalBase, template, verdict, calendarResolution);
      const recordOutcome = updateRecord(terminalBase, template, verdict, completedAtTick, rewardSettled.reward);
      const terminal = updateAttempt(terminalBase, {
        reward: rewardSettled.reward,
        recordOutcome,
      });
      calendarState = calendarResolution.calendar;
      activeInstance = null;
      appendRetained(terminal);
      cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
      counters.instancesCompleted += 1;
      const reaction = reactionForAttempt(terminal, template);
      return success({
        duplicate: false,
        status: verdict.status,
        state: terminal.state,
        instanceId: terminal.instanceId,
        offerId: terminal.offerId,
        terminalReason: terminal.terminalReason,
        verdict,
        verdictFingerprint: verdict.fingerprint,
        progress: verdict.progress,
        reward: terminal.reward,
        rewardStatus: terminal.reward.status,
        rewardReason: terminal.reward.reason,
        rewardGranted: terminal.reward.rewardGranted,
        rewardKey: terminal.reward.rewardKey,
        creditedMicroXp: terminal.reward.creditedMicroXp,
        creditedXp: terminal.reward.creditedXp,
        xpDelta: terminal.reward.xpDelta,
        recordOutcome,
        record: records.get(recordOutcome.recordKey) ?? null,
        reaction,
        xpStatement: xpStatementFor(terminal.state, terminal.reward, terminal.terminalReason),
        calendarOutcome: terminal.calendarOutcome,
        instance: attemptView(terminal),
      });
    }
    if (verdict.status === CHALLENGE_VERDICT_STATUSES.FAILED) {
      let calendarResolution = null;
      if (calendarDay !== undefined && calendarDay !== null) {
        calendarResolution = resolveTerminalCalendar(calendarState, calendarDay);
        if (!calendarResolution.ok) {
          return refusal(calendarResolution.reason, {
            field: calendarResolution.field,
            dailyReason: calendarResolution.dailyReason,
            status: verdict.status,
            verdict,
            state: instance.state,
            instanceId: instance.instanceId,
          });
        }
      }
      const completedAtTick = simulatedTick;
      const reward = terminalRewardSkippedNotCompleted();
      const terminal = updateAttempt(instance, {
        state: CHALLENGE_DIRECTOR_STATES.FAILED,
        completedAtTick,
        terminalReason: verdict.reason,
        dispatchSuspended: false,
        verdict,
        reward,
        recordOutcome: null,
        calendarOutcome: calendarResolution ? calendarResolution.outcome : null,
      });
      if (calendarResolution) calendarState = calendarResolution.calendar;
      activeInstance = null;
      appendRetained(terminal);
      cooldownUntilTick = simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.cooldownTicks;
      counters.instancesFailed += 1;
      const reaction = reactionForAttempt(terminal, template);
      return success({
        duplicate: false,
        status: verdict.status,
        state: terminal.state,
        instanceId: terminal.instanceId,
        offerId: terminal.offerId,
        terminalReason: terminal.terminalReason,
        verdict,
        verdictFingerprint: verdict.fingerprint,
        progress: verdict.progress,
        reward,
        rewardStatus: reward.status,
        rewardReason: reward.reason,
        rewardGranted: false,
        rewardKey: null,
        creditedMicroXp: 0,
        creditedXp: 0,
        xpDelta: 0,
        recordOutcome: null,
        record: records.get(challengeRecordKey(template.templateId, template.version)) ?? null,
        reaction,
        xpStatement: xpStatementFor(terminal.state, reward, terminal.terminalReason),
        calendarOutcome: terminal.calendarOutcome,
        instance: attemptView(terminal),
      });
    }
    return refusal(R.INVALID_STATE, {
      status: verdict.status,
      verdict,
      state: instance.state,
      instanceId: instance.instanceId,
    });
  }

  function duplicateEvaluateResult(attempt) {
    const template = templateOf(attempt);
    const reward = attempt.reward;
    const reaction = reactionForAttempt(attempt, template);
    return success({
      duplicate: true,
      reason: R.DUPLICATE,
      status: attempt.verdict ? attempt.verdict.status : attempt.state,
      state: attempt.state,
      instanceId: attempt.instanceId,
      offerId: attempt.offerId,
      terminalReason: attempt.terminalReason,
      verdict: attempt.verdict,
      verdictFingerprint: attempt.verdict ? attempt.verdict.fingerprint : null,
      progress: attempt.verdict ? attempt.verdict.progress : 0,
      reward,
      rewardGranted: reward ? reward.rewardGranted === true : false,
      rewardKey: reward ? reward.rewardKey : null,
      creditedMicroXp: reward ? reward.creditedMicroXp : 0,
      creditedXp: reward ? reward.creditedXp : 0,
      xpDelta: reward ? reward.xpDelta : 0,
      recordOutcome: attempt.recordOutcome,
      record: attempt.recordOutcome ? (records.get(attempt.recordOutcome.recordKey) ?? null) : null,
      reaction,
      xpStatement: reward ? xpStatementFor(attempt.state, reward, attempt.terminalReason) : null,
      calendarOutcome: attempt.calendarOutcome,
      instance: attemptView(attempt),
    });
  }

  function findAttempt(identifier) {
    if (typeof identifier !== 'string' || identifier.length === 0) return null;
    const check = (attempt) => attempt !== null
      && (attempt.offerId === identifier || attempt.instanceId === identifier);
    if (check(activeInstance)) return activeInstance;
    if (check(activeOffer)) return activeOffer;
    for (let index = retainedAttempts.length - 1; index >= 0; index -= 1) {
      if (check(retainedAttempts[index])) return retainedAttempts[index];
    }
    return null;
  }

  function restartCore(options, requireFailed) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field, retryAllowed: false, ...worldEffectFlags() });
    }
    const optionsAllowed = checkAllowedFields(optionsInspect, ['world', 'rideRequestId', 'seed']);
    if (!optionsAllowed.ok) {
      return refusal(R.INVALID_OPTIONS, { field: optionsAllowed.field, retryAllowed: false, ...worldEffectFlags() });
    }
    const optionsFields = optionsInspect.fields;
    const latest = latestRetained();
    let target = null;
    let cancellingActive = false;
    if (activeInstance !== null) {
      if (requireFailed) {
        return refusal(R.NOT_FAILED, {
          retryAllowed: false,
          disabledReason: R.NOT_FAILED,
          state: activeInstance.state,
          instanceId: activeInstance.instanceId,
          xpDelta: 0,
          newIdentity: false,
          ...worldEffectFlags(),
        });
      }
      target = activeInstance;
      cancellingActive = true;
    } else if (activeOffer !== null) {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: R.NO_ACTIVE_INSTANCE,
        state: activeOffer.state,
        offerId: activeOffer.offerId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    } else if (latest !== null && latest.state === 'FAILED') {
      target = latest;
    } else if (latest === null) {
      return refusal(R.NO_ACTIVE_INSTANCE, {
        retryAllowed: false,
        disabledReason: R.NO_INSTANCE,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    } else if (latest.state === 'COMPLETED') {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: 'CHALLENGE_COMPLETED',
        state: latest.state,
        instanceId: latest.instanceId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    } else {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: R.NOT_FAILED,
        state: latest.state,
        instanceId: latest.instanceId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    if (!optionsFields.has('world')) {
      return refusal(R.INVALID_WORLD, { field: 'world', retryAllowed: false, ...worldEffectFlags() });
    }
    const template = templateOf(target);
    const used = attemptsUsed(target.templateId);
    if (used >= CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
      return refusal(R.ATTEMPT_LIMIT, {
        retryAllowed: false,
        disabledReason: R.ATTEMPT_LIMIT,
        templateId: target.templateId,
        attemptLimit: CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    let explicitSeed = null;
    if (optionsFields.has('seed') && optionsFields.get('seed') !== undefined) {
      explicitSeed = optionsFields.get('seed');
      if (typeof explicitSeed !== 'number' || !Number.isInteger(explicitSeed)
        || explicitSeed < 0 || explicitSeed > 0xffffffff) {
        return refusal(R.INVALID_SEED, { field: 'seed', retryAllowed: false, ...worldEffectFlags() });
      }
    }
    const normalized = normalizeWorld(optionsFields.get('world'));
    if (!normalized.ok) {
      return refusal(normalized.reason, {
        field: normalized.field,
        retryAllowed: false,
        ...worldEffectFlags(),
      });
    }
    const world = normalized.world;
    if (world.sessionTransferInProgress) {
      return refusal(R.SESSION_TRANSFER_IN_PROGRESS, { retryAllowed: false, ...worldEffectFlags() });
    }
    if (world.sessionId !== target.sessionId || world.sessionKind !== target.sessionKind) {
      return refusal(R.SESSION_CHANGED, { retryAllowed: false, ...worldEffectFlags() });
    }
    if (world.worldEpoch !== target.worldEpoch) {
      return refusal(R.SCENARIO_RESET, { retryAllowed: false, ...worldEffectFlags() });
    }
    if (cancellingActive && world.playerTaxiId !== target.taxiId) {
      return refusal(R.BOUND_TO_TAXI, {
        retryAllowed: false,
        boundToTaxi: target.taxiId,
        taxiId: world.playerTaxiId,
        ...worldEffectFlags(),
      });
    }
    const ignoreRideRequestId = cancellingActive ? target.rideRequestId : null;
    const issue = freeTaxiIssue(world, ignoreRideRequestId);
    if (issue !== null) {
      return refusal(issue, { retryAllowed: false, ...worldEffectFlags() });
    }
    const rideRequestId = optionsFields.has('rideRequestId') && optionsFields.get('rideRequestId') !== undefined
      ? optionsFields.get('rideRequestId') : world.rideRequestId;
    if (!isBoundedId(rideRequestId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return refusal(R.RIDE_REQUEST_REQUIRED, {
        field: 'rideRequestId',
        retryAllowed: false,
        ...worldEffectFlags(),
      });
    }
    if (world.pickupZone === null) {
      return refusal(R.PICKUP_ZONE_UNAVAILABLE, { retryAllowed: false, ...worldEffectFlags() });
    }
    const candidateOfferIndex = offerIndex + 1;
    const candidateSeed = explicitSeed !== null
      ? explicitSeed
      : randomUint32(directorSeed, 'challenge-director:offer-seed', candidateOfferIndex);
    const probeCounter = { used: 0, before: 0 };
    const prepared = preparePlanForTemplate({
      world,
      template,
      seed: candidateSeed,
      candidateOfferIndex,
      probeCounter,
      invoke: routeInvoke,
    });
    counters.routeProbes += probeCounter.used;
    if (!prepared.ok) {
      return refusal(prepared.reason ?? CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE, {
        reasons: prepared.reasons ?? [],
        gaps: prepared.gaps ?? [],
        probesUsed: probeCounter.used,
        probeLimitReached: prepared.probeLimitReached === true,
        retryAllowed: false,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    const plan = prepared.plan;
    const dropoffZoneId = plan.zones.length > 0
      ? plan.zones[0].zoneId
      : world.fallbackDropoffZoneId;
    if (!isBoundedId(dropoffZoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return refusal(R.NO_DROPOFF_ZONE, { retryAllowed: false, ...worldEffectFlags() });
    }
    const attemptNumber = used + 1;
    const offerId = challengeOfferId(directorId, candidateOfferIndex, attemptNumber);
    const instanceId = challengeInstanceId(directorId, candidateOfferIndex, attemptNumber);
    const seen = seenFromWorld(world);
    const origin = cancellingActive
      ? CHALLENGE_ATTEMPT_ORIGINS.RESTART
      : CHALLENGE_ATTEMPT_ORIGINS.FAST_RETRY;
    const newAttempt = makeAttemptRecord({
      offerId,
      instanceId,
      offerIndex: candidateOfferIndex,
      seed: candidateSeed,
      attempt: attemptNumber,
      origin,
      templateId: template.templateId,
      templateVersion: template.version,
      family: template.family,
      objectiveKind: template.objectiveKind,
      objectiveSignature: template.objectiveSignature,
      evaluatorId: template.evaluatorId,
      sessionId: world.sessionId,
      sessionKind: world.sessionKind,
      worldEpoch: world.worldEpoch,
      state: CHALLENGE_DIRECTOR_STATES.ACTIVE,
      plan,
      offeredAtTick: simulatedTick,
      expiresAtTick: simulatedTick + CHALLENGE_DIRECTOR_TIMINGS.offerWindowTicks,
      acceptedAtTick: simulatedTick,
      activatedAtTick: simulatedTick,
      taxiId: world.playerTaxiId,
      rideRequestId,
      pickupZoneId: world.pickupZone.zoneId,
      dropoffZoneId,
      dispatchSuspended: true,
      seenRide: seen.seenRide,
      seenPassenger: seen.seenPassenger,
    });
    let previousOutcome = null;
    if (cancellingActive) {
      const previousTerminal = cancelInstanceInternal(CHALLENGE_CANCELLATION_REASONS.RESTART);
      previousOutcome = previousTerminal ? previousTerminal.state : null;
    } else if (latest !== null) {
      previousOutcome = latest.state;
    }
    activeInstance = newAttempt;
    activeOffer = null;
    offerIndex = candidateOfferIndex;
    attemptsByTemplate.set(template.templateId, attemptNumber);
    counters.restarts += 1;
    if (!cancellingActive) counters.fastRetries += 1;
    const retryRewardKey = calendarState !== null
      ? rewardKeyForFamilyDay(template.family, calendarState.activeDate)
      : null;
    return success({
      duplicate: false,
      newIdentity: true,
      state: newAttempt.state,
      offerId,
      instanceId,
      templateId: template.templateId,
      templateVersion: template.version,
      seed: candidateSeed,
      attempt: attemptNumber,
      plan,
      deadlineTick: plan.deadlineTick,
      remainingTicks: Math.max(0, plan.deadlineTick - simulatedTick),
      dispatchSuspended: true,
      rideRequestId,
      taxiId: world.playerTaxiId,
      pickupZoneId: newAttempt.pickupZoneId,
      dropoffZoneId,
      rewardKey: retryRewardKey,
      rewardIdentityRule: 'FAMILY_DAY',
      xpDelta: 0,
      rewardGranted: false,
      creditsApplied: 0,
      newAttempt: attemptView(newAttempt),
      previousInstanceId: target.instanceId,
      previousState: target.state,
      previousTerminalReason: target.terminalReason,
      previousOutcome,
      cancelledPrevious: cancellingActive,
      cancellationReason: cancellingActive ? CHALLENGE_CANCELLATION_REASONS.RESTART : null,
      probesUsed: probeCounter.used,
      ...worldEffectFlags(),
    });
  }

  function restart(options = {}) {
    return restartCore(options, false);
  }

  function fastRetry(options = {}) {
    return restartCore(options, true);
  }

  function applyWorldChangeNormalized(world) {
    let offerExpired = null;
    let instanceCancelled = null;
    if (activeOffer !== null) {
      const sessionChanged = world.sessionId !== activeOffer.sessionId
        || world.sessionKind !== activeOffer.sessionKind;
      const epochChanged = world.worldEpoch !== activeOffer.worldEpoch;
      if (sessionChanged || epochChanged) {
        const reason = sessionChanged
          ? CHALLENGE_OFFER_CLOSE_REASONS.SESSION_LEFT
          : CHALLENGE_OFFER_CLOSE_REASONS.SCENARIO_RESET;
        const terminal = expireOfferInternal(activeOffer, reason);
        const template = templateOf(terminal);
        offerExpired = deepFreeze({
          offerId: terminal.offerId,
          instanceId: terminal.instanceId,
          state: terminal.state,
          terminalReason: terminal.terminalReason,
          reaction: reactionForAttempt(terminal, template),
          xpDelta: 0,
          rewardGranted: false,
          rewardKey: null,
          offer: offerView(terminal),
        });
      }
    }
    if (activeInstance !== null) {
      const sessionChanged = world.sessionId !== activeInstance.sessionId
        || world.sessionKind !== activeInstance.sessionKind;
      const epochChanged = world.worldEpoch !== activeInstance.worldEpoch;
      if (sessionChanged || epochChanged) {
        const reason = sessionChanged
          ? CHALLENGE_CANCELLATION_REASONS.SESSION_LEFT
          : CHALLENGE_CANCELLATION_REASONS.SCENARIO_RESET;
        const terminal = cancelInstanceInternal(reason);
        const template = templateOf(terminal);
        instanceCancelled = deepFreeze({
          instanceId: terminal.instanceId,
          offerId: terminal.offerId,
          state: terminal.state,
          terminalReason: terminal.terminalReason,
          reaction: reactionForAttempt(terminal, template),
          xpDelta: 0,
          rewardGranted: false,
          rewardKey: null,
          instance: attemptView(terminal),
        });
      }
    }
    return success({
      changed: offerExpired !== null || instanceCancelled !== null,
      offerExpired,
      instanceCancelled,
      ...worldEffectFlags(),
    });
  }

  function handleWorldChange(worldInput) {
    const normalized = normalizeWorld(worldInput);
    if (!normalized.ok) {
      return refusal(normalized.reason, { field: normalized.field, changed: false, ...worldEffectFlags() });
    }
    return applyWorldChangeNormalized(normalized.world);
  }

  function advance(hostTickInput, options = {}) {
    const optionsInspect = inspectPlainRecord(options);
    if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field });
    const allowed = checkAllowedFields(optionsInspect, ['paused', 'world']);
    if (!allowed.ok) return refusal(R.INVALID_OPTIONS, { field: allowed.field });
    if (!isNonNegativeSafeInteger(hostTickInput)) {
      return refusal(R.INVALID_TICK, { field: 'tick' });
    }
    const paused = optionsInspect.fields.has('paused') ? optionsInspect.fields.get('paused') : false;
    if (typeof paused !== 'boolean') return refusal(R.INVALID_OPTIONS, { field: 'paused' });
    let normalizedWorld = null;
    if (optionsInspect.fields.has('world') && optionsInspect.fields.get('world') !== undefined
      && optionsInspect.fields.get('world') !== null) {
      const normalized = normalizeWorld(optionsInspect.fields.get('world'));
      if (!normalized.ok) return refusal(normalized.reason, { field: normalized.field });
      normalizedWorld = normalized.world;
    }
    if (hostTickInput < hostTick) {
      return refusal(R.STALE_TICK, { hostTick, tick: hostTickInput });
    }
    const deltaTicks = hostTickInput - hostTick;
    hostTick = hostTickInput;
    let expiredOffer = null;
    let failedInstance = null;
    let cancelledByWorld = null;
    if (!paused) {
      simulatedTick += deltaTicks;
      if (activeOffer !== null && simulatedTick >= activeOffer.expiresAtTick) {
        const terminal = expireOfferInternal(activeOffer, CHALLENGE_OFFER_CLOSE_REASONS.OFFER_WINDOW_EXPIRED);
        const template = templateOf(terminal);
        expiredOffer = deepFreeze({
          offerId: terminal.offerId,
          instanceId: terminal.instanceId,
          state: terminal.state,
          terminalReason: terminal.terminalReason,
          reaction: reactionForAttempt(terminal, template),
          xpDelta: 0,
          rewardGranted: false,
          rewardKey: null,
        });
      }
      if (activeInstance !== null && simulatedTick > activeInstance.deadlineTick) {
        failedInstance = failActiveByDeadline();
        if (failedInstance !== null) {
          failedInstance = deepFreeze({
            instanceId: failedInstance.attempt.instanceId,
            offerId: failedInstance.attempt.offerId,
            state: failedInstance.attempt.state,
            terminalReason: failedInstance.attempt.terminalReason,
            verdict: failedInstance.attempt.verdict,
            verdictFingerprint: failedInstance.attempt.verdict
              ? failedInstance.attempt.verdict.fingerprint : null,
            reward: failedInstance.attempt.reward,
            reaction: failedInstance.reaction,
            xpStatement: failedInstance.xpStatement,
            xpDelta: 0,
            rewardGranted: false,
            rewardKey: null,
          });
        }
      }
    }
    if (normalizedWorld !== null) {
      cancelledByWorld = applyWorldChangeNormalized(normalizedWorld);
    }
    const timingReasons = timingBlockers();
    return success({
      simulatedTick,
      hostTick,
      deltaTicks: paused ? 0 : deltaTicks,
      paused,
      offerExpired: expiredOffer !== null,
      expiredOffer,
      instanceFailed: failedInstance !== null,
      failedInstance,
      worldChange: cancelledByWorld,
      offerDue: timingReasons.length === 0,
      dues: timingReasons,
      cooldownRemainingTicks: Math.max(0, cooldownUntilTick - simulatedTick),
    });
  }

  function changeTaxi(taxiId) {
    if (!isBoundedId(taxiId, CHALLENGE_DIRECTOR_LIMITS.identityCodeUnits)) {
      return refusal(R.INVALID_ID, { field: 'taxiId', ...worldEffectFlags() });
    }
    const bound = activeInstance ?? activeOffer;
    if (bound === null) {
      return success({
        changed: false,
        reason: R.UNCHANGED,
        taxiId,
        boundToTaxi: null,
        ...worldEffectFlags(),
      });
    }
    if (taxiId === bound.taxiId) {
      return success({
        changed: false,
        reason: R.UNCHANGED,
        taxiId,
        boundToTaxi: bound.taxiId,
        instanceId: bound.instanceId,
        offerId: bound.offerId,
        ...worldEffectFlags(),
      });
    }
    return refusal(R.BOUND_TO_TAXI, {
      changed: false,
      taxiId,
      boundToTaxi: bound.taxiId,
      instanceId: bound.instanceId,
      offerId: bound.offerId,
      ...worldEffectFlags(),
    });
  }

  function recordsView() {
    return Object.freeze(
      [...records.values()]
        .sort((a, b) => compareCodeUnits(a.recordKey, b.recordKey))
        .map((best) => best),
    );
  }

  function getRecord(templateId, templateVersion) {
    if (typeof templateId !== 'string') return null;
    if (templateVersion === undefined || templateVersion === null) {
      const template = catalog.template(templateId);
      if (!template) return null;
      return records.get(challengeRecordKey(templateId, template.version)) ?? null;
    }
    if (!isPositiveSafeInteger(templateVersion)) return null;
    return records.get(challengeRecordKey(templateId, templateVersion)) ?? null;
  }

  function getRewardKey(key) {
    if (typeof key !== 'string') return null;
    return rewardKeys.get(key) ?? null;
  }

  function lastResultAttempt() {
    return latestRetained();
  }

  function lastResultView() {
    const attempt = lastResultAttempt();
    if (attempt === null) return null;
    const view = attemptView(attempt);
    const best = attempt.recordOutcome && attempt.recordOutcome.recordKey
      ? (records.get(attempt.recordOutcome.recordKey) ?? null) : null;
    return deepFreeze({ ...view, bestRecord: best });
  }

  function coreView() {
    const attemptCounts = {};
    for (const templateId of [...attemptsByTemplate.keys()].sort(compareCodeUnits)) {
      attemptCounts[templateId] = attemptsByTemplate.get(templateId);
    }
    return {
      directorId,
      playerId,
      seed: directorSeed,
      catalogId: catalog.catalogId,
      catalogDigest: catalog.digest,
      templateCount: catalogTemplateRows.length,
      families: catalogFamilies,
      templates: catalogTemplateRows,
      simulatedTick,
      hostTick,
      offersEnabled,
      cooldownUntilTick,
      cooldownRemainingTicks: Math.max(0, cooldownUntilTick - simulatedTick),
      offerDue: timingBlockers().length === 0,
      activeOffer: offerView(activeOffer),
      activeInstance: attemptView(activeInstance),
      currentAttempt: attemptView(currentAttempt()),
      lastResult: lastResultView(),
      records: recordsView(),
      rewardKeys: Object.freeze(rewardOrder.map((key) => rewardKeys.get(key))),
      rewardKeysEvicted,
      calendar: calendarState,
      history: Object.freeze(history.map((entry) => entry)),
      historyCodeUnits,
      historyDropped,
      attemptsByTemplate: deepFreeze(attemptCounts),
      retainedAttempts: Object.freeze(retainedAttempts.map((attempt) => attemptView(attempt))),
      attemptsDropped,
      counters: deepFreeze({ ...counters }),
      limits: CHALLENGE_DIRECTOR_LIMITS,
      timings: CHALLENGE_DIRECTOR_TIMINGS,
    };
  }

  function readModel() {
    return deepFreeze({
      schemaVersion: CHALLENGE_EXPERIENCE_SCHEMA_VERSION,
      snapshotVersion: CHALLENGE_EXPERIENCE_SNAPSHOT_VERSION,
      ...coreView(),
    });
  }

  function panelView() {
    const latest = latestRetained();
    let tryAgainEnabled = false;
    let tryAgainReason = null;
    if (latest === null) {
      tryAgainReason = R.NO_ACTIVE_INSTANCE;
    } else if (latest.state !== 'FAILED') {
      tryAgainReason = latest.state === 'COMPLETED' ? R.NOT_FAILED : R.NOT_FAILED;
    } else if (attemptsUsed(latest.templateId) >= CHALLENGE_DIRECTOR_LIMITS.maxAttemptsPerTemplate) {
      tryAgainReason = R.ATTEMPT_LIMIT;
    } else {
      tryAgainEnabled = true;
    }
    const actions = deepFreeze({
      accept: activeOffer !== null
        ? { enabled: true, reason: null }
        : { enabled: false, reason: R.NO_OFFER },
      decline: activeOffer !== null
        ? { enabled: true, reason: null }
        : { enabled: false, reason: R.NO_OFFER },
      tryAgain: {
        enabled: tryAgainEnabled,
        reason: tryAgainEnabled ? null : tryAgainReason,
        disabledReason: tryAgainEnabled ? null : tryAgainReason,
      },
      continueDriving: { enabled: true, reason: null },
    });
    return deepFreeze({
      schemaVersion: CHALLENGE_PANEL_SCHEMA_VERSION,
      ...coreView(),
      actions,
    });
  }

  function stats() {
    return deepFreeze({
      version: CHALLENGE_DIRECTOR_VERSION,
      schemaVersion: CHALLENGE_DIRECTOR_SCHEMA_VERSION,
      directorId,
      playerId,
      seed: directorSeed,
      catalogDigest: catalog.digest,
      simulatedTick,
      hostTick,
      offersEnabled,
      offerIndex,
      activeOffer: activeOffer !== null,
      activeInstance: activeInstance !== null,
      retainedAttempts: retainedAttempts.length,
      records: records.size,
      rewardKeys: rewardKeys.size,
      history: history.length,
      historyCodeUnits,
      routeProbeLimitPerOffer: CHALLENGE_DIRECTOR_TIMINGS.maxRouteProbesPerOffer,
      counters: deepFreeze({ ...counters }),
    });
  }

  function restore(rawSnapshot) {
    const decoded = decodeSnapshotState(rawSnapshot, {
      directorId,
      playerId,
      seed: directorSeed,
      catalog,
    });
    if (!decoded.ok) {
      return refusal(R.SNAPSHOT_INVALID, {
        restored: false,
        detail: decoded.detail ?? null,
        field: decoded.field ?? null,
      });
    }
    const next = decoded.decoded;
    if (next.hostTick < hostTick || next.simulatedTick < simulatedTick) {
      return refusal(R.SNAPSHOT_INVALID, {
        restored: false,
        detail: 'STALE_TICK',
      });
    }
    for (const key of rewardOrder) {
      const nextRow = next.rewardKeys.get(key);
      if (!nextRow) {
        return refusal(R.SNAPSHOT_INVALID, {
          restored: false,
          detail: 'REWARD_REGRESSION',
          field: key,
        });
      }
      if (canonicalStringify(nextRow) !== canonicalStringify(rewardKeys.get(key))) {
        return refusal(R.SNAPSHOT_INVALID, {
          restored: false,
          detail: 'REWARD_REGRESSION',
          field: key,
        });
      }
    }
    for (const [recordKey, currentBest] of records.entries()) {
      const nextBest = next.records.get(recordKey);
      if (!nextBest) {
        return refusal(R.SNAPSHOT_INVALID, {
          restored: false,
          detail: 'RECORD_REGRESSION',
          field: recordKey,
        });
      }
      if (compareChallengeRankVectors(nextBest.rankVector, currentBest.rankVector) < 0) {
        return refusal(R.SNAPSHOT_INVALID, {
          restored: false,
          detail: 'RECORD_REGRESSION',
          field: recordKey,
        });
      }
    }
    if (calendarState !== null) {
      if (next.calendar === null
        || localDateOrdinal(next.calendar.highestObservedDate)
          < localDateOrdinal(calendarState.highestObservedDate)) {
        return refusal(R.SNAPSHOT_INVALID, {
          restored: false,
          detail: 'CALENDAR_REGRESSION',
        });
      }
    }
    // Commit decoded state atomically after all checks passed.
    hostTick = next.hostTick;
    simulatedTick = next.simulatedTick;
    offersEnabled = next.offersEnabled;
    cooldownUntilTick = next.cooldownUntilTick;
    offerIndex = next.offerIndex;
    attemptsByTemplate = next.attemptsByTemplate;
    history = next.history;
    historyCodeUnits = next.historyCodeUnits;
    historyDropped = next.historyDropped;
    activeOffer = next.activeOffer;
    activeInstance = next.activeInstance;
    retainedAttempts = next.retainedAttempts;
    attemptsDropped = next.attemptsDropped;
    rewardKeys = next.rewardKeys;
    rewardOrder = next.rewardOrder;
    rewardKeysEvicted = next.rewardKeysEvicted;
    records = next.records;
    calendarState = next.calendar;
    counters = next.counters;
    return success({
      restored: true,
      simulatedTick,
      hostTick,
      offerIndex,
      offersEnabled,
      activeOfferId: activeOffer ? activeOffer.offerId : null,
      activeInstanceId: activeInstance ? activeInstance.instanceId : null,
      records: records.size,
      rewardKeys: rewardOrder.length,
    });
  }

  const service = {
    get version() { return CHALLENGE_DIRECTOR_VERSION; },
    get schemaVersion() { return CHALLENGE_DIRECTOR_SCHEMA_VERSION; },
    get directorId() { return directorId; },
    get playerId() { return playerId; },
    get seed() { return directorSeed; },
    get catalogDigest() { return catalog.digest; },
    get simulatedTick() { return simulatedTick; },
    get hostTick() { return hostTick; },
    get offersEnabled() { return offersEnabled; },
    advance,
    offerDue,
    requestOffer,
    acceptOffer,
    activateInstance,
    declineOffer,
    expireOffer,
    setOffersEnabled,
    evaluateInstance,
    cancelInstance,
    handleWorldChange,
    restart,
    fastRetry,
    changeTaxi,
    selectTaxi: changeTaxi,
    currentAttempt() { return attemptView(currentAttempt()); },
    findAttempt(identifier) {
      const attempt = findAttempt(identifier);
      return attempt ? attemptView(attempt) : null;
    },
    records: recordsView,
    getRecord,
    getRewardKey,
    lastResult: lastResultView,
    readModel,
    experienceView: readModel,
    panelView,
    stats,
    snapshot: encodeSnapshot,
    restore,
  };
  return Object.freeze(service);
}

/**
 * Fast retry entry point: only a FAILED latest instance gets an immediate
 * new instance/seed/attempt via director restart with `newIdentity: true`,
 * `xpDelta: 0` and the same family/day reward identity. Never invents a
 * transition outside the director.
 */
export function challengeFastRetry(director, options = {}) {
  if (director === null || typeof director !== 'object' || typeof director.restart !== 'function') {
    return refusal(R.INVALID_OPTIONS, {
      retryAllowed: false,
      xpDelta: 0,
      newIdentity: false,
      ...worldEffectFlags(),
    });
  }
  if (typeof director.readModel === 'function') {
    const model = director.readModel();
    if (model.activeInstance !== null && model.activeInstance !== undefined) {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: R.NOT_FAILED,
        state: model.activeInstance.state,
        instanceId: model.activeInstance.instanceId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    if (model.activeOffer !== null && model.activeOffer !== undefined) {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: R.NO_ACTIVE_INSTANCE,
        state: model.activeOffer.state,
        offerId: model.activeOffer.offerId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    const last = model.lastResult;
    if (last === null || last === undefined) {
      return refusal(R.NO_ACTIVE_INSTANCE, {
        retryAllowed: false,
        disabledReason: R.NO_INSTANCE,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
    if (last.state !== 'FAILED') {
      return refusal(R.NOT_FAILED, {
        retryAllowed: false,
        disabledReason: last.state === 'COMPLETED' ? 'CHALLENGE_COMPLETED' : R.NOT_FAILED,
        state: last.state,
        instanceId: last.instanceId,
        xpDelta: 0,
        newIdentity: false,
        ...worldEffectFlags(),
      });
    }
  }
  return director.restart(options);
}

/**
 * Validate a persisted `challenge-director-state-v1` snapshot without
 * mutating a director. Options are closed: `{ directorId?, playerId?, seed?,
 * catalog? }`. Returns `{ ok, reason, snapshot? }`.
 */
export function validateChallengeDirectorSnapshot(rawSnapshot, options = {}) {
  const optionsInspect = inspectPlainRecord(options);
  if (!optionsInspect.ok) return refusal(R.INVALID_OPTIONS, { field: optionsInspect.field });
  const allowed = checkAllowedFields(optionsInspect, ['directorId', 'playerId', 'seed', 'catalog']);
  if (!allowed.ok) return refusal(R.INVALID_OPTIONS, { field: allowed.field });
  const catalogResult = resolveCatalogInput(optionsInspect.fields.get('catalog'));
  if (!catalogResult.ok) return refusal(R.INVALID_CATALOG, { field: catalogResult.field });
  const decoded = decodeSnapshotState(rawSnapshot, {
    directorId: optionsInspect.fields.has('directorId') ? optionsInspect.fields.get('directorId') : undefined,
    playerId: optionsInspect.fields.has('playerId') ? optionsInspect.fields.get('playerId') : undefined,
    seed: optionsInspect.fields.has('seed') ? optionsInspect.fields.get('seed') : undefined,
    catalog: catalogResult.catalog,
  });
  if (!decoded.ok) {
    return refusal(R.SNAPSHOT_INVALID, {
      detail: decoded.detail ?? null,
      field: decoded.field ?? null,
    });
  }
  return success({
    snapshot: deepFreeze(decoded.decoded.rawSnapshot),
  });
}
