/**
 * ACADEMY/CHAOS sessions, isolation gates, profile copy and safe world
 * switching (PBI 351).
 *
 * Pure deterministic contracts from Docs/MISSIONS.md §9.1-9.3 and
 * Docs/PERSISTENCE.md §7:
 * - `SessionKind` is orthogonal to `AUTO`/`MANUAL`/`LEARNING` and both kinds
 *   expose the same capabilities.
 * - Isolation gates scope events/progress/XP/daily/campaign/challenges/
 *   economy writes to one `(sessionId, sessionKind)` and reject Academy-only
 *   operations in CHAOS with `SESSION_KIND_ISOLATED`.
 * - Session slots are `null` when absent, reject the same `sessionId` in both
 *   slots (`DUPLICATE_SESSION`) and keep XP/progress separated (`totalXp` is a
 *   sum of balances, never a merge).
 * - Destructible decor snapshots are checksummed and bound to
 *   `sessionId/sessionKind/worldEpoch`; checkpoint validation delegates to the
 *   real PBI 340 validator with per-session expected identity and decor slot
 *   validation.
 * - First Chaos entry copies a chosen Academy profile into an independent
 *   base-provenance profile (new profile/version IDs, no source segments,
 *   recomputed checksum, zero progress transfer). Only explicit style copy
 *   CHAOS->ACADEMY is allowed back and it creates one new Academy version
 *   through the real `learningEpoch` profile barrier with zero progress
 *   transfer.
 * - `createSessionCoordinator` owns only one active world at a time over an
 *   injected repository and composes the real `createCheckpointService`
 *   (capture/validate/commit/load/restore), protected-fact registry and
 *   session adapters. Switching closes the current segment, advances
 *   `worldEpoch`/`learningEpoch`, captures and commits one checkpoint
 *   generation in a single checkpoint transaction (no progression partial
 *   writes), invalidates old-session/old-epoch jobs, restores or starts the
 *   target session and launches it `PAUSED`/`AUTO` with input released. On
 *   failure the active session, current world/input, segment, epochs, jobs
 *   and repository rows stay unchanged (`SAVE_FAILED`).
 *
 * No second storage, ledger, clock, loop, renderer, DOM, wall clock or
 * randomness is created or used.
 */
import {
  CHECKPOINT_DEFAULT_VERSIONS,
  CHECKPOINT_SLOT_NAMES,
  canonicalCheckpointJSON,
  checkpointDigest,
  createCheckpointService,
  validateCheckpointRecord,
} from './checkpoints.js';
import {
  PROFILE_VALUE_ORIGINS,
  verifyProfileVersionChecksum,
} from '../sim/profiles.js';

export const SESSIONS_VERSION = '351-sessions-v1';
export const SESSIONS_SCHEMA_VERSION = 1;
export const SESSION_TICK_HZ = 120;

export const SESSION_KINDS = Object.freeze({
  ACADEMY: 'ACADEMY',
  CHAOS: 'CHAOS',
});
export const SESSION_KIND_LIST = Object.freeze(['ACADEMY', 'CHAOS']);
const SESSION_KIND_SET = new Set(SESSION_KIND_LIST);

export const SESSION_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const SESSION_MODE_SET = new Set(SESSION_MODES);

export const SESSION_CAPABILITIES = Object.freeze({
  selectAnyVehicle: true,
  freeDrive: true,
  controlModes: SESSION_MODES,
  destructibleDecor: true,
  worldReset: true,
  checkpointRestore: true,
  sessionRecords: true,
});
export const SESSION_CAPABILITIES_DIGEST = checkpointDigest(SESSION_CAPABILITIES);

export const SESSION_SWITCH_LAUNCH = Object.freeze({
  paused: true,
  mode: 'AUTO',
  inputReleased: true,
  manualVehicles: 0,
});

export const SESSION_LIMITS = Object.freeze({
  maxIdCodeUnits: 256,
  maxTransitionsAudited: 256,
  maxInvalidatedJobIds: 4096,
  maxDecorObjects: 96,
  maxDecorIdCodeUnits: 256,
});

export const SESSION_CODES = Object.freeze({
  OK: 'OK',
  ALLOWED: 'ALLOWED',
  REJECTED: 'REJECTED',
  COPIED: 'COPIED',
  SWITCHED: 'SWITCHED',
  CAPTURED: 'CAPTURED',
  COMMITTED: 'COMMITTED',
  STYLE_COPY_PENDING: 'STYLE_COPY_PENDING',
  STYLE_COPY_COMMITTED: 'STYLE_COPY_COMMITTED',
  ALLOWED_OPERATION: 'ALLOWED_OPERATION',
  SESSION_KIND_ISOLATED: 'SESSION_KIND_ISOLATED',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  DUPLICATE_SESSION: 'DUPLICATE_SESSION',
  ACTIVE_SESSION_MISSING: 'ACTIVE_SESSION_MISSING',
  SAVEFILE_EMPTY: 'SAVEFILE_EMPTY',
  INVALID_SESSION: 'INVALID_SESSION',
  INVALID_SESSION_SLOTS: 'INVALID_SESSION_SLOTS',
  INVALID_DECOR: 'INVALID_DECOR',
  DECOR_SESSION_MISMATCH: 'DECOR_SESSION_MISMATCH',
  INVALID_OPERATION: 'INVALID_OPERATION',
  INVALID_ACTION: 'INVALID_ACTION',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_JOB: 'INVALID_JOB',
  PROGRESS_TRANSFER_REFUSED: 'PROGRESS_TRANSFER_REFUSED',
  PROMOTION_REFUSED: 'PROMOTION_REFUSED',
  PROFILE_SOURCE_INVALID: 'PROFILE_SOURCE_INVALID',
  PROFILE_COPY_TARGET_EXISTS: 'PROFILE_COPY_TARGET_EXISTS',
  PROFILE_COPY_FAILED: 'PROFILE_COPY_FAILED',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  CHECKSUM_INVALID: 'CHECKSUM_INVALID',
  SAVE_FAILED: 'SAVE_FAILED',
  TICK_NOT_BOUNDARY: 'TICK_NOT_BOUNDARY',
  ALREADY_ACTIVE: 'ALREADY_ACTIVE',
  SWITCH_IN_PROGRESS: 'SWITCH_IN_PROGRESS',
  LATE_RESULT: 'LATE_RESULT',
  STALE_EPOCH: 'STALE_EPOCH',
  INVALIDATED_JOB: 'INVALIDATED_JOB',
  RESTORE_FAILED: 'RESTORE_FAILED',
  NOT_READY: 'NOT_READY',
  PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
});

export const SESSION_OPERATIONS = Object.freeze({
  EVENT_INGEST: 'EVENT_INGEST',
  PROGRESS_WRITE: 'PROGRESS_WRITE',
  XP_MISSION: 'XP_MISSION',
  XP_DAILY: 'XP_DAILY',
  XP_ACTIVE_TIME: 'XP_ACTIVE_TIME',
  DAILY_INGEST: 'DAILY_INGEST',
  DAILY_ADVANCE: 'DAILY_ADVANCE',
  CAMPAIGN_SETTLE: 'CAMPAIGN_SETTLE',
  MISSION_INGEST: 'MISSION_INGEST',
  CHALLENGE_INGEST: 'CHALLENGE_INGEST',
  CHALLENGE_RECORD_WRITE: 'CHALLENGE_RECORD_WRITE',
  CHALLENGE_REWARD_SETTLE: 'CHALLENGE_REWARD_SETTLE',
  ECONOMY_CLOCK_ADVANCE: 'ECONOMY_CLOCK_ADVANCE',
  ECONOMY_TARIFF_QUOTE: 'ECONOMY_TARIFF_QUOTE',
  ECONOMY_LEDGER_SETTLE: 'ECONOMY_LEDGER_SETTLE',
  ECONOMY_REVIEW_WRITE: 'ECONOMY_REVIEW_WRITE',
  KPI_INGEST: 'KPI_INGEST',
  COMPANY_FINANCE_WRITE: 'COMPANY_FINANCE_WRITE',
  COMPANY_EVOLUTION_WRITE: 'COMPANY_EVOLUTION_WRITE',
  PROFILE_LEARNING: 'PROFILE_LEARNING',
  PROFILE_ACTIVATION: 'PROFILE_ACTIVATION',
  PROFILE_COPY: 'PROFILE_COPY',
  STYLE_COPY: 'STYLE_COPY',
  DECOR_WRITE: 'DECOR_WRITE',
  CHECKPOINT_CAPTURE: 'CHECKPOINT_CAPTURE',
  CHECKPOINT_RESTORE: 'CHECKPOINT_RESTORE',
  SESSION_RECORD_WRITE: 'SESSION_RECORD_WRITE',
});
const OPERATION_LIST = Object.freeze(Object.values(SESSION_OPERATIONS));
const OPERATION_SET = new Set(OPERATION_LIST);

export const SESSION_ACADEMY_ONLY_OPERATIONS = Object.freeze([
  SESSION_OPERATIONS.PROGRESS_WRITE,
  SESSION_OPERATIONS.XP_MISSION,
  SESSION_OPERATIONS.XP_DAILY,
  SESSION_OPERATIONS.XP_ACTIVE_TIME,
  SESSION_OPERATIONS.DAILY_INGEST,
  SESSION_OPERATIONS.DAILY_ADVANCE,
  SESSION_OPERATIONS.CAMPAIGN_SETTLE,
  SESSION_OPERATIONS.MISSION_INGEST,
  SESSION_OPERATIONS.CHALLENGE_REWARD_SETTLE,
  SESSION_OPERATIONS.ECONOMY_CLOCK_ADVANCE,
  SESSION_OPERATIONS.ECONOMY_TARIFF_QUOTE,
  SESSION_OPERATIONS.ECONOMY_LEDGER_SETTLE,
  SESSION_OPERATIONS.ECONOMY_REVIEW_WRITE,
  SESSION_OPERATIONS.KPI_INGEST,
  SESSION_OPERATIONS.COMPANY_FINANCE_WRITE,
  SESSION_OPERATIONS.COMPANY_EVOLUTION_WRITE,
]);
const ACADEMY_ONLY_SET = new Set(SESSION_ACADEMY_ONLY_OPERATIONS);

export const SESSION_PROGRESS_TRANSFER_FIELDS = Object.freeze([
  'progress',
  'progressTransferred',
  'xp',
  'xpBalance',
  'xpLedger',
  'xpEntries',
  'daily',
  'dailyMissions',
  'dailyRewards',
  'rewards',
  'missionRewards',
  'campaign',
  'campaignJournal',
  'checkpoints',
  'checkpoint',
  'records',
  'unlocks',
  'segments',
  'telemetry',
  'economy',
  'economyClock',
  'economyTariff',
  'economyLedger',
  'economyReviews',
  'ledger',
  'kpi',
  'company',
  'companyFinance',
  'decor',
  'jobs',
]);
const PROGRESS_TRANSFER_FIELD_SET = new Set(SESSION_PROGRESS_TRANSFER_FIELDS);

export const DECOR_SNAPSHOT_VERSION = '351-decor-snapshot-v1';
export const DECOR_SCHEMA_VERSION = 1;
export const DECOR_SNAPSHOT_KIND = 'destructible-decor';

export const DECOR_STATES = Object.freeze({
  INTACT: 'INTACT',
  MOVED: 'MOVED',
  BROKEN: 'BROKEN',
});
const DECOR_STATE_SET = new Set(Object.values(DECOR_STATES));

export const DECOR_ARCHETYPES = Object.freeze({
  LIGHT_FENCE: 'LIGHT_FENCE',
  CONE: 'CONE',
  CRATE: 'CRATE',
  BIN: 'BIN',
  DECORATIVE_SIGN: 'DECORATIVE_SIGN',
  STREET_FURNITURE: 'STREET_FURNITURE',
});
const DECOR_ARCHETYPE_SET = new Set(Object.values(DECOR_ARCHETYPES));

const DECOR_FIELDS = Object.freeze([
  'version',
  'schemaVersion',
  'kind',
  'sessionId',
  'sessionKind',
  'worldEpoch',
  'generation',
  'tick',
  'objects',
  'totals',
  'checksum',
]);
const DECOR_OBJECT_FIELDS = Object.freeze([
  'objectId',
  'archetype',
  'state',
  'x',
  'y',
  'z',
  'yaw',
  'damage',
]);
const HEX_64 = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/* -------------------------------------------------------------------------- */
/* Deterministic helpers                                                      */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isBoundedId(value, maxLength = SESSION_LIMITS.maxIdCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function cloneJSON(value) {
  return JSON.parse(canonicalCheckpointJSON(value));
}

function cloneFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  return deepFreeze(cloneJSON(value));
}

function refusal(code, reason, extras = {}) {
  return deepFreeze({
    ok: false,
    status: SESSION_CODES.REJECTED,
    code,
    reason: reason ?? code,
    ...extras,
  });
}

function rejectUnknownFields(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `${label}.${key}`;
  }
  return null;
}

function validSessionKind(kind) {
  return typeof kind === 'string' && SESSION_KIND_SET.has(kind);
}

function normalizeSessionKind(kind, fallback = null) {
  if (kind === undefined || kind === null) return { ok: true, kind: fallback };
  if (!validSessionKind(kind)) {
    return { ok: false, code: SESSION_CODES.INVALID_SESSION, reason: 'INVALID_SESSION_KIND' };
  }
  return { ok: true, kind };
}

/* -------------------------------------------------------------------------- */
/* Session kinds, modes and capability parity                                 */
/* -------------------------------------------------------------------------- */

/** Both session kinds expose the exact same frozen capability record. */
export function capabilitiesForSession(sessionKind) {
  if (!validSessionKind(sessionKind)) return null;
  return SESSION_CAPABILITIES;
}

/** SessionKind is orthogonal to control modes: all three modes exist in both. */
export function isSessionModeAllowed(sessionKind, mode) {
  return validSessionKind(sessionKind) && SESSION_MODE_SET.has(mode);
}

export function validateSessionMode(sessionKind, mode) {
  if (!validSessionKind(sessionKind)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND', {
      sessionKind: typeof sessionKind === 'string' ? sessionKind : null,
    });
  }
  if (!SESSION_MODE_SET.has(mode)) {
    return refusal(SESSION_CODES.REJECTED, 'INVALID_CONTROL_MODE', {
      sessionKind,
      mode: typeof mode === 'string' ? mode : null,
    });
  }
  return deepFreeze({
    ok: true,
    status: SESSION_CODES.ALLOWED,
    code: null,
    reason: null,
    sessionKind,
    mode,
    learningAvailable: true,
    manualAvailable: true,
    autoAvailable: true,
    capabilities: SESSION_CAPABILITIES,
    capabilitiesDigest: SESSION_CAPABILITIES_DIGEST,
  });
}

export function sessionCapabilityMatrix() {
  const out = {};
  for (const kind of SESSION_KIND_LIST) {
    out[kind] = {};
    for (const mode of SESSION_MODES) out[kind][mode] = isSessionModeAllowed(kind, mode);
  }
  return deepFreeze(out);
}

/* -------------------------------------------------------------------------- */
/* Isolation gate (events/progress/XP/daily/campaign/economy scoping)          */
/* -------------------------------------------------------------------------- */

export function createIsolationGate(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createIsolationGate options must be a plain object');
  const unknown = rejectUnknownFields(options, ['sessionId', 'sessionKind', 'playerId'], 'options');
  if (unknown) throw new TypeError(`createIsolationGate unknown option: ${unknown}`);
  if (!isBoundedId(options.sessionId)) throw new TypeError('sessionId must be a bounded identifier');
  if (!validSessionKind(options.sessionKind)) throw new TypeError('sessionKind must be ACADEMY or CHAOS');
  if (options.playerId !== undefined && !isBoundedId(options.playerId)) {
    throw new TypeError('playerId must be a bounded identifier when provided');
  }
  const sessionId = options.sessionId;
  const sessionKind = options.sessionKind;
  const playerId = options.playerId ?? null;

  function authorize(operation, scope = {}) {
    if (typeof operation !== 'string' || !OPERATION_SET.has(operation)) {
      return refusal(SESSION_CODES.INVALID_OPERATION, 'UNKNOWN_OPERATION', {
        operation: typeof operation === 'string' ? operation : null,
        sessionId,
        sessionKind,
      });
    }
    if (scope === undefined || scope === null) scope = {};
    if (!isPlainObject(scope)) {
      return refusal(SESSION_CODES.INVALID_OPERATION, 'INVALID_SCOPE', { operation, sessionId, sessionKind });
    }
    const unknownScope = rejectUnknownFields(scope, ['sessionId', 'sessionKind', 'playerId'], 'scope');
    if (unknownScope) {
      return refusal(SESSION_CODES.INVALID_OPERATION, 'UNKNOWN_SCOPE_FIELD', {
        operation,
        field: unknownScope,
        sessionId,
        sessionKind,
      });
    }
    if (scope.sessionId !== undefined && scope.sessionId !== sessionId) {
      return refusal(SESSION_CODES.FOREIGN_SESSION, 'SESSION_ID_MISMATCH', {
        operation,
        expectedSessionId: sessionId,
        actualSessionId: typeof scope.sessionId === 'string' ? scope.sessionId : null,
        sessionKind,
      });
    }
    if (scope.sessionKind !== undefined && scope.sessionKind !== sessionKind) {
      return refusal(SESSION_CODES.FOREIGN_SESSION, 'SESSION_KIND_MISMATCH', {
        operation,
        expectedSessionKind: sessionKind,
        actualSessionKind: typeof scope.sessionKind === 'string' ? scope.sessionKind : null,
        sessionId,
      });
    }
    if (scope.playerId !== undefined && playerId !== null && scope.playerId !== playerId) {
      return refusal(SESSION_CODES.FOREIGN_SESSION, 'PLAYER_MISMATCH', {
        operation,
        expectedPlayerId: playerId,
        actualPlayerId: typeof scope.playerId === 'string' ? scope.playerId : null,
        sessionId,
        sessionKind,
      });
    }
    if (sessionKind === SESSION_KINDS.CHAOS && ACADEMY_ONLY_SET.has(operation)) {
      return refusal(SESSION_CODES.SESSION_KIND_ISOLATED, 'SESSION_KIND_ISOLATED', {
        operation,
        sessionId,
        sessionKind,
      });
    }
    return deepFreeze({
      ok: true,
      status: SESSION_CODES.ALLOWED,
      code: null,
      reason: null,
      operation,
      sessionId,
      sessionKind,
      academyOnly: ACADEMY_ONLY_SET.has(operation),
      isolated: true,
    });
  }

  function run(operation, scope, action) {
    const allowed = authorize(operation, scope);
    if (allowed.ok !== true) return allowed;
    if (typeof action !== 'function') {
      return refusal(SESSION_CODES.INVALID_ACTION, 'ACTION_REQUIRED', { operation, sessionId, sessionKind });
    }
    return action(allowed);
  }

  return Object.freeze({
    version: SESSIONS_VERSION,
    sessionId,
    sessionKind,
    playerId,
    authorize,
    check: authorize,
    run,
    operations: OPERATION_LIST,
    academyOnlyOperations: SESSION_ACADEMY_ONLY_OPERATIONS,
  });
}

/* -------------------------------------------------------------------------- */
/* Decor snapshot contract                                                    */
/* -------------------------------------------------------------------------- */

function normalizeDecorObject(raw, index) {
  if (!isPlainObject(raw)) return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'OBJECT_NOT_PLAIN', index };
  for (const key of Object.keys(raw)) {
    if (!DECOR_OBJECT_FIELDS.includes(key)) {
      return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: `UNKNOWN_OBJECT_FIELD:${key}`, index };
    }
  }
  if (!isBoundedId(raw.objectId)) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'INVALID_OBJECT_ID', index };
  }
  if (!DECOR_ARCHETYPE_SET.has(raw.archetype)) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'INVALID_ARCHETYPE', index };
  }
  if (!DECOR_STATE_SET.has(raw.state)) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'INVALID_STATE', index };
  }
  for (const field of ['x', 'y', 'z', 'yaw', 'damage']) {
    if (!isFiniteNumber(raw[field])) {
      return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: `INVALID_${field.toUpperCase()}`, index };
    }
  }
  if (raw.damage < 0) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'INVALID_DAMAGE', index };
  }
  return {
    ok: true,
    object: {
      objectId: raw.objectId,
      archetype: raw.archetype,
      state: raw.state,
      x: raw.x,
      y: raw.y,
      z: raw.z,
      yaw: raw.yaw,
      damage: raw.damage,
    },
  };
}

function normalizeDecorObjects(rawObjects, maxObjects = SESSION_LIMITS.maxDecorObjects) {
  if (!Array.isArray(rawObjects)) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'OBJECTS_NOT_ARRAY' };
  }
  if (rawObjects.length > maxObjects) {
    return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'TOO_MANY_OBJECTS', count: rawObjects.length, limit: maxObjects };
  }
  const objects = [];
  const ids = new Set();
  for (let index = 0; index < rawObjects.length; index += 1) {
    if (!(index in rawObjects)) {
      return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'SPARSE_OBJECTS', index };
    }
    const normalized = normalizeDecorObject(rawObjects[index], index);
    if (!normalized.ok) return normalized;
    if (ids.has(normalized.object.objectId)) {
      return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'DUPLICATE_OBJECT_ID', objectId: normalized.object.objectId };
    }
    ids.add(normalized.object.objectId);
    objects.push(normalized.object);
  }
  objects.sort((left, right) => compareCodeUnits(left.objectId, right.objectId));
  const totals = {
    objects: objects.length,
    intact: objects.filter((object) => object.state === DECOR_STATES.INTACT).length,
    moved: objects.filter((object) => object.state === DECOR_STATES.MOVED).length,
    broken: objects.filter((object) => object.state === DECOR_STATES.BROKEN).length,
  };
  return { ok: true, objects, totals };
}

/**
 * Build a checksummed destructible decor snapshot bound to
 * `sessionId/sessionKind/worldEpoch`.
 */
export function buildDecorSnapshot(input) {
  if (!isPlainObject(input)) return refusal(SESSION_CODES.INVALID_DECOR, 'INPUT_NOT_PLAIN');
  const unknown = rejectUnknownFields(input, [
    'sessionId', 'sessionKind', 'worldEpoch', 'generation', 'tick', 'objects',
  ], 'input');
  if (unknown) return refusal(SESSION_CODES.INVALID_DECOR, unknown);
  if (!isBoundedId(input.sessionId)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_SESSION_ID');
  if (!validSessionKind(input.sessionKind)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_SESSION_KIND');
  if (!isNonNegativeSafeInteger(input.worldEpoch)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_WORLD_EPOCH');
  if (!isPositiveSafeInteger(input.generation)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_GENERATION');
  if (!isNonNegativeSafeInteger(input.tick)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_TICK');
  const normalized = normalizeDecorObjects(input.objects ?? []);
  if (!normalized.ok) return refusal(SESSION_CODES.INVALID_DECOR, normalized.reason, normalized);
  const content = {
    version: DECOR_SNAPSHOT_VERSION,
    schemaVersion: DECOR_SCHEMA_VERSION,
    kind: DECOR_SNAPSHOT_KIND,
    sessionId: input.sessionId,
    sessionKind: input.sessionKind,
    worldEpoch: input.worldEpoch,
    generation: input.generation,
    tick: input.tick,
    objects: normalized.objects,
    totals: normalized.totals,
  };
  let checksum;
  try {
    checksum = checkpointDigest(content);
  } catch {
    return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_DECOR_JSON');
  }
  const snapshot = deepFreeze({ ...content, checksum });
  return deepFreeze({
    ok: true,
    status: SESSION_CODES.CAPTURED,
    code: null,
    reason: null,
    snapshot,
    checksum,
    totals: normalized.totals,
  });
}

/**
 * Validate a decor snapshot shape/checksum and its session/worldEpoch binding.
 * Foreign session or epoch -> DECOR_SESSION_MISMATCH; tampering ->
 * CHECKSUM_MISMATCH; malformed data -> INVALID_DECOR.
 */
export function validateDecorSnapshot(snapshotInput, expected = {}) {
  if (!isPlainObject(expected)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_EXPECTED');
  if (!isPlainObject(snapshotInput)) return refusal(SESSION_CODES.INVALID_DECOR, 'SNAPSHOT_NOT_PLAIN');
  const fieldCheck = rejectUnknownFields(snapshotInput, DECOR_FIELDS, 'snapshot');
  if (fieldCheck) return refusal(SESSION_CODES.INVALID_DECOR, fieldCheck);
  for (const required of DECOR_FIELDS) {
    if (!hasOwn(snapshotInput, required)) {
      return refusal(SESSION_CODES.INVALID_DECOR, `MISSING_FIELD:${required}`);
    }
  }
  if (snapshotInput.version !== DECOR_SNAPSHOT_VERSION) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'UNSUPPORTED_VERSION', { version: snapshotInput.version ?? null });
  }
  if (snapshotInput.schemaVersion !== DECOR_SCHEMA_VERSION) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'UNSUPPORTED_SCHEMA', { schemaVersion: snapshotInput.schemaVersion ?? null });
  }
  if (snapshotInput.kind !== DECOR_SNAPSHOT_KIND) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_KIND', { kind: snapshotInput.kind ?? null });
  }
  if (!isBoundedId(snapshotInput.sessionId)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_SESSION_ID');
  if (!validSessionKind(snapshotInput.sessionKind)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_SESSION_KIND');
  if (!isNonNegativeSafeInteger(snapshotInput.worldEpoch)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_WORLD_EPOCH');
  if (!isPositiveSafeInteger(snapshotInput.generation)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_GENERATION');
  if (!isNonNegativeSafeInteger(snapshotInput.tick)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_TICK');
  const normalized = normalizeDecorObjects(snapshotInput.objects);
  if (!normalized.ok) return refusal(SESSION_CODES.INVALID_DECOR, normalized.reason, normalized);
  // Snapshot objects are stored sorted by objectId; unsorted input is corrupt.
  for (let index = 0; index < normalized.objects.length; index += 1) {
    if (normalized.objects[index].objectId !== snapshotInput.objects[index].objectId
      || normalized.objects[index].state !== snapshotInput.objects[index].state) {
      return refusal(SESSION_CODES.INVALID_DECOR, 'OBJECT_ORDER_INVALID', { index });
    }
  }
  if (!isPlainObject(snapshotInput.totals)) return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_TOTALS');
  const totals = snapshotInput.totals;
  if (totals.objects !== normalized.totals.objects
    || totals.intact !== normalized.totals.intact
    || totals.moved !== normalized.totals.moved
    || totals.broken !== normalized.totals.broken) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'TOTALS_MISMATCH');
  }
  if (typeof snapshotInput.checksum !== 'string' || !HEX_64.test(snapshotInput.checksum)) {
    return refusal(SESSION_CODES.CHECKSUM_MISMATCH, 'INVALID_CHECKSUM_FORMAT');
  }
  const { checksum, ...content } = snapshotInput;
  let computed;
  try {
    computed = checkpointDigest(content);
  } catch {
    return refusal(SESSION_CODES.INVALID_DECOR, 'INVALID_DECOR_JSON');
  }
  if (computed !== checksum) {
    return refusal(SESSION_CODES.CHECKSUM_MISMATCH, 'DECOR_CHECKSUM_MISMATCH', {
      expected: computed,
      actual: checksum,
    });
  }
  if (expected.sessionId !== undefined && snapshotInput.sessionId !== expected.sessionId) {
    return refusal(SESSION_CODES.DECOR_SESSION_MISMATCH, 'SESSION_ID_MISMATCH', {
      expectedSessionId: expected.sessionId,
      actualSessionId: snapshotInput.sessionId,
    });
  }
  if (expected.sessionKind !== undefined && snapshotInput.sessionKind !== expected.sessionKind) {
    return refusal(SESSION_CODES.DECOR_SESSION_MISMATCH, 'SESSION_KIND_MISMATCH', {
      expectedSessionKind: expected.sessionKind,
      actualSessionKind: snapshotInput.sessionKind,
    });
  }
  if (expected.worldEpoch !== undefined && snapshotInput.worldEpoch !== expected.worldEpoch) {
    return refusal(SESSION_CODES.DECOR_SESSION_MISMATCH, 'WORLD_EPOCH_MISMATCH', {
      expectedWorldEpoch: expected.worldEpoch,
      actualWorldEpoch: snapshotInput.worldEpoch,
    });
  }
  if (expected.generation !== undefined && snapshotInput.generation !== expected.generation) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'GENERATION_MISMATCH', {
      expectedGeneration: expected.generation,
      actualGeneration: snapshotInput.generation,
    });
  }
  const snapshot = deepFreeze(cloneJSON({ ...content, checksum }));
  return deepFreeze({
    ok: true,
    status: 'VALID',
    code: null,
    reason: null,
    snapshot,
    checksum,
    totals: normalized.totals,
  });
}

/* -------------------------------------------------------------------------- */
/* Session slots and report read model                                        */
/* -------------------------------------------------------------------------- */

function normalizeSessionArchive(raw, expectedKind) {
  if (!isPlainObject(raw)) return refusal(SESSION_CODES.INVALID_SESSION, 'ARCHIVE_NOT_PLAIN');
  let cloned;
  try {
    cloned = cloneJSON(raw);
  } catch {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_ARCHIVE_JSON');
  }
  if (!isBoundedId(cloned.sessionId)) return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_ID');
  if (!validSessionKind(cloned.sessionKind)) return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND');
  if (expectedKind !== undefined && expectedKind !== null && cloned.sessionKind !== expectedKind) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'SESSION_KIND_MISMATCH', {
      expectedSessionKind: expectedKind,
      actualSessionKind: cloned.sessionKind,
    });
  }
  for (const field of ['playerId', 'profileId', 'activeVersionId']) {
    if (!isBoundedId(cloned[field])) {
      return refusal(SESSION_CODES.INVALID_SESSION, `INVALID_${field}`);
    }
  }
  for (const field of ['worldEpoch', 'learningEpoch', 'economyEpoch']) {
    if (!isNonNegativeSafeInteger(cloned[field])) {
      return refusal(SESSION_CODES.INVALID_SESSION, `INVALID_${field}`);
    }
  }
  if (cloned.tick !== undefined && !isNonNegativeSafeInteger(cloned.tick)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_TICK');
  }
  if (cloned.xpBalance !== undefined && !isNonNegativeSafeInteger(cloned.xpBalance)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_XP_BALANCE');
  }
  const archive = deepFreeze(cloned);
  const xpBalance = archive.xpBalance !== undefined
    ? archive.xpBalance
    : (isPlainObject(archive.progress) && isNonNegativeSafeInteger(archive.progress.xpBalance)
      ? archive.progress.xpBalance
      : null);
  return deepFreeze({
    ok: true,
    archive,
    sessionId: archive.sessionId,
    sessionKind: archive.sessionKind,
    xpBalance,
  });
}

/**
 * Validate savefile-style session slots: `{ ACADEMY, CHAOS }`, `null` means
 * absent. A missing key normalizes to `null`. The same `sessionId` in both
 * present slots is `DUPLICATE_SESSION`; balances stay per session and the
 * reported total is their sum, never a merge.
 */
export function validateSessionSlots(slotsInput) {
  if (!isPlainObject(slotsInput)) {
    return refusal(SESSION_CODES.INVALID_SESSION_SLOTS, 'SLOTS_NOT_PLAIN');
  }
  const unknown = rejectUnknownFields(slotsInput, SESSION_KIND_LIST, 'sessions');
  if (unknown) return refusal(SESSION_CODES.INVALID_SESSION_SLOTS, unknown);
  const slots = { ACADEMY: null, CHAOS: null };
  const normalized = {};
  for (const kind of SESSION_KIND_LIST) {
    const raw = hasOwn(slotsInput, kind) ? slotsInput[kind] : null;
    if (raw === null || raw === undefined) {
      slots[kind] = null;
      normalized[kind] = null;
      continue;
    }
    const checked = normalizeSessionArchive(raw, kind);
    if (!checked.ok) return checked;
    slots[kind] = checked.archive;
    normalized[kind] = checked;
  }
  if (slots.ACADEMY !== null && slots.CHAOS !== null
    && slots.ACADEMY.sessionId === slots.CHAOS.sessionId) {
    return refusal(SESSION_CODES.DUPLICATE_SESSION, 'SAME_SESSION_ID_BOTH_SLOTS', {
      sessionId: slots.ACADEMY.sessionId,
    });
  }
  const presentKinds = SESSION_KIND_LIST.filter((kind) => slots[kind] !== null);
  const absentKinds = SESSION_KIND_LIST.filter((kind) => slots[kind] === null);
  const xpBySession = {
    ACADEMY: normalized.ACADEMY ? normalized.ACADEMY.xpBalance : null,
    CHAOS: normalized.CHAOS ? normalized.CHAOS.xpBalance : null,
  };
  let totalXpBalance = 0;
  for (const kind of SESSION_KIND_LIST) {
    if (xpBySession[kind] !== null) totalXpBalance += xpBySession[kind];
  }
  return deepFreeze({
    ok: true,
    status: 'VALID',
    code: null,
    reason: null,
    slots,
    presentKinds,
    absentKinds,
    sessionIds: {
      ACADEMY: slots.ACADEMY ? slots.ACADEMY.sessionId : null,
      CHAOS: slots.CHAOS ? slots.CHAOS.sessionId : null,
    },
    xpBySession,
    totalXpBalance,
    mergedProgress: false,
  });
}

/** Validate `{ ACADEMY, CHAOS }` decor slots against the session slots. */
export function validateDecorSlots(decorInput, slotsInput) {
  let slotsResult;
  if (isPlainObject(slotsInput) && slotsInput.ok === true && isPlainObject(slotsInput.slots)) {
    slotsResult = slotsInput;
  } else {
    slotsResult = validateSessionSlots(slotsInput);
  }
  if (slotsResult.ok !== true) return slotsResult;
  if (decorInput === undefined || decorInput === null) {
    return deepFreeze({
      ok: true,
      status: 'VALID',
      code: null,
      reason: null,
      decor: { ACADEMY: null, CHAOS: null },
      checksums: { ACADEMY: null, CHAOS: null },
      presentKinds: [],
    });
  }
  if (!isPlainObject(decorInput)) {
    return refusal(SESSION_CODES.INVALID_DECOR, 'DECOR_SLOTS_NOT_PLAIN');
  }
  const unknown = rejectUnknownFields(decorInput, SESSION_KIND_LIST, 'decor');
  if (unknown) return refusal(SESSION_CODES.INVALID_DECOR, unknown);
  const decor = { ACADEMY: null, CHAOS: null };
  const checksums = { ACADEMY: null, CHAOS: null };
  const presentKinds = [];
  for (const kind of SESSION_KIND_LIST) {
    const raw = hasOwn(decorInput, kind) ? decorInput[kind] : null;
    if (raw === null || raw === undefined) continue;
    const sessionSlot = slotsResult.slots[kind];
    if (sessionSlot === null) {
      return refusal(SESSION_CODES.DECOR_SESSION_MISMATCH, 'DECOR_WITHOUT_SESSION', {
        sessionKind: kind,
      });
    }
    const checked = validateDecorSnapshot(raw, {
      sessionId: sessionSlot.sessionId,
      sessionKind: kind,
      worldEpoch: sessionSlot.worldEpoch,
    });
    if (!checked.ok) return checked;
    decor[kind] = checked.snapshot;
    checksums[kind] = checked.checksum;
    presentKinds.push(kind);
  }
  return deepFreeze({
    ok: true,
    status: 'VALID',
    code: null,
    reason: null,
    decor,
    checksums,
    presentKinds,
  });
}

function validateActiveSessionSelection(slotsResult, activeSessionKind) {
  if (slotsResult.presentKinds.length === 0) {
    return { ok: false, code: SESSION_CODES.SAVEFILE_EMPTY, reason: 'NO_SESSIONS' };
  }
  if (activeSessionKind === undefined || activeSessionKind === null) {
    return { ok: true, activeSessionKind: null, activeSession: null };
  }
  if (!validSessionKind(activeSessionKind)) {
    return { ok: false, code: SESSION_CODES.INVALID_SESSION, reason: 'INVALID_ACTIVE_SESSION_KIND' };
  }
  if (slotsResult.slots[activeSessionKind] === null) {
    return {
      ok: false,
      code: SESSION_CODES.ACTIVE_SESSION_MISSING,
      reason: 'ACTIVE_SESSION_ABSENT',
      activeSessionKind,
    };
  }
  return {
    ok: true,
    activeSessionKind,
    activeSession: slotsResult.slots[activeSessionKind],
  };
}

/**
 * Validate savefile session/decor slots plus optional active selection and
 * return a frozen value. Used by the session report/read model.
 */
export function validateSessionSavefileSlots(input = {}) {
  if (!isPlainObject(input)) return refusal(SESSION_CODES.INVALID_SESSION_SLOTS, 'INPUT_NOT_PLAIN');
  const unknown = rejectUnknownFields(input, ['sessions', 'decor', 'activeSessionKind'], 'input');
  if (unknown) return refusal(SESSION_CODES.INVALID_SESSION_SLOTS, unknown);
  const slots = validateSessionSlots(input.sessions ?? {});
  if (slots.ok !== true) return slots;
  const active = validateActiveSessionSelection(slots, input.activeSessionKind);
  if (!active.ok) return refusal(active.code, active.reason, active);
  const decor = validateDecorSlots(input.decor ?? null, slots);
  if (decor.ok !== true) return decor;
  return deepFreeze({
    ok: true,
    status: 'VALID',
    code: null,
    reason: null,
    slots: slots.slots,
    presentKinds: slots.presentKinds,
    absentKinds: slots.absentKinds,
    xpBySession: slots.xpBySession,
    totalXpBalance: slots.totalXpBalance,
    decor: decor.decor,
    decorChecksums: decor.checksums,
    activeSessionKind: active.activeSessionKind,
    activeSessionId: active.activeSession ? active.activeSession.sessionId : null,
    mergedProgress: false,
  });
}

/**
 * Build a separated read model for both session slots. XP balances remain
 * per-session properties; `totalXpBalance` is a reported sum only.
 */
export function buildSessionReport(input = {}) {
  const validated = validateSessionSavefileSlots(input);
  if (validated.ok !== true) return validated;
  const sessions = {};
  for (const kind of SESSION_KIND_LIST) {
    const slot = validated.slots[kind];
    const decor = validated.decor[kind];
    sessions[kind] = slot === null
      ? null
      : deepFreeze({
        sessionKind: kind,
        sessionId: slot.sessionId,
        playerId: slot.playerId,
        profileId: slot.profileId,
        activeVersionId: slot.activeVersionId,
        worldEpoch: slot.worldEpoch,
        learningEpoch: slot.learningEpoch,
        economyEpoch: slot.economyEpoch,
        tick: slot.tick ?? 0,
        xpBalance: validated.xpBySession[kind],
        separate: true,
        mergedWithOtherSession: false,
        capabilities: SESSION_CAPABILITIES,
        decor: decor === null
          ? null
          : {
            sessionId: decor.sessionId,
            sessionKind: decor.sessionKind,
            worldEpoch: decor.worldEpoch,
            generation: decor.generation,
            checksum: decor.checksum,
            totals: decor.totals,
          },
      });
  }
  return deepFreeze({
    version: SESSIONS_VERSION,
    schemaVersion: SESSIONS_SCHEMA_VERSION,
    ok: true,
    status: 'VALID',
    code: null,
    reason: null,
    activeSessionKind: validated.activeSessionKind,
    activeSessionId: validated.activeSessionId,
    presentKinds: validated.presentKinds,
    absentKinds: validated.absentKinds,
    sessions,
    xpBySession: validated.xpBySession,
    totalXpBalance: validated.totalXpBalance,
    decor: validated.decor,
    isolation: {
      separateSessions: true,
      mergedProgress: false,
      crossSessionXpMerge: false,
      progressTransfer: false,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Profile copy and style copy transfer contracts                            */
/* -------------------------------------------------------------------------- */

function hasProgressTransferField(object) {
  if (!isPlainObject(object)) return null;
  for (const key of Object.keys(object)) {
    if (PROGRESS_TRANSFER_FIELD_SET.has(key)) return key;
  }
  return null;
}

export function deriveChaosProfileId(sessionId) {
  if (!isBoundedId(sessionId)) throw new TypeError('deriveChaosProfileId: invalid sessionId');
  return `profile:chaos:${checkpointDigest({ sessionId, kind: SESSION_KINDS.CHAOS }).slice(0, 16)}`;
}

export function deriveChaosVersionId(targetProfileId) {
  if (!isBoundedId(targetProfileId)) throw new TypeError('deriveChaosVersionId: invalid targetProfileId');
  return `v1:${checkpointDigest({ profileId: targetProfileId }).slice(0, 16)}`;
}

function versionChecksumOrNull(version) {
  const check = verifyProfileVersionChecksum(version);
  return check.ok ? check.actual : null;
}

/**
 * First-entry ACADEMY -> CHAOS profile copy. Validates the chosen source
 * version and creates an independent BASE-provenance profile version in the
 * target store (new profile/version IDs, no source segments/interventions,
 * recomputed checksum). It copies parameters only: no progress, XP, daily,
 * segments, telemetry, records, economy or checkpoints are accepted or
 * transferred, and the source version bytes remain untouched.
 */
export function copyProfileForSession(options = {}) {
  if (!isPlainObject(options)) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'OPTIONS_NOT_PLAIN');
  }
  const allowed = [
    'sourceStore', 'targetStore', 'sourceSessionKind', 'targetSessionKind',
    'sessionId', 'sourceProfileId', 'sourceVersionId', 'targetProfileId',
    'targetVersionId', 'tick', 'reason',
  ];
  const progressField = hasProgressTransferField(options);
  if (progressField !== null) {
    return refusal(SESSION_CODES.PROGRESS_TRANSFER_REFUSED, `PROGRESS_FIELD:${progressField}`, {
      field: progressField,
    });
  }
  const unknown = rejectUnknownFields(options, allowed, 'options');
  if (unknown) return refusal(SESSION_CODES.PROFILE_COPY_FAILED, unknown);
  const sourceKind = options.sourceSessionKind ?? SESSION_KINDS.ACADEMY;
  const targetKind = options.targetSessionKind ?? SESSION_KINDS.CHAOS;
  if (!validSessionKind(sourceKind) || !validSessionKind(targetKind)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND');
  }
  if (sourceKind !== SESSION_KINDS.ACADEMY || targetKind !== SESSION_KINDS.CHAOS) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'ONLY_ACADEMY_TO_CHAOS_PROFILE_COPY', {
      sourceSessionKind: sourceKind,
      targetSessionKind: targetKind,
    });
  }
  const sourceStore = options.sourceStore;
  const targetStore = options.targetStore;
  for (const [label, store] of [['sourceStore', sourceStore], ['targetStore', targetStore]]) {
    if (!store || typeof store !== 'object'
      || typeof store.getVersion !== 'function'
      || typeof store.listVersions !== 'function'
      || typeof store.createBase !== 'function') {
      return refusal(SESSION_CODES.PROFILE_COPY_FAILED, `INVALID_${label}`);
    }
  }
  if (!isBoundedId(options.sessionId)) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'INVALID_SESSION_ID');
  }
  if (!isBoundedId(options.sourceProfileId)) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'INVALID_SOURCE_PROFILE_ID');
  }
  let sourceVersionId = options.sourceVersionId;
  if (sourceVersionId === undefined || sourceVersionId === null) {
    const versions = sourceStore.listVersions(options.sourceProfileId);
    sourceVersionId = versions.length > 0 ? versions[versions.length - 1].versionId : null;
  }
  if (!isBoundedId(sourceVersionId)) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'INVALID_SOURCE_VERSION_ID');
  }
  const sourceVersion = sourceStore.getVersion(sourceVersionId);
  if (!sourceVersion || sourceVersion.profileId !== options.sourceProfileId) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'SOURCE_VERSION_NOT_FOUND', {
      sourceProfileId: options.sourceProfileId,
      sourceVersionId,
    });
  }
  const sourceCheck = verifyProfileVersionChecksum(sourceVersion);
  if (!sourceCheck.ok) {
    return refusal(SESSION_CODES.CHECKSUM_MISMATCH, sourceCheck.reason ?? 'SOURCE_CHECKSUM_MISMATCH');
  }
  let sourceCanonical;
  try {
    sourceCanonical = canonicalCheckpointJSON(sourceVersion);
  } catch {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'SOURCE_NOT_JSON');
  }
  const targetProfileId = options.targetProfileId ?? deriveChaosProfileId(options.sessionId);
  if (!isBoundedId(targetProfileId)) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'INVALID_TARGET_PROFILE_ID');
  }
  if (targetProfileId === options.sourceProfileId
    || targetStore.listVersions(targetProfileId).length > 0) {
    return refusal(SESSION_CODES.PROFILE_COPY_TARGET_EXISTS, 'TARGET_PROFILE_ALREADY_EXISTS', {
      targetProfileId,
    });
  }
  const targetVersionId = options.targetVersionId ?? deriveChaosVersionId(targetProfileId);
  if (!isBoundedId(targetVersionId) || targetStore.getVersion(targetVersionId) !== null) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'INVALID_TARGET_VERSION_ID', { targetVersionId });
  }
  if (options.tick !== undefined && !isNonNegativeSafeInteger(options.tick)) {
    return refusal(SESSION_CODES.INVALID_TICK, 'INVALID_TICK');
  }
  const reason = options.reason ?? 'SESSION_COPY';
  if (!isBoundedId(reason, 512)) return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'INVALID_REASON');
  let parameters;
  try {
    parameters = cloneJSON(sourceVersion.parameters);
  } catch {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'INVALID_SOURCE_PARAMETERS');
  }
  let created;
  try {
    created = targetStore.createBase({
      profileId: targetProfileId,
      versionId: targetVersionId,
      parameters,
      reason,
      origin: PROFILE_VALUE_ORIGINS.BASE,
      sourceSegmentIds: [],
      sourceInterventionIds: [],
      ...(options.tick !== undefined ? { createdTick: options.tick } : {}),
    });
  } catch (error) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'STORE_THREW', {
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    });
  }
  if (!created || created.ok !== true || created.created !== true) {
    return refusal(created?.code ?? SESSION_CODES.PROFILE_COPY_FAILED, created?.reason ?? 'STORE_REJECTED', {
      storeCode: created?.code ?? null,
    });
  }
  const copyVersion = created.version;
  const copyCheck = verifyProfileVersionChecksum(copyVersion);
  if (!copyCheck.ok) {
    return refusal(SESSION_CODES.CHECKSUM_MISMATCH, 'COPY_CHECKSUM_INVALID');
  }
  if (copyVersion.provenance.origin !== PROFILE_VALUE_ORIGINS.BASE
    || copyVersion.sourceCategory !== 'BASE'
    || copyVersion.parentVersionId !== null
    || copyVersion.depth !== 0
    || copyVersion.sourceSegmentIds.length !== 0
    || copyVersion.sourceInterventionIds.length !== 0) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'COPY_PROVENANCE_INVALID');
  }
  // The source record must remain byte-identical.
  const sourceAfter = sourceStore.getVersion(sourceVersionId);
  if (!sourceAfter || canonicalCheckpointJSON(sourceAfter) !== sourceCanonical) {
    return refusal(SESSION_CODES.PROFILE_COPY_FAILED, 'SOURCE_MUTATED');
  }
  return deepFreeze({
    ok: true,
    status: SESSION_CODES.COPIED,
    code: null,
    reason: null,
    sessionId: options.sessionId,
    sourceSessionKind: sourceKind,
    targetSessionKind: targetKind,
    profileId: targetProfileId,
    versionId: copyVersion.versionId,
    version: copyVersion,
    checksum: copyVersion.checksum,
    source: {
      profileId: sourceVersion.profileId,
      versionId: sourceVersion.versionId,
      checksum: sourceVersion.checksum,
      sourceCategory: sourceVersion.sourceCategory,
      canonicalBytes: sourceCanonical.length,
    },
    provenance: {
      origin: copyVersion.provenance.origin,
      reason: copyVersion.provenance.reason,
      copiedFromProfileId: sourceVersion.profileId,
      copiedFromVersionId: sourceVersion.versionId,
      copiedFromChecksum: sourceVersion.checksum,
    },
    progressTransferred: false,
    sourceSegmentsTransferred: 0,
    segmentsCopied: 0,
    telemetryCopied: 0,
    dailyCopied: false,
    xpCopied: 0,
    economyCopied: false,
    recordsCopied: 0,
    rewardsCopied: 0,
    unlocksCopied: 0,
  });
}

export const copyProfileToChaos = copyProfileForSession;

/**
 * Explicit style copy CHAOS -> ACADEMY. Validates the source version/checksum
 * and creates a new Academy version through the real `learningEpoch` barrier
 * (`barrier.importProfile` pending -> committed at `tick + 1`). Any progress
 * field is refused `PROGRESS_TRANSFER_REFUSED`; any other direction/attempt
 * is `PROMOTION_REFUSED`; zero progress/daily/XP/campaign/checkpoint/record/
 * unlock counters are transferred.
 */
export function transferStyleToAcademy(options = {}) {
  if (!isPlainObject(options)) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'OPTIONS_NOT_PLAIN');
  }
  const allowed = [
    'sourceStore', 'targetStore', 'sourceSessionKind', 'targetSessionKind',
    'sourceProfileId', 'sourceVersionId', 'targetProfileId', 'parentVersionId',
    'targetVersionId', 'barrier', 'tick', 'reason',
  ];
  const progressField = hasProgressTransferField(options);
  if (progressField !== null) {
    return refusal(SESSION_CODES.PROGRESS_TRANSFER_REFUSED, `PROGRESS_FIELD:${progressField}`, {
      field: progressField,
    });
  }
  const unknown = rejectUnknownFields(options, allowed, 'options');
  if (unknown) return refusal(SESSION_CODES.PROMOTION_REFUSED, unknown);
  const sourceKind = options.sourceSessionKind ?? SESSION_KINDS.CHAOS;
  const targetKind = options.targetSessionKind ?? SESSION_KINDS.ACADEMY;
  if (!validSessionKind(sourceKind) || !validSessionKind(targetKind)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND');
  }
  if (sourceKind !== SESSION_KINDS.CHAOS || targetKind !== SESSION_KINDS.ACADEMY) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'ONLY_CHAOS_TO_ACADEMY_STYLE_COPY', {
      sourceSessionKind: sourceKind,
      targetSessionKind: targetKind,
    });
  }
  const barrier = options.barrier;
  if (!barrier || typeof barrier !== 'object'
    || typeof barrier.importProfile !== 'function'
    || typeof barrier.getState !== 'function') {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'BARRIER_REQUIRED');
  }
  const sourceStore = options.sourceStore ?? options.targetStore;
  const targetStore = options.targetStore ?? options.sourceStore;
  for (const [label, store] of [['sourceStore', sourceStore], ['targetStore', targetStore]]) {
    if (!store || typeof store.getVersion !== 'function' || typeof store.listVersions !== 'function') {
      return refusal(SESSION_CODES.PROMOTION_REFUSED, `INVALID_${label}`);
    }
  }
  if (!isNonNegativeSafeInteger(options.tick)) {
    return refusal(SESSION_CODES.INVALID_TICK, 'INVALID_TICK');
  }
  if (!isBoundedId(options.sourceProfileId) || !isBoundedId(options.sourceVersionId)
    || !isBoundedId(options.targetProfileId)) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'INVALID_PROFILE_IDENTITY');
  }
  if (options.sourceProfileId === options.targetProfileId) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'SOURCE_AND_TARGET_PROFILE_MUST_DIFFER');
  }
  const sourceVersion = sourceStore.getVersion(options.sourceVersionId);
  if (!sourceVersion || sourceVersion.profileId !== options.sourceProfileId) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'SOURCE_VERSION_NOT_FOUND');
  }
  const sourceCheck = verifyProfileVersionChecksum(sourceVersion);
  if (!sourceCheck.ok) {
    return refusal(SESSION_CODES.CHECKSUM_MISMATCH, sourceCheck.reason ?? 'SOURCE_CHECKSUM_MISMATCH');
  }
  let sourceCanonical;
  try {
    sourceCanonical = canonicalCheckpointJSON(sourceVersion);
  } catch {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'SOURCE_NOT_JSON');
  }
  let barrierState;
  try {
    barrierState = barrier.getState();
  } catch (error) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'BARRIER_STATE_UNAVAILABLE', {
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    });
  }
  if (!isPlainObject(barrierState) || barrierState.profileId !== options.targetProfileId) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'TARGET_PROFILE_DOES_NOT_MATCH_BARRIER', {
      barrierProfileId: isPlainObject(barrierState) ? barrierState.profileId ?? null : null,
      targetProfileId: options.targetProfileId,
    });
  }
  const parentVersionId = options.parentVersionId
    ?? barrierState.activeVersionId
    ?? barrierState.baseVersionId;
  if (!isBoundedId(parentVersionId)) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'PARENT_VERSION_REQUIRED');
  }
  const parent = targetStore.getVersion(parentVersionId);
  if (!parent || parent.profileId !== options.targetProfileId) {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'PARENT_VERSION_NOT_FOUND', { parentVersionId });
  }
  const reason = options.reason ?? 'STYLE_COPY_CHAOS';
  if (!isBoundedId(reason, 512)) return refusal(SESSION_CODES.PROMOTION_REFUSED, 'INVALID_REASON');
  let parameters;
  try {
    parameters = cloneJSON(sourceVersion.parameters);
  } catch {
    return refusal(SESSION_CODES.PROFILE_SOURCE_INVALID, 'INVALID_SOURCE_PARAMETERS');
  }
  const request = {
    tick: options.tick,
    profileId: options.targetProfileId,
    parentVersionId,
    parameters,
    origin: PROFILE_VALUE_ORIGINS.IMPORTED,
    reason,
    ...(options.targetVersionId !== undefined ? { versionId: options.targetVersionId } : {}),
  };
  let result;
  try {
    result = barrier.importProfile(request);
  } catch (error) {
    return refusal(error?.reason ?? SESSION_CODES.PROMOTION_REFUSED, 'BARRIER_REJECTED', {
      detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
    });
  }
  const transfer = {
    type: 'STYLE_COPY',
    sourceSessionKind: sourceKind,
    targetSessionKind: targetKind,
    sourceProfileId: options.sourceProfileId,
    sourceVersionId: options.sourceVersionId,
    sourceChecksum: sourceVersion.checksum,
    sourceCanonicalBytes: sourceCanonical.length,
    targetProfileId: options.targetProfileId,
    progressTransferred: false,
    xpTransferred: 0,
    dailyTransferred: 0,
    campaignTransferred: 0,
    checkpointsTransferred: 0,
    recordsTransferred: 0,
    unlocksTransferred: 0,
    segmentsTransferred: 0,
    rewardsTransferred: 0,
    telemetryTransferred: 0,
    economyTransferred: 0,
  };
  if (!result || typeof result !== 'object') {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'BARRIER_EMPTY_RESULT');
  }
  const sourceAfter = sourceStore.getVersion(options.sourceVersionId);
  if (!sourceAfter || canonicalCheckpointJSON(sourceAfter) !== sourceCanonical) {
    return refusal(SESSION_CODES.PROMOTION_REFUSED, 'SOURCE_MUTATED');
  }
  // Only a real barrier commit may report no progress calls; barriers are
  // pure profile contracts by construction.
  return deepFreeze({
    ...result,
    transfer,
  });
}

/* -------------------------------------------------------------------------- */
/* Session checkpoint validation (real checkpoint contract + decor binding)    */
/* -------------------------------------------------------------------------- */

/**
 * Validate a checkpoint record against a session descriptor using the real
 * `validateCheckpointRecord` plus decor binding checks. Both session kinds use
 * the same contract.
 */
export function validateSessionCheckpointRecord(recordInput, session, options = {}) {
  if (!isPlainObject(session)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'SESSION_NOT_PLAIN');
  }
  if (!validSessionKind(session.sessionKind)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND');
  }
  if (!isBoundedId(session.sessionId)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_ID');
  }
  if (!isPlainObject(options)) return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_OPTIONS');
  const sessionKind = session.sessionKind;
  const sessionId = session.sessionId;
  const playerId = session.playerId ?? options.playerId;
  const expectedWorldEpoch = session.worldEpoch;
  const decorValidator = (slotValue, context) => {
    if (slotValue === null || slotValue === undefined) return { ok: true };
    const record = context && isPlainObject(context.record) ? context.record : null;
    const expected = {
      sessionId: record ? record.sessionId : sessionId,
      sessionKind: record ? record.sessionKind : sessionKind,
      worldEpoch: record ? record.worldEpoch : expectedWorldEpoch,
    };
    const checked = validateDecorSnapshot(slotValue, expected);
    return checked.ok ? { ok: true } : { ok: false, code: checked.code, reason: checked.reason };
  };
  const slotValidators = {
    ...(isPlainObject(options.slotValidators) ? options.slotValidators : {}),
    decor: decorValidator,
  };
  const validated = validateCheckpointRecord(recordInput, {
    expectedSessionId: sessionId,
    expectedSessionKind: sessionKind,
    ...(playerId !== undefined ? { expectedPlayerId: playerId } : {}),
    ...(session.profileId !== undefined ? { expectedProfileId: session.profileId } : {}),
    ...(options.expectedLearningEpoch !== undefined
      ? { expectedLearningEpoch: options.expectedLearningEpoch }
      : {}),
    ...(options.expectedVersions !== undefined ? { expectedVersions: options.expectedVersions } : {}),
    slotValidators,
  });
  if (validated.ok !== true) {
    const nested = validated.nested;
    if (isPlainObject(nested) && nested.code === SESSION_CODES.DECOR_SESSION_MISMATCH) {
      return refusal(SESSION_CODES.DECOR_SESSION_MISMATCH, nested.reason ?? 'DECOR_SESSION_MISMATCH', {
        slot: 'decor',
        nested,
        cause: validated.code ?? null,
      });
    }
    return validated;
  }
  if (options.expectedActiveVersionId !== undefined
    && validated.record.activeVersionId !== options.expectedActiveVersionId) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'ACTIVE_VERSION_MISMATCH', {
      expectedActiveVersionId: options.expectedActiveVersionId,
      actualActiveVersionId: validated.record.activeVersionId,
    });
  }
  return validated;
}

/* -------------------------------------------------------------------------- */
/* Job late-result validation                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Validate a job/late result against a session marker identity and epochs.
 * Foreign session/kind -> FOREIGN_SESSION; stale world/learning epoch or
 * invalidated job id -> STALE_EPOCH/INVALIDATED_JOB; all are `LATE_RESULT`.
 */
export function validateSessionJobResult(jobInput, session, invalidatedJobIds = null) {
  if (!isPlainObject(jobInput)) {
    return refusal(SESSION_CODES.INVALID_JOB, 'JOB_NOT_PLAIN');
  }
  if (!isPlainObject(session)) {
    return refusal(SESSION_CODES.INVALID_SESSION, 'SESSION_NOT_PLAIN');
  }
  if (!isBoundedId(jobInput.sessionId) || !validSessionKind(jobInput.sessionKind)
    || !isNonNegativeSafeInteger(jobInput.worldEpoch)
    || !isNonNegativeSafeInteger(jobInput.learningEpoch)) {
    return refusal(SESSION_CODES.INVALID_JOB, 'INVALID_JOB_IDENTITY');
  }
  if (jobInput.sessionId !== session.sessionId || jobInput.sessionKind !== session.sessionKind) {
    return refusal(SESSION_CODES.LATE_RESULT, 'FOREIGN_SESSION', {
      jobId: typeof jobInput.jobId === 'string' ? jobInput.jobId : null,
      expectedSessionId: session.sessionId,
      expectedSessionKind: session.sessionKind,
      actualSessionId: jobInput.sessionId,
      actualSessionKind: jobInput.sessionKind,
      late: true,
    });
  }
  if (jobInput.worldEpoch !== session.worldEpoch
    || jobInput.learningEpoch !== session.learningEpoch) {
    return refusal(SESSION_CODES.LATE_RESULT, 'STALE_EPOCH', {
      jobId: typeof jobInput.jobId === 'string' ? jobInput.jobId : null,
      expectedWorldEpoch: session.worldEpoch,
      actualWorldEpoch: jobInput.worldEpoch,
      expectedLearningEpoch: session.learningEpoch,
      actualLearningEpoch: jobInput.learningEpoch,
      late: true,
    });
  }
  // Epoch mismatch takes precedence over the invalidated-id registry: the
  // late-result order checks sessionId/sessionKind then epochs.
  if (invalidatedJobIds && typeof invalidatedJobIds.has === 'function'
    && typeof jobInput.jobId === 'string' && invalidatedJobIds.has(jobInput.jobId)) {
    return refusal(SESSION_CODES.LATE_RESULT, 'INVALIDATED_JOB', {
      jobId: jobInput.jobId,
      sessionId: session.sessionId,
      sessionKind: session.sessionKind,
      late: true,
    });
  }
  return deepFreeze({
    ok: true,
    status: 'ACCEPTED',
    code: null,
    reason: null,
    accepted: true,
    late: false,
    jobId: typeof jobInput.jobId === 'string' ? jobInput.jobId : null,
    sessionId: session.sessionId,
    sessionKind: session.sessionKind,
    worldEpoch: session.worldEpoch,
    learningEpoch: session.learningEpoch,
  });
}

/* -------------------------------------------------------------------------- */
/* Session coordinator: one live world, checkpoint-committed switches          */
/* -------------------------------------------------------------------------- */

const COORDINATOR_OPTIONS = [
  'repository', 'playerId', 'versions', 'protectedFactsRegistry',
  'sessions', 'slotValidators', 'initialActiveKind',
];

function normalizeSessionDefinition(kind, raw) {
  if (!isPlainObject(raw)) throw new TypeError(`sessions.${kind} must be a plain object`);
  if (raw.sessionKind !== undefined && raw.sessionKind !== kind) {
    throw new TypeError(`sessions.${kind}.sessionKind must equal ${kind}`);
  }
  if (!isBoundedId(raw.sessionId)) throw new TypeError(`sessions.${kind}.sessionId must be a bounded identifier`);
  if (!isBoundedId(raw.profileId)) throw new TypeError(`sessions.${kind}.profileId must be a bounded identifier`);
  if (!isBoundedId(raw.activeVersionId)) {
    throw new TypeError(`sessions.${kind}.activeVersionId must be a bounded identifier`);
  }
  if (typeof raw.captureSlots !== 'function') {
    throw new TypeError(`sessions.${kind}.captureSlots must be a function`);
  }
  if (raw.restoreSlot !== undefined && typeof raw.restoreSlot !== 'function') {
    throw new TypeError(`sessions.${kind}.restoreSlot must be a function`);
  }
  if (raw.closeSegment !== undefined && typeof raw.closeSegment !== 'function') {
    throw new TypeError(`sessions.${kind}.closeSegment must be a function`);
  }
  if (raw.reopenSegment !== undefined && typeof raw.reopenSegment !== 'function') {
    throw new TypeError(`sessions.${kind}.reopenSegment must be a function`);
  }
  if (raw.invalidateJobs !== undefined && typeof raw.invalidateJobs !== 'function') {
    throw new TypeError(`sessions.${kind}.invalidateJobs must be a function`);
  }
  if (raw.listJobs !== undefined && typeof raw.listJobs !== 'function') {
    throw new TypeError(`sessions.${kind}.listJobs must be a function`);
  }
  if (raw.launch !== undefined && typeof raw.launch !== 'function') {
    throw new TypeError(`sessions.${kind}.launch must be a function`);
  }
  if (raw.fingerprint !== undefined && typeof raw.fingerprint !== 'function') {
    throw new TypeError(`sessions.${kind}.fingerprint must be a function`);
  }
  const worldEpoch = raw.worldEpoch ?? 0;
  const learningEpoch = raw.learningEpoch ?? 0;
  const economyEpoch = raw.economyEpoch ?? 0;
  const tick = raw.tick ?? 0;
  if (!isNonNegativeSafeInteger(worldEpoch)) throw new TypeError(`sessions.${kind}.worldEpoch must be a non-negative integer`);
  if (!isNonNegativeSafeInteger(learningEpoch)) throw new TypeError(`sessions.${kind}.learningEpoch must be a non-negative integer`);
  if (!isNonNegativeSafeInteger(economyEpoch)) throw new TypeError(`sessions.${kind}.economyEpoch must be a non-negative integer`);
  if (!isNonNegativeSafeInteger(tick)) throw new TypeError(`sessions.${kind}.tick must be a non-negative integer`);
  return {
    def: raw,
    kind,
    sessionId: raw.sessionId,
    profileId: raw.profileId,
    activeVersionId: raw.activeVersionId,
    worldEpoch,
    learningEpoch,
    economyEpoch,
    tick,
  };
}

/**
 * Create the single-active-world session coordinator over the injected
 * repository. The coordinator composes the real checkpoint service; sessions
 * provide their own real domain capture/restore adapters.
 */
export function createSessionCoordinator(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createSessionCoordinator options must be a plain object');
  const unknown = rejectUnknownFields(options, COORDINATOR_OPTIONS, 'options');
  if (unknown) throw new TypeError(`unknown createSessionCoordinator option "${unknown}"`);
  const repository = options.repository;
  if (!repository || typeof repository !== 'object'
    || typeof repository.get !== 'function'
    || typeof repository.getAll !== 'function'
    || typeof repository.runTransaction !== 'function') {
    throw new TypeError('repository port must provide get, getAll and runTransaction');
  }
  if (!isBoundedId(options.playerId)) throw new TypeError('playerId must be a bounded identifier');
  if (!isPlainObject(options.sessions)) throw new TypeError('sessions must be a plain object');
  const sessionKeys = Object.keys(options.sessions);
  if (sessionKeys.length !== 2 || !SESSION_KIND_LIST.every((kind) => hasOwn(options.sessions, kind))) {
    throw new TypeError('sessions must define both ACADEMY and CHAOS');
  }
  const states = {};
  for (const kind of SESSION_KIND_LIST) {
    states[kind] = normalizeSessionDefinition(kind, options.sessions[kind]);
  }
  if (states.ACADEMY.sessionId === states.CHAOS.sessionId) {
    throw new RangeError('sessions ACADEMY and CHAOS must not share the same sessionId');
  }
  const versions = options.versions ?? CHECKPOINT_DEFAULT_VERSIONS;
  if (!isPlainObject(versions)) throw new TypeError('versions must be a plain object');
  const initialActiveKind = options.initialActiveKind ?? SESSION_KINDS.ACADEMY;
  if (!validSessionKind(initialActiveKind)) throw new TypeError('initialActiveKind must be ACADEMY or CHAOS');
  if (options.slotValidators !== undefined && !isPlainObject(options.slotValidators)) {
    throw new TypeError('slotValidators must be a plain object');
  }

  let activeKind = initialActiveKind;
  let launchState = { ...SESSION_SWITCH_LAUNCH };
  let switching = false;
  let transitionCount = 0;
  let lastSwitch = null;
  let activeCapture = null;
  const decorBySession = { ACADEMY: null, CHAOS: null };
  const invalidatedJobIds = new Set();
  const invalidatedJobOrder = [];
  const invalidationLog = [];

  function writeContext(kind) {
    const state = states[kind];
    return {
      sessionId: state.sessionId,
      sessionKind: kind,
      playerId: options.playerId,
      profileId: state.profileId,
      activeVersionId: state.activeVersionId,
      worldEpoch: state.worldEpoch,
      learningEpoch: state.learningEpoch,
      economyEpoch: state.economyEpoch,
      versions: cloneJSON(versions),
    };
  }

  function sessionMarker(kind) {
    const state = states[kind];
    return {
      sessionId: state.sessionId,
      sessionKind: kind,
      playerId: options.playerId,
      profileId: state.profileId,
      activeVersionId: state.activeVersionId,
      worldEpoch: state.worldEpoch,
      learningEpoch: state.learningEpoch,
      economyEpoch: state.economyEpoch,
      tick: state.tick,
    };
  }

  function captureSlotsForSlot(tick, context, slot) {
    if (!isPlainObject(context) || !validSessionKind(context.sessionKind)) {
      throw new Error('invalid capture context');
    }
    if (activeCapture && activeCapture.kind === context.sessionKind && activeCapture.tick === tick) {
      if (activeCapture.slots === null) {
        const raw = states[context.sessionKind].def.captureSlots(tick, context);
        if (!isPlainObject(raw)) throw new Error('captureSlots must return a plain object');
        activeCapture.slots = raw;
      }
      const value = activeCapture.slots[slot];
      return value === undefined ? null : value;
    }
    const raw = states[context.sessionKind].def.captureSlots(tick, context);
    if (!isPlainObject(raw)) throw new Error('captureSlots must return a plain object');
    const value = raw[slot];
    return value === undefined ? null : value;
  }

  const adapters = CHECKPOINT_SLOT_NAMES.map((slot) => ({
    slot,
    capture: ({ tick, context }) => captureSlotsForSlot(tick, context, slot),
    restore: (snapshot, restoreContext) => {
      const kind = restoreContext && restoreContext.sessionKind;
      if (!validSessionKind(kind)) return { ok: false, code: SESSION_CODES.INVALID_SESSION, reason: 'INVALID_RESTORE_SESSION_KIND' };
      const def = states[kind].def;
      if (typeof def.restoreSlot !== 'function') return { ok: true };
      const outcome = def.restoreSlot(slot, snapshot, restoreContext);
      if (outcome === undefined || outcome === null) return { ok: true };
      if (typeof outcome.then === 'function') return outcome;
      if (outcome === true) return { ok: true };
      if (outcome === false) return { ok: false, code: SESSION_CODES.RESTORE_FAILED, reason: 'RESTORE_REFUSED' };
      if (isPlainObject(outcome)) return outcome;
      return { ok: true };
    },
  }));

  const decorSlotValidator = (slotValue, context) => {
    if (slotValue === null || slotValue === undefined) return { ok: true };
    const record = context && isPlainObject(context.record) ? context.record : null;
    if (!record) return { ok: false, code: SESSION_CODES.INVALID_DECOR, reason: 'MISSING_RECORD_CONTEXT' };
    const checked = validateDecorSnapshot(slotValue, {
      sessionId: record.sessionId,
      sessionKind: record.sessionKind,
      worldEpoch: record.worldEpoch,
    });
    return checked.ok ? { ok: true } : { ok: false, code: checked.code, reason: checked.reason };
  };

  const slotValidators = {
    ...(isPlainObject(options.slotValidators) ? options.slotValidators : {}),
    decor: decorSlotValidator,
  };

  const checkpointService = createCheckpointService({
    repository,
    getContext: () => writeContext(activeKind),
    versions,
    domainAdapters: adapters,
    slotValidators,
    ...(options.protectedFactsRegistry !== undefined
      ? { protectedFactsRegistry: options.protectedFactsRegistry }
      : {}),
  });

  function markInvalidated(ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids) {
      if (!isBoundedId(id) || invalidatedJobIds.has(id)) continue;
      invalidatedJobIds.add(id);
      invalidatedJobOrder.push(id);
      while (invalidatedJobOrder.length > SESSION_LIMITS.maxInvalidatedJobIds) {
        const removed = invalidatedJobOrder.shift();
        invalidatedJobIds.delete(removed);
      }
    }
  }

  function summarizeInvalidation(raw) {
    if (!isPlainObject(raw)) return { ok: true, cancelled: 0, invalidatedJobIds: [] };
    const rawIds = Array.isArray(raw.invalidatedJobIds)
      ? raw.invalidatedJobIds
      : (Array.isArray(raw.cancelledJobs) ? raw.cancelledJobs : []);
    const ids = [];
    for (const entry of rawIds) {
      const id = typeof entry === 'string' ? entry : (isPlainObject(entry) ? entry.jobId ?? entry.jobKey ?? null : null);
      if (isBoundedId(id)) ids.push(id);
    }
    const cancelled = isNonNegativeSafeInteger(raw.cancelled)
      ? raw.cancelled
      : (isNonNegativeSafeInteger(raw.cancelledJobs) ? raw.cancelledJobs : ids.length);
    return { ok: raw.ok !== false, cancelled, invalidatedJobIds: Object.freeze(ids) };
  }

  function guardFailure(reason, cause, extra = {}) {
    return deepFreeze({
      ok: false,
      status: SESSION_CODES.SAVE_FAILED,
      code: SESSION_CODES.SAVE_FAILED,
      reason,
      cause: cause ?? null,
      committed: false,
      rolledBack: true,
      wroteCheckpoint: false,
      activeSessionKind: activeKind,
      activeSessionId: states[activeKind].sessionId,
      ...extra,
    });
  }

  async function switchSession(targetKindInput, switchOptions = {}) {
    if (!isPlainObject(switchOptions)) {
      return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SWITCH_OPTIONS');
    }
    const unknownSwitch = rejectUnknownFields(switchOptions, ['tick', 'atBoundary', 'crashAt'], 'options');
    if (unknownSwitch) return refusal(SESSION_CODES.INVALID_SESSION, unknownSwitch);
    if (!validSessionKind(targetKindInput)) {
      return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_TARGET_SESSION_KIND');
    }
    const tick = switchOptions.tick;
    if (!isNonNegativeSafeInteger(tick)) {
      return refusal(SESSION_CODES.INVALID_TICK, 'INVALID_TICK');
    }
    if (switchOptions.atBoundary === false) {
      return refusal(SESSION_CODES.TICK_NOT_BOUNDARY, 'TICK_NOT_BOUNDARY');
    }
    if (switching) {
      return refusal(SESSION_CODES.SWITCH_IN_PROGRESS, 'SWITCH_IN_PROGRESS', {
        activeSessionKind: activeKind,
      });
    }
    if (targetKindInput === activeKind) {
      return deepFreeze({
        ok: true,
        status: SESSION_CODES.ALREADY_ACTIVE,
        code: SESSION_CODES.ALREADY_ACTIVE,
        switched: false,
        previousSessionKind: activeKind,
        activeSessionKind: activeKind,
        activeSessionId: states[activeKind].sessionId,
        launch: { ...launchState },
        checkpoint: null,
        transitions: transitionCount,
      });
    }
    switching = true;
    const currentKind = activeKind;
    const targetKind = targetKindInput;
    const currentState = states[currentKind];
    const targetState = states[targetKind];
    const beforeCurrent = {
      worldEpoch: currentState.worldEpoch,
      learningEpoch: currentState.learningEpoch,
      economyEpoch: currentState.economyEpoch,
      tick: currentState.tick,
      profileId: currentState.profileId,
      activeVersionId: currentState.activeVersionId,
    };
    const beforeTarget = {
      worldEpoch: targetState.worldEpoch,
      learningEpoch: targetState.learningEpoch,
      economyEpoch: targetState.economyEpoch,
      tick: targetState.tick,
      profileId: targetState.profileId,
      activeVersionId: targetState.activeVersionId,
    };
    const beforeLaunch = { ...launchState };
    const beforeDecor = { ...decorBySession };

    // Preflight target checkpoint read (no writes): reject foreign/corrupt
    // target state before closing the current segment or advancing epochs.
    let targetLoad;
    try {
      targetLoad = await checkpointService.loadLatest({
        sessionId: targetState.sessionId,
        sessionKind: targetKind,
        playerId: options.playerId,
        expectedProfileId: targetState.profileId,
        currentTick: tick,
      });
    } catch (error) {
      switching = false;
      return guardFailure('TARGET_PREFLIGHT_FAILED', error?.code ?? 'READ_FAILED', {
        targetSessionKind: targetKind,
      });
    }
    const targetHasCheckpoint = targetLoad.ok === true && targetLoad.status === 'VALID';
    if (!targetHasCheckpoint
      && !(targetLoad.status === 'EMPTY' || targetLoad.reason === 'EMPTY' || targetLoad.code === 'NO_CHECKPOINT')) {
      switching = false;
      return guardFailure('TARGET_CHECKPOINT_INVALID', targetLoad.code ?? 'CHECKPOINT_INVALID', {
        targetSessionKind: targetKind,
      });
    }

    // Close current segment; keep an undo hook for rollback.
    let closeReceipt = null;
    let undoClose = null;
    if (typeof currentState.def.closeSegment === 'function') {
      let closed;
      try {
        closed = currentState.def.closeSegment(tick, 'SESSION_SWITCH');
      } catch (error) {
        switching = false;
        return guardFailure('SEGMENT_CLOSE_FAILED', error?.code ?? 'SEGMENT_CLOSE_THREW');
      }
      if (closed === false || (isPlainObject(closed) && closed.ok === false)) {
        switching = false;
        return guardFailure('SEGMENT_CLOSE_FAILED', isPlainObject(closed) ? closed.reason ?? closed.code ?? null : null);
      }
      closeReceipt = closed;
      if (isPlainObject(closed) && typeof closed.undo === 'function') undoClose = closed.undo;
    }

    const restoreEpochs = () => {
      currentState.worldEpoch = beforeCurrent.worldEpoch;
      currentState.learningEpoch = beforeCurrent.learningEpoch;
      currentState.economyEpoch = beforeCurrent.economyEpoch;
      currentState.tick = beforeCurrent.tick;
      currentState.profileId = beforeCurrent.profileId;
      currentState.activeVersionId = beforeCurrent.activeVersionId;
      targetState.worldEpoch = beforeTarget.worldEpoch;
      targetState.learningEpoch = beforeTarget.learningEpoch;
      targetState.economyEpoch = beforeTarget.economyEpoch;
      targetState.tick = beforeTarget.tick;
      targetState.profileId = beforeTarget.profileId;
      targetState.activeVersionId = beforeTarget.activeVersionId;
      launchState = { ...beforeLaunch };
      decorBySession.ACADEMY = beforeDecor.ACADEMY;
      decorBySession.CHAOS = beforeDecor.CHAOS;
    };
    const undoClosedSegment = () => {
      if (typeof undoClose === 'function') {
        try { undoClose(); return { ok: true, method: 'undo' }; } catch (error) {
          return { ok: false, method: 'undo', detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null };
        }
      }
      if (typeof currentState.def.reopenSegment === 'function') {
        try {
          const reopened = currentState.def.reopenSegment(closeReceipt, tick);
          return { ok: reopened !== false && !(isPlainObject(reopened) && reopened.ok === false), method: 'reopenSegment' };
        } catch (error) {
          return { ok: false, method: 'reopenSegment', detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null };
        }
      }
      return { ok: true, method: 'none' };
    };

    // Advance the leaving session's world/learning epochs before capture so
    // the committed checkpoint marker invalidates old-epoch/session jobs.
    currentState.worldEpoch = beforeCurrent.worldEpoch + 1;
    currentState.learningEpoch = beforeCurrent.learningEpoch + 1;
    currentState.tick = tick;

    let capture;
    try {
      activeCapture = { kind: currentKind, tick, slots: null };
      capture = checkpointService.captureAtTick(tick, {
        context: writeContext(currentKind),
        atBoundary: true,
      });
    } catch (error) {
      capture = {
        ok: false,
        code: SESSION_CODES.SAVE_FAILED,
        reason: error?.code ?? 'CAPTURE_THREW',
      };
    } finally {
      activeCapture = null;
    }
    if (!capture || capture.ok !== true) {
      restoreEpochs();
      const undo = undoClosedSegment();
      switching = false;
      return guardFailure(
        'CHECKPOINT_CAPTURE_FAILED',
        isPlainObject(capture) ? capture.code ?? capture.reason ?? null : null,
        { segmentRestored: undo.ok, undo: undo.method },
      );
    }

    let commit;
    try {
      commit = await checkpointService.commitCapture(capture, {
        // Session switch commits one coherent checkpoint transaction with
        // zero progression-row partial writes; full domain snapshots are
        // inside the checkpoint slots. Normal autosave still uses the
        // progression-before-checkpoint pipeline in checkpoints.js.
        progressRows: [],
        crashAt: switchOptions.crashAt ?? null,
      });
    } catch (error) {
      commit = {
        ok: false,
        status: SESSION_CODES.SAVE_FAILED,
        code: error?.code ?? 'CHECKPOINT_COMMIT_FAILED',
        reason: error?.reason ?? null,
        committed: false,
        durable: false,
      };
    }
    if (!commit || commit.ok !== true || commit.committed !== true) {
      restoreEpochs();
      const undo = undoClosedSegment();
      switching = false;
      return guardFailure(
        'CHECKPOINT_COMMIT_FAILED',
        isPlainObject(commit) ? commit.code ?? commit.reason ?? null : null,
        {
          segmentRestored: undo.ok,
          undo: undo.method,
          generation: capture.generation ?? null,
          checkpointId: capture.checkpointId ?? null,
          causePart: isPlainObject(commit) ? commit.part ?? null : null,
          currentEpochs: {
            worldEpoch: currentState.worldEpoch,
            learningEpoch: currentState.learningEpoch,
            economyEpoch: currentState.economyEpoch,
          },
        },
      );
    }

    // Durable checkpoint row committed. From here on update in-memory state.
    decorBySession[currentKind] = capture.record.snapshot.slots.decor ?? null;

    let invalidation = { ok: true, cancelled: 0, invalidatedJobIds: [] };
    if (typeof currentState.def.invalidateJobs === 'function') {
      let rawInvalidation = null;
      try {
        rawInvalidation = currentState.def.invalidateJobs({
          sessionId: currentState.sessionId,
          sessionKind: currentKind,
          profileId: currentState.profileId,
          previousWorldEpoch: beforeCurrent.worldEpoch,
          previousLearningEpoch: beforeCurrent.learningEpoch,
          worldEpoch: currentState.worldEpoch,
          learningEpoch: currentState.learningEpoch,
          economyEpoch: currentState.economyEpoch,
          tick,
          reason: 'SESSION_SWITCH',
        });
      } catch (error) {
        rawInvalidation = { ok: false, reason: 'INVALIDATE_JOBS_THREW', detail: error?.message ?? null };
      }
      invalidation = summarizeInvalidation(rawInvalidation);
      markInvalidated(invalidation.invalidatedJobIds);
    }
    invalidationLog.push(deepFreeze({
      sessionId: currentState.sessionId,
      sessionKind: currentKind,
      previousWorldEpoch: beforeCurrent.worldEpoch,
      previousLearningEpoch: beforeCurrent.learningEpoch,
      worldEpoch: currentState.worldEpoch,
      learningEpoch: currentState.learningEpoch,
      tick,
      cancelled: invalidation.cancelled,
      invalidatedJobIds: invalidation.invalidatedJobIds,
    }));
    while (invalidationLog.length > SESSION_LIMITS.maxTransitionsAudited) invalidationLog.shift();

    let restoredTarget = false;
    let restoreResult = null;
    if (targetHasCheckpoint) {
      try {
        restoreResult = await checkpointService.restoreLatest({
          sessionId: targetState.sessionId,
          sessionKind: targetKind,
          playerId: options.playerId,
          expectedProfileId: targetState.profileId,
          expectedVersions: versions,
          currentTick: tick,
        });
      } catch (error) {
        restoreResult = {
          ok: false,
          code: error?.code ?? SESSION_CODES.RESTORE_FAILED,
          reason: error?.reason ?? 'TARGET_RESTORE_THREW',
        };
      }
      if (!restoreResult || restoreResult.ok !== true) {
        // Old checkpoint is durable; do not release/switch active world. Keep
        // active marker on the checked current world and report honestly.
        restoreEpochs();
        const undo = undoClosedSegment();
        switching = false;
        return deepFreeze({
          ok: false,
          status: SESSION_CODES.SAVE_FAILED,
          code: SESSION_CODES.SAVE_FAILED,
          reason: 'TARGET_RESTORE_FAILED',
          cause: isPlainObject(restoreResult) ? restoreResult.code ?? restoreResult.reason ?? null : null,
          committed: true,
          wroteCheckpoint: true,
          rolledBack: false,
          segmentRestored: undo.ok,
          checkpointCommittedFor: currentKind,
          activeSessionKind: currentKind,
          activeSessionId: currentState.sessionId,
          targetSessionKind: targetKind,
        });
      }
      restoredTarget = true;
      const record = targetLoad.record;
      targetState.profileId = record.profileId;
      targetState.activeVersionId = record.activeVersionId;
      targetState.worldEpoch = record.worldEpoch;
      targetState.learningEpoch = record.learningEpoch;
      targetState.economyEpoch = record.economyEpoch;
      targetState.tick = record.tick;
      decorBySession[targetKind] = record.snapshot.slots.decor ?? null;
    } else {
      targetState.tick = tick;
    }

    activeKind = targetKind;
    launchState = { ...SESSION_SWITCH_LAUNCH };
    if (typeof targetState.def.launch === 'function') {
      try {
        targetState.def.launch({
          sessionKind: targetKind,
          sessionId: targetState.sessionId,
          tick,
          restored: restoredTarget,
          launch: { ...SESSION_SWITCH_LAUNCH },
          context: writeContext(targetKind),
        });
      } catch {
        // Launch hook is observational over the coordinator launch marker.
      }
    }
    transitionCount += 1;
    const activeEpochs = {
      worldEpoch: targetState.worldEpoch,
      learningEpoch: targetState.learningEpoch,
      economyEpoch: targetState.economyEpoch,
    };
    const result = deepFreeze({
      ok: true,
      status: SESSION_CODES.SWITCHED,
      code: null,
      reason: null,
      switched: true,
      previousSessionKind: currentKind,
      activeSessionKind: targetKind,
      activeSessionId: targetState.sessionId,
      tick,
      launch: { ...SESSION_SWITCH_LAUNCH },
      restoredTarget,
      targetFresh: !targetHasCheckpoint,
      checkpoint: {
        checkpointId: commit.checkpointId,
        checksum: commit.checksum,
        generation: commit.generation,
        tick: commit.tick,
        sessionKind: currentKind,
        sessionId: currentState.sessionId,
        protectedFactsReleased: commit.protectedFactsReleased ?? 0,
      },
      checkpointsCommitted: 1,
      invalidatedJobs: invalidation,
      invalidatedJobIds: invalidation.invalidatedJobIds,
      rewardsReapplied: restoreResult ? restoreResult.rewardsReapplied : 0,
      offlineTicksCredited: restoreResult ? restoreResult.offlineTicksCredited : 0,
      restoredSegments: restoreResult ? restoreResult.recoveredSegmentIds : [],
      leaveEpochs: {
        worldEpoch: currentState.worldEpoch,
        learningEpoch: currentState.learningEpoch,
        economyEpoch: currentState.economyEpoch,
      },
      activeEpochs,
      transitions: transitionCount,
    });
    lastSwitch = result;
    switching = false;
    return result;
  }

  function fingerprint(kind) {
    if (!validSessionKind(kind)) {
      return refusal(SESSION_CODES.INVALID_SESSION, 'INVALID_SESSION_KIND');
    }
    const state = states[kind];
    let value;
    if (typeof state.def.fingerprint === 'function') {
      value = state.def.fingerprint({
        sessionId: state.sessionId,
        sessionKind: kind,
        marker: sessionMarker(kind),
      });
    } else {
      let slots;
      try {
        slots = state.def.captureSlots(state.tick, writeContext(kind));
      } catch (error) {
        return refusal(SESSION_CODES.SAVE_FAILED, 'FINGERPRINT_CAPTURE_FAILED', {
          detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
        });
      }
      if (!isPlainObject(slots)) return refusal(SESSION_CODES.SAVE_FAILED, 'FINGERPRINT_SLOTS_INVALID');
      const picked = {};
      for (const slot of [
        'progress', 'daily', 'campaign', 'challenges', 'missions',
        'economyClock', 'economyTariff', 'economyLedger', 'economyReviews',
        'kpi', 'companyFinance',
      ]) {
        picked[slot] = slots[slot] === undefined ? null : slots[slot];
      }
      value = picked;
    }
    let canonical;
    let digest;
    try {
      canonical = canonicalCheckpointJSON(value);
      digest = checkpointDigest(value);
    } catch {
      return refusal(SESSION_CODES.SAVE_FAILED, 'FINGERPRINT_NOT_JSON');
    }
    return deepFreeze({
      ok: true,
      sessionKind: kind,
      sessionId: state.sessionId,
      digest,
      canonical,
    });
  }

  function acceptJobResult(jobInput) {
    const marker = sessionMarker(activeKind);
    return validateSessionJobResult(jobInput, marker, invalidatedJobIds);
  }

  function readModel() {
    const sessions = {};
    for (const kind of SESSION_KIND_LIST) {
      const state = states[kind];
      sessions[kind] = deepFreeze({
        sessionKind: kind,
        sessionId: state.sessionId,
        playerId: options.playerId,
        profileId: state.profileId,
        activeVersionId: state.activeVersionId,
        worldEpoch: state.worldEpoch,
        learningEpoch: state.learningEpoch,
        economyEpoch: state.economyEpoch,
        tick: state.tick,
        active: kind === activeKind,
        capabilities: SESSION_CAPABILITIES,
        capabilitiesDigest: SESSION_CAPABILITIES_DIGEST,
      });
    }
    return deepFreeze({
      version: SESSIONS_VERSION,
      schemaVersion: SESSIONS_SCHEMA_VERSION,
      activeSessionKind: activeKind,
      activeSessionId: states[activeKind].sessionId,
      sessions,
      launch: { ...launchState },
      switching,
      transitions: transitionCount,
      lastSwitch,
      isolation: {
        singleActiveWorld: true,
        separateSessions: true,
        mergedProgress: false,
      },
    });
  }

  async function audit() {
    let rows;
    try {
      rows = await repository.getAll('checkpoints');
    } catch (error) {
      return refusal(SESSION_CODES.NOT_READY, 'CHECKPOINT_READ_FAILED', {
        detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
      });
    }
    if (!Array.isArray(rows)) rows = [];
    const sessionIdToKind = new Map(SESSION_KIND_LIST.map((kind) => [states[kind].sessionId, kind]));
    const checkpointsBySession = { ACADEMY: 0, CHAOS: 0 };
    const orphanCheckpoints = [];
    const orphanDecor = [];
    for (const row of rows) {
      if (!isPlainObject(row) || typeof row.sessionId !== 'string' || !sessionIdToKind.has(row.sessionId)) {
        orphanCheckpoints.push({
          checkpointId: isPlainObject(row) && typeof row.checkpointId === 'string' ? row.checkpointId : null,
          sessionId: isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : null,
          code: CHECKPOINT_INVALID_CODE,
          reason: 'FOREIGN_SESSION',
        });
        continue;
      }
      const kind = sessionIdToKind.get(row.sessionId);
      const state = states[kind];
      const validated = validateSessionCheckpointRecord(row, {
        sessionId: state.sessionId,
        sessionKind: kind,
        playerId: options.playerId,
        profileId: state.profileId,
        worldEpoch: state.worldEpoch,
      }, {
        expectedVersions: versions,
        slotValidators: isPlainObject(options.slotValidators) ? options.slotValidators : undefined,
      });
      if (validated.ok !== true) {
        orphanCheckpoints.push({
          checkpointId: typeof row.checkpointId === 'string' ? row.checkpointId : null,
          generation: isNumberOrNull(row.generation),
          sessionKind: kind,
          code: validated.code ?? CHECKPOINT_INVALID_CODE,
          reason: validated.reason ?? null,
        });
        continue;
      }
      checkpointsBySession[kind] += 1;
    }
    for (const kind of SESSION_KIND_LIST) {
      const snapshot = decorBySession[kind];
      if (snapshot === null) continue;
      const state = states[kind];
      const checked = validateDecorSnapshot(snapshot, {
        sessionId: state.sessionId,
        sessionKind: kind,
        worldEpoch: state.worldEpoch,
      });
      if (!checked.ok) {
        orphanDecor.push({
          sessionKind: kind,
          sessionId: state.sessionId,
          code: checked.code ?? SESSION_CODES.INVALID_DECOR,
          reason: checked.reason ?? null,
        });
      }
    }
    const orphanJobs = [];
    let jobsChecked = 0;
    for (const kind of SESSION_KIND_LIST) {
      const state = states[kind];
      if (typeof state.def.listJobs !== 'function') continue;
      let jobs;
      try {
        jobs = state.def.listJobs({ sessionId: state.sessionId, sessionKind: kind });
      } catch (error) {
        orphanJobs.push({
          sessionKind: kind,
          sessionId: state.sessionId,
          jobId: null,
          reason: 'JOB_LIST_THREW',
          detail: typeof error?.message === 'string' ? error.message.slice(0, 256) : null,
        });
        continue;
      }
      if (!Array.isArray(jobs)) continue;
      for (const job of jobs) {
        if (!isPlainObject(job)) continue;
        jobsChecked += 1;
        const jobId = typeof job.jobId === 'string' ? job.jobId : (typeof job.jobKey === 'string' ? job.jobKey : null);
        if (job.sessionId !== undefined && job.sessionId !== state.sessionId) {
          orphanJobs.push({
            sessionKind: kind,
            sessionId: state.sessionId,
            jobId,
            reason: 'FOREIGN_SESSION',
            actualSessionId: typeof job.sessionId === 'string' ? job.sessionId : null,
          });
          continue;
        }
        if (job.sessionKind !== undefined && job.sessionKind !== kind) {
          orphanJobs.push({
            sessionKind: kind,
            sessionId: state.sessionId,
            jobId,
            reason: 'FOREIGN_SESSION_KIND',
            actualSessionKind: typeof job.sessionKind === 'string' ? job.sessionKind : null,
          });
          continue;
        }
        const status = typeof job.state === 'string'
          ? job.state
          : (typeof job.status === 'string' ? job.status : null);
        const pending = status === 'QUEUED' || status === 'RUNNING' || status === 'PENDING'
          || status === 'ACTIVE' || status === 'QUEUED_ACTIVE';
        if (!pending) continue;
        if (kind !== activeKind) {
          orphanJobs.push({
            sessionKind: kind,
            sessionId: state.sessionId,
            jobId,
            reason: 'INACTIVE_SESSION_PENDING_JOB',
          });
          continue;
        }
        if (isNonNegativeSafeInteger(job.worldEpoch) && job.worldEpoch !== state.worldEpoch) {
          orphanJobs.push({
            sessionKind: kind,
            sessionId: state.sessionId,
            jobId,
            reason: 'STALE_WORLD_EPOCH_PENDING_JOB',
          });
        } else if (isNonNegativeSafeInteger(job.learningEpoch) && job.learningEpoch !== state.learningEpoch) {
          orphanJobs.push({
            sessionKind: kind,
            sessionId: state.sessionId,
            jobId,
            reason: 'STALE_LEARNING_EPOCH_PENDING_JOB',
          });
        }
      }
    }
    return deepFreeze({
      ok: orphanCheckpoints.length === 0 && orphanDecor.length === 0 && orphanJobs.length === 0,
      status: orphanCheckpoints.length === 0 && orphanDecor.length === 0 && orphanJobs.length === 0 ? 'CLEAN' : 'ORPHANS_FOUND',
      checkpointsBySession,
      checkpointsTotal: rows.length,
      orphanCheckpoints,
      orphanDecor,
      orphanJobs,
      jobsChecked,
      decorBySession: {
        ACADEMY: decorBySession.ACADEMY ? decorBySession.ACADEMY.checksum : null,
        CHAOS: decorBySession.CHAOS ? decorBySession.CHAOS.checksum : null,
      },
      activeSessionKind: activeKind,
      transitions: transitionCount,
    });
  }

  return Object.freeze({
    version: SESSIONS_VERSION,
    switchSession,
    switchTo: switchSession,
    fingerprint,
    acceptJobResult,
    validateJobResult: acceptJobResult,
    readModel,
    status: readModel,
    audit,
    invalidations: () => deepFreeze(invalidationLog.map((entry) => entry)),
    get activeSessionKind() { return activeKind; },
    get switching() { return switching; },
    get transitions() { return transitionCount; },
    checkpointService,
  });
}

const CHECKPOINT_INVALID_CODE = 'CHECKPOINT_INVALID';

function isNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Pure convenience exports                                                   */
/* -------------------------------------------------------------------------- */

export function sessionIsolationReport(input = {}) {
  return buildSessionReport(input);
}

export const SESSION_CONTRACT = Object.freeze({
  version: SESSIONS_VERSION,
  schemaVersion: SESSIONS_SCHEMA_VERSION,
  kinds: SESSION_KIND_LIST,
  modes: SESSION_MODES,
  capabilities: SESSION_CAPABILITIES,
  capabilitiesDigest: SESSION_CAPABILITIES_DIGEST,
  switchLaunch: SESSION_SWITCH_LAUNCH,
  decorSnapshotVersion: DECOR_SNAPSHOT_VERSION,
  decorSchemaVersion: DECOR_SCHEMA_VERSION,
  isolationOperations: Object.freeze(Object.values(SESSION_OPERATIONS)),
  academyOnlyOperations: SESSION_ACADEMY_ONLY_OPERATIONS,
  progressTransferFields: SESSION_PROGRESS_TRANSFER_FIELDS,
});
