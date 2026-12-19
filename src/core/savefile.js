/**
 * Complete savefile `.sdasave`: canonical JSON, SHA-256 envelope, export,
 * preview and staged atomic import (PBI 342).
 *
 * Pure deterministic ES module implementing Docs/PERSISTENCE.md §7:
 *
 * - Envelope format `self-driving-academy-save` with explicit
 *   `formatVersion = 1`, `integrityVersion = 1`, `schemaVersion = 1`,
 *   `createdAt`, `payload` and `checksum` (`algorithm: 'SHA-256'`,
 *   `canonicalization: 'SDA-CJSON-1'`, `value` 64 lowercase hex).
 * - Payload slots: `versions` (`engine`/`physics`/`map`/`schema`),
 *   `sessions.ACADEMY`/`sessions.CHAOS` (`null` means absent, never an empty
 *   session), `decor.ACADEMY`/`decor.CHAOS` bound to `sessionId`/`worldEpoch`
 *   with their own SHA-256 checksum, `optional.replays` (<=4 base64 replays
 *   with declared decoded sizes and <=4 MiB decoded total), and `sizes`
 *   (canonical byte size per slot, payload without sizes, complete envelope
 *   and the published cap). A published versioned budget table carries the
 *   12,285,272-byte savefile cap, depth/replay limits and repository
 *   body/record limits.
 * - `SDA-CJSON-1` canonical JSON: finite values, safe integers, `-0` -> `0`,
 *   keys sorted by UTF-16 code units at every level, arrays order-preserved,
 *   no Unicode normalization, JSON.stringify tokens with no whitespace,
 *   dangerous keys rejected, strict base64 and ISO-8601 UTC validation.
 * - Strict JSON parser rejecting duplicate keys before any value is used,
 *   trailing content, truncated input, invalid literals, non-finite numbers,
 *   dangerous keys and depth overflow.
 * - Exact read order: byte/depth/size budget -> strict JSON parse ->
 *   `format`/`formatVersion`/`integrityVersion` -> canonicalization and
 *   canonical size budget -> checksum -> `schemaVersion`/payload schema ->
 *   session/decor/replay slots and ownership -> size balance. Checksum passes
 *   before schema/migration checks; every rejection leaves zero writes.
 * - Closed rejection codes (see `SAVEFILE_CODES` plus `PROFILE_TRANSFER_CODES`
 *   for contained profile validation).
 * - Export: writer-role check, four-step job with fraction 0-1 and
 *   cooperative cancel between phases, coherent generation capture from real
 *   domain snapshots/capture adapters (reusing `buildCheckpointRecord` and
 *   `buildProgressionRows`), no live-state writes, `claimsBrowserWrite: false`.
 * - Preview: validates the whole file, returns the complete summary plus the
 *   current state it would replace and a deterministic `previewId`; writes
 *   nothing.
 * - Atomic import: requires exact `previewId` and explicit replacement
 *   confirmation, prepares a fresh world before the transaction without
 *   touching live state, replaces both sessions in one transaction over
 *   `meta`, `profiles`, `profileActivations`, `segments`, `scenarios`,
 *   `progress`, `settings` and `checkpoints`, re-reads rows inside the same
 *   transaction and compares archive digests (slots, rows, XP totals,
 *   micro-XP balance, daily rewards, settlements, economy revision), and
 *   publishes the prepared world only after commit. Refusal/cancel/staging
 *   failure discards the prepared world and leaves the DB byte-identical.
 *   Import never calls reward settlement/credit APIs; a second identical
 *   import reports `xpDelta: 0`, unchanged daily reward count and same
 *   economic revision.
 * - Launch plan: `PAUSED_AUTO`, input released, zero MANUAL vehicles, open
 *   segments `INCOMPLETE`/`RELOAD`, jobs relaunched only when `profileId` and
 *   `learningEpoch` match (otherwise invalidated), accepted results never
 *   replayed (`rewardsReapplied: 0`), daily set reconciled to the real date,
 *   no offline income/XP.
 * - Legacy bare session archives are refused with `LEGACY_SAVEFILE`;
 *   `wrapLegacySessionArchive()` explicitly wraps a checkpoint/session
 *   document into a savefile while preserving its inner document/checksum.
 *
 * Factories/functions: `canonicalSavefileJSON`, `parseStrictSavefileJSON`,
 * `savefileDigest`, `buildDecorSlot`, `captureCoherentCheckpoint`,
 * `deriveSessionRows`, `buildSessionArchive`, `buildSavefile`,
 * `readSavefile`, `previewSavefile`, `exportSavefile`, `importSavefile`,
 * `wrapLegacySessionArchive`, `computePreviewId`, `summarizeSavefile`.
 * No DOM, renderer, network, timers, wall clock or randomness is used or
 * created at import time; hosts inject repository/world ports and timestamps.
 */
import {
  CHECKPOINT_FORMAT,
  CHECKPOINT_SESSION_KINDS,
  buildCheckpointRecord,
  buildProgressionRows,
  classifyJobsForRestore,
  recoverOpenSegmentsFromCheckpoint,
  validateCheckpointRecord,
} from './checkpoints.js';
import {
  PersistenceError,
  RECORD_LIMITS,
  STORES,
  validateRecord,
} from './persistence.js';
import {
  buildActivationRow,
  PROFILE_ACTIVATION_SCHEMA_VERSION,
  validateActivationRecord,
  validateProfileVersionRecord,
} from './profile-store.js';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_LIMITS,
  verifyProfileVersionChecksum,
} from '../sim/profiles.js';
import { validateSettingsSnapshot } from './settings.js';
import {
  createPlayerProgress,
  levelForMicroXp,
  validatePlayerProgressSnapshot,
} from '../sim/progress.js';
import {
  createDailyMissions,
  validateDailySnapshot,
} from '../sim/daily.js';
import {
  createChallengeDirector,
  validateChallengeDirectorSnapshot,
} from '../sim/challenge-director.js';
import {
  createTutorial,
  validateTutorialSnapshot,
} from '../sim/tutorial.js';
import { createCampaign } from '../sim/campaign.js';
import { createEconomyClock } from '../sim/economy-clock.js';
import { createTariffProgram } from '../sim/economy-tariff.js';
import { createSettlementLedger } from '../sim/economy-ledger.js';
import { createReviewStore } from '../sim/reviews.js';
import { createKpiStore } from '../sim/kpi.js';
import { createCompanyFinanceLedger } from '../sim/company-finance.js';

export const SAVEFILE_VERSION = '342-savefile-v1';
export const SAVEFILE_FORMAT = 'self-driving-academy-save';
export const SAVEFILE_FORMAT_VERSION = 1;
export const SAVEFILE_INTEGRITY_VERSION = 1;
export const SAVEFILE_SCHEMA_VERSION = 1;
export const SAVEFILE_PAYLOAD_SCHEMA = '342-save-payload-v1';
export const SAVEFILE_CANONICALIZATION = 'SDA-CJSON-1';
export const SAVEFILE_CHECKSUM_ALGORITHM = 'SHA-256';
export const SAVEFILE_SESSION_ARCHIVE_VERSION = 1;
export const SAVEFILE_DECOR_VERSION = 1;
export const SAVEFILE_SESSION_KINDS = Object.freeze(['ACADEMY', 'CHAOS']);
export const SAVEFILE_SLOT_KEYS = Object.freeze([
  'versions',
  'sessions.ACADEMY',
  'sessions.CHAOS',
  'decor.ACADEMY',
  'decor.CHAOS',
  'optional.replays',
]);
export const SAVEFILE_EXPORT_STEPS = Object.freeze(['CAPTURE', 'ASSEMBLE', 'CHECKSUM', 'READY']);
export const SAVEFILE_IMPORT_STEPS = Object.freeze(['VALIDATE', 'PREPARE_WORLD', 'COMMIT', 'PUBLISH']);
export const SAVEFILE_ROW_STORES = Object.freeze([
  'profiles',
  'profileActivations',
  'segments',
  'scenarios',
  'progress',
  'settings',
]);
export const SAVEFILE_IMPORT_STORES = Object.freeze([
  STORES.meta,
  STORES.profiles,
  STORES.profileActivations,
  STORES.segments,
  STORES.scenarios,
  STORES.progress,
  STORES.settings,
  STORES.checkpoints,
]);
export const SAVEFILE_IMPORT_CLEARED_STORES = Object.freeze([
  STORES.profiles,
  STORES.profileActivations,
  STORES.segments,
  STORES.scenarios,
  STORES.progress,
  STORES.settings,
  STORES.checkpoints,
]);

export const SAVEFILE_BUDGET_TABLE_VERSION = '342-savefile-budgets-v1';
export const SAVEFILE_LIMITS = Object.freeze({
  maxSavefileBytes: 12_285_272,
  maxDepth: 48,
  maxReplays: 4,
  maxReplayDecodedBytes: 4 * 1024 * 1024,
  maxReplayTotalDecodedBytes: 4 * 1024 * 1024,
  maxIdCodeUnits: 256,
  maxRecordBytes: RECORD_LIMITS.maxRecordBytes,
  maxBodyBytes: RECORD_LIMITS.maxBodyBytes,
  maxEntries: RECORD_LIMITS.maxEntries,
  maxRecordDepth: RECORD_LIMITS.maxDepth,
  maxListRows: RECORD_LIMITS.maxListRows,
});
export const SAVEFILE_BUDGET_TABLE = Object.freeze({
  version: SAVEFILE_BUDGET_TABLE_VERSION,
  units: 'bytes',
  savefileCapBytes: SAVEFILE_LIMITS.maxSavefileBytes,
  maxDepth: SAVEFILE_LIMITS.maxDepth,
  replays: Object.freeze({
    maxCount: SAVEFILE_LIMITS.maxReplays,
    maxDecodedBytes: SAVEFILE_LIMITS.maxReplayDecodedBytes,
    maxTotalDecodedBytes: SAVEFILE_LIMITS.maxReplayTotalDecodedBytes,
  }),
  record: Object.freeze({
    maxBodyBytes: SAVEFILE_LIMITS.maxBodyBytes,
    maxRecordBytes: SAVEFILE_LIMITS.maxRecordBytes,
    maxEntries: SAVEFILE_LIMITS.maxEntries,
    maxDepth: SAVEFILE_LIMITS.maxRecordDepth,
  }),
  list: Object.freeze({
    maxListRows: SAVEFILE_LIMITS.maxListRows,
  }),
});

/** Closed §7.3 rejection codes. */
export const SAVEFILE_CODES = Object.freeze({
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  PARSE_ERROR: 'PARSE_ERROR',
  TRAILING_CONTENT: 'TRAILING_CONTENT',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  MISSING_FIELD: 'MISSING_FIELD',
  UNSUPPORTED_ALGORITHM: 'UNSUPPORTED_ALGORITHM',
  UNSUPPORTED_CANONICALIZATION: 'UNSUPPORTED_CANONICALIZATION',
  UNSUPPORTED_INTEGRITY: 'UNSUPPORTED_INTEGRITY',
  FORMAT_VERSION_TOO_NEW: 'FORMAT_VERSION_TOO_NEW',
  SCHEMA_TOO_NEW: 'SCHEMA_TOO_NEW',
  UNSUPPORTED_SCHEMA: 'UNSUPPORTED_SCHEMA',
  REPLAY_INVALID: 'REPLAY_INVALID',
  REPLAY_TOO_LARGE: 'REPLAY_TOO_LARGE',
  INVALID_COUNTER: 'INVALID_COUNTER',
  INVALID_NUMBER: 'INVALID_NUMBER',
  DECOR_SESSION_MISMATCH: 'DECOR_SESSION_MISMATCH',
  DUPLICATE_SESSION: 'DUPLICATE_SESSION',
  ACTIVE_SESSION_MISSING: 'ACTIVE_SESSION_MISSING',
  SAVEFILE_EMPTY: 'SAVEFILE_EMPTY',
  LEGACY_SAVEFILE: 'LEGACY_SAVEFILE',
  PREVIEW_REQUIRED: 'PREVIEW_REQUIRED',
  PREVIEW_STALE: 'PREVIEW_STALE',
  WRITER_REQUIRED: 'WRITER_REQUIRED',
  CANCELLED: 'CANCELLED',
  WORLD_PREPARE_FAILED: 'WORLD_PREPARE_FAILED',
});

/** §8 driving-profile transfer/validation codes accepted for contained profiles. */
export const PROFILE_TRANSFER_CODES = Object.freeze({
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  PARSE_ERROR: 'PARSE_ERROR',
  TRAILING_CONTENT: 'TRAILING_CONTENT',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  DEPTH_EXCEEDED: 'DEPTH_EXCEEDED',
  INVALID_LITERAL: 'INVALID_LITERAL',
  MISSING_FIELD: 'MISSING_FIELD',
  UNSUPPORTED_ALGORITHM: 'UNSUPPORTED_ALGORITHM',
  UNSUPPORTED_CANONICALIZATION: 'UNSUPPORTED_CANONICALIZATION',
  UNSUPPORTED_INTEGRITY: 'UNSUPPORTED_INTEGRITY',
  FORMAT_VERSION_TOO_NEW: 'FORMAT_VERSION_TOO_NEW',
  SCHEMA_TOO_NEW: 'SCHEMA_TOO_NEW',
  CATALOG_TOO_NEW: 'CATALOG_TOO_NEW',
  CATALOG_UNSUPPORTED: 'CATALOG_UNSUPPORTED',
  INVALID_PROFILE: 'INVALID_PROFILE',
  UNKNOWN_KEY: 'UNKNOWN_KEY',
  UNKNOWN_PARAMETER: 'UNKNOWN_PARAMETER',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  ENGINE_INCOMPATIBLE: 'ENGINE_INCOMPATIBLE',
  IMPORT_PROFILE_MISMATCH: 'IMPORT_PROFILE_MISMATCH',
  IMPORT_PLAYER_MISMATCH: 'IMPORT_PLAYER_MISMATCH',
  HISTORY_TOO_DEEP: 'HISTORY_TOO_DEEP',
  IMPORT_TARGET_NOT_FOUND: 'IMPORT_TARGET_NOT_FOUND',
  IMPORT_TARGET_MISMATCH: 'IMPORT_TARGET_MISMATCH',
  IMPORT_STORE_REJECTED: 'IMPORT_STORE_REJECTED',
  IMPORT_WRITE_FAILED: 'IMPORT_WRITE_FAILED',
  IMPORT_STALE_ACTIVATION: 'IMPORT_STALE_ACTIVATION',
  IMPORT_BARRIER_REJECTED: 'IMPORT_BARRIER_REJECTED',
  IMPORT_ACTIVATION_MISSING: 'IMPORT_ACTIVATION_MISSING',
  IMPORT_ACTIVATION_STALE_TICK: 'IMPORT_ACTIVATION_STALE_TICK',
  PROFILE_CHECKSUM_MISMATCH: 'PROFILE_CHECKSUM_MISMATCH',
  HISTORY_INCOMPLETE: 'HISTORY_INCOMPLETE',
  RESERVED_KEY_SET: 'RESERVED_KEY_SET',
  RESERVED_KEY_MISSING: 'RESERVED_KEY_MISSING',
  RESERVED_KEY_INVALID: 'RESERVED_KEY_INVALID',
  RESERVED_KEY_IN_V1: 'RESERVED_KEY_IN_V1',
  AGGREGATE_MISMATCH: 'AGGREGATE_MISMATCH',
  TELEMETRY_LIMIT_EXCEEDED: 'TELEMETRY_LIMIT_EXCEEDED',
});

export const SAVEFILE_REASONS = Object.freeze({
  NON_TEXT_INPUT: 'NON_TEXT_INPUT',
  INVALID_UTF8: 'INVALID_UTF8',
  DEPTH_EXCEEDED: 'DEPTH_EXCEEDED',
  UNEXPECTED_EOF: 'UNEXPECTED_EOF',
  UNEXPECTED_TOKEN: 'UNEXPECTED_TOKEN',
  INVALID_LITERAL: 'INVALID_LITERAL',
  INVALID_ESCAPE: 'INVALID_ESCAPE',
  INVALID_SURROGATE: 'INVALID_SURROGATE',
  CONTROL_CHARACTER: 'CONTROL_CHARACTER',
  DANGEROUS_KEY: 'DANGEROUS_KEY',
  NON_FINITE_NUMBER: 'NON_FINITE_NUMBER',
  UNSAFE_INTEGER: 'UNSAFE_INTEGER',
  UNSUPPORTED_VALUE: 'UNSUPPORTED_VALUE',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  SPARSE_ARRAY: 'SPARSE_ARRAY',
  CYCLIC_STRUCTURE: 'CYCLIC_STRUCTURE',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  INVALID_CREATED_AT: 'INVALID_CREATED_AT',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  UNSUPPORTED_FORMAT_VERSION: 'UNSUPPORTED_FORMAT_VERSION',
  INVALID_CHECKSUM_FORMAT: 'INVALID_CHECKSUM_FORMAT',
  ENVELOPE_CHECKSUM_MISMATCH: 'ENVELOPE_CHECKSUM_MISMATCH',
  CHECKPOINT_INVALID: 'CHECKPOINT_INVALID',
  SLOT_INVALID: 'SLOT_INVALID',
  ROW_INVALID: 'ROW_INVALID',
  ROW_CONFLICT: 'ROW_CONFLICT',
  ROWS_UNSORTED: 'ROWS_UNSORTED',
  ARCHIVE_DIGEST_MISMATCH: 'ARCHIVE_DIGEST_MISMATCH',
  POST_WRITE_DIGEST_MISMATCH: 'POST_WRITE_DIGEST_MISMATCH',
  SESSION_ENVELOPE_MISMATCH: 'SESSION_ENVELOPE_MISMATCH',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  SLOT_SIZE_MISMATCH: 'SLOT_SIZE_MISMATCH',
  PAYLOAD_SIZE_MISMATCH: 'PAYLOAD_SIZE_MISMATCH',
  TOTAL_SIZE_MISMATCH: 'TOTAL_SIZE_MISMATCH',
  CAP_MISMATCH: 'CAP_MISMATCH',
  REPLAY_COUNT: 'REPLAY_COUNT',
  REPLAY_DUPLICATE_ID: 'REPLAY_DUPLICATE_ID',
  REPLAY_ENCODING: 'REPLAY_ENCODING',
  REPLAY_BASE64: 'REPLAY_BASE64',
  REPLAY_SIZE_MISMATCH: 'REPLAY_SIZE_MISMATCH',
  DECOR_CHECKSUM_MISMATCH: 'DECOR_CHECKSUM_MISMATCH',
  DECOR_SESSION_MISMATCH: 'DECOR_SESSION_MISMATCH',
  PREVIEW_ID_MISMATCH: 'PREVIEW_ID_MISMATCH',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  CAPTURE_FAILED: 'CAPTURE_FAILED',
  SESSION_MISSING: 'SESSION_MISSING',
  UNSUPPORTED_SESSION_ARCHIVE_VERSION: 'UNSUPPORTED_SESSION_ARCHIVE_VERSION',
  LEGACY_SHAPE: 'LEGACY_SHAPE',
});

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_16 = /^[0-9a-f]{16}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ISO_UTC_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const SESSION_KIND_SET = new Set(SAVEFILE_SESSION_KINDS);
const SLOT_KEY_SET = new Set(SAVEFILE_SLOT_KEYS);
const STORE_KEY_PATH = Object.freeze({
  meta: 'key',
  profiles: 'versionId',
  profileActivations: 'profileId',
  segments: 'recordId',
  scenarios: 'recordId',
  progress: 'recordId',
  settings: 'playerId',
  checkpoints: 'checkpointId',
});

export class SavefileError extends Error {
  constructor(code, reason = code, message = '', details = {}) {
    super(message || reason || code);
    this.name = 'SavefileError';
    this.code = code;
    this.reason = reason || code;
    this.details = details && typeof details === 'object' ? { ...details } : {};
  }
}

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

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isBoundedId(value, maxLength = SAVEFILE_LIMITS.maxIdCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function refusal(code, reason = code, extras = {}) {
  return deepFreeze({
    ok: false,
    status: 'REJECTED',
    code,
    reason: reason || code,
    ...extras,
  });
}

function describeError(error, fallback = 'UNKNOWN') {
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : fallback;
    const reason = typeof error.reason === 'string' && error.reason.length > 0 ? error.reason : code;
    const message = typeof error.message === 'string' && error.message.length > 0
      ? error.message.slice(0, 512)
      : reason;
    return { code, reason, message, details: error.details && typeof error.details === 'object' ? error.details : {} };
  }
  return { code: fallback, reason: fallback, message: String(error).slice(0, 512), details: {} };
}

/* -------------------------------------------------------------------------- */
/* Unicode, UTF-8, base64, SHA-256 and ISO-8601 UTC helpers                   */
/* -------------------------------------------------------------------------- */

function validateUnicodeString(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= text.length) return false;
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function utf8EncodeStrict(text) {
  const out = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) throw new SavefileError('PARSE_ERROR', 'INVALID_SURROGATE');
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      index += 1;
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new SavefileError('PARSE_ERROR', 'INVALID_SURROGATE');
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function utf8DecodeStrict(bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false };
  let out = '';
  let index = 0;
  const decodeFailure = () => ({ ok: false });
  while (index < bytes.length) {
    const first = bytes[index];
    let code;
    let extra;
    let minimum;
    if (first < 0x80) {
      code = first;
      extra = 0;
      minimum = 0;
    } else if (first >= 0xc2 && first <= 0xdf) {
      code = first & 0x1f;
      extra = 1;
      minimum = 0x80;
    } else if (first >= 0xe0 && first <= 0xef) {
      code = first & 0x0f;
      extra = 2;
      minimum = 0x800;
    } else if (first >= 0xf0 && first <= 0xf4) {
      code = first & 0x07;
      extra = 3;
      minimum = 0x10000;
    } else {
      return decodeFailure();
    }
    if (index + extra >= bytes.length) return decodeFailure();
    for (let offset = 1; offset <= extra; offset += 1) {
      const next = bytes[index + offset];
      if ((next & 0xc0) !== 0x80) return decodeFailure();
      code = (code << 6) | (next & 0x3f);
    }
    if (code < minimum || code > 0x10ffff) return decodeFailure();
    if (code >= 0xd800 && code <= 0xdfff) return decodeFailure();
    index += extra + 1;
    if (code <= 0xffff) {
      out += String.fromCharCode(code);
    } else {
      const shifted = code - 0x10000;
      out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
    }
  }
  return { ok: true, text: out };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const map = new Map();
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) map.set(BASE64_ALPHABET[index], index);
  return map;
})();

function decodeBase64Strict(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
    return { ok: false, reason: 'SYNTAX' };
  }
  if (text.length === 0) return { ok: true, bytes: new Uint8Array(0) };
  const padding = text.endsWith('==') ? 2 : (text.endsWith('=') ? 1 : 0);
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let out = 0;
  for (let index = 0; index < text.length; index += 4) {
    const c0 = BASE64_LOOKUP.get(text[index]);
    const c1 = BASE64_LOOKUP.get(text[index + 1]);
    const c2 = text[index + 2] === '=' ? 0 : BASE64_LOOKUP.get(text[index + 2]);
    const c3 = text[index + 3] === '=' ? 0 : BASE64_LOOKUP.get(text[index + 3]);
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
      return { ok: false, reason: 'SYNTAX' };
    }
    const bits = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (out < bytes.length) bytes[out++] = (bits >> 16) & 0xff;
    if (out < bytes.length) bytes[out++] = (bits >> 8) & 0xff;
    if (out < bytes.length) bytes[out++] = bits & 0xff;
    const isLast = index + 4 === text.length;
    if (!isLast && (text[index + 2] === '=' || text[index + 3] === '=')) {
      return { ok: false, reason: 'SYNTAX' };
    }
    if (isLast) {
      if (padding === 2 && (c1 & 0x0f) !== 0) return { ok: false, reason: 'SYNTAX' };
      if (padding === 1 && (c2 & 0x03) !== 0) return { ok: false, reason: 'SYNTAX' };
    }
  }
  return { ok: true, bytes };
}

function encodeBase64(bytes) {
  if (bytes.length === 0) return '';
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f];
    out += index + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=';
    out += index + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f] : '=';
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Hex(text) {
  const bytes = utf8EncodeStrict(text);
  const bitLength = bytes.length * 8;
  const paddedLength = ((bytes.length + 9 + 63) >> 6) << 6;
  const data = new Uint8Array(paddedLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const s0 = (rotr32(w[index - 15], 7) ^ rotr32(w[index - 15], 18) ^ (w[index - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[index - 2], 17) ^ rotr32(w[index - 2], 19) ^ (w[index - 2] >>> 10)) >>> 0;
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[index] + w[index]) >>> 0;
      const s0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function validateIsoUtcTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_UTC_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1970 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > monthDays[month - 1]) return false;
  if (match[7] !== undefined && match[7].length !== 3) return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/* SDA-CJSON-1 canonical JSON and strict parser                               */
/* -------------------------------------------------------------------------- */

function canonicalSerialize(value, ancestors) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') {
    if (!validateUnicodeString(value)) throw new SavefileError('PARSE_ERROR', 'INVALID_SURROGATE');
    return JSON.stringify(value);
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new SavefileError('INVALID_NUMBER', 'NON_FINITE_NUMBER');
    if (Object.is(value, -0)) return '0';
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new SavefileError('INVALID_NUMBER', 'UNSAFE_INTEGER');
    }
    return JSON.stringify(value);
  }
  if (type !== 'object') throw new SavefileError('PARSE_ERROR', 'UNSUPPORTED_VALUE');
  if (ancestors.has(value)) throw new SavefileError('PARSE_ERROR', 'CYCLIC_STRUCTURE');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new SavefileError('PARSE_ERROR', 'SPARSE_ARRAY');
        parts.push(canonicalSerialize(value[index], ancestors));
      }
      return `[${parts.join(',')}]`;
    }
    if (!isPlainObject(value)) throw new SavefileError('PARSE_ERROR', 'NON_PLAIN_OBJECT');
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new SavefileError('PARSE_ERROR', 'UNSUPPORTED_VALUE');
    }
    const keys = Object.keys(value).sort(compareCodeUnits);
    if (Object.getOwnPropertyNames(value).length !== keys.length) {
      throw new SavefileError('PARSE_ERROR', 'UNSUPPORTED_VALUE');
    }
    const parts = [];
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) throw new SavefileError('PARSE_ERROR', 'DANGEROUS_KEY');
      if (!validateUnicodeString(key)) throw new SavefileError('PARSE_ERROR', 'INVALID_SURROGATE');
      const child = value[key];
      if (child === undefined) throw new SavefileError('PARSE_ERROR', 'UNSUPPORTED_VALUE');
      parts.push(`${JSON.stringify(key)}:${canonicalSerialize(child, ancestors)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Strict SDA-CJSON-1 canonical JSON serialization (no whitespace). */
export function canonicalSavefileJSON(value) {
  return canonicalSerialize(value, new Set());
}

/** SHA-256 over canonical SDA-CJSON-1 UTF-8 bytes. */
export function savefileDigest(value) {
  return sha256Hex(canonicalSavefileJSON(value));
}

function canonicalByteLength(value) {
  return utf8EncodeStrict(canonicalSavefileJSON(value)).length;
}

function cloneJSONStrict(value) {
  return JSON.parse(canonicalSavefileJSON(value));
}

function parseInternalError(error) {
  if (error instanceof SavefileError) {
    return deepFreeze({
      ok: false,
      status: 'REJECTED',
      code: error.code,
      reason: error.reason,
      message: error.message,
      details: error.details,
    });
  }
  return deepFreeze({
    ok: false,
    status: 'REJECTED',
    code: 'PARSE_ERROR',
    reason: 'PARSE_ERROR',
    message: error && error.message ? String(error.message).slice(0, 512) : 'parse failed',
    details: {},
  });
}

function parseDepthScan(text) {
  let depth = 0;
  let maxDepth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (code === 0x7d || code === 0x5d) {
      depth = Math.max(0, depth - 1);
    }
  }
  return maxDepth;
}

/**
 * Strict JSON parser: rejects duplicate keys before any value is used,
 * dangerous keys, trailing content, truncated input, invalid literals,
 * non-finite numbers and nesting beyond `maxDepth`. Returns `{ ok, value }`
 * or a frozen refusal with a closed Savefile code.
 */
export function parseStrictSavefileJSON(text, options = {}) {
  if (options !== undefined && !isPlainObject(options)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
  }
  if (typeof text !== 'string') return refusal(SAVEFILE_CODES.PARSE_ERROR, 'NON_TEXT_INPUT');
  const maxDepth = options && options.maxDepth !== undefined
    ? options.maxDepth
    : SAVEFILE_LIMITS.maxDepth;
  if (!isPositiveSafeInteger(maxDepth)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
  if (parseDepthScan(text) > maxDepth) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DEPTH_EXCEEDED', { limit: maxDepth });
  }
  let index = 0;
  const length = text.length;
  const fail = (code, reason, message = '', extras = {}) => {
    throw Object.assign(new SavefileError(code, reason, message, { index, ...extras }));
  };
  const skipWs = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const parseString = () => {
    if (text.charCodeAt(index) !== 0x22) fail('PARSE_ERROR', 'UNEXPECTED_TOKEN');
    index += 1;
    let out = '';
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        return out;
      }
      if (code < 0x20) fail('PARSE_ERROR', 'CONTROL_CHARACTER');
      if (code === 0x5c) {
        index += 1;
        if (index >= length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
        const esc = text[index];
        index += 1;
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          if (index + 4 > length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
          const hex = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('PARSE_ERROR', 'INVALID_ESCAPE');
          let unit = parseInt(hex, 16);
          index += 4;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (index + 6 > length || text[index] !== '\\' || text[index + 1] !== 'u') {
              fail('PARSE_ERROR', 'INVALID_SURROGATE');
            }
            const lowHex = text.slice(index + 2, index + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(lowHex)) fail('PARSE_ERROR', 'INVALID_ESCAPE');
            const low = parseInt(lowHex, 16);
            if (low < 0xdc00 || low > 0xdfff) fail('PARSE_ERROR', 'INVALID_SURROGATE');
            index += 6;
            unit = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
            out += String.fromCharCode(0xd800 + ((unit - 0x10000) >> 10), 0xdc00 + ((unit - 0x10000) & 0x3ff));
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            fail('PARSE_ERROR', 'INVALID_SURROGATE');
          } else {
            out += String.fromCharCode(unit);
          }
        } else {
          fail('PARSE_ERROR', 'INVALID_ESCAPE');
        }
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        if (index + 1 >= length) fail('PARSE_ERROR', 'INVALID_SURROGATE');
        const next = text.charCodeAt(index + 1);
        if (next < 0xdc00 || next > 0xdfff) fail('PARSE_ERROR', 'INVALID_SURROGATE');
        out += text[index] + text[index + 1];
        index += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) fail('PARSE_ERROR', 'INVALID_SURROGATE');
      out += text[index];
      index += 1;
    }
    fail('PARSE_ERROR', 'UNEXPECTED_EOF');
    return '';
  };
  const parseNumber = () => {
    const start = index;
    if (text[index] === '-') index += 1;
    if (index >= length) fail('PARSE_ERROR', 'INVALID_LITERAL');
    if (text[index] === '0') {
      index += 1;
      if (index < length && text.charCodeAt(index) >= 0x30 && text.charCodeAt(index) <= 0x39) {
        fail('PARSE_ERROR', 'INVALID_LITERAL');
      }
    } else if (text.charCodeAt(index) >= 0x31 && text.charCodeAt(index) <= 0x39) {
      index += 1;
      while (index < length && text.charCodeAt(index) >= 0x30 && text.charCodeAt(index) <= 0x39) index += 1;
    } else {
      fail('PARSE_ERROR', 'INVALID_LITERAL');
    }
    if (text[index] === '.') {
      index += 1;
      if (index >= length || text.charCodeAt(index) < 0x30 || text.charCodeAt(index) > 0x39) {
        fail('PARSE_ERROR', 'INVALID_LITERAL');
      }
      while (index < length && text.charCodeAt(index) >= 0x30 && text.charCodeAt(index) <= 0x39) index += 1;
    }
    if (text[index] === 'e' || text[index] === 'E') {
      index += 1;
      if (text[index] === '+' || text[index] === '-') index += 1;
      if (index >= length || text.charCodeAt(index) < 0x30 || text.charCodeAt(index) > 0x39) {
        fail('PARSE_ERROR', 'INVALID_LITERAL');
      }
      while (index < length && text.charCodeAt(index) >= 0x30 && text.charCodeAt(index) <= 0x39) index += 1;
    }
    const token = text.slice(start, index);
    const value = Number(token);
    if (!Number.isFinite(value)) fail('INVALID_NUMBER', 'NON_FINITE_NUMBER');
    return Object.is(value, -0) ? 0 : value;
  };
  const parseValue = (depth) => {
    skipWs();
    if (index >= length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
    if (depth > maxDepth) fail('PARSE_ERROR', 'DEPTH_EXCEEDED', '', { limit: maxDepth });
    const ch = text[index];
    if (ch === '{') return parseObject(depth);
    if (ch === '[') return parseArray(depth);
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (text.startsWith('true', index)) {
      index += 4;
      return true;
    }
    if (text.startsWith('false', index)) {
      index += 5;
      return false;
    }
    if (text.startsWith('null', index)) {
      index += 4;
      return null;
    }
    fail('PARSE_ERROR', 'INVALID_LITERAL');
    return null;
  };
  const parseArray = (depth) => {
    index += 1;
    const out = [];
    skipWs();
    if (text[index] === ']') {
      index += 1;
      return out;
    }
    while (true) {
      out.push(parseValue(depth + 1));
      skipWs();
      if (index >= length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
      const ch = text[index];
      if (ch === ',') {
        index += 1;
        continue;
      }
      if (ch === ']') {
        index += 1;
        return out;
      }
      fail('PARSE_ERROR', 'UNEXPECTED_TOKEN');
    }
  };
  const parseObject = (depth) => {
    index += 1;
    const out = {};
    const seen = new Set();
    skipWs();
    if (text[index] === '}') {
      index += 1;
      return out;
    }
    while (true) {
      skipWs();
      if (index >= length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
      if (text[index] !== '"') fail('PARSE_ERROR', 'UNEXPECTED_TOKEN');
      const key = parseString();
      if (seen.has(key)) fail('DUPLICATE_KEY', 'DUPLICATE_KEY', '', { key });
      if (DANGEROUS_KEYS.has(key)) fail('PARSE_ERROR', 'DANGEROUS_KEY', '', { key });
      seen.add(key);
      skipWs();
      if (text[index] !== ':') fail('PARSE_ERROR', 'UNEXPECTED_TOKEN');
      index += 1;
      const value = parseValue(depth + 1);
      if (key === '__proto__') {
        Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
      } else {
        out[key] = value;
      }
      skipWs();
      if (index >= length) fail('PARSE_ERROR', 'UNEXPECTED_EOF');
      const ch = text[index];
      if (ch === ',') {
        index += 1;
        continue;
      }
      if (ch === '}') {
        index += 1;
        return out;
      }
      fail('PARSE_ERROR', 'UNEXPECTED_TOKEN');
    }
  };
  try {
    const value = parseValue(0);
    skipWs();
    if (index < length) fail('TRAILING_CONTENT', 'TRAILING_CONTENT');
    return deepFreeze({ ok: true, value });
  } catch (error) {
    return parseInternalError(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Input normalization and budget preflight                                  */
/* -------------------------------------------------------------------------- */

function normalizeSavefileInput(input) {
  if (typeof input === 'string') {
    return { ok: true, text: input, bytes: utf8ByteLength(input) };
  }
  if (input instanceof Uint8Array) {
    const decoded = utf8DecodeStrict(input);
    if (!decoded.ok) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_UTF8');
    return { ok: true, text: decoded.text, bytes: input.length };
  }
  return refusal(SAVEFILE_CODES.PARSE_ERROR, 'NON_TEXT_INPUT');
}

function preflightBudget(input) {
  const normalized = normalizeSavefileInput(input);
  if (!normalized.ok) return normalized;
  if (normalized.bytes > SAVEFILE_LIMITS.maxSavefileBytes) {
    return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', {
      bytes: normalized.bytes,
      limit: SAVEFILE_LIMITS.maxSavefileBytes,
    });
  }
  if (parseDepthScan(normalized.text) > SAVEFILE_LIMITS.maxDepth) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DEPTH_EXCEEDED', {
      limit: SAVEFILE_LIMITS.maxDepth,
    });
  }
  return normalized;
}

/* -------------------------------------------------------------------------- */
/* Decor, replay, version and slot validators                                */
/* -------------------------------------------------------------------------- */

export function buildDecorSlot(input) {
  try {
    if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.MISSING_FIELD, 'DECOR_NOT_PLAIN');
    for (const key of Object.keys(input)) {
      if (key !== 'sessionId' && key !== 'worldEpoch' && key !== 'state') {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `decor.${key}` });
      }
    }
    if (!hasOwn(input, 'sessionId') || !hasOwn(input, 'worldEpoch') || !hasOwn(input, 'state')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'DECOR_MISSING_FIELD');
    }
    if (!isBoundedId(input.sessionId)) return refusal(SAVEFILE_CODES.DECOR_SESSION_MISMATCH, 'INVALID_DECOR_SESSION_ID');
    if (!isNonNegativeSafeInteger(input.worldEpoch)) return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_DECOR_EPOCH');
    let state;
    try {
      state = cloneJSONStrict(input.state);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
    }
    const base = {
      version: SAVEFILE_DECOR_VERSION,
      sessionId: input.sessionId,
      worldEpoch: input.worldEpoch,
      state,
    };
    const checksum = savefileDigest(base);
    return deepFreeze({ ok: true, slot: { ...base, checksum } });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
  }
}

function validateDecorSlot(slot, expectedKind) {
  if (slot === null || slot === undefined) return { ok: true, slot: null };
  if (!isPlainObject(slot)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DECOR_NOT_PLAIN', { slot: `decor.${expectedKind}` });
  const allowed = ['version', 'sessionId', 'worldEpoch', 'state', 'checksum'];
  for (const key of Object.keys(slot)) {
    if (!allowed.includes(key)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `decor.${expectedKind}.${key}` });
  }
  for (const key of allowed) {
    if (!hasOwn(slot, key)) return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: `decor.${expectedKind}.${key}` });
  }
  if (slot.version !== SAVEFILE_DECOR_VERSION) {
    if (isPositiveSafeInteger(slot.version) && slot.version > SAVEFILE_DECOR_VERSION) {
      return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'DECOR_VERSION_TOO_NEW', { field: `decor.${expectedKind}.version` });
    }
    return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'DECOR_VERSION', { field: `decor.${expectedKind}.version` });
  }
  if (!isBoundedId(slot.sessionId)) return refusal(SAVEFILE_CODES.DECOR_SESSION_MISMATCH, 'INVALID_DECOR_SESSION_ID');
  if (!isNonNegativeSafeInteger(slot.worldEpoch)) return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_DECOR_EPOCH');
  if (typeof slot.checksum !== 'string' || !HEX_64.test(slot.checksum)) {
    return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'INVALID_DECOR_CHECKSUM_FORMAT');
  }
  let computed;
  try {
    computed = savefileDigest({
      version: slot.version,
      sessionId: slot.sessionId,
      worldEpoch: slot.worldEpoch,
      state: slot.state,
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
  }
  if (computed !== slot.checksum) {
    return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'DECOR_CHECKSUM_MISMATCH', {
      expected: computed,
      actual: slot.checksum,
    });
  }
  return { ok: true, slot };
}

function validateReplays(replaysInput) {
  const present = replaysInput !== undefined && replaysInput !== null;
  const list = present ? replaysInput : [];
  if (!Array.isArray(list)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'RELAYS_NOT_ARRAY');
  if (list.length > SAVEFILE_LIMITS.maxReplays) {
    return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_COUNT', {
      count: list.length,
      limit: SAVEFILE_LIMITS.maxReplays,
    });
  }
  const seen = new Set();
  let totalDecoded = 0;
  const normalized = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!isPlainObject(entry)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_NOT_PLAIN', { index });
    const allowed = ['replayId', 'encoding', 'decodedBytes', 'data'];
    for (const key of Object.keys(entry)) {
      if (!allowed.includes(key)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_UNKNOWN_FIELD', { index, field: key });
    }
    for (const key of allowed) {
      if (!hasOwn(entry, key)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_MISSING_FIELD', { index, field: key });
    }
    if (!isBoundedId(entry.replayId)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_ID_INVALID', { index });
    if (seen.has(entry.replayId)) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_DUPLICATE_ID', { index, replayId: entry.replayId });
    seen.add(entry.replayId);
    if (entry.encoding !== 'base64') return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_ENCODING', { index });
    if (!isNonNegativeSafeInteger(entry.decodedBytes)) {
      return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_DECODED_SIZE_INVALID', { index });
    }
    if (entry.decodedBytes > SAVEFILE_LIMITS.maxReplayDecodedBytes) {
      return refusal(SAVEFILE_CODES.REPLAY_TOO_LARGE, 'REPLAY_DECODED_SIZE_LIMIT', {
        index,
        decodedBytes: entry.decodedBytes,
        limit: SAVEFILE_LIMITS.maxReplayDecodedBytes,
      });
    }
    const decoded = decodeBase64Strict(entry.data);
    if (!decoded.ok) return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_BASE64', { index });
    if (decoded.bytes.length !== entry.decodedBytes) {
      return refusal(SAVEFILE_CODES.REPLAY_INVALID, 'REPLAY_SIZE_MISMATCH', {
        index,
        declared: entry.decodedBytes,
        decoded: decoded.bytes.length,
      });
    }
    totalDecoded += decoded.bytes.length;
    if (totalDecoded > SAVEFILE_LIMITS.maxReplayTotalDecodedBytes) {
      return refusal(SAVEFILE_CODES.REPLAY_TOO_LARGE, 'REPLAY_TOTAL_LIMIT', {
        totalDecodedBytes: totalDecoded,
        limit: SAVEFILE_LIMITS.maxReplayTotalDecodedBytes,
      });
    }
    normalized.push({
      replayId: entry.replayId,
      encoding: entry.encoding,
      decodedBytes: entry.decodedBytes,
      data: entry.data,
    });
  }
  return {
    ok: true,
    replays: deepFreeze(normalized),
    totalDecodedBytes: totalDecoded,
  };
}

function mapCheckpointFailure(result) {
  const reason = result?.reason || result?.code || 'CHECKPOINT_INVALID';
  const details = result?.details && typeof result.details === 'object' ? result.details : {};
  if (result?.code === 'CHECKSUM_MISMATCH') {
    return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, reason, { checkpoint: details });
  }
  if (['BODY_TOO_LARGE', 'RECORD_TOO_LARGE', 'DEPTH_EXCEEDED', 'ENTRY_LIMIT'].includes(result?.code)) {
    return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, reason, { checkpoint: details });
  }
  if (result?.code === 'INCOMPATIBLE_VERSION') {
    return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, reason, { checkpoint: details });
  }
  if (result?.code === 'PROTECTED_OVERFLOW') {
    return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, reason, { checkpoint: details });
  }
  if (reason === 'DANGLING_ACTIVE_VERSION') {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'ACTIVE_VERSION_MISSING', {
      slot: 'profiles',
      nestedCode: result?.code ?? null,
    });
  }
  if (reason === 'PROFILE_SLOT_MISMATCH' || reason === 'FOREIGN_PROFILE_VERSION') {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, reason, {
      slot: 'profiles',
      nestedCode: result?.code ?? null,
    });
  }
  if (reason === 'DUPLICATE_PROFILE_VERSION' || reason === 'INVALID_PROFILE_VERSION') {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, reason, {
      slot: 'profiles',
      nestedCode: result?.code ?? null,
    });
  }
  if (reason === 'SLOT_VALIDATOR_THREW' && result?.slot !== undefined) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, `SLOT_INVALID:${result.slot}`, {
      slot: result.slot,
      nestedCode: result.code ?? null,
      nestedReason: reason,
    });
  }
  if (result?.nested && isPlainObject(result.nested) && result.nested.ok === false) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, `SLOT_INVALID:${result.slot ?? 'unknown'}`, {
      slot: result.slot ?? result.nested.slot ?? null,
      nestedCode: result.nested.code ?? result.code ?? null,
      nestedReason: result.nested.reason ?? reason,
    });
  }
  return refusal(SAVEFILE_CODES.PARSE_ERROR, 'CHECKPOINT_INVALID', {
    nestedCode: result?.code ?? null,
    nestedReason: reason,
    slot: result?.slot ?? details.slot ?? null,
    nested: result?.nested ?? details.nested ?? null,
    checkpointDetails: details,
  });
}

function mapProfileFailure(result) {
  const reason = result?.reason || result?.code || 'INVALID_PROFILE';
  const code = result?.code || null;
  if (code === 'PROFILE_CHECKSUM_MISMATCH' || /CHECKSUM/.test(String(reason)) || /CHECKSUM/.test(String(code))
    || (result?.details && result.details.checksumReason)) {
    return refusal(PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH, reason, {
      nestedCode: code,
      details: result?.details ?? {},
    });
  }
  if (code === 'HISTORY_TOO_DEEP' || reason === 'HISTORY_TOO_DEEP') {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_TOO_DEEP, reason, { nestedCode: code });
  }
  if (code === 'ENGINE_MISMATCH' || reason === 'ENGINE_MISMATCH' || /engine/i.test(String(reason))) {
    return refusal(PROFILE_TRANSFER_CODES.ENGINE_INCOMPATIBLE, reason, { nestedCode: code });
  }
  if (['BODY_TOO_LARGE', 'RECORD_TOO_LARGE', 'DEPTH_EXCEEDED', 'ENTRY_LIMIT'].includes(code)) {
    return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, reason, { nestedCode: code, details: result?.details ?? {} });
  }
  if (reason === 'HISTORY_INCOMPLETE' || reason === 'MISSING_PARENT_VERSION' || reason === 'VERSION_NOT_FOUND'
    || reason === 'BASE_NOT_FOUND') {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, reason, { nestedCode: code });
  }
  if (code === 'PROFILE_MISMATCH' || reason === 'PROFILE_MISMATCH' || reason === 'FOREIGN_PROFILE_PARENT') {
    return refusal(PROFILE_TRANSFER_CODES.IMPORT_PROFILE_MISMATCH, reason, { nestedCode: code });
  }
  if (code === 'INVALID_PROFILE') {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, reason, { nestedCode: code });
  }
  return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, reason, {
    nestedCode: code,
    details: result?.details ?? {},
  });
}

function validateProfileSlot(slot, context) {
  if (!isPlainObject(slot)) return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'PROFILE_SLOT_NOT_PLAIN');
  const allowed = ['version', 'profileId', 'engineVersion', 'activeVersionId', 'baseVersionId', 'learningEpoch', 'versions'];
  for (const key of Object.keys(slot)) {
    if (!allowed.includes(key)) {
      return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'PROFILE_SLOT_UNKNOWN_FIELD', { field: key });
    }
  }
  for (const required of ['profileId', 'engineVersion', 'activeVersionId', 'versions']) {
    if (!hasOwn(slot, required)) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'PROFILE_SLOT_MISSING_FIELD', { field: `profiles.${required}` });
    }
  }
  if (slot.profileId !== context.profileId) {
    return refusal(PROFILE_TRANSFER_CODES.IMPORT_PROFILE_MISMATCH, 'PROFILE_MISMATCH', {
      expected: context.profileId,
      actual: slot.profileId,
    });
  }
  if (slot.engineVersion !== context.engineVersion) {
    return refusal(PROFILE_TRANSFER_CODES.ENGINE_INCOMPATIBLE, 'ENGINE_MISMATCH', {
      expected: context.engineVersion,
      actual: slot.engineVersion,
    });
  }
  if (slot.version !== undefined && slot.version !== '296-profiles-v1') {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'UNSUPPORTED_PROFILE_SLOT_VERSION');
  }
  if (slot.learningEpoch !== undefined && !isNonNegativeSafeInteger(slot.learningEpoch)) {
    return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_PROFILE_EPOCH');
  }
  if (!isBoundedId(slot.activeVersionId)) {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'INVALID_ACTIVE_VERSION_ID');
  }
  if (slot.baseVersionId !== undefined && !isBoundedId(slot.baseVersionId)) {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'INVALID_BASE_VERSION_ID');
  }
  if (!Array.isArray(slot.versions) || slot.versions.length === 0) {
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'PROFILE_VERSIONS_MISSING');
  }
  if (slot.versions.length > PROFILE_LIMITS.maxVersionsPerProfile) {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_TOO_DEEP, 'VERSION_LIMIT');
  }
  const byId = new Map();
  const normalizedRows = [];
  for (let index = 0; index < slot.versions.length; index += 1) {
    const version = slot.versions[index];
    if (!isPlainObject(version)) {
      return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'PROFILE_VERSION_NOT_PLAIN', { index });
    }
    if (version.profileId !== slot.profileId) {
      return refusal(PROFILE_TRANSFER_CODES.IMPORT_PROFILE_MISMATCH, 'PROFILE_MISMATCH', { index });
    }
    if (!isBoundedId(version.versionId)) {
      return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'INVALID_VERSION_ID', { index });
    }
    if (byId.has(version.versionId)) {
      return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, 'DUPLICATE_VERSION_ID', { versionId: version.versionId });
    }
    const checksumCheck = verifyProfileVersionChecksum(version);
    if (!checksumCheck.ok) {
      return refusal(PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH, checksumCheck.reason || 'CHECKSUM_MISMATCH', {
        versionId: version.versionId,
        expected: checksumCheck.expected ?? null,
        actual: checksumCheck.actual ?? null,
      });
    }
    const row = { versionId: version.versionId, profileId: version.profileId, body: version };
    const rowCheck = validateProfileVersionRecord(row, { engineVersion: context.engineVersion });
    if (!rowCheck.ok) return mapProfileFailure(rowCheck);
    byId.set(version.versionId, rowCheck.version);
    normalizedRows.push(row);
  }
  if (!byId.has(slot.activeVersionId)) {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'ACTIVE_VERSION_MISSING', {
      activeVersionId: slot.activeVersionId,
    });
  }
  let currentId = slot.activeVersionId;
  let previousDepth = null;
  const visited = new Set();
  while (currentId !== null && currentId !== undefined) {
    if (visited.has(currentId)) {
      return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'HISTORY_CYCLE', { versionId: currentId });
    }
    visited.add(currentId);
    const version = byId.get(currentId);
    if (!version) {
      return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'MISSING_PARENT_VERSION', { versionId: currentId });
    }
    if (previousDepth !== null && version.depth !== previousDepth - 1) {
      return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'DEPTH_MISMATCH', { versionId: version.versionId });
    }
    if (version.depth > PROFILE_LIMITS.maxHistory - 1) {
      return refusal(PROFILE_TRANSFER_CODES.HISTORY_TOO_DEEP, 'HISTORY_TOO_DEEP', { depth: version.depth });
    }
    previousDepth = version.depth;
    currentId = version.parentVersionId;
  }
  if (slot.baseVersionId !== undefined && !byId.has(slot.baseVersionId)) {
    return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'BASE_VERSION_MISSING', { baseVersionId: slot.baseVersionId });
  }
  return { ok: true, versions: byId, rows: normalizedRows };
}

function validateSessionIdentity(value, expectedKind) {
  if (!isBoundedId(value)) return false;
  return value === expectedKind;
}

/* -------------------------------------------------------------------------- */
/* Default real-domain validators and slot validator context                 */
/* -------------------------------------------------------------------------- */

function restoreInto(factory, snapshot, label) {
  try {
    const temp = factory();
    const outcome = temp.restore(snapshot);
    if (outcome && (outcome.ok === false || outcome.restored === false)) {
      return { ok: false, code: 'SLOT_INVALID', reason: outcome.reason || outcome.code || label };
    }
    if (outcome === false) return { ok: false, code: 'SLOT_INVALID', reason: label };
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'SLOT_INVALID', reason: error && (error.reason || error.code || error.message) || label };
  }
}

function defaultSlotValidators(contextDefaults = {}) {
  const defaults = isPlainObject(contextDefaults) ? contextDefaults : {};
  return {
    settings: (snapshot, ctx = {}) => {
      const playerId = ctx.playerId ?? defaults.playerId;
      const checked = validateSettingsSnapshot(snapshot, { playerId });
      return checked.ok ? { ok: true } : { ok: false, code: checked.code || 'INVALID_SETTINGS', reason: checked.reason || checked.code };
    },
    segments: (snapshot) => {
      if (!isPlainObject(snapshot)) return { ok: false, code: 'INVALID_SEGMENTS_SNAPSHOT', reason: 'NOT_PLAIN' };
      if (Array.isArray(snapshot.openSegments)) {
        if (!snapshot.openSegments.every((entry) => isPlainObject(entry) && isBoundedId(entry.segmentId))) {
          return { ok: false, code: 'INVALID_SEGMENTS_SNAPSHOT', reason: 'INVALID_OPEN_SEGMENT' };
        }
        return { ok: true };
      }
      if (Array.isArray(snapshot.entries) && hasOwn(snapshot, 'openSegmentId')) {
        if (!snapshot.entries.every((entry) => isPlainObject(entry) && isBoundedId(entry.segmentId))) {
          return { ok: false, code: 'INVALID_SEGMENTS_SNAPSHOT', reason: 'INVALID_SEGMENT_ENTRY' };
        }
        return { ok: true };
      }
      return { ok: false, code: 'INVALID_SEGMENTS_SNAPSHOT', reason: 'INVALID_SHAPE' };
    },
    telemetry: (snapshot) => (isPlainObject(snapshot)
      ? { ok: true }
      : { ok: false, code: 'INVALID_TELEMETRY_SNAPSHOT', reason: 'NOT_PLAIN' }),
    modes: (snapshot) => (isPlainObject(snapshot) && Array.isArray(snapshot.openSegments) && Array.isArray(snapshot.vehicles)
      ? { ok: true }
      : { ok: false, code: 'INVALID_MODES_SNAPSHOT', reason: 'INVALID_SHAPE' }),
    fleetActors: (snapshot) => (isPlainObject(snapshot) && Array.isArray(snapshot.actors)
      ? { ok: true }
      : { ok: false, code: 'INVALID_FLEET_ACTORS_SNAPSHOT', reason: 'INVALID_SHAPE' }),
    taxiService: (snapshot) => (isPlainObject(snapshot) && typeof snapshot.version === 'string'
      ? { ok: true }
      : { ok: false, code: 'INVALID_TAXI_SERVICE_SNAPSHOT', reason: 'INVALID_SHAPE' }),
    economyClock: (snapshot, ctx) => restoreInto(() => createEconomyClock({ startTick: 0 }), snapshot, 'INVALID_ECONOMY_CLOCK'),
    economyTariff: (snapshot) => restoreInto(() => createTariffProgram({ tick: 0 }), snapshot, 'INVALID_TARIFF'),
    economyLedger: (snapshot) => restoreInto(
      () => createSettlementLedger({ tariff: createTariffProgram({ tick: 0 }), tick: 0 }),
      snapshot,
      'INVALID_LEDGER',
    ),
    economyReviews: (snapshot) => restoreInto(() => createReviewStore({ tick: 0 }), snapshot, 'INVALID_REVIEWS'),
    kpi: (snapshot) => restoreInto(() => createKpiStore({ tick: 0 }), snapshot, 'INVALID_KPI'),
    companyFinance: (snapshot) => {
      if (snapshot === null || snapshot === undefined) return { ok: true };
      return restoreInto(() => createCompanyFinanceLedger({ tick: 0 }), snapshot, 'INVALID_COMPANY_FINANCE');
    },
    progress: (snapshot, ctx = {}) => {
      const playerId = ctx.playerId ?? defaults.playerId;
      const checked = validatePlayerProgressSnapshot(snapshot, { playerId });
      return checked.ok ? { ok: true } : { ok: false, code: checked.reason || 'INVALID_PROGRESS', reason: checked.reason };
    },
    daily: (snapshot, ctx = {}) => {
      const playerId = ctx.playerId ?? defaults.playerId;
      const checked = validateDailySnapshot(snapshot, { playerId });
      return checked.ok ? { ok: true } : { ok: false, code: checked.reason || 'INVALID_DAILY', reason: checked.reason };
    },
    challenges: (snapshot, ctx = {}) => {
      const playerId = ctx.playerId ?? defaults.playerId;
      const checked = validateChallengeDirectorSnapshot(snapshot, {
        playerId,
        seed: snapshot && snapshot.seed,
        directorId: snapshot && snapshot.directorId,
      });
      return checked.ok ? { ok: true } : { ok: false, code: checked.reason || 'INVALID_CHALLENGES', reason: checked.reason, field: checked.field };
    },
    campaign: (snapshot, ctx = {}) => {
      const playerId = ctx.playerId ?? defaults.playerId;
      if (!isPlainObject(snapshot)) return { ok: false, code: 'INVALID_CAMPAIGN', reason: 'NOT_PLAIN' };
      try {
        const tempProgress = createPlayerProgress({ playerId });
        const temp = createCampaign({ progress: tempProgress });
        const outcome = temp.restore(snapshot);
        return outcome && outcome.ok === true
          ? { ok: true }
          : { ok: false, code: outcome?.reason || 'INVALID_CAMPAIGN', reason: outcome?.reason || 'INVALID_CAMPAIGN' };
      } catch (error) {
        return { ok: false, code: error?.reason || 'INVALID_CAMPAIGN', reason: error?.reason || error?.message || 'INVALID_CAMPAIGN' };
      }
    },
    tutorial: (snapshot) => {
      const checked = validateTutorialSnapshot(snapshot);
      return checked.ok ? { ok: true } : { ok: false, code: checked.reason || 'INVALID_TUTORIAL', reason: checked.reason };
    },
    jobs: (snapshot) => (isPlainObject(snapshot)
      && (Array.isArray(snapshot.jobs) || Array.isArray(snapshot.pending))
      ? { ok: true }
      : { ok: false, code: 'INVALID_JOBS_SNAPSHOT', reason: 'INVALID_SHAPE' }),
    world: (snapshot, ctx) => {
      if (!isPlainObject(snapshot)) return { ok: false, code: 'INVALID_WORLD_SNAPSHOT', reason: 'NOT_PLAIN' };
      if (snapshot.sessionId !== undefined && snapshot.sessionId !== ctx.sessionId) {
        return { ok: false, code: 'INVALID_WORLD_SNAPSHOT', reason: 'SESSION_MISMATCH' };
      }
      if (snapshot.hero !== undefined) {
        if (!isPlainObject(snapshot.hero)
          || !Number.isFinite(snapshot.hero.x)
          || !Number.isFinite(snapshot.hero.z)
          || !Number.isFinite(snapshot.hero.yaw)) {
          return { ok: false, code: 'INVALID_WORLD_SNAPSHOT', reason: 'INVALID_HERO' };
        }
      }
      return { ok: true };
    },
    decor: (snapshot) => (snapshot === null || snapshot === undefined || isPlainObject(snapshot)
      ? { ok: true }
      : { ok: false, code: 'INVALID_DECOR_SLOT', reason: 'NOT_PLAIN' }),
  };
}

function runSlotValidator(validator, snapshot, context, slot) {
  let result;
  try {
    result = validator(snapshot, context);
  } catch (error) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SLOT_VALIDATOR_THREW', {
      slot,
      nestedCode: error?.reason || error?.code || null,
      message: error?.message ? String(error.message).slice(0, 256) : null,
    });
  }
  if (result === true || result === undefined) return { ok: true };
  if (result === false) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SLOT_INVALID', { slot });
  }
  if (isPlainObject(result)) {
    if (result.ok === true) return { ok: true };
    return refusal(SAVEFILE_CODES.PARSE_ERROR, `SLOT_INVALID:${slot}`, {
      slot,
      nestedCode: result.code ?? null,
      nestedReason: result.reason ?? null,
      nestedField: result.field ?? null,
    });
  }
  if (typeof result === 'string') {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, `SLOT_INVALID:${slot}`, { slot, nestedReason: result });
  }
  return refusal(SAVEFILE_CODES.PARSE_ERROR, `SLOT_INVALID:${slot}`, { slot });
}

/* -------------------------------------------------------------------------- */
/* Coherent capture, session rows and archive digests                         */
/* -------------------------------------------------------------------------- */

/**
 * Capture a coherent checkpoint record from capture adapters without writing
 * any live state. Adapters follow the checkpoint service contract:
 * `{ slot, tick?, capture }`. Subsystem ticks must match `tick`.
 */
export function captureCoherentCheckpoint(input = {}) {
  if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'INVALID_CAPTURE_INPUT');
  const { context, tick, generation, adapters, versions } = input;
  if (!isPlainObject(context)) return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'INVALID_CONTEXT');
  if (!isNonNegativeSafeInteger(tick)) return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_TICK');
  if (!isPositiveSafeInteger(generation)) return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_GENERATION');
  if (!Array.isArray(adapters)) return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'INVALID_ADAPTERS');
  const fixedVersions = versions ?? context.versions;
  const slots = {};
  for (const adapter of adapters) {
    if (!isPlainObject(adapter) || typeof adapter.slot !== 'string') {
      return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'INVALID_ADAPTER');
    }
    if (adapter.tick !== undefined) {
      let domainTick;
      try {
        domainTick = typeof adapter.tick === 'function' ? adapter.tick() : adapter.tick;
      } catch {
        return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'SUBSYSTEM_TICK_THREW', { slot: adapter.slot });
      }
      if (domainTick !== tick) {
        return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'SUBSYSTEM_TICK_MISMATCH', {
          slot: adapter.slot,
          tick,
          domainTick,
        });
      }
    }
    if (typeof adapter.capture !== 'function') continue;
    try {
      slots[adapter.slot] = adapter.capture({ tick, context });
    } catch (error) {
      return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'SUBSYSTEM_CAPTURE_THREW', {
        slot: adapter.slot,
        message: error && error.message ? String(error.message).slice(0, 256) : null,
      });
    }
  }
  const built = buildCheckpointRecord({
    context: fixedVersions ? { ...context, versions: fixedVersions } : context,
    tick,
    generation,
    slots,
    protectedFacts: [],
  });
  if (!built.ok) {
    return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'CHECKPOINT_CAPTURE_FAILED', {
      nestedCode: built.code ?? null,
      nestedReason: built.reason ?? null,
      details: built.details ?? null,
    });
  }
  return deepFreeze({
    ok: true,
    record: built.record,
    slots: built.record.snapshot.slots,
    generation,
    tick,
    bytes: built.bytes,
  });
}

function sortRowsByPrimaryKey(store, rows) {
  const keyPath = STORE_KEY_PATH[store];
  return [...rows].sort((left, right) => compareCodeUnits(String(left[keyPath]), String(right[keyPath])));
}

function serializeRows(rows, stores = SAVEFILE_ROW_STORES) {
  const out = {};
  for (const store of stores) out[store] = sortRowsByPrimaryKey(store, rows[store] ?? []);
  return out;
}

function rowKeyFor(store, row) {
  return row[STORE_KEY_PATH[store]];
}

function validateRowRecord(store, row, context = {}) {
  if (!isPlainObject(row)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_NOT_PLAIN', { store });
  }
  const measured = validateRecord(store, row);
  if (!measured.ok) {
    if (['BODY_TOO_LARGE', 'RECORD_TOO_LARGE', 'DEPTH_EXCEEDED', 'ENTRY_LIMIT'].includes(measured.code)) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, measured.reason || measured.code, {
        store,
        details: measured.details ?? {},
      });
    }
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_INVALID', {
      store,
      nestedCode: measured.code ?? null,
      nestedReason: measured.reason ?? null,
    });
  }
  if (store === 'profiles') {
    const checked = validateProfileVersionRecord(row, {
      engineVersion: context.engineVersion,
    });
    if (!checked.ok) return mapProfileFailure(checked);
  } else if (store === 'profileActivations') {
    const checked = validateActivationRecord(row, { engineVersion: context.engineVersion });
    if (!checked.ok) {
      const reason = checked.reason || checked.code || 'INVALID_ACTIVATION';
      if (/CHECKSUM/.test(String(checked.code)) || /CHECKSUM/.test(String(reason))) {
        return refusal(PROFILE_TRANSFER_CODES.PROFILE_CHECKSUM_MISMATCH, reason, { nestedCode: checked.code ?? null });
      }
      if (checked.code === 'ENGINE_MISMATCH' || reason === 'ENGINE_MISMATCH') {
        return refusal(PROFILE_TRANSFER_CODES.ENGINE_INCOMPATIBLE, reason);
      }
      if (reason === 'MISSING_FIELD') {
        return refusal(SAVEFILE_CODES.MISSING_FIELD, reason, { field: checked.details?.field ?? null });
      }
      return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, reason, { nestedCode: checked.code ?? null });
    }
  }
  return { ok: true, row, key: measured.key };
}

function deriveProfileRows(record, options = {}) {
  const slots = record.snapshot.slots;
  const checked = validateProfileSlot(slots.profiles, {
    profileId: record.profileId,
    engineVersion: record.engineVersion,
    activeVersionId: record.activeVersionId,
    learningEpoch: record.learningEpoch,
    sessionId: record.sessionId,
    playerId: record.playerId,
  });
  if (!checked.ok) return checked;
  const profileRows = [];
  for (const raw of checked.rows) {
    const validated = validateRowRecord('profiles', raw, { engineVersion: record.engineVersion });
    if (!validated.ok) return validated;
    profileRows.push(raw);
  }
  profileRows.sort((left, right) => compareCodeUnits(left.versionId, right.versionId));
  const baseVersionId = slots.profiles.baseVersionId
    ?? [...checked.versions.values()].find((version) => version.parentVersionId === null)?.versionId
    ?? null;
  if (!baseVersionId) return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'BASE_VERSION_MISSING');
  let activationRow;
  try {
    activationRow = buildActivationRow({
      schemaVersion: PROFILE_ACTIVATION_SCHEMA_VERSION,
      profileId: record.profileId,
      activeVersionId: record.activeVersionId,
      baseVersionId,
      sequence: isPositiveSafeInteger(options.activationSequence) ? options.activationSequence : 1,
      learningEpoch: record.learningEpoch,
      tick: record.tick,
      activatedAt: null,
      playerId: record.playerId,
      sessionId: record.sessionId,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      engineVersion: record.engineVersion,
    });
  } catch (error) {
    const described = describeError(error, 'INVALID_PROFILE');
    return refusal(PROFILE_TRANSFER_CODES.INVALID_PROFILE, described.reason, { message: described.message });
  }
  const activationCheck = validateRowRecord('profileActivations', activationRow, { engineVersion: record.engineVersion });
  if (!activationCheck.ok) return activationCheck;
  return {
    ok: true,
    profiles: profileRows,
    profileActivations: [activationRow],
    versions: checked.versions,
  };
}

function deriveProgressionRows(record) {
  const built = buildProgressionRows(record);
  if (!built || built.ok !== true) {
    const code = built?.code || 'PROGRESS_ROW_INVALID';
    if (code === 'BODY_TOO_LARGE' || code === 'RECORD_TOO_LARGE' || code === 'DEPTH_EXCEEDED' || code === 'ENTRY_LIMIT') {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, built.reason || code, { details: built.details ?? {} });
    }
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'PROGRESSION_ROWS_INVALID', {
      nestedCode: code,
      nestedReason: built?.reason ?? null,
    });
  }
  const progress = [];
  const settings = [];
  for (const entry of built.rows) {
    if (entry.store === 'settings') settings.push(entry.record);
    else if (entry.store === 'progress') progress.push(entry.record);
  }
  if (settings.length !== 1) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'SETTINGS_ROW_MISSING', { field: 'rows.settings' });
  }
  return {
    ok: true,
    progress: sortRowsByPrimaryKey('progress', progress),
    settings,
  };
}

/**
 * Derive the complete repository row set for a session archive from a valid
 * checkpoint record plus optional durable `segments`/`scenarios` rows.
 */
export function deriveSessionRows(recordInput, options = {}) {
  try {
    if (!isPlainObject(recordInput) || !isPlainObject(recordInput.snapshot) || !isPlainObject(recordInput.snapshot.slots)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_CHECKPOINT_RECORD');
    }
    if (options !== undefined && !isPlainObject(options)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    }
    const extra = isPlainObject(options.extraRows) ? options.extraRows : {};
    const profileRows = deriveProfileRows(recordInput, options);
    if (!profileRows.ok) return profileRows;
    const progression = deriveProgressionRows(recordInput);
    if (!progression.ok) return progression;
    const rows = {
      profiles: profileRows.profiles,
      profileActivations: profileRows.profileActivations,
      segments: [],
      scenarios: [],
      progress: progression.progress,
      settings: progression.settings,
    };
    for (const store of ['segments', 'scenarios']) {
      const list = Array.isArray(extra[store]) ? extra[store] : [];
      for (let index = 0; index < list.length; index += 1) {
        const row = list[index];
        const checked = validateRowRecord(store, row);
        if (!checked.ok) return checked;
        if (row.sessionId !== recordInput.sessionId) {
          return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_SESSION_MISMATCH', { store, index });
        }
        rows[store].push(row);
      }
      rows[store] = sortRowsByPrimaryKey(store, rows[store]);
    }
    return deepFreeze({ ok: true, rows });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
  }
}

function normalizeRowsObject(rowsInput) {
  if (!isPlainObject(rowsInput)) return { ok: false };
  for (const key of Object.keys(rowsInput)) {
    if (!SAVEFILE_ROW_STORES.includes(key)) return { ok: false, key };
  }
  for (const store of SAVEFILE_ROW_STORES) {
    if (!Array.isArray(rowsInput[store])) return { ok: false, key: store };
  }
  return { ok: true, rows: rowsInput };
}

function progressEntryMap(rows) {
  const map = new Map();
  for (const row of rows.progress) map.set(row.recordId, row);
  return map;
}

function computeSessionDigests(record, rowsNormalized) {
  const slots = record.snapshot.slots;
  const progressSlot = slots.progress;
  const dailySlot = slots.daily;
  const ledgerSlot = slots.economyLedger;
  const xp = {
    balanceMicroXp: progressSlot.xpBalance,
    entries: Array.isArray(progressSlot.entries) ? progressSlot.entries.length : 0,
    digest: savefileDigest(progressSlot),
  };
  const daily = {
    dailyDate: dailySlot?.set?.dailyDate ?? dailySlot?.calendar?.activeDate ?? null,
    rewardCount: Array.isArray(dailySlot?.rewardRegistry) ? dailySlot.rewardRegistry.length : 0,
    rowCount: Array.isArray(dailySlot?.rows) ? dailySlot.rows.length : 0,
    digest: savefileDigest(dailySlot),
  };
  const settlements = {
    count: Array.isArray(ledgerSlot?.settlements) ? ledgerSlot.settlements.length : 0,
    digest: savefileDigest(ledgerSlot),
  };
  const economyDigest = savefileDigest({
    economyEpoch: record.economyEpoch,
    economyClock: slots.economyClock,
    economyTariff: slots.economyTariff,
    economyLedger: slots.economyLedger,
    economyReviews: slots.economyReviews,
    kpi: slots.kpi,
    companyFinance: slots.companyFinance ?? null,
  });
  return {
    slots: savefileDigest(slots),
    rows: savefileDigest(rowsNormalized),
    xp,
    daily,
    settlements,
    economy: economyDigest,
  };
}

function validateSessionRows(record, rowsInput, context) {
  const normalizedCheck = normalizeRowsObject(rowsInput);
  if (!normalizedCheck.ok) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'ROWS_MISSING_STORE', { field: normalizedCheck.key ?? 'rows' });
  }
  const rows = normalizedCheck.rows;
  const sorted = {};
  for (const store of SAVEFILE_ROW_STORES) {
    if (!Array.isArray(rows[store])) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'ROWS_MISSING_STORE', { field: `rows.${store}` });
    }
    const list = rows[store];
    const seenKeys = new Set();
    for (let index = 0; index < list.length; index += 1) {
      const row = list[index];
      const checked = validateRowRecord(store, row, { engineVersion: record.engineVersion });
      if (!checked.ok) {
        return { ...checked, details: { ...(checked.details ?? {}), store, index } };
      }
      const key = rowKeyFor(store, row);
      if (seenKeys.has(key)) {
        return refusal(SAVEFILE_CODES.DUPLICATE_KEY, 'DUPLICATE_ROW_KEY', { store, index });
      }
      seenKeys.add(key);
      if (index > 0) {
        const previousKey = rowKeyFor(store, list[index - 1]);
        if (compareCodeUnits(String(previousKey), String(key)) >= 0) {
          return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROWS_UNSORTED', { store, index });
        }
      }
      if (store === 'profiles') {
        if (row.profileId !== record.profileId || row.body.profileId !== record.profileId) {
          return refusal(PROFILE_TRANSFER_CODES.IMPORT_PROFILE_MISMATCH, 'ROW_PROFILE_MISMATCH', { store, index });
        }
      } else if (store === 'profileActivations') {
        if (row.profileId !== record.profileId || row.body.profileId !== record.profileId) {
          return refusal(PROFILE_TRANSFER_CODES.IMPORT_PROFILE_MISMATCH, 'ACTIVATION_PROFILE_MISMATCH', { store, index });
        }
      } else if (store === 'segments' || store === 'scenarios') {
        if (row.sessionId !== record.sessionId) {
          return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_SESSION_MISMATCH', { store, index });
        }
      } else if (store === 'progress') {
        if (row.sessionId !== record.sessionId) {
          return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_SESSION_MISMATCH', { store, index });
        }
        if (row.generation !== record.generation || row.tick !== record.tick) {
          return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'PROGRESS_ROW_GENERATION_MISMATCH', {
            store,
            index,
            generation: row.generation ?? null,
            tick: row.tick ?? null,
          });
        }
      } else if (store === 'settings') {
        if (row.playerId !== record.playerId) {
          return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_SESSION_MISMATCH', { store, index });
        }
      }
    }
    sorted[store] = list;
  }
  const slots = record.snapshot.slots;
  const profileRowsById = new Map(sorted.profiles.map((row) => [row.versionId, row]));
  const slotProfile = slots.profiles;
  for (const version of slotProfile.versions) {
    const row = profileRowsById.get(version.versionId);
    if (!row) {
      return refusal(PROFILE_TRANSFER_CODES.HISTORY_INCOMPLETE, 'PROFILE_ROW_MISSING', {
        versionId: version.versionId,
      });
    }
    if (savefileDigest(row.body) !== savefileDigest(version)) {
      return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'PROFILE_ROW_SLOT_MISMATCH', {
        versionId: version.versionId,
      });
    }
  }
  if (sorted.profileActivations.length !== 1) {
    return refusal(PROFILE_TRANSFER_CODES.IMPORT_ACTIVATION_MISSING, 'ACTIVATION_ROW_COUNT', {
      count: sorted.profileActivations.length,
    });
  }
  const activation = sorted.profileActivations[0];
  if (activation.profileId !== record.profileId
    || activation.body.activeVersionId !== record.activeVersionId
    || activation.body.learningEpoch !== record.learningEpoch
    || activation.body.playerId !== record.playerId
    || activation.body.sessionId !== record.sessionId
    || activation.body.engineVersion !== record.engineVersion) {
    return refusal(PROFILE_TRANSFER_CODES.IMPORT_TARGET_MISMATCH, 'ACTIVATION_IDENTITY_MISMATCH');
  }
  const progressRows = progressEntryMap(sorted);
  const requireSnapshotRow = (recordId, slotValue, label) => {
    const row = progressRows.get(recordId);
    if (!row) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'PROGRESS_ROW_MISSING', { recordId, label });
    }
    if (!isPlainObject(row.body) || !isPlainObject(row.body.snapshot)
      || savefileDigest(row.body.snapshot) !== savefileDigest(slotValue)) {
      return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'PROGRESS_ROW_SLOT_MISMATCH', { recordId, label });
    }
    return { ok: true };
  };
  const xpRow = requireSnapshotRow(`xp:${record.sessionId}`, slots.progress, 'xp');
  if (!xpRow.ok) return xpRow;
  const dailyRow = requireSnapshotRow(`daily:${record.sessionId}`, slots.daily, 'daily');
  if (!dailyRow.ok) return dailyRow;
  const challengeRow = requireSnapshotRow(`challenges:${record.sessionId}`, slots.challenges, 'challenges');
  if (!challengeRow.ok) return challengeRow;
  const trackerSnapshot = isPlainObject(slots.missions) && isPlainObject(slots.missions.tracker)
    ? slots.missions.tracker
    : (isPlainObject(slots.campaign) && isPlainObject(slots.campaign.tracker) ? slots.campaign.tracker : null);
  if (trackerSnapshot !== null) {
    const trackerRow = requireSnapshotRow(`tracker:${record.sessionId}`, trackerSnapshot, 'tracker');
    if (!trackerRow.ok) return trackerRow;
  }
  const campaignRow = progressRows.get(`campaign:${record.sessionId}`);
  if (isPlainObject(slots.campaign)) {
    if (!campaignRow) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'PROGRESS_ROW_MISSING', {
        recordId: `campaign:${record.sessionId}`,
        label: 'campaign',
      });
    }
    const expectedDigest = typeof slots.campaign.catalogDigest === 'string' ? slots.campaign.catalogDigest : null;
    const expectedJournal = Array.isArray(slots.campaign.journal) ? slots.campaign.journal : [];
    if (!isPlainObject(campaignRow.body)
      || campaignRow.body.catalogDigest !== expectedDigest
      || savefileDigest(campaignRow.body.journal ?? []) !== savefileDigest(expectedJournal)) {
      return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'PROGRESS_ROW_SLOT_MISMATCH', {
        recordId: `campaign:${record.sessionId}`,
        label: 'campaign',
      });
    }
  }
  const settingsRows = sorted.settings;
  if (settingsRows.length !== 1) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'SETTINGS_ROW_COUNT', { count: settingsRows.length });
  }
  const settingsRow = settingsRows[0];
  const settingsSlot = slots.settings;
  if (!isPlainObject(settingsRow.body) || !isPlainObject(settingsSlot)
    || settingsRow.playerId !== settingsSlot.playerId
    || savefileDigest(settingsRow.body.controlPreferences ?? null)
      !== savefileDigest(settingsSlot.controlPreferences ?? null)) {
    return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'SETTINGS_ROW_SLOT_MISMATCH');
  }
  const digests = computeSessionDigests(record, sorted);
  return { ok: true, rows: sorted, digests };
}

function validateDigestsObject(digestsInput, computed, sessionKind) {
  if (!isPlainObject(digestsInput)) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'DIGESTS_INVALID', { field: `${sessionKind}.digests` });
  }
  const fail = (field) => refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'ARCHIVE_DIGEST_MISMATCH', {
    sessionKind,
    field,
  });
  if (digestsInput.slots !== computed.slots) return fail('digests.slots');
  if (digestsInput.rows !== computed.rows) return fail('digests.rows');
  if (!isPlainObject(digestsInput.xp)) return fail('digests.xp');
  if (digestsInput.xp.balanceMicroXp !== computed.xp.balanceMicroXp) return fail('digests.xp.balanceMicroXp');
  if (digestsInput.xp.entries !== computed.xp.entries) return fail('digests.xp.entries');
  if (digestsInput.xp.digest !== computed.xp.digest) return fail('digests.xp.digest');
  if (!isPlainObject(digestsInput.daily)) return fail('digests.daily');
  if (digestsInput.daily.dailyDate !== computed.daily.dailyDate) return fail('digests.daily.dailyDate');
  if (digestsInput.daily.rewardCount !== computed.daily.rewardCount) return fail('digests.daily.rewardCount');
  if (digestsInput.daily.rowCount !== computed.daily.rowCount) return fail('digests.daily.rowCount');
  if (digestsInput.daily.digest !== computed.daily.digest) return fail('digests.daily.digest');
  if (!isPlainObject(digestsInput.settlements)) return fail('digests.settlements');
  if (digestsInput.settlements.count !== computed.settlements.count) return fail('digests.settlements.count');
  if (digestsInput.settlements.digest !== computed.settlements.digest) return fail('digests.settlements.digest');
  if (digestsInput.economy !== computed.economy) return fail('digests.economy');
  return { ok: true };
}

function buildSessionArchiveInternal(input = {}) {
  if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_ARCHIVE_INPUT');
  let record = input.record ?? input.checkpoint ?? null;
  if (!record) {
    const capture = captureCoherentCheckpoint({
      context: input.context,
      tick: input.tick,
      generation: input.generation,
      adapters: input.adapters,
      versions: input.versions,
    });
    if (!capture.ok) return capture;
    record = capture.record;
  }
  const payloadVersions = {
    engine: record.engineVersion,
    physics: record.physicsVersion,
    map: record.mapVersion,
  };
  const sessionKind = input.sessionKind ?? record.sessionKind;
  if (!SESSION_KIND_SET.has(sessionKind) || record.sessionKind !== sessionKind) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION_KIND');
  }
  const expectedKind = sessionKind;
  if (!validateSessionIdentity(record.sessionKind, expectedKind)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION_KIND');
  }
  const checked = validateCheckpointRecord(record, {
    expectedSessionId: record.sessionId,
    expectedSessionKind: record.sessionKind,
    expectedPlayerId: record.playerId,
    expectedProfileId: record.profileId,
    expectedVersions: payloadVersions,
  });
  if (!checked.ok) return mapCheckpointFailure(checked);
  const profileCheck = validateProfileSlot(record.snapshot.slots.profiles, {
    profileId: record.profileId,
    engineVersion: record.engineVersion,
    activeVersionId: record.activeVersionId,
    learningEpoch: record.learningEpoch,
    sessionId: record.sessionId,
    playerId: record.playerId,
  });
  if (!profileCheck.ok) return profileCheck;
  const rowsResult = input.rows
    ? validateSessionRows(record, input.rows, { engineVersion: record.engineVersion })
    : deriveSessionRows(record, { extraRows: input.extraRows, activationSequence: input.activationSequence });
  if (!rowsResult.ok) return rowsResult;
  const rows = rowsResult.rows;
  const digests = rowsResult.digests ?? computeSessionDigests(record, rows);
  const archive = {
    archiveVersion: SAVEFILE_SESSION_ARCHIVE_VERSION,
    sessionId: record.sessionId,
    sessionKind: record.sessionKind,
    playerId: record.playerId,
    profileId: record.profileId,
    activeVersionId: record.activeVersionId,
    generation: record.generation,
    tick: record.tick,
    worldEpoch: record.worldEpoch,
    learningEpoch: record.learningEpoch,
    economyEpoch: record.economyEpoch,
    versions: {
      engine: record.engineVersion,
      physics: record.physicsVersion,
      map: record.mapVersion,
    },
    checkpoint: cloneJSONStrict(record),
    rows: serializeRows(rows),
    digests: cloneJSONStrict(digests),
  };
  return deepFreeze({
    ok: true,
    archive,
    record: archive.checkpoint,
    rows: archive.rows,
    digests: archive.digests,
  });
}

/**
 * Build a validated frozen session archive (`sessions.ACADEMY`/`CHAOS`) from a
 * checkpoint record, capture adapters, or explicit rows; never invents values.
 */
export function buildSessionArchive(input = {}) {
  try {
    const built = buildSessionArchiveInternal(input);
    if (!built.ok) return built;
    return deepFreeze({
      ok: true,
      archive: built.archive,
      checkpoint: built.record,
      rows: built.rows,
      digests: built.digests,
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
  }
}

/* -------------------------------------------------------------------------- */
/* Session archive validation                                                */
/* -------------------------------------------------------------------------- */

const SESSION_ARCHIVE_FIELDS = Object.freeze([
  'archiveVersion', 'sessionId', 'sessionKind', 'playerId', 'profileId',
  'activeVersionId', 'generation', 'tick', 'worldEpoch', 'learningEpoch',
  'economyEpoch', 'versions', 'checkpoint', 'rows', 'digests',
]);
const SESSION_VERSION_FIELDS = Object.freeze(['engine', 'physics', 'map']);
const PAYLOAD_VERSION_FIELDS = Object.freeze(['engine', 'physics', 'map', 'schema']);
const PAYLOAD_FIELDS = Object.freeze(['versions', 'sessions', 'decor', 'optional', 'sizes']);
const ENVELOPE_FIELDS = Object.freeze([
  'format', 'formatVersion', 'integrityVersion', 'schemaVersion',
  'createdAt', 'payload', 'checksum',
]);
const SIZE_FIELDS = Object.freeze(['slots', 'payloadBytes', 'totalBytes', 'capBytes']);
const DECOR_KINDS = Object.freeze(['ACADEMY', 'CHAOS']);

function checkExactFields(object, required, allowed, label, missingCode = SAVEFILE_CODES.MISSING_FIELD) {
  if (!isPlainObject(object)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'NOT_PLAIN_OBJECT', { field: label });
  }
  for (const name of required) {
    if (!hasOwn(object, name)) {
      return refusal(missingCode, 'MISSING_FIELD', { field: `${label}.${name}` });
    }
  }
  for (const name of Object.keys(object)) {
    if (!allowed.includes(name)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `${label}.${name}` });
    }
  }
  return { ok: true };
}

function validateVersionsObject(raw, fields, label) {
  const exact = checkExactFields(raw, fields, fields, label);
  if (!exact.ok) return exact;
  const out = {};
  for (const name of fields) {
    if (!isBoundedId(raw[name])) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_VERSION', { field: `${label}.${name}` });
    }
    out[name] = raw[name];
  }
  return { ok: true, versions: out };
}

function validateSessionArchiveValue(raw, expectedKind, payloadVersions, options = {}) {
  const exact = checkExactFields(raw, SESSION_ARCHIVE_FIELDS, SESSION_ARCHIVE_FIELDS, `sessions.${expectedKind}`);
  if (!exact.ok) return exact;
  if (raw.archiveVersion !== SAVEFILE_SESSION_ARCHIVE_VERSION) {
    if (isPositiveSafeInteger(raw.archiveVersion) && raw.archiveVersion > SAVEFILE_SESSION_ARCHIVE_VERSION) {
      return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'SESSION_ARCHIVE_VERSION_TOO_NEW', {
        field: `sessions.${expectedKind}.archiveVersion`,
      });
    }
    return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'UNSUPPORTED_SESSION_ARCHIVE_VERSION', {
      field: `sessions.${expectedKind}.archiveVersion`,
    });
  }
  if (!isBoundedId(raw.sessionId)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION_ID', { field: `${expectedKind}.sessionId` });
  if (raw.sessionKind !== expectedKind || !validateSessionIdentity(raw.sessionKind, expectedKind)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSION_KIND_MISMATCH', { field: `${expectedKind}.sessionKind` });
  }
  for (const field of ['playerId', 'profileId', 'activeVersionId']) {
    if (!isBoundedId(raw[field])) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_IDENTITY', { field: `${expectedKind}.${field}` });
    }
  }
  if (!isPositiveSafeInteger(raw.generation)) {
    return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_GENERATION', { field: `${expectedKind}.generation` });
  }
  for (const field of ['tick', 'worldEpoch', 'learningEpoch', 'economyEpoch']) {
    if (!isNonNegativeSafeInteger(raw[field])) {
      return refusal(SAVEFILE_CODES.INVALID_COUNTER, `INVALID_${field.toUpperCase()}`, { field: `${expectedKind}.${field}` });
    }
  }
  const versionsCheck = validateVersionsObject(raw.versions, SESSION_VERSION_FIELDS, `sessions.${expectedKind}.versions`);
  if (!versionsCheck.ok) return versionsCheck;
  if (versionsCheck.versions.engine !== payloadVersions.engine) {
    return refusal(PROFILE_TRANSFER_CODES.ENGINE_INCOMPATIBLE, 'ENGINE_MISMATCH', {
      field: `sessions.${expectedKind}.versions.engine`,
      expected: payloadVersions.engine,
      actual: versionsCheck.versions.engine,
    });
  }
  if (versionsCheck.versions.physics !== payloadVersions.physics
    || versionsCheck.versions.map !== payloadVersions.map) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'VERSION_MISMATCH', {
      field: `sessions.${expectedKind}.versions`,
      expected: { physics: payloadVersions.physics, map: payloadVersions.map },
      actual: { physics: versionsCheck.versions.physics, map: versionsCheck.versions.map },
    });
  }
  if (!isPlainObject(raw.checkpoint)) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'CHECKPOINT_INVALID', { field: `${expectedKind}.checkpoint` });
  }
  const builtIn = defaultSlotValidators({
    playerId: raw.playerId,
    sessionId: raw.sessionId,
    profileId: raw.profileId,
  });
  const hostValidators = isPlainObject(options.slotValidators) ? options.slotValidators : {};
  const checkpointValidators = { ...builtIn, ...hostValidators };
  delete checkpointValidators.profiles;
  const checkedRecord = validateCheckpointRecord(raw.checkpoint, {
    expectedSessionId: raw.sessionId,
    expectedSessionKind: expectedKind,
    expectedPlayerId: raw.playerId,
    expectedProfileId: raw.profileId,
    expectedVersions: {
      engine: versionsCheck.versions.engine,
      physics: versionsCheck.versions.physics,
      map: versionsCheck.versions.map,
    },
    slotValidators: checkpointValidators,
  });
  if (!checkedRecord.ok) {
    const mapped = mapCheckpointFailure(checkedRecord);
    if (mapped.code === SAVEFILE_CODES.PARSE_ERROR && mapped.reason === 'CHECKPOINT_INVALID') {
      const nestedCode = mapped.nestedCode;
      const nestedReason = mapped.nestedReason;
      if (typeof nestedReason === 'string' && nestedReason.startsWith('SLOT_INVALID')) {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, nestedReason, {
          slot: nestedReason.split(':')[1] ?? null,
          nestedCode,
          nestedReason,
        });
      }
    }
    return mapped;
  }
  const checkpoint = raw.checkpoint;
  for (const field of [
    'sessionId', 'sessionKind', 'playerId', 'profileId', 'activeVersionId',
    'generation', 'tick', 'worldEpoch', 'learningEpoch', 'economyEpoch',
  ]) {
    if (checkpoint[field] !== raw[field]) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSION_ENVELOPE_MISMATCH', {
        field: `${expectedKind}.${field}`,
      });
    }
  }
  if (checkpoint.engineVersion !== versionsCheck.versions.engine
    || checkpoint.physicsVersion !== versionsCheck.versions.physics
    || checkpoint.mapVersion !== versionsCheck.versions.map) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSION_ENVELOPE_MISMATCH', {
      field: `${expectedKind}.versions`,
    });
  }
  const profileCheck = validateProfileSlot(checkpoint.snapshot.slots.profiles, {
    profileId: raw.profileId,
    engineVersion: versionsCheck.versions.engine,
    activeVersionId: raw.activeVersionId,
    learningEpoch: raw.learningEpoch,
    sessionId: raw.sessionId,
    playerId: raw.playerId,
  });
  if (!profileCheck.ok) return profileCheck;
  const rowsCheck = validateSessionRows(checkpoint, raw.rows, { engineVersion: versionsCheck.versions.engine });
  if (!rowsCheck.ok) return rowsCheck;
  const digestsCheck = validateDigestsObject(raw.digests, rowsCheck.digests, expectedKind);
  if (!digestsCheck.ok) return digestsCheck;
  return {
    ok: true,
    archive: raw,
    rows: rowsCheck.rows,
    digests: rowsCheck.digests,
    checkpoint,
  };
}

/* -------------------------------------------------------------------------- */
/* Payload/envelope build, sizes balance and validation                     */
/* -------------------------------------------------------------------------- */

function normalizeDecorInput(value) {
  if (value === null || value === undefined) return { ok: true, slot: null };
  if (!isPlainObject(value)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DECOR_NOT_PLAIN');
  if (hasOwn(value, 'checksum') && value.version === SAVEFILE_DECOR_VERSION) {
    const checked = validateDecorSlot(value, 'DECOR');
    return checked.ok ? { ok: true, slot: cloneJSONStrict(value) } : checked;
  }
  const built = buildDecorSlot(value);
  return built.ok ? { ok: true, slot: cloneJSONStrict(built.slot) } : built;
}

function normalizeReplayInput(input, explicitReplays) {
  const raw = explicitReplays !== undefined
    ? explicitReplays
    : (isPlainObject(input) && hasOwn(input, 'replays') ? input.replays : []);
  return validateReplays(raw);
}

function buildEnvelopeFromParts(input, options = {}) {
  try {
    if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_BUILD_INPUT');
    if (!hasOwn(input, 'createdAt')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'createdAt' });
    }
    if (!validateIsoUtcTimestamp(input.createdAt)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_CREATED_AT', { field: 'createdAt' });
    }
    if (!hasOwn(input, 'versions') || !isPlainObject(input.versions)) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'versions' });
    }
    const payloadVersions = {
      engine: input.versions.engine,
      physics: input.versions.physics,
      map: input.versions.map,
      schema: input.versions.schema === undefined ? SAVEFILE_PAYLOAD_SCHEMA : input.versions.schema,
    };
    const versionsCheck = validateVersionsObject(payloadVersions, PAYLOAD_VERSION_FIELDS, 'payload.versions');
    if (!versionsCheck.ok) return versionsCheck;
    if (versionsCheck.versions.schema !== SAVEFILE_PAYLOAD_SCHEMA) {
      if (versionsCheck.versions.schema > SAVEFILE_PAYLOAD_SCHEMA) {
        return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'PAYLOAD_SCHEMA_TOO_NEW', { field: 'payload.versions.schema' });
      }
      return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'UNSUPPORTED_PAYLOAD_SCHEMA', { field: 'payload.versions.schema' });
    }
    const rawSessions = input.sessions === undefined ? {} : input.sessions;
    if (!isPlainObject(rawSessions)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSIONS_NOT_PLAIN');
    for (const key of Object.keys(rawSessions)) {
      if (!SESSION_KIND_SET.has(key)) {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `sessions.${key}` });
      }
    }
    const sessions = {};
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const value = rawSessions[kind];
      if (value === null || value === undefined) {
        sessions[kind] = null;
        continue;
      }
      let candidate = value;
      if (!isPlainObject(candidate)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION');
      const isArchive = candidate.archiveVersion === SAVEFILE_SESSION_ARCHIVE_VERSION
        && hasOwn(candidate, 'checkpoint') && hasOwn(candidate, 'rows') && hasOwn(candidate, 'digests');
      if (!isArchive) {
        const builtArchive = buildSessionArchive({
          ...candidate,
          sessionKind: candidate.sessionKind ?? kind,
          slotValidators: options.slotValidators,
        });
        if (!builtArchive.ok) return builtArchive;
        candidate = builtArchive.archive;
      } else {
        let raw;
        try {
          raw = cloneJSONStrict(candidate);
        } catch (error) {
          const described = describeError(error, 'PARSE_ERROR');
          return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
        }
        const checked = validateSessionArchiveValue(raw, kind, versionsCheck.versions, options);
        if (!checked.ok) return checked;
        candidate = raw;
      }
      if (candidate.sessionKind !== kind) {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSION_KIND_MISMATCH', { field: `sessions.${kind}.sessionKind` });
      }
      sessions[kind] = candidate;
    }
    const rawDecor = input.decor === undefined ? {} : input.decor;
    if (!isPlainObject(rawDecor)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DECOR_NOT_PLAIN');
    for (const key of Object.keys(rawDecor)) {
      if (!DECOR_KINDS.includes(key)) {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `decor.${key}` });
      }
    }
    const decor = {};
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const normalized = normalizeDecorInput(rawDecor[kind]);
      if (!normalized.ok) return normalized;
      decor[kind] = normalized.slot;
    }
    const replaysResult = normalizeReplayInput(input, input.replays);
    if (!replaysResult.ok) return replaysResult;
    const replays = replaysResult.replays;
    const optional = { replays };
    const payloadBase = {
      versions: versionsCheck.versions,
      sessions,
      decor,
      optional,
    };
    const slotValues = {
      versions: payloadBase.versions,
      'sessions.ACADEMY': sessions.ACADEMY,
      'sessions.CHAOS': sessions.CHAOS,
      'decor.ACADEMY': decor.ACADEMY,
      'decor.CHAOS': decor.CHAOS,
      'optional.replays': optional.replays,
    };
    const slots = {};
    let measuredSlotsTotal = 0;
    for (const key of SAVEFILE_SLOT_KEYS) {
      let bytes;
      try {
        bytes = canonicalByteLength(slotValues[key]);
      } catch (error) {
        const described = describeError(error, 'PARSE_ERROR');
        return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
      }
      slots[key] = bytes;
      measuredSlotsTotal += bytes;
    }
    let payloadBytes;
    try {
      payloadBytes = canonicalByteLength(payloadBase);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
    }
    const capBytes = SAVEFILE_LIMITS.maxSavefileBytes;
    if (payloadBytes > capBytes || measuredSlotsTotal > capBytes) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'PAYLOAD_TOO_LARGE', { bytes: payloadBytes, limit: capBytes });
    }
    let totalBytes = 0;
    let envelopeBase = null;
    let checksumValue = null;
    for (let iteration = 0; iteration < 8; iteration += 1) {
      const sizes = { slots, payloadBytes, totalBytes, capBytes };
      const payload = { ...payloadBase, sizes };
      const base = {
        format: SAVEFILE_FORMAT,
        formatVersion: SAVEFILE_FORMAT_VERSION,
        integrityVersion: SAVEFILE_INTEGRITY_VERSION,
        schemaVersion: SAVEFILE_SCHEMA_VERSION,
        createdAt: input.createdAt,
        payload,
      };
      const probeEnvelope = {
        ...base,
        checksum: {
          algorithm: SAVEFILE_CHECKSUM_ALGORITHM,
          canonicalization: SAVEFILE_CANONICALIZATION,
          value: '0'.repeat(64),
        },
      };
      const measuredTotal = canonicalByteLength(probeEnvelope);
      if (measuredTotal > capBytes) {
        return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', { bytes: measuredTotal, limit: capBytes });
      }
      if (measuredTotal === totalBytes) {
        envelopeBase = base;
        break;
      }
      totalBytes = measuredTotal;
    }
    if (!envelopeBase) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SIZE_BALANCE_UNSTABLE');
    checksumValue = sha256Hex(canonicalSavefileJSON(envelopeBase));
    const envelope = {
      ...envelopeBase,
      checksum: {
        algorithm: SAVEFILE_CHECKSUM_ALGORITHM,
        canonicalization: SAVEFILE_CANONICALIZATION,
        value: checksumValue,
      },
    };
    const activeSessionKind = input.activeSessionKind ?? 'ACADEMY';
    const validation = validateEnvelopeObject(envelope, {
      activeSessionKind,
      slotValidators: options.slotValidators,
    });
    if (!validation.ok) return validation;
    let text;
    let bytes;
    try {
      text = canonicalSavefileJSON(envelope);
      bytes = utf8EncodeStrict(text);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
    }
    if (bytes.length > SAVEFILE_LIMITS.maxSavefileBytes) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', {
        bytes: bytes.length,
        limit: SAVEFILE_LIMITS.maxSavefileBytes,
      });
    }
    return deepFreeze({
      ok: true,
      envelope,
      text,
      bytes,
      checksum: checksumValue,
      sizes: envelope.payload.sizes,
      activeSessionKind,
      summary: validation.summary,
      launch: validation.launch,
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message },
    );
  }
}

/**
 * Build a complete validated `.sdasave` envelope from real domain snapshots
 * (records/archives/adapters), decor slots, optional replays and an injected
 * ISO-8601 UTC timestamp. Never reads wall clock or writes live state.
 */
export function buildSavefile(input = {}, options = {}) {
  if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_BUILD_INPUT');
  if (options !== undefined && !isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
  const slotValidators = {
    ...(isPlainObject(input.slotValidators) ? input.slotValidators : {}),
    ...(isPlainObject(options.slotValidators) ? options.slotValidators : {}),
  };
  return buildEnvelopeFromParts({
    createdAt: input.createdAt,
    versions: input.versions,
    sessions: input.sessions,
    decor: input.decor,
    replays: input.replays !== undefined ? input.replays : input.optional?.replays,
    activeSessionKind: input.activeSessionKind,
    slotValidators,
  }, { slotValidators });
}

/* -------------------------------------------------------------------------- */
/* Envelope validation in exact read order                                   */
/* -------------------------------------------------------------------------- */

function looksLikeLegacyArchive(value) {
  if (!isPlainObject(value)) return false;
  if (hasOwn(value, 'format') && typeof value.format === 'string') {
    if (value.format === CHECKPOINT_FORMAT) return true;
    if (value.format === 'self-driving-academy-local') return true;
    if (value.format.startsWith('self-driving-academy-') && value.format !== SAVEFILE_FORMAT) return true;
  }
  if (!hasOwn(value, 'payload')) {
    if (hasOwn(value, 'checkpoint') || hasOwn(value, 'checkpointId') || hasOwn(value, 'snapshot')) return true;
    if (hasOwn(value, 'sessionId') && (hasOwn(value, 'slots') || hasOwn(value, 'tracker') || hasOwn(value, 'schemaVersion'))) {
      return true;
    }
  }
  return false;
}

function validatePayloadSchemaVersion(envelope, payload) {
  if (!hasOwn(envelope, 'schemaVersion')) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'schemaVersion' });
  }
  const schemaVersion = envelope.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isFinite(schemaVersion) || !Number.isInteger(schemaVersion)) {
    return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'INVALID_SCHEMA_VERSION', { field: 'schemaVersion' });
  }
  if (schemaVersion > SAVEFILE_SCHEMA_VERSION) {
    return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'SCHEMA_TOO_NEW', {
      field: 'schemaVersion',
      actual: schemaVersion,
      supported: SAVEFILE_SCHEMA_VERSION,
    });
  }
  if (schemaVersion !== SAVEFILE_SCHEMA_VERSION || schemaVersion < 1) {
    return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'UNSUPPORTED_SCHEMA_VERSION', {
      field: 'schemaVersion',
      actual: schemaVersion,
    });
  }
  if (!isPlainObject(payload)) {
    return refusal(SAVEFILE_CODES.MISSING_FIELD, 'PAYLOAD_NOT_PLAIN', { field: 'payload' });
  }
  const exact = checkExactFields(payload, PAYLOAD_FIELDS, PAYLOAD_FIELDS, 'payload');
  if (!exact.ok) return exact;
  const versions = validateVersionsObject(payload.versions, PAYLOAD_VERSION_FIELDS, 'payload.versions');
  if (!versions.ok) return versions;
  if (versions.versions.schema !== SAVEFILE_PAYLOAD_SCHEMA) {
    const match = /-v(\d+)$/.exec(versions.versions.schema);
    const declared = match ? Number(match[1]) : null;
    if (declared !== null && Number.isSafeInteger(declared) && declared > SAVEFILE_SCHEMA_VERSION) {
      return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'PAYLOAD_SCHEMA_TOO_NEW', {
        field: 'payload.versions.schema',
        actual: versions.versions.schema,
      });
    }
    return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'UNSUPPORTED_PAYLOAD_SCHEMA', {
      field: 'payload.versions.schema',
      actual: versions.versions.schema,
    });
  }
  return { ok: true, versions: versions.versions };
}

function buildLaunchPlan(archive, decorSlot) {
  const slots = archive.checkpoint.snapshot.slots;
  const recovery = recoverOpenSegmentsFromCheckpoint(slots, archive.tick);
  if (!recovery.ok) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SEGMENT_RECOVERY_FAILED', {
      nestedCode: recovery.code ?? null,
      nestedReason: recovery.reason ?? null,
    });
  }
  const jobsPlan = classifyJobsForRestore(slots.jobs ?? null, {
    profileId: archive.profileId,
    learningEpoch: archive.learningEpoch,
  });
  if (!jobsPlan.ok) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'JOB_CLASSIFICATION_FAILED', {
      nestedCode: jobsPlan.code ?? null,
      nestedReason: jobsPlan.reason ?? null,
    });
  }
  const launch = {
    launch: 'PAUSED_AUTO',
    paused: true,
    mode: 'AUTO',
    inputReleased: true,
    manualVehicles: 0,
    sessionId: archive.sessionId,
    sessionKind: archive.sessionKind,
    generation: archive.generation,
    tick: archive.tick,
    playerId: archive.playerId,
    profileId: archive.profileId,
    activeVersionId: archive.activeVersionId,
    worldEpoch: archive.worldEpoch,
    learningEpoch: archive.learningEpoch,
    economyEpoch: archive.economyEpoch,
    rewardsReapplied: 0,
    acceptedResultsReplayed: 0,
    offlineTicksCredited: 0,
    offlineIncomeMinorUnits: 0,
    xpCreditedOnLaunch: 0,
    dailyReconcile: 'REAL_LOCAL_DATE',
    dailyReconciled: true,
    recoveredSegments: recovery.recoveredSegments,
    recoveredSegmentIds: recovery.recoveredIds,
    recoveredSegmentStates: recovery.recoveredStates,
    jobs: {
      relaunch: jobsPlan.relaunch,
      invalidated: jobsPlan.invalidated,
      total: jobsPlan.total,
    },
    decor: decorSlot === null ? null : {
      sessionId: decorSlot.sessionId,
      worldEpoch: decorSlot.worldEpoch,
      checksum: decorSlot.checksum,
    },
  };
  return deepFreeze({ ok: true, launch });
}

function summarizeEnvelope(envelope, sessionsChecked, decorChecked, replays, activeKind, launch) {
  const present = { ACADEMY: sessionsChecked.ACADEMY !== null, CHAOS: sessionsChecked.CHAOS !== null };
  const sessionKinds = SAVEFILE_SESSION_KINDS.filter((kind) => present[kind]);
  const ticks = { ACADEMY: null, CHAOS: null };
  const xpBalances = { ACADEMY: null, CHAOS: null };
  const xpLevels = { ACADEMY: null, CHAOS: null };
  const dailyByKind = { ACADEMY: null, CHAOS: null };
  const companyByKind = { ACADEMY: null, CHAOS: null };
  const kpiByKind = { ACADEMY: null, CHAOS: null };
  const profileByKind = { ACADEMY: null, CHAOS: null };
  const scenariosByKind = { ACADEMY: 0, CHAOS: 0 };
  const decorSummary = { ACADEMY: null, CHAOS: null };
  const sessionSummaries = { ACADEMY: null, CHAOS: null };
  let totalXp = 0;
  let totalDailyRewards = 0;
  let totalScenarios = 0;
  for (const kind of SAVEFILE_SESSION_KINDS) {
    const archive = sessionsChecked[kind];
    if (!archive) {
      decorSummary[kind] = decorChecked[kind]
        ? {
          present: true,
          sessionId: decorChecked[kind].sessionId,
          worldEpoch: decorChecked[kind].worldEpoch,
          checksum: decorChecked[kind].checksum,
        }
        : null;
      continue;
    }
    const slots = archive.checkpoint.snapshot.slots;
    const xpBalance = slots.progress.xpBalance;
    const level = Number.isSafeInteger(slots.progress.level) ? slots.progress.level : levelForMicroXp(xpBalance);
    ticks[kind] = archive.tick;
    xpBalances[kind] = xpBalance;
    xpLevels[kind] = level;
    totalXp += xpBalance;
    const rewardCount = Array.isArray(slots.daily.rewardRegistry) ? slots.daily.rewardRegistry.length : 0;
    const daily = {
      dailyDate: slots.daily?.set?.dailyDate ?? slots.daily?.calendar?.activeDate ?? null,
      rowCount: Array.isArray(slots.daily?.rows) ? slots.daily.rows.length : 0,
      rewardCount,
      digest: archive.digests.daily.digest,
    };
    dailyByKind[kind] = daily;
    totalDailyRewards += rewardCount;
    const company = slots.companyFinance && isPlainObject(slots.companyFinance)
      ? {
        present: true,
        months: Array.isArray(slots.companyFinance.months) ? slots.companyFinance.months.length : 0,
        entries: Array.isArray(slots.companyFinance.entries) ? slots.companyFinance.entries.length : 0,
        investments: Array.isArray(slots.companyFinance.investments) ? slots.companyFinance.investments.length : 0,
        totals: slots.companyFinance.totals ?? null,
      }
      : { present: false };
    companyByKind[kind] = company;
    const kpi = {
      present: true,
      dayBuckets: Array.isArray(slots.kpi?.buckets?.days) ? slots.kpi.buckets.days.length : 0,
      monthBuckets: Array.isArray(slots.kpi?.buckets?.months) ? slots.kpi.buckets.months.length : 0,
      cumulative: slots.kpi?.cumulative ?? null,
    };
    kpiByKind[kind] = kpi;
    const profileSlot = slots.profiles;
    const profile = {
      profileId: profileSlot.profileId,
      activeVersionId: archive.activeVersionId,
      baseVersionId: profileSlot.baseVersionId ?? null,
      engineVersion: profileSlot.engineVersion,
      versionCount: Array.isArray(profileSlot.versions) ? profileSlot.versions.length : 0,
    };
    profileByKind[kind] = profile;
    scenariosByKind[kind] = Array.isArray(archive.rows.scenarios) ? archive.rows.scenarios.length : 0;
    totalScenarios += scenariosByKind[kind];
    decorSummary[kind] = decorChecked[kind]
      ? {
        present: true,
        sessionId: decorChecked[kind].sessionId,
        worldEpoch: decorChecked[kind].worldEpoch,
        checksum: decorChecked[kind].checksum,
      }
      : null;
    sessionSummaries[kind] = {
      sessionId: archive.sessionId,
      sessionKind: archive.sessionKind,
      playerId: archive.playerId,
      profileId: archive.profileId,
      activeVersionId: archive.activeVersionId,
      generation: archive.generation,
      tick: archive.tick,
      worldEpoch: archive.worldEpoch,
      learningEpoch: archive.learningEpoch,
      economyEpoch: archive.economyEpoch,
      xpBalanceMicroXp: xpBalance,
      level,
      daily,
      company,
      kpi,
      profile,
      scenarios: scenariosByKind[kind],
      rows: {
        profiles: archive.rows.profiles.length,
        profileActivations: archive.rows.profileActivations.length,
        segments: archive.rows.segments.length,
        scenarios: archive.rows.scenarios.length,
        progress: archive.rows.progress.length,
        settings: archive.rows.settings.length,
      },
      digests: archive.digests,
    };
  }
  const activeArchive = sessionsChecked[activeKind];
  const replaySizes = replays.map((entry) => entry.decodedBytes);
  const summary = {
    activeSessionKind: activeKind,
    sessions: sessionKinds,
    sessionCount: sessionKinds.length,
    present,
    sessionIds: {
      ACADEMY: sessionsChecked.ACADEMY ? sessionsChecked.ACADEMY.sessionId : null,
      CHAOS: sessionsChecked.CHAOS ? sessionsChecked.CHAOS.sessionId : null,
    },
    tick: activeArchive.tick,
    ticks,
    xp: {
      totalBalanceMicroXp: totalXp,
      sumOfBalances: true,
      merged: false,
      balances: xpBalances,
      levels: xpLevels,
      active: {
        sessionKind: activeKind,
        balanceMicroXp: activeArchive.checkpoint.snapshot.slots.progress.xpBalance,
        level: xpLevels[activeKind],
      },
    },
    daily: {
      bySession: dailyByKind,
      totalRewardCount: totalDailyRewards,
    },
    company: companyByKind,
    kpi: kpiByKind,
    profile: profileByKind,
    scenarios: {
      bySession: scenariosByKind,
      total: totalScenarios,
    },
    decor: decorSummary,
    replays: {
      count: replays.length,
      decodedBytes: replaySizes,
      totalDecodedBytes: replaySizes.reduce((sum, value) => sum + value, 0),
      maxCount: SAVEFILE_LIMITS.maxReplays,
      maxDecodedBytes: SAVEFILE_LIMITS.maxReplayTotalDecodedBytes,
    },
    versions: envelope.payload.versions,
    format: envelope.format,
    formatVersion: envelope.formatVersion,
    integrityVersion: envelope.integrityVersion,
    schemaVersion: envelope.schemaVersion,
    createdAt: envelope.createdAt,
    checksum: envelope.checksum.value,
    checksumDescriptor: envelope.checksum,
    sizes: envelope.payload.sizes,
    launch,
  };
  return deepFreeze(summary);
}

function validateEnvelopeObject(envelopeInput, options = {}) {
  try {
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    if (!isPlainObject(envelopeInput)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'TOP_LEVEL_NOT_OBJECT');
    /* Step 3: format, formatVersion, integrityVersion. */
    if (!hasOwn(envelopeInput, 'format')) {
      if (looksLikeLegacyArchive(envelopeInput)) return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'LEGACY_SAVEFILE');
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'format' });
    }
    if (envelopeInput.format !== SAVEFILE_FORMAT) {
      if (looksLikeLegacyArchive(envelopeInput)) return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'LEGACY_SAVEFILE');
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNSUPPORTED_FORMAT', { field: 'format' });
    }
    if (!hasOwn(envelopeInput, 'formatVersion')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'formatVersion' });
    }
    if (typeof envelopeInput.formatVersion !== 'number' || !Number.isFinite(envelopeInput.formatVersion)
      || !Number.isInteger(envelopeInput.formatVersion)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNSUPPORTED_FORMAT_VERSION', { field: 'formatVersion' });
    }
    if (envelopeInput.formatVersion > SAVEFILE_FORMAT_VERSION) {
      return refusal(SAVEFILE_CODES.FORMAT_VERSION_TOO_NEW, 'FORMAT_VERSION_TOO_NEW', {
        field: 'formatVersion',
        actual: envelopeInput.formatVersion,
        supported: SAVEFILE_FORMAT_VERSION,
      });
    }
    if (envelopeInput.formatVersion !== SAVEFILE_FORMAT_VERSION) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNSUPPORTED_FORMAT_VERSION', { field: 'formatVersion' });
    }
    if (!hasOwn(envelopeInput, 'integrityVersion')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'integrityVersion' });
    }
    if (envelopeInput.integrityVersion !== SAVEFILE_INTEGRITY_VERSION) {
      return refusal(SAVEFILE_CODES.UNSUPPORTED_INTEGRITY, 'UNSUPPORTED_INTEGRITY', {
        field: 'integrityVersion',
        actual: envelopeInput.integrityVersion,
      });
    }

    /* Step 4: canonicalization and canonical size budget. */
    let canonicalFull;
    try {
      canonicalFull = canonicalSavefileJSON(envelopeInput);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(
        described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
        described.reason,
        { details: described.details },
      );
    }
    const canonicalBytes = utf8ByteLength(canonicalFull);
    if (canonicalBytes > SAVEFILE_LIMITS.maxSavefileBytes) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', {
        bytes: canonicalBytes,
        limit: SAVEFILE_LIMITS.maxSavefileBytes,
      });
    }

    /* Step 5: checksum descriptor, algorithm, canonicalization and value. */
    if (!hasOwn(envelopeInput, 'checksum')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'checksum' });
    }
    const checksum = envelopeInput.checksum;
    if (!isPlainObject(checksum)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_CHECKSUM_DESCRIPTOR', { field: 'checksum' });
    }
    const checksumFields = Object.freeze(['algorithm', 'canonicalization', 'value']);
    const checksumExact = checkExactFields(checksum, checksumFields, checksumFields, 'checksum');
    if (!checksumExact.ok) return checksumExact;
    if (checksum.algorithm !== SAVEFILE_CHECKSUM_ALGORITHM) {
      return refusal(SAVEFILE_CODES.UNSUPPORTED_ALGORITHM, 'UNSUPPORTED_ALGORITHM', {
        field: 'checksum.algorithm',
        actual: checksum.algorithm,
      });
    }
    if (checksum.canonicalization !== SAVEFILE_CANONICALIZATION) {
      return refusal(SAVEFILE_CODES.UNSUPPORTED_CANONICALIZATION, 'UNSUPPORTED_CANONICALIZATION', {
        field: 'checksum.canonicalization',
        actual: checksum.canonicalization,
      });
    }
    if (typeof checksum.value !== 'string' || !HEX_64.test(checksum.value)) {
      return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'INVALID_CHECKSUM_FORMAT', { field: 'checksum.value' });
    }
    const withoutChecksum = {};
    for (const key of Object.keys(envelopeInput)) {
      if (key === 'checksum') continue;
      withoutChecksum[key] = envelopeInput[key];
    }
    let computedChecksum;
    try {
      computedChecksum = sha256Hex(canonicalSavefileJSON(withoutChecksum));
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(
        described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
        described.reason,
        { details: described.details },
      );
    }
    if (computedChecksum !== checksum.value) {
      return refusal(SAVEFILE_CODES.CHECKSUM_MISMATCH, 'ENVELOPE_CHECKSUM_MISMATCH', {
        expected: computedChecksum,
        actual: checksum.value,
      });
    }

    /* Step 6: schemaVersion and payload schema. */
    const exactEnvelope = checkExactFields(envelopeInput, ENVELOPE_FIELDS, ENVELOPE_FIELDS, 'envelope');
    if (!exactEnvelope.ok) return exactEnvelope;
    const payloadSchemaCheck = validatePayloadSchemaVersion(envelopeInput, envelopeInput.payload);
    if (!payloadSchemaCheck.ok) return payloadSchemaCheck;
    const payload = envelopeInput.payload;
    const payloadVersions = payloadSchemaCheck.versions;
    if (!hasOwn(envelopeInput, 'createdAt')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'createdAt' });
    }
    if (!validateIsoUtcTimestamp(envelopeInput.createdAt)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_CREATED_AT', { field: 'createdAt' });
    }
    const sessionsExact = checkExactFields(payload.sessions, SAVEFILE_SESSION_KINDS, SAVEFILE_SESSION_KINDS, 'payload.sessions');
    if (!sessionsExact.ok) return sessionsExact;
    const decorExact = checkExactFields(payload.decor, SAVEFILE_SESSION_KINDS, SAVEFILE_SESSION_KINDS, 'payload.decor');
    if (!decorExact.ok) return decorExact;
    if (!isPlainObject(payload.optional)) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'OPTIONAL_NOT_PLAIN', { field: 'payload.optional' });
    }
    for (const key of Object.keys(payload.optional)) {
      if (key !== 'replays') {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'UNKNOWN_FIELD', { field: `payload.optional.${key}` });
      }
    }
    if (!hasOwn(payload, 'sizes') || !isPlainObject(payload.sizes)) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'SIZES_INVALID', { field: 'payload.sizes' });
    }

    /* Step 7: session/decor/replay slots and ownership. */
    const sessionsChecked = { ACADEMY: null, CHAOS: null };
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const rawSession = payload.sessions[kind];
      if (rawSession === null) continue;
      if (!isPlainObject(rawSession)) {
        return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION_SLOT', { field: `payload.sessions.${kind}` });
      }
      const checked = validateSessionArchiveValue(rawSession, kind, payloadVersions, options);
      if (!checked.ok) return checked;
      sessionsChecked[kind] = checked.archive;
    }
    if (sessionsChecked.ACADEMY !== null && sessionsChecked.CHAOS !== null
      && sessionsChecked.ACADEMY.sessionId === sessionsChecked.CHAOS.sessionId) {
      return refusal(SAVEFILE_CODES.DUPLICATE_SESSION, 'DUPLICATE_SESSION_ID', {
        sessionId: sessionsChecked.ACADEMY.sessionId,
      });
    }
    if (sessionsChecked.ACADEMY === null && sessionsChecked.CHAOS === null) {
      return refusal(SAVEFILE_CODES.SAVEFILE_EMPTY, 'NO_SESSIONS');
    }
    const activeSessionKind = options.activeSessionKind ?? 'ACADEMY';
    if (!SESSION_KIND_SET.has(activeSessionKind)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_ACTIVE_SESSION_KIND');
    }
    if (sessionsChecked[activeSessionKind] === null) {
      return refusal(SAVEFILE_CODES.ACTIVE_SESSION_MISSING, 'ACTIVE_SESSION_MISSING', {
        activeSessionKind,
      });
    }
    const combinedRows = new Map();
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const archive = sessionsChecked[kind];
      if (!archive) continue;
      for (const store of SAVEFILE_ROW_STORES) {
        if (!combinedRows.has(store)) combinedRows.set(store, new Map());
        const mapForStore = combinedRows.get(store);
        for (const row of archive.rows[store]) {
          const key = rowKeyFor(store, row);
          const digest = savefileDigest(row);
          if (mapForStore.has(key) && mapForStore.get(key) !== digest) {
            return refusal(SAVEFILE_CODES.PARSE_ERROR, 'ROW_CONFLICT', { store, key });
          }
          mapForStore.set(key, digest);
        }
      }
    }
    const decorChecked = { ACADEMY: null, CHAOS: null };
    for (const kind of DECOR_KINDS) {
      const rawDecor = payload.decor[kind];
      if (rawDecor === null) continue;
      const checked = validateDecorSlot(rawDecor, kind);
      if (!checked.ok) return checked;
      const session = sessionsChecked[kind];
      if (!session) {
        return refusal(SAVEFILE_CODES.DECOR_SESSION_MISMATCH, 'DECOR_WITHOUT_SESSION', { slot: kind });
      }
      if (checked.slot.sessionId !== session.sessionId || checked.slot.worldEpoch !== session.worldEpoch) {
        return refusal(SAVEFILE_CODES.DECOR_SESSION_MISMATCH, 'DECOR_SESSION_MISMATCH', {
          slot: kind,
          decorSessionId: checked.slot.sessionId,
          sessionId: session.sessionId,
          decorWorldEpoch: checked.slot.worldEpoch,
          worldEpoch: session.worldEpoch,
        });
      }
      decorChecked[kind] = checked.slot;
    }
    const replaysCheck = validateReplays(payload.optional.replays);
    if (!replaysCheck.ok) return replaysCheck;
    const replays = replaysCheck.replays;

    /* Step 8: size balance. */
    const sizesExact = checkExactFields(payload.sizes, SIZE_FIELDS, SIZE_FIELDS, 'payload.sizes');
    if (!sizesExact.ok) return sizesExact;
    const sizes = payload.sizes;
    for (const field of ['payloadBytes', 'totalBytes', 'capBytes']) {
      if (!isNonNegativeSafeInteger(sizes[field])) {
        return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_SIZE_COUNTER', {
          field: `payload.sizes.${field}`,
        });
      }
    }
    if (sizes.capBytes !== SAVEFILE_LIMITS.maxSavefileBytes) {
      return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'CAP_MISMATCH', {
        field: 'payload.sizes.capBytes',
        expected: SAVEFILE_LIMITS.maxSavefileBytes,
        actual: sizes.capBytes,
      });
    }
    if (sizes.totalBytes > sizes.capBytes || sizes.payloadBytes > sizes.capBytes) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', {
        totalBytes: sizes.totalBytes,
        payloadBytes: sizes.payloadBytes,
        limit: sizes.capBytes,
      });
    }
    const slotsExact = checkExactFields(sizes.slots, SAVEFILE_SLOT_KEYS, SAVEFILE_SLOT_KEYS, 'payload.sizes.slots');
    if (!slotsExact.ok) return slotsExact;
    const rawSlotValues = {
      versions: payload.versions,
      'sessions.ACADEMY': payload.sessions.ACADEMY,
      'sessions.CHAOS': payload.sessions.CHAOS,
      'decor.ACADEMY': payload.decor.ACADEMY,
      'decor.CHAOS': payload.decor.CHAOS,
      'optional.replays': payload.optional.replays === undefined ? [] : payload.optional.replays,
    };
    for (const key of SAVEFILE_SLOT_KEYS) {
      if (!isNonNegativeSafeInteger(sizes.slots[key])) {
        return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'INVALID_SLOT_SIZE', {
          field: `payload.sizes.slots.${key}`,
        });
      }
      const actual = canonicalByteLength(rawSlotValues[key]);
      if (sizes.slots[key] !== actual) {
        return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'SLOT_SIZE_MISMATCH', {
          field: `payload.sizes.slots.${key}`,
          declared: sizes.slots[key],
          actual,
        });
      }
    }
    let actualPayloadBytes;
    try {
      const payloadWithoutSizes = {};
      for (const key of Object.keys(payload)) {
        if (key === 'sizes') continue;
        payloadWithoutSizes[key] = payload[key];
      }
      actualPayloadBytes = canonicalByteLength(payloadWithoutSizes);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
    }
    if (sizes.payloadBytes !== actualPayloadBytes) {
      return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'PAYLOAD_SIZE_MISMATCH', {
        field: 'payload.sizes.payloadBytes',
        declared: sizes.payloadBytes,
        actual: actualPayloadBytes,
      });
    }
    let actualTotalBytes;
    try {
      actualTotalBytes = canonicalByteLength(envelopeInput);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR, described.reason);
    }
    if (sizes.totalBytes !== actualTotalBytes) {
      return refusal(SAVEFILE_CODES.INVALID_COUNTER, 'TOTAL_SIZE_MISMATCH', {
        field: 'payload.sizes.totalBytes',
        declared: sizes.totalBytes,
        actual: actualTotalBytes,
      });
    }
    if (actualTotalBytes > sizes.capBytes) {
      return refusal(SAVEFILE_CODES.FILE_TOO_LARGE, 'FILE_TOO_LARGE', {
        bytes: actualTotalBytes,
        limit: sizes.capBytes,
      });
    }
    const activeArchive = sessionsChecked[activeSessionKind];
    const launchCheck = buildLaunchPlan(activeArchive, decorChecked[activeSessionKind]);
    if (!launchCheck.ok) return launchCheck;
    const normalizedEnvelope = deepFreeze(cloneJSONStrict(envelopeInput));
    const summary = summarizeEnvelope(
      normalizedEnvelope,
      sessionsChecked,
      decorChecked,
      replays,
      activeSessionKind,
      launchCheck.launch,
    );
    return deepFreeze({
      ok: true,
      status: 'VALID',
      code: null,
      reason: null,
      envelope: normalizedEnvelope,
      activeSessionKind,
      sessions: sessionsChecked,
      decor: decorChecked,
      replays,
      summary,
      launch: launchCheck.launch,
      checksum: normalizedEnvelope.checksum.value,
      sizes: normalizedEnvelope.payload.sizes,
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message },
    );
  }
}

/**
 * Strictly read and validate a `.sdasave` document in the documented order:
 * budget -> strict parse -> format/versions -> canonical/size -> checksum ->
 * schema -> slots/ownership -> size balance. No writes and no side effects.
 */
export function readSavefile(input, options = {}) {
  try {
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    const budget = preflightBudget(input);
    if (!budget.ok) return budget;
    const parsed = parseStrictSavefileJSON(budget.text, { maxDepth: SAVEFILE_LIMITS.maxDepth });
    if (!parsed.ok) return parsed;
    return validateEnvelopeObject(parsed.value, options);
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message },
    );
  }
}

/** Summarize a validated envelope (or read result) deterministically. */
export function summarizeSavefile(envelope, options = {}) {
  const read = readSavefile(
    typeof envelope === 'string' || envelope instanceof Uint8Array
      ? envelope
      : canonicalSavefileJSON(envelope),
    options,
  );
  if (!read.ok) return read;
  return deepFreeze({ ok: true, summary: read.summary, launch: read.launch });
}

/* -------------------------------------------------------------------------- */
/* Preview                                                                   */
/* -------------------------------------------------------------------------- */

/** Deterministic preview id bound to the exact file checksum/size and target. */
export function computePreviewId(envelope, options = {}) {
  if (!isPlainObject(envelope) || !isPlainObject(envelope.checksum)) {
    throw new TypeError('computePreviewId requires a validated envelope');
  }
  return savefileDigest({
    formatVersion: envelope.formatVersion,
    integrityVersion: envelope.integrityVersion,
    schemaVersion: envelope.schemaVersion,
    createdAt: envelope.createdAt,
    checksum: envelope.checksum.value,
    totalBytes: envelope.payload.sizes.totalBytes,
    activeSessionKind: options.activeSessionKind ?? 'ACADEMY',
    targetDigest: options.targetDigest ?? null,
  });
}

/**
 * Validate the whole file and return the preview summary, the current state it
 * would replace, and the exact `previewId` required for import. Writes nothing.
 */
export function previewSavefile(input, options = {}) {
  try {
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    const read = readSavefile(input, {
      activeSessionKind: options.activeSessionKind,
      slotValidators: options.slotValidators,
    });
    if (!read.ok) return read;
    const previewId = computePreviewId(read.envelope, {
      activeSessionKind: read.activeSessionKind,
      targetDigest: options.targetDigest ?? null,
    });
    const currentState = options.currentState === undefined ? null : options.currentState;
    const replaces = {
      replacesCurrentProgress: true,
      xpPenalty: false,
      confirmationRequired: true,
      message: 'Loading this savefile replaces the current progress and both sessions.',
      currentState: currentState === null ? null : cloneJSONStrict(currentState),
    };
    return deepFreeze({
      ok: true,
      status: 'PREVIEWED',
      code: null,
      reason: null,
      previewId,
      checksum: read.checksum,
      activeSessionKind: read.activeSessionKind,
      summary: read.summary,
      launch: read.launch,
      sizes: read.sizes,
      replaces,
      confirmationRequired: true,
      writes: 0,
      targetDigest: options.targetDigest ?? null,
      preview: {
        summary: read.summary,
        launch: read.launch,
        sizes: read.sizes,
        replaces,
      },
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message },
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Export job                                                                 */
/* -------------------------------------------------------------------------- */

function checkWriterRepository(repository) {
  if (!repository || typeof repository !== 'object') {
    return refusal(SAVEFILE_CODES.WRITER_REQUIRED, 'NO_REPOSITORY');
  }
  const state = repository.state === undefined ? 'READY' : repository.state;
  const role = repository.role === undefined ? 'WRITER' : repository.role;
  if (state !== 'READY') {
    return refusal(SAVEFILE_CODES.WRITER_REQUIRED, repository.reason || `REPOSITORY_${state}`, {
      repositoryState: state,
      repositoryRole: role,
    });
  }
  if (role !== 'WRITER') {
    return refusal(SAVEFILE_CODES.WRITER_REQUIRED, repository.reason || `ROLE_${role}`, {
      repositoryState: state,
      repositoryRole: role,
    });
  }
  return { ok: true };
}

function jobProgress(options) {
  const events = [];
  const emit = (step, fraction, index) => {
    const event = deepFreeze({
      step,
      index,
      fraction,
      totalSteps: 4,
    });
    events.push(event);
    if (options && typeof options.onProgress === 'function') {
      try {
        options.onProgress(event);
      } catch {
        // Observer failures cannot corrupt the job.
      }
    }
  };
  return { events, emit };
}

function cancelledJobResult(events, message = 'Cancelled') {
  return deepFreeze({
    ok: false,
    status: 'CANCELLED',
    code: SAVEFILE_CODES.CANCELLED,
    reason: SAVEFILE_CODES.CANCELLED,
    cancelled: true,
    message,
    writes: 0,
    claimsBrowserWrite: false,
    job: {
      steps: [...SAVEFILE_EXPORT_STEPS],
      events,
      fraction: events.length > 0 ? events[events.length - 1].fraction : 0,
    },
  });
}

function normalizeExportSessionValue(kind, raw, payloadVersions, options) {
  if (raw === null || raw === undefined) return { ok: true, archive: null };
  if (!isPlainObject(raw)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_SESSION_SOURCE');
  if (raw.archiveVersion === SAVEFILE_SESSION_ARCHIVE_VERSION && hasOwn(raw, 'checkpoint')
    && hasOwn(raw, 'rows') && hasOwn(raw, 'digests')) {
    let copy;
    try {
      copy = cloneJSONStrict(raw);
    } catch (error) {
      const described = describeError(error, 'PARSE_ERROR');
      return refusal(
        described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
        described.reason,
      );
    }
    const checked = validateSessionArchiveValue(copy, kind, payloadVersions, options);
    if (!checked.ok) return checked;
    return { ok: true, archive: copy };
  }
  const archiveInput = {
    ...raw,
    sessionKind: raw.sessionKind ?? kind,
    slotValidators: options.slotValidators,
  };
  if (!archiveInput.record && !archiveInput.checkpoint && hasOwn(raw, 'checkpointId') && hasOwn(raw, 'snapshot')) {
    archiveInput.record = raw;
  }
  const built = buildSessionArchive(archiveInput);
  if (!built.ok) return built;
  const archive = built.archive;
  if (archive.sessionKind !== kind) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'SESSION_KIND_MISMATCH', { field: `sessions.${kind}` });
  }
  if (archive.versions.engine !== payloadVersions.engine) {
    return refusal(PROFILE_TRANSFER_CODES.ENGINE_INCOMPATIBLE, 'ENGINE_MISMATCH', {
      expected: payloadVersions.engine,
      actual: archive.versions.engine,
    });
  }
  if (archive.versions.physics !== payloadVersions.physics || archive.versions.map !== payloadVersions.map) {
    return refusal(SAVEFILE_CODES.PARSE_ERROR, 'VERSION_MISMATCH', {
      expected: { physics: payloadVersions.physics, map: payloadVersions.map },
      actual: { physics: archive.versions.physics, map: archive.versions.map },
    });
  }
  const checked = validateSessionArchiveValue(archive, kind, payloadVersions, options);
  if (!checked.ok) return checked;
  return { ok: true, archive };
}

/**
 * Export a complete `.sdasave` as a four-step job (CAPTURE, ASSEMBLE, CHECKSUM,
 * READY) with monotonic fraction 0..1 and cooperative cancellation between
 * phases. Requires the WRITER role; never writes live state or repository rows;
 * `claimsBrowserWrite` is always false.
 */
async function runExportSavefile(input = {}, options = {}) {
  try {
    if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_EXPORT_INPUT');
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    const writer = checkWriterRepository(input.repository);
    if (!writer.ok) return writer;
    if (!hasOwn(input, 'createdAt')) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'createdAt' });
    }
    if (!validateIsoUtcTimestamp(input.createdAt)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_CREATED_AT', { field: 'createdAt' });
    }
    if (!isPlainObject(input.versions)) {
      return refusal(SAVEFILE_CODES.MISSING_FIELD, 'MISSING_FIELD', { field: 'versions' });
    }
    const payloadVersions = {
      engine: input.versions.engine,
      physics: input.versions.physics,
      map: input.versions.map,
      schema: input.versions.schema === undefined ? SAVEFILE_PAYLOAD_SCHEMA : input.versions.schema,
    };
    const versionsCheck = validateVersionsObject(payloadVersions, PAYLOAD_VERSION_FIELDS, 'versions');
    if (!versionsCheck.ok) return versionsCheck;
    if (payloadVersions.schema !== SAVEFILE_PAYLOAD_SCHEMA) {
      if (payloadVersions.schema > SAVEFILE_PAYLOAD_SCHEMA) {
        return refusal(SAVEFILE_CODES.SCHEMA_TOO_NEW, 'PAYLOAD_SCHEMA_TOO_NEW');
      }
      return refusal(SAVEFILE_CODES.UNSUPPORTED_SCHEMA, 'UNSUPPORTED_PAYLOAD_SCHEMA');
    }
    const progress = jobProgress(options);
    const isCancelled = () => typeof options.isCancelled === 'function' && options.isCancelled() === true;
    const context = {
      activeSessionKind: input.activeSessionKind ?? 'ACADEMY',
      slotValidators: isPlainObject(input.slotValidators) ? input.slotValidators : {},
    };
    if (!SESSION_KIND_SET.has(context.activeSessionKind)) {
      return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_ACTIVE_SESSION_KIND');
    }
    if (isCancelled()) return cancelledJobResult(progress.events);

    /* Phase 1: CAPTURE (coherent generation capture; read-only). */
    const rawSessions = { ACADEMY: null, CHAOS: null };
    const providedSessions = isPlainObject(input.sessions) ? input.sessions : null;
    const captureFn = typeof input.captureSession === 'function' ? input.captureSession : null;
    for (const kind of SAVEFILE_SESSION_KINDS) {
      if (providedSessions && hasOwn(providedSessions, kind)) {
        rawSessions[kind] = providedSessions[kind];
        continue;
      }
      if (captureFn) {
        let captured;
        try {
          captured = await captureFn(kind, { tick: input.tick ?? null, generation: input.generation ?? null });
        } catch (error) {
          const described = describeError(error, 'CAPTURE_FAILED');
          return refusal(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'CAPTURE_FAILED', {
            sessionKind: kind,
            message: described.message,
          });
        }
        rawSessions[kind] = captured === undefined ? null : captured;
      }
    }
    progress.emit('CAPTURE', 0.25, 0);
    if (isCancelled()) return cancelledJobResult(progress.events);

    /* Phase 2: ASSEMBLE (session archives, rows and digests). */
    const sessions = { ACADEMY: null, CHAOS: null };
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const normalized = normalizeExportSessionValue(kind, rawSessions[kind], payloadVersions, context);
      if (!normalized.ok) return normalized;
      sessions[kind] = normalized.archive;
    }
    if (sessions.ACADEMY === null && sessions.CHAOS === null) {
      return refusal(SAVEFILE_CODES.SAVEFILE_EMPTY, 'NO_SESSIONS');
    }
    const activeArchive = sessions[context.activeSessionKind];
    if (!activeArchive) {
      return refusal(SAVEFILE_CODES.ACTIVE_SESSION_MISSING, 'ACTIVE_SESSION_MISSING', {
        activeSessionKind: context.activeSessionKind,
      });
    }
    const decorInput = input.decor === undefined ? {} : input.decor;
    if (!isPlainObject(decorInput)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DECOR_NOT_PLAIN');
    const decor = { ACADEMY: null, CHAOS: null };
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const raw = decorInput[kind];
      if (raw === null || raw === undefined) continue;
      const normalized = normalizeDecorInput(raw);
      if (!normalized.ok) return normalized;
      decor[kind] = normalized.slot;
    }
    const replaysInput = input.replays !== undefined ? input.replays : input.optional?.replays;
    const replaysCheck = validateReplays(replaysInput ?? []);
    if (!replaysCheck.ok) return replaysCheck;
    progress.emit('ASSEMBLE', 0.5, 1);
    if (isCancelled()) return cancelledJobResult(progress.events);

    /* Phase 3: CHECKSUM (canonical envelope, sizes balance and SHA-256). */
    const built = buildEnvelopeFromParts({
      createdAt: input.createdAt,
      versions: payloadVersions,
      sessions,
      decor,
      replays: replaysCheck.replays,
      activeSessionKind: context.activeSessionKind,
      slotValidators: context.slotValidators,
    }, { slotValidators: context.slotValidators });
    if (!built.ok) return built;
    progress.emit('CHECKSUM', 0.75, 2);
    if (isCancelled()) {
      return cancelledJobResult(progress.events, 'Cancelled before file ready');
    }

    /* Phase 4: READY (verify the final canonical text before offering it). */
    const verified = readSavefile(built.text, {
      activeSessionKind: context.activeSessionKind,
      slotValidators: context.slotValidators,
    });
    if (!verified.ok) return verified;
    progress.emit('READY', 1, 3);
    const job = {
      steps: [...SAVEFILE_EXPORT_STEPS],
      step: 'READY',
      index: 3,
      fraction: 1,
      totalSteps: 4,
      events: progress.events,
    };
    return deepFreeze({
      ok: true,
      status: 'FILE_READY',
      code: null,
      reason: null,
      message: 'File ready for download',
      fileReadyForDownload: true,
      claimsBrowserWrite: false,
      writes: 0,
      filename: `self-driving-academy-${built.checksum.slice(0, 12)}.sdasave`,
      envelope: verified.envelope,
      text: built.text,
      bytes: built.bytes,
      checksum: built.checksum,
      sizes: built.sizes,
      summary: verified.summary,
      launch: verified.launch,
      activeSessionKind: verified.activeSessionKind,
      previewId: computePreviewId(verified.envelope, {
        activeSessionKind: verified.activeSessionKind,
        targetDigest: options.targetDigest ?? null,
      }),
      job,
    });
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message },
    );
  }
}

/**
 * Export a complete `.sdasave` as a four-step job with `claimsBrowserWrite`
 * always false. See the module contract above.
 */
export async function exportSavefile(input = {}, options = {}) {
  const result = await runExportSavefile(input, options);
  if (result && result.ok === true && result.claimsBrowserWrite === false) return result;
  return deepFreeze({
    ...result,
    claimsBrowserWrite: false,
    writes: 0,
    fileReadyForDownload: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Atomic import job                                                         */
/* -------------------------------------------------------------------------- */

function economyDigestFor(economyEpoch, slots) {
  return savefileDigest({
    economyEpoch,
    economyClock: slots.economyClock,
    economyTariff: slots.economyTariff,
    economyLedger: slots.economyLedger,
    economyReviews: slots.economyReviews,
    kpi: slots.kpi,
    companyFinance: slots.companyFinance ?? null,
  });
}

function economyRevisionFromCheckpoint(checkpoint) {
  if (!isPlainObject(checkpoint) || !isPlainObject(checkpoint.snapshot) || !isPlainObject(checkpoint.snapshot.slots)) {
    return null;
  }
  try {
    return economyDigestFor(checkpoint.economyEpoch, checkpoint.snapshot.slots);
  } catch {
    return null;
  }
}

async function readPreviousState(tx, activeSessionId) {
  let progressRows = [];
  try {
    progressRows = await tx.getAll('progress');
  } catch {
    progressRows = [];
  }
  if (!Array.isArray(progressRows)) progressRows = [];
  const xpCandidates = progressRows.filter((row) => isPlainObject(row) && (
    row.recordId === `xp:${activeSessionId}`
    || (isPlainObject(row.body) && row.body.kind === 'xp-ledger')
    || (typeof row.recordId === 'string' && row.recordId.startsWith('xp:'))
  ));
  xpCandidates.sort((left, right) => {
    const leftPreferred = left.recordId === `xp:${activeSessionId}` ? 0 : 1;
    const rightPreferred = right.recordId === `xp:${activeSessionId}` ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    return compareCodeUnits(String(left.recordId), String(right.recordId));
  });
  let xpBalance = null;
  let foundXp = false;
  for (const row of xpCandidates) {
    const snapshot = row?.body?.snapshot;
    if (isPlainObject(snapshot) && isNonNegativeSafeInteger(snapshot.xpBalance)) {
      xpBalance = snapshot.xpBalance;
      foundXp = true;
      break;
    }
  }
  const dailyCandidates = progressRows.filter((row) => isPlainObject(row) && (
    row.recordId === `daily:${activeSessionId}`
    || (isPlainObject(row.body) && row.body.kind === 'daily-missions')
    || (typeof row.recordId === 'string' && row.recordId.startsWith('daily:'))
  ));
  dailyCandidates.sort((left, right) => {
    const leftPreferred = left.recordId === `daily:${activeSessionId}` ? 0 : 1;
    const rightPreferred = right.recordId === `daily:${activeSessionId}` ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    return compareCodeUnits(String(left.recordId), String(right.recordId));
  });
  let dailyRewardCount = null;
  let foundDaily = false;
  for (const row of dailyCandidates) {
    const snapshot = row?.body?.snapshot;
    if (isPlainObject(snapshot) && Array.isArray(snapshot.rewardRegistry)) {
      dailyRewardCount = snapshot.rewardRegistry.length;
      foundDaily = true;
      break;
    }
  }
  let checkpointRows = [];
  try {
    checkpointRows = await tx.getAll('checkpoints');
  } catch {
    checkpointRows = [];
  }
  let previousEconomyRevision = null;
  if (Array.isArray(checkpointRows) && checkpointRows.length > 0) {
    const sortedCheckpoints = [...checkpointRows].filter(isPlainObject).sort((left, right) => {
      const leftSession = left.sessionId === activeSessionId ? 0 : 1;
      const rightSession = right.sessionId === activeSessionId ? 0 : 1;
      if (leftSession !== rightSession) return leftSession - rightSession;
      const leftGen = isPositiveSafeInteger(left.generation) ? left.generation : 0;
      const rightGen = isPositiveSafeInteger(right.generation) ? right.generation : 0;
      if (rightGen !== leftGen) return rightGen - leftGen;
      return compareCodeUnits(String(left.checkpointId ?? ''), String(right.checkpointId ?? ''));
    });
    for (const checkpoint of sortedCheckpoints) {
      const revision = economyRevisionFromCheckpoint(checkpoint);
      if (revision !== null) {
        previousEconomyRevision = revision;
        break;
      }
    }
  }
  return {
    foundXp,
    xpBalance: foundXp ? xpBalance : null,
    foundDaily,
    dailyRewardCount: foundDaily ? dailyRewardCount : null,
    economicRevision: previousEconomyRevision,
  };
}

function combineSessionRowsForWrite(sessions) {
  const combined = {};
  for (const store of SAVEFILE_ROW_STORES) combined[store] = new Map();
  for (const kind of SAVEFILE_SESSION_KINDS) {
    const archive = sessions[kind];
    if (!archive) continue;
    for (const store of SAVEFILE_ROW_STORES) {
      for (const row of archive.rows[store]) {
        const key = rowKeyFor(store, row);
        const digest = savefileDigest(row);
        if (combined[store].has(key)) {
          if (combined[store].get(key).digest !== digest) {
            return { ok: false, store, key };
          }
        } else {
          combined[store].set(key, { row, digest });
        }
      }
    }
  }
  return { ok: true, combined };
}

async function verifyWrittenRows(tx, archive, kind) {
  const rows = {};
  for (const store of SAVEFILE_ROW_STORES) {
    const reread = [];
    for (const row of archive.rows[store]) {
      const key = rowKeyFor(store, row);
      const got = await tx.get(store, key);
      if (!got) {
        throw new PersistenceError('CHECKSUM_MISMATCH', `Missing written row ${store}/${String(key)}`, {
          reason: 'POST_WRITE_DIGEST_MISMATCH',
          sessionKind: kind,
          store,
          key: String(key),
        });
      }
      reread.push(got);
    }
    reread.sort((left, right) => compareCodeUnits(
      String(rowKeyFor(store, left)),
      String(rowKeyFor(store, right)),
    ));
    rows[store] = reread;
  }
  const checkpoint = await tx.get('checkpoints', archive.checkpoint.checkpointId);
  if (!checkpoint || savefileDigest(checkpoint) !== savefileDigest(archive.checkpoint)) {
    throw new PersistenceError('CHECKSUM_MISMATCH', 'Checkpoint row digest mismatch after write', {
      reason: 'POST_WRITE_DIGEST_MISMATCH',
      sessionKind: kind,
      field: 'checkpoint',
    });
  }
  const digests = computeSessionDigests(checkpoint, rows);
  const digestCheck = validateDigestsObject(archive.digests, digests, kind);
  if (!digestCheck.ok) {
    throw new PersistenceError('CHECKSUM_MISMATCH', 'Archive digest mismatch after write', {
      reason: 'POST_WRITE_DIGEST_MISMATCH',
      sessionKind: kind,
      field: digestCheck.details?.field ?? null,
    });
  }
  const slots = checkpoint.snapshot.slots;
  return {
    checkpoint,
    rows,
    digests,
    xpBalanceMicroXp: slots.progress.xpBalance,
    level: Number.isSafeInteger(slots.progress.level)
      ? slots.progress.level
      : levelForMicroXp(slots.progress.xpBalance),
    dailyRewardCount: Array.isArray(slots.daily.rewardRegistry) ? slots.daily.rewardRegistry.length : 0,
    dailyDate: slots.daily?.set?.dailyDate ?? slots.daily?.calendar?.activeDate ?? null,
    settlementCount: Array.isArray(slots.economyLedger.settlements) ? slots.economyLedger.settlements.length : 0,
    economicRevision: digests.economy,
  };
}

/**
 * Preview-gated staged atomic import. Requires writer role, exact `previewId`
 * and explicit `confirmed: true` (replacement choice). Prepares a fresh world
 * before the transaction, replaces both sessions in one transaction, re-reads
 * rows and compares archive digests inside that transaction, and publishes the
 * prepared world only after commit. Never calls reward settlement/credit APIs.
 */
export async function importSavefile(input, options = {}) {
  try {
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    const repository = options.repository;
    const writer = checkWriterRepository(repository);
    if (!writer.ok) return writer;
    if (typeof repository.runTransaction !== 'function') {
      return refusal(SAVEFILE_CODES.WRITER_REQUIRED, 'INVALID_REPOSITORY');
    }
    const progress = jobProgress(options);
    const isCancelled = () => typeof options.isCancelled === 'function' && options.isCancelled() === true;
    const baseResult = (code, reason, extras = {}) => refusal(code, reason, {
      writes: 0,
      committed: false,
      durable: false,
      claimsBrowserWrite: false,
      job: {
        steps: [...SAVEFILE_IMPORT_STEPS],
        events: progress.events,
        fraction: progress.events.length > 0 ? progress.events[progress.events.length - 1].fraction : 0,
      },
      ...extras,
    });
    if (isCancelled()) return baseResult(SAVEFILE_CODES.CANCELLED, SAVEFILE_CODES.CANCELLED, { cancelled: true });

    /* Phase 1: VALIDATE (whole file, preview id, confirmation; zero writes). */
    const read = readSavefile(input, {
      activeSessionKind: options.activeSessionKind,
      slotValidators: options.slotValidators,
    });
    if (!read.ok) return baseResult(read.code, read.reason, { details: read.details ?? null });
    if (typeof options.previewId !== 'string' || options.previewId.length === 0) {
      return baseResult(SAVEFILE_CODES.PREVIEW_REQUIRED, 'PREVIEW_REQUIRED', { field: 'previewId' });
    }
    const expectedPreviewId = computePreviewId(read.envelope, {
      activeSessionKind: read.activeSessionKind,
      targetDigest: options.targetDigest ?? null,
    });
    if (options.previewId !== expectedPreviewId) {
      return baseResult(SAVEFILE_CODES.PREVIEW_STALE, 'PREVIEW_ID_MISMATCH', {
        field: 'previewId',
        expected: expectedPreviewId,
        actual: options.previewId,
      });
    }
    if (options.confirmed !== true) {
      return baseResult(SAVEFILE_CODES.PREVIEW_REQUIRED, 'CONFIRMATION_REQUIRED', { field: 'confirmed' });
    }
    progress.emit('VALIDATE', 0.25, 0);
    if (isCancelled()) return baseResult(SAVEFILE_CODES.CANCELLED, SAVEFILE_CODES.CANCELLED, { cancelled: true });

    const activeArchive = read.sessions[read.activeSessionKind];
    const plan = Object.freeze({
      envelope: read.envelope,
      summary: read.summary,
      launch: read.launch,
      activeSessionKind: read.activeSessionKind,
      sessions: read.sessions,
      activeArchive,
      decor: read.decor,
      replays: read.replays,
      checksum: read.checksum,
      previewId: options.previewId,
      replacesCurrentProgress: true,
    });

    /* Phase 2: PREPARE_WORLD (fresh world before transaction; live untouched). */
    let prepared = null;
    let hasPrepared = false;
    const worldPort = isPlainObject(options.worldPort) ? options.worldPort : null;
    if (worldPort && typeof worldPort.prepare === 'function') {
      let prepareOutcome;
      try {
        prepareOutcome = await worldPort.prepare(plan);
      } catch (error) {
        const described = describeError(error, 'WORLD_PREPARE_FAILED');
        return baseResult(SAVEFILE_CODES.WORLD_PREPARE_FAILED, 'PREPARE_THREW', {
          message: described.message,
          nestedCode: described.code,
        });
      }
      if (prepareOutcome === null || prepareOutcome === undefined || prepareOutcome === false
        || (isPlainObject(prepareOutcome) && prepareOutcome.ok === false)) {
        return baseResult(
          SAVEFILE_CODES.WORLD_PREPARE_FAILED,
          prepareOutcome?.reason || prepareOutcome?.code || 'PREPARE_REFUSED',
          { field: prepareOutcome?.field ?? null },
        );
      }
      prepared = isPlainObject(prepareOutcome) && hasOwn(prepareOutcome, 'prepared')
        ? prepareOutcome.prepared
        : prepareOutcome;
      hasPrepared = true;
    }
    const discardPrepared = async (reason = 'DISCARDED') => {
      if (!hasPrepared || !worldPort || typeof worldPort.discard !== 'function') return false;
      try {
        await worldPort.discard(prepared, { reason });
      } catch {
        // Discard failures cannot change the already rolled-back database.
      }
      hasPrepared = false;
      return true;
    };
    progress.emit('PREPARE_WORLD', 0.5, 1);
    if (isCancelled()) {
      await discardPrepared('CANCELLED');
      return baseResult(SAVEFILE_CODES.CANCELLED, SAVEFILE_CODES.CANCELLED, { cancelled: true, discarded: true });
    }

    /* Phase 3: COMMIT (single atomic replacement transaction + re-read digests). */
    const combined = combineSessionRowsForWrite(read.sessions);
    if (!combined.ok) {
      await discardPrepared('ROW_CONFLICT');
      return baseResult(SAVEFILE_CODES.PARSE_ERROR, 'ROW_CONFLICT', { store: combined.store, key: combined.key });
    }
    const writeOperations = [];
    for (const store of SAVEFILE_ROW_STORES) {
      for (const [key, entry] of [...combined.combined[store].entries()].sort((a, b) => compareCodeUnits(String(a[0]), String(b[0])))) {
        writeOperations.push({ store, key, record: entry.row });
      }
    }
    for (const kind of SAVEFILE_SESSION_KINDS) {
      const archive = read.sessions[kind];
      if (!archive) continue;
      writeOperations.push({
        store: 'checkpoints',
        key: archive.checkpoint.checkpointId,
        record: archive.checkpoint,
      });
    }
    let txExecutionInfo = null;
    let txResult;
    try {
      txResult = await repository.runTransaction({
        stores: [...SAVEFILE_IMPORT_STORES],
        mode: 'readwrite',
        crashAt: options.crashAt ?? null,
        execute: async (tx) => {
          /* eslint-disable no-await-in-loop */
          if (isCancelled()) {
            throw new PersistenceError('CANCELLED', 'Import cancelled before commit', { reason: 'CANCELLED' });
          }
          // The meta store participates in the transaction; schema markers stay untouched.
          try {
            await tx.get(STORES.meta, 'schema');
          } catch {
            // Missing meta marker does not grant or deny writes; repository open owns schema.
          }
          const previous = await readPreviousState(tx, activeArchive.sessionId);
          if (isCancelled()) {
            throw new PersistenceError('CANCELLED', 'Import cancelled before writes', { reason: 'CANCELLED' });
          }
          for (const store of SAVEFILE_IMPORT_CLEARED_STORES) {
            await tx.clear(store);
          }
          for (const operation of writeOperations) {
            await tx.put(operation.store, operation.record);
          }
          const verifiedSessions = {};
          for (const kind of SAVEFILE_SESSION_KINDS) {
            const archive = read.sessions[kind];
            if (!archive) continue;
            verifiedSessions[kind] = await verifyWrittenRows(tx, archive, kind);
          }
          const activeVerified = verifiedSessions[read.activeSessionKind];
          const importedXp = activeVerified.xpBalanceMicroXp;
          const previousXp = previous.foundXp ? previous.xpBalance : 0;
          const xpDelta = importedXp - previousXp;
          const dailyRewardCount = activeVerified.dailyRewardCount;
          const dailyRewardCountUnchanged = previous.foundDaily
            && previous.dailyRewardCount === dailyRewardCount;
          const economicRevision = activeVerified.economicRevision;
          const economicRevisionUnchanged = previous.economicRevision !== null
            && previous.economicRevision === economicRevision;
          const writtenCounts = {};
          for (const store of SAVEFILE_ROW_STORES) writtenCounts[store] = combined.combined[store].size;
          writtenCounts.checkpoints = writeOperations.filter((op) => op.store === 'checkpoints').length;
          const info = {
            sessionsImported: SAVEFILE_SESSION_KINDS.filter((kind) => read.sessions[kind] !== null),
            activeSessionKind: read.activeSessionKind,
            activeSessionId: activeArchive.sessionId,
            generation: activeArchive.generation,
            tick: activeArchive.tick,
            xpBalanceMicroXp: importedXp,
            level: activeVerified.level,
            xpDelta,
            previousXpBalanceMicroXp: previous.foundXp ? previous.xpBalance : null,
            dailyRewardCount,
            previousDailyRewardCount: previous.foundDaily ? previous.dailyRewardCount : null,
            dailyRewardCountUnchanged,
            dailyDate: activeVerified.dailyDate,
            settlementCount: activeVerified.settlementCount,
            economicRevision,
            previousEconomicRevision: previous.economicRevision,
            economicRevisionUnchanged,
            writes: writeOperations.length,
            written: writtenCounts,
            verifiedSessions: Object.keys(verifiedSessions),
          };
          /* eslint-enable no-await-in-loop */
          return info;
        },
      });
      if (txResult && isPlainObject(txResult.value)) txExecutionInfo = txResult.value;
    } catch (error) {
      const described = describeError(error, 'SAVE_FAILED');
      txResult = {
        status: 'REJECTED',
        ok: false,
        committed: false,
        durable: false,
        code: described.code === 'CANCELLED' ? 'CANCELLED' : described.code,
        reason: described.reason,
        message: described.message,
      };
    }
    const committed = Boolean(txResult && (txResult.status === 'COMMITTED'
      || txResult.status === 'CRASHED_AFTER_COMMIT'
      || (txResult.committed === true && txResult.durable !== false)));
    if (!committed) {
      const rawCode = txResult?.code || txResult?.details?.reason || 'SAVE_FAILED';
      const reason = txResult?.details?.reason || txResult?.reason || txResult?.message || rawCode;
      let code;
      if (rawCode === 'CANCELLED') code = SAVEFILE_CODES.CANCELLED;
      else if (rawCode === SAVEFILE_CODES.CHECKSUM_MISMATCH) code = SAVEFILE_CODES.CHECKSUM_MISMATCH;
      else if (rawCode === SAVEFILE_CODES.WRITER_REQUIRED) code = SAVEFILE_CODES.WRITER_REQUIRED;
      else if (rawCode === 'STORAGE_FULL') code = 'STORAGE_FULL';
      else if (SAVEFILE_CODES[rawCode] || PROFILE_TRANSFER_CODES[rawCode]) code = rawCode;
      else code = 'SAVE_FAILED';
      const hadPrepared = hasPrepared;
      const discarded = await discardPrepared(code);
      return baseResult(code, reason, {
        committed: false,
        durable: false,
        rolledBack: txResult?.rolledBack === true || txResult?.status === 'REJECTED',
        discarded: hadPrepared ? discarded : false,
        writes: 0,
        causeCode: rawCode,
      });
    }
    const crashedAfterCommit = txResult.status === 'CRASHED_AFTER_COMMIT';
    const info = txExecutionInfo ?? {};
    progress.emit('COMMIT', 0.75, 2);

    /* Phase 4: PUBLISH (only after durable commit). */
    let published = false;
    let publishResult = null;
    let publishError = null;
    if (worldPort && typeof worldPort.publish === 'function') {
      try {
        const outcome = await worldPort.publish(prepared, {
          ...plan,
          imported: info,
          crashedAfterCommit,
        });
        publishResult = outcome === undefined ? null : outcome;
        if (outcome === false || (isPlainObject(outcome) && outcome.ok === false)) {
          published = false;
          publishError = outcome?.reason || outcome?.code || 'PUBLISH_FAILED';
        } else {
          published = true;
        }
      } catch (error) {
        published = false;
        const described = describeError(error, 'PUBLISH_FAILED');
        publishError = described.message || described.code;
      }
    } else {
      published = true;
    }
    hasPrepared = false;
    progress.emit('PUBLISH', 1, 3);
    const result = {
      ok: true,
      status: crashedAfterCommit ? 'CRASHED_AFTER_COMMIT' : 'IMPORTED',
      code: null,
      reason: null,
      committed: true,
      durable: true,
      crashedAfterCommit,
      previewId: options.previewId,
      checksum: read.checksum,
      activeSessionKind: read.activeSessionKind,
      sessionKinds: SAVEFILE_SESSION_KINDS.filter((kind) => read.sessions[kind] !== null),
      generation: info.generation ?? activeArchive.generation,
      tick: info.tick ?? activeArchive.tick,
      xpBalanceMicroXp: info.xpBalanceMicroXp,
      level: info.level,
      xpDelta: info.xpDelta,
      previousXpBalanceMicroXp: info.previousXpBalanceMicroXp ?? null,
      dailyRewardCount: info.dailyRewardCount,
      previousDailyRewardCount: info.previousDailyRewardCount ?? null,
      dailyRewardCountUnchanged: info.dailyRewardCountUnchanged === true,
      dailyDate: info.dailyDate ?? null,
      settlementCount: info.settlementCount ?? 0,
      economicRevision: info.economicRevision,
      previousEconomicRevision: info.previousEconomicRevision ?? null,
      economicRevisionUnchanged: info.economicRevisionUnchanged === true,
      writes: info.writes ?? writeOperations.length,
      written: info.written ?? null,
      verifiedSessions: info.verifiedSessions ?? [],
      replacesCurrentProgress: true,
      xpPenalty: false,
      rewardsReapplied: 0,
      offlineTicksCredited: 0,
      offlineIncomeMinorUnits: 0,
      launch: read.launch,
      summary: read.summary,
      published,
      publishResult,
      publishError,
      claimsBrowserWrite: false,
      job: {
        steps: [...SAVEFILE_IMPORT_STEPS],
        step: 'PUBLISH',
        index: 3,
        fraction: 1,
        totalSteps: 4,
        events: progress.events,
      },
    };
    return deepFreeze(result);
  } catch (error) {
    const described = describeError(error, 'SAVE_FAILED');
    return refusal(
      SAVEFILE_CODES[described.code] ? described.code : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
      { message: described.message, writes: 0, committed: false },
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Legacy bare session archive explicit wrapping                             */
/* -------------------------------------------------------------------------- */

function parseLegacyDocument(input) {
  if (typeof input === 'string' || input instanceof Uint8Array) {
    const normalized = normalizeSavefileInput(input);
    if (!normalized.ok) return normalized;
    const parsed = parseStrictSavefileJSON(normalized.text, { maxDepth: SAVEFILE_LIMITS.maxDepth });
    if (!parsed.ok) return parsed;
    return { ok: true, legacy: parsed.value };
  }
  if (!isPlainObject(input)) return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'NOT_A_LEGACY_ARCHIVE');
  try {
    return { ok: true, legacy: cloneJSONStrict(input) };
  } catch (error) {
    const described = describeError(error, 'PARSE_ERROR');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.PARSE_ERROR,
      described.reason,
    );
  }
}

/**
 * Explicitly wrap a legacy bare checkpoint/session archive into a `.sdasave`
 * session slot. Preserves the inner checkpoint document and checksum verbatim;
 * never guesses a bare archive as a savefile.
 */
export function wrapLegacySessionArchive(legacyInput, options = {}) {
  try {
    if (!isPlainObject(options)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'INVALID_OPTIONS');
    const parsed = parseLegacyDocument(legacyInput);
    if (!parsed.ok) return parsed;
    const doc = parsed.legacy;
    if (!isPlainObject(doc)) return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'NOT_A_LEGACY_ARCHIVE');
    if (doc.format === SAVEFILE_FORMAT) {
      return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'ALREADY_SAVEFILE');
    }
    let checkpoint = null;
    let sessionKind = null;
    let rows = undefined;
    if (isPlainObject(doc.checkpoint) && (doc.sessionId !== undefined || doc.sessionKind !== undefined
      || doc.archiveVersion !== undefined || doc.format === 'self-driving-academy-session-archive')) {
      checkpoint = doc.checkpoint;
      sessionKind = doc.sessionKind ?? checkpoint.sessionKind ?? null;
      if (doc.rows !== undefined) rows = doc.rows;
      if (doc.sessionId !== undefined && doc.sessionId !== checkpoint.sessionId) {
        return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'SESSION_ID_MISMATCH');
      }
    } else if (doc.format === CHECKPOINT_FORMAT || (hasOwn(doc, 'checkpointId') && hasOwn(doc, 'snapshot'))) {
      checkpoint = doc;
      sessionKind = doc.sessionKind ?? null;
    }
    if (!isPlainObject(checkpoint) || !isPlainObject(checkpoint.snapshot)) {
      return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'NOT_A_LEGACY_ARCHIVE');
    }
    if (!SESSION_KIND_SET.has(sessionKind)) {
      return refusal(SAVEFILE_CODES.LEGACY_SAVEFILE, 'UNKNOWN_SESSION_KIND');
    }
    const archiveInput = {
      record: checkpoint,
      sessionKind,
      slotValidators: options.slotValidators,
    };
    if (rows !== undefined) archiveInput.rows = rows;
    else if (isPlainObject(doc) && isPlainObject(doc.extraRows)) archiveInput.extraRows = doc.extraRows;
    const builtArchive = buildSessionArchive(archiveInput);
    if (!builtArchive.ok) return builtArchive;
    const versions = {
      engine: checkpoint.engineVersion,
      physics: checkpoint.physicsVersion,
      map: checkpoint.mapVersion,
      schema: SAVEFILE_PAYLOAD_SCHEMA,
    };
    const decor = { ACADEMY: null, CHAOS: null };
    if (options.decor !== undefined && options.decor !== null) {
      if (!isPlainObject(options.decor)) return refusal(SAVEFILE_CODES.PARSE_ERROR, 'DECOR_NOT_PLAIN');
      for (const kind of SAVEFILE_SESSION_KINDS) {
        if (hasOwn(options.decor, kind)) {
          const normalized = normalizeDecorInput(options.decor[kind]);
          if (!normalized.ok) return normalized;
          decor[kind] = normalized.slot;
        }
      }
    }
    const built = buildEnvelopeFromParts({
      createdAt: options.createdAt,
      versions,
      sessions: {
        ACADEMY: sessionKind === 'ACADEMY' ? builtArchive.archive : null,
        CHAOS: sessionKind === 'CHAOS' ? builtArchive.archive : null,
      },
      decor,
      replays: options.replays ?? [],
      activeSessionKind: sessionKind,
      slotValidators: options.slotValidators,
    }, { slotValidators: options.slotValidators });
    if (!built.ok) return built;
    return deepFreeze({
      ...built,
      wrappedLegacy: true,
      innerChecksum: checkpoint.checksum,
      sessionKind,
    });
  } catch (error) {
    const described = describeError(error, 'LEGACY_SAVEFILE');
    return refusal(
      described.code === 'INVALID_NUMBER' ? SAVEFILE_CODES.INVALID_NUMBER : SAVEFILE_CODES.LEGACY_SAVEFILE,
      described.reason,
      { message: described.message },
    );
  }
}
