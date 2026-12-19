/**
 * Retention quotas, validated artifact inventories and pre-cleanup archive gating (PBI 341).
 *
 * Pure deterministic ES module implementing Docs/PERSISTENCE.md §6.2:
 *
 * - two separate byte-quota domains (`INTERVENTION_TELEMETRY` and
 *   `WORLD_RECORDER`) with a published versioned proposal quota table; quotas
 *   are bytes (`ramBytes`/`durableBytes`), never durations, and a missing,
 *   null, infinite, negative or non-integer quota is `QUOTA_MISSING`, never
 *   treated as unlimited;
 * - validated artifact inventory with closed domains/kinds/protections/statuses
 *   (unknown domain -> `DOMAIN_UNKNOWN`; segments/telemetry in the recorder
 *   domain or unknown types -> `INVENTORY_INVALID`);
 * - export before delete: `self-driving-academy-retention-export` format
 *   version 1 of the exact domain with deterministic inventory/totals and a
 *   SHA-256 checksum over canonical JSON (reusing the checkpoint canonical
 *   JSON/SHA-256 helpers); `planCleanup` requires the export digest
 *   (`EXPORT_REQUIRED` and verifies it), `applyCleanup` recomputes it
 *   (`EXPORT_MISMATCH` on changed inventory) and refuses modified/unknown
 *   plans (`PLAN_UNKNOWN`) or twice-applied plans (`PLAN_STALE`);
 * - deterministic `OLDEST_FIRST` (sequence ascending, ties by artifact ID
 *   UTF-16 code-unit order), `LARGEST_FIRST` (declared RAM+DB bytes descending,
 *   ties by sequence then ID) and `WHOLE_DOMAIN` criteria with optional
 *   `targetBytes` (combined retained byte cap) and `maxEvictions` (artifact
 *   count cap); plans/results expose before/after totals, evicted and retained
 *   artifacts, missing sequences and the next export;
 * - protected rows (`PROFILE`, `PROGRESS`, `ACTIVE_CHECKPOINT`,
 *   `DEDUP_LEDGER`, `COMMERCIAL_LEDGER`, `AGGREGATE_EVIDENCE`) and pinned rows
 *   consume quota but are never eviction candidates; if non-evictable rows
 *   alone exceed quota/target the state is `PROTECTED_OVERFLOW` and cleanup
 *   returns `NOTHING_TO_EVICT` with zero evictions; direct eviction attempts
 *   refuse with `PROTECTED_EVICTION`;
 * - partial clips: sealed clips are grouped by `clipId` + `sequence`; if
 *   eviction removes only part of a clip the retained rows are re-declared
 *   `PARTIAL` with reason `RETENTION_EVICTED` and exact sorted
 *   `missingSequences` in the plan/result, updated inventory and next export;
 *   full-clip eviction leaves no partial rows; pinned rows survive and stay
 *   declared partial.
 *
 * Derived scope helper: all state is carried in the passed inventory and
 * returned frozen results/plans/exports; no store, ledger, clock, renderer,
 * DOM, timer, wall clock or randomness is used or imported.
 *
 * Exports: versioned constants/codes/states/quota table; inventory, quota and
 * export validation/building helpers; deterministic cleanup planner/applier,
 * explicit direct artifact eviction and a versioned retention snapshot.
 */
import {
  canonicalCheckpointJSON,
  checkpointDigest,
} from './checkpoints.js';

export const RETENTION_VERSION = '341-retention-v1';
export const RETENTION_SCHEMA_VERSION = 1;
export const RETENTION_FORMAT_VERSION = 1;
export const RETENTION_EXPORT_FORMAT = 'self-driving-academy-retention-export';
export const RETENTION_EXPORT_FORMAT_VERSION = 1;
export const RETENTION_PLAN_FORMAT = 'self-driving-academy-retention-plan';
export const RETENTION_PLAN_FORMAT_VERSION = 1;
export const RETENTION_QUOTA_TABLE_VERSION = '341-retention-quotas-v1';

/**
 * Proposal calibration quotas (bytes), published explicitly and versioned.
 * `INTERVENTION_TELEMETRY`: 32 MiB RAM / 16 MiB durable.
 * `WORLD_RECORDER`: 32 MiB RAM / 128 MiB durable.
 */
export const RETENTION_QUOTA_TABLE = Object.freeze({
  version: RETENTION_QUOTA_TABLE_VERSION,
  units: 'bytes',
  domains: Object.freeze({
    INTERVENTION_TELEMETRY: Object.freeze({
      ramBytes: 32 * 1024 * 1024,
      durableBytes: 16 * 1024 * 1024,
    }),
    WORLD_RECORDER: Object.freeze({
      ramBytes: 32 * 1024 * 1024,
      durableBytes: 128 * 1024 * 1024,
    }),
  }),
});

export const RETENTION_DOMAINS = Object.freeze({
  INTERVENTION_TELEMETRY: 'INTERVENTION_TELEMETRY',
  WORLD_RECORDER: 'WORLD_RECORDER',
});

export const RETENTION_CRITERIA = Object.freeze({
  OLDEST_FIRST: 'OLDEST_FIRST',
  LARGEST_FIRST: 'LARGEST_FIRST',
  WHOLE_DOMAIN: 'WHOLE_DOMAIN',
});

export const RETENTION_KINDS = Object.freeze({
  // INTERVENTION_TELEMETRY artifacts.
  SEGMENT: 'SEGMENT',
  TELEMETRY_CHUNK: 'TELEMETRY_CHUNK',
  // WORLD_RECORDER artifacts.
  REPLAY_CHUNK: 'REPLAY_CHUNK',
  ANCHORED_CHECKPOINT: 'ANCHORED_CHECKPOINT',
  // Protected rows (allowed in either domain; never eviction candidates).
  AGGREGATE_EVIDENCE: 'AGGREGATE_EVIDENCE',
  PROFILE: 'PROFILE',
  PROGRESS: 'PROGRESS',
  ACTIVE_CHECKPOINT: 'ACTIVE_CHECKPOINT',
  DEDUP_LEDGER: 'DEDUP_LEDGER',
  COMMERCIAL_LEDGER: 'COMMERCIAL_LEDGER',
});

export const RETENTION_PROTECTIONS = Object.freeze({
  NONE: 'NONE',
  PINNED: 'PINNED',
  AGGREGATE_EVIDENCE: 'AGGREGATE_EVIDENCE',
  PROFILE: 'PROFILE',
  PROGRESS: 'PROGRESS',
  ACTIVE_CHECKPOINT: 'ACTIVE_CHECKPOINT',
  DEDUP_LEDGER: 'DEDUP_LEDGER',
  COMMERCIAL_LEDGER: 'COMMERCIAL_LEDGER',
});

export const RETENTION_PROTECTED_KINDS = Object.freeze([
  RETENTION_KINDS.AGGREGATE_EVIDENCE,
  RETENTION_KINDS.PROFILE,
  RETENTION_KINDS.PROGRESS,
  RETENTION_KINDS.ACTIVE_CHECKPOINT,
  RETENTION_KINDS.DEDUP_LEDGER,
  RETENTION_KINDS.COMMERCIAL_LEDGER,
]);

export const RETENTION_ARTIFACT_STATUSES = Object.freeze({
  COMPLETE: 'COMPLETE',
  SEALED: 'SEALED',
  PARTIAL: 'PARTIAL',
  ACTIVE: 'ACTIVE',
  PROTECTED: 'PROTECTED',
});

export const RETENTION_REASONS = Object.freeze({
  RETENTION_EVICTED: 'RETENTION_EVICTED',
  INVENTORY_NOT_ARRAY: 'INVENTORY_NOT_ARRAY',
  SPARSE_INVENTORY: 'SPARSE_INVENTORY',
  TOO_MANY_ARTIFACTS: 'TOO_MANY_ARTIFACTS',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  INVALID_ARTIFACT: 'INVALID_ARTIFACT',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_ARTIFACT_ID: 'INVALID_ARTIFACT_ID',
  DUPLICATE_ARTIFACT_ID: 'DUPLICATE_ARTIFACT_ID',
  INVALID_DOMAIN: 'INVALID_DOMAIN',
  UNKNOWN_DOMAIN: 'UNKNOWN_DOMAIN',
  UNKNOWN_KIND: 'UNKNOWN_KIND',
  KIND_NOT_ALLOWED_IN_DOMAIN: 'KIND_NOT_ALLOWED_IN_DOMAIN',
  INVALID_SEQUENCE: 'INVALID_SEQUENCE',
  INVALID_RAM_BYTES: 'INVALID_RAM_BYTES',
  INVALID_DB_BYTES: 'INVALID_DB_BYTES',
  ARTIFACT_BYTES_OVERFLOW: 'ARTIFACT_BYTES_OVERFLOW',
  BYTE_TOTAL_OVERFLOW: 'BYTE_TOTAL_OVERFLOW',
  INVALID_CLIP_ID: 'INVALID_CLIP_ID',
  INVALID_PROTECTION: 'INVALID_PROTECTION',
  PROTECTION_MISMATCH: 'PROTECTION_MISMATCH',
  INVALID_STATUS: 'INVALID_STATUS',
  INVALID_STATUS_REASON: 'INVALID_STATUS_REASON',
  INVALID_MISSING_SEQUENCES: 'INVALID_MISSING_SEQUENCES',
  TOO_MANY_MISSING_SEQUENCES: 'TOO_MANY_MISSING_SEQUENCES',
  MISSING_SEQUENCES_UNSORTED: 'MISSING_SEQUENCES_UNSORTED',
  MISSING_SEQUENCE_RETAINED: 'MISSING_SEQUENCE_RETAINED',
  PARTIAL_REQUIRES_CLIP: 'PARTIAL_REQUIRES_CLIP',
  DUPLICATE_CLIP_SEQUENCE: 'DUPLICATE_CLIP_SEQUENCE',
  INCONSISTENT_PARTIAL_CLIP: 'INCONSISTENT_PARTIAL_CLIP',
  NON_PLAIN_REQUEST: 'NON_PLAIN_REQUEST',
  UNKNOWN_REQUEST_FIELD: 'UNKNOWN_REQUEST_FIELD',
  INVALID_DOMAIN_FIELD: 'INVALID_DOMAIN_FIELD',
  INVALID_CRITERION_FIELD: 'INVALID_CRITERION_FIELD',
  UNKNOWN_CRITERION: 'UNKNOWN_CRITERION',
  INVALID_TARGET_BYTES: 'INVALID_TARGET_BYTES',
  INVALID_MAX_EVICTIONS: 'INVALID_MAX_EVICTIONS',
  TARGET_BYTES_UNSUPPORTED_FOR_WHOLE_DOMAIN: 'TARGET_BYTES_UNSUPPORTED_FOR_WHOLE_DOMAIN',
  INVALID_EXPORT_DIGEST: 'INVALID_EXPORT_DIGEST',
  EXPORT_REQUIRED: 'EXPORT_REQUIRED',
  QUOTA_TABLE_INVALID: 'QUOTA_TABLE_INVALID',
  QUOTA_DOMAIN_MISSING: 'QUOTA_DOMAIN_MISSING',
  UNKNOWN_QUOTA_DOMAIN: 'UNKNOWN_QUOTA_DOMAIN',
  UNSUPPORTED_QUOTA_FIELD: 'UNSUPPORTED_QUOTA_FIELD',
  QUOTA_CONFLICT: 'QUOTA_CONFLICT',
  MISSING_RAM_BYTES: 'MISSING_RAM_BYTES',
  INVALID_RAM_BYTES: 'INVALID_RAM_BYTES',
  MISSING_DURABLE_BYTES: 'MISSING_DURABLE_BYTES',
  INVALID_DURABLE_BYTES: 'INVALID_DURABLE_BYTES',
  EXPORT_INVALID: 'EXPORT_INVALID',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  UNSUPPORTED_FORMAT_VERSION: 'UNSUPPORTED_FORMAT_VERSION',
  UNSUPPORTED_SCHEMA_VERSION: 'UNSUPPORTED_SCHEMA_VERSION',
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  ARTIFACT_DOMAIN_MISMATCH: 'ARTIFACT_DOMAIN_MISMATCH',
  ARTIFACT_ORDER_MISMATCH: 'ARTIFACT_ORDER_MISMATCH',
  TOTALS_MISMATCH: 'TOTALS_MISMATCH',
  INVENTORY_INVALID_IN_EXPORT: 'INVENTORY_INVALID_IN_EXPORT',
  INVENTORY_CHANGED: 'INVENTORY_CHANGED',
  PLAN_UNKNOWN: 'PLAN_UNKNOWN',
  PLAN_UNKNOWN_FIELD: 'PLAN_UNKNOWN_FIELD',
  PLAN_MISSING_FIELD: 'PLAN_MISSING_FIELD',
  PLAN_UNSUPPORTED_FORMAT: 'PLAN_UNSUPPORTED_FORMAT',
  PLAN_UNSUPPORTED_VERSION: 'PLAN_UNSUPPORTED_VERSION',
  PLAN_DIGEST_MISMATCH: 'PLAN_DIGEST_MISMATCH',
  PLAN_INVALID: 'PLAN_INVALID',
  PLAN_NOT_REPRODUCIBLE: 'PLAN_NOT_REPRODUCIBLE',
  ALREADY_APPLIED: 'ALREADY_APPLIED',
  PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
  WITHIN_QUOTA: 'WITHIN_QUOTA',
  NO_EVICTABLE_ARTIFACTS: 'NO_EVICTABLE_ARTIFACTS',
  MAX_EVICTIONS_ZERO: 'MAX_EVICTIONS_ZERO',
  EVICTION_LIMIT_REACHED: 'EVICTION_LIMIT_REACHED',
  PROTECTED_EVICTION: 'PROTECTED_EVICTION',
  INVALID_ARTIFACT_IDS: 'INVALID_ARTIFACT_IDS',
  ARTIFACT_NOT_FOUND: 'ARTIFACT_NOT_FOUND',
});

/**
 * Closed failure/result code vocabulary (Docs/PERSISTENCE.md §6.2).
 * `PROTECTED_OVERFLOW` is an explicit state (`RETENTION_STATES`), not a
 * refusal code; cleanup reports `NOTHING_TO_EVICT` together with that state.
 */
export const RETENTION_CODES = Object.freeze({
  QUOTA_MISSING: 'QUOTA_MISSING',
  INVENTORY_INVALID: 'INVENTORY_INVALID',
  DOMAIN_UNKNOWN: 'DOMAIN_UNKNOWN',
  CRITERION_UNKNOWN: 'CRITERION_UNKNOWN',
  REQUEST_INVALID: 'REQUEST_INVALID',
  EXPORT_REQUIRED: 'EXPORT_REQUIRED',
  EXPORT_MISMATCH: 'EXPORT_MISMATCH',
  PLAN_UNKNOWN: 'PLAN_UNKNOWN',
  PLAN_STALE: 'PLAN_STALE',
  PROTECTED_EVICTION: 'PROTECTED_EVICTION',
  NOTHING_TO_EVICT: 'NOTHING_TO_EVICT',
});

export const RETENTION_STATES = Object.freeze({
  WITHIN_QUOTA: 'WITHIN_QUOTA',
  OVER_QUOTA: 'OVER_QUOTA',
  PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
});

export const RETENTION_LIMITS = Object.freeze({
  maxArtifacts: 65536,
  maxIdCodeUnits: 256,
  maxMissingSequences: 65536,
});

const CODES = RETENTION_CODES;
const REASONS = RETENTION_REASONS;
const LIMITS = RETENTION_LIMITS;
const DOMAIN_VALUES = Object.freeze(Object.values(RETENTION_DOMAINS));
const DOMAIN_SET = new Set(DOMAIN_VALUES);
const CRITERION_VALUES = Object.freeze(Object.values(RETENTION_CRITERIA));
const CRITERION_SET = new Set(CRITERION_VALUES);
const KIND_VALUES = Object.freeze(Object.values(RETENTION_KINDS));
const KIND_SET = new Set(KIND_VALUES);
const PROTECTION_VALUES = Object.freeze(Object.values(RETENTION_PROTECTIONS));
const PROTECTION_SET = new Set(PROTECTION_VALUES);
const STATUS_VALUES = Object.freeze(Object.values(RETENTION_ARTIFACT_STATUSES));
const STATUS_SET = new Set(STATUS_VALUES);
const PROTECTED_KIND_SET = new Set(RETENTION_PROTECTED_KINDS);
const HEX_64 = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const KIND_ALLOWED_DOMAINS = Object.freeze({
  SEGMENT: new Set([RETENTION_DOMAINS.INTERVENTION_TELEMETRY]),
  TELEMETRY_CHUNK: new Set([RETENTION_DOMAINS.INTERVENTION_TELEMETRY]),
  REPLAY_CHUNK: new Set([RETENTION_DOMAINS.WORLD_RECORDER]),
  ANCHORED_CHECKPOINT: new Set([RETENTION_DOMAINS.WORLD_RECORDER]),
  AGGREGATE_EVIDENCE: new Set(DOMAIN_VALUES),
  PROFILE: new Set(DOMAIN_VALUES),
  PROGRESS: new Set(DOMAIN_VALUES),
  ACTIVE_CHECKPOINT: new Set(DOMAIN_VALUES),
  DEDUP_LEDGER: new Set(DOMAIN_VALUES),
  COMMERCIAL_LEDGER: new Set(DOMAIN_VALUES),
});

const ARTIFACT_REQUIRED_FIELDS = Object.freeze([
  'artifactId', 'domain', 'kind', 'sequence', 'ramBytes', 'dbBytes',
  'clipId', 'protection', 'status',
]);
const ARTIFACT_OPTIONAL_FIELDS = Object.freeze(['statusReason', 'missingSequences']);
const ARTIFACT_ALLOWED_FIELDS = new Set([
  ...ARTIFACT_REQUIRED_FIELDS,
  ...ARTIFACT_OPTIONAL_FIELDS,
]);

const PLAN_REQUEST_FIELDS = new Set([
  'domain', 'criterion', 'exportDigest', 'quotas', 'targetBytes', 'maxEvictions',
]);
const DIRECT_REQUEST_FIELDS = new Set([
  'domain', 'artifactIds', 'exportDigest', 'quotas',
]);
const SNAPSHOT_OPTIONS_FIELDS = new Set(['quotas']);
const EXPORT_FIELDS = new Set([
  'format', 'formatVersion', 'schemaVersion', 'version', 'domain',
  'artifacts', 'totals', 'checksum',
]);
const EXPORT_REQUIRED_FIELDS = Object.freeze([
  'format', 'formatVersion', 'schemaVersion', 'version', 'domain',
  'artifacts', 'totals', 'checksum',
]);
const PLAN_FIELDS = new Set([
  'format', 'formatVersion', 'schemaVersion', 'version',
  'domain', 'criterion', 'exportDigest', 'quotas', 'targetBytes',
  'maxEvictions', 'before', 'after', 'evicted', 'evictedArtifactIds',
  'evictedBytes', 'retained', 'partialClips', 'planDigest',
]);
const PLAN_REQUIRED_FIELDS = Object.freeze([
  'format', 'formatVersion', 'schemaVersion', 'version',
  'domain', 'criterion', 'exportDigest', 'quotas', 'targetBytes',
  'maxEvictions', 'before', 'after', 'evicted', 'evictedArtifactIds',
  'evictedBytes', 'retained', 'partialClips', 'planDigest',
]);

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Inspect a plain record without trusting getters/prototypes/symbols. Returns
 * `{ ok, names, fields }` or `{ ok:false, reason }`.
 */
function readPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'NON_PLAIN_OBJECT' };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: 'NON_PLAIN_OBJECT' };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: 'NON_PLAIN_OBJECT' };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: 'NON_PLAIN_OBJECT' };
  }
  if (symbols.length > 0) return { ok: false, reason: 'SYMBOL_FIELD' };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: 'NON_PLAIN_OBJECT' };
    }
    if (!desc) continue;
    if (desc.get || desc.set) return { ok: false, reason: 'ACCESSOR_FIELD' };
    if (!desc.enumerable) return { ok: false, reason: 'NON_ENUMERABLE_FIELD' };
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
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

function refusal(code, reason, extras = {}) {
  const out = {
    ok: false,
    version: RETENTION_VERSION,
    schemaVersion: RETENTION_SCHEMA_VERSION,
    code,
    reason: reason ?? code,
  };
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function success(extras = {}) {
  const out = {
    ok: true,
    version: RETENTION_VERSION,
    schemaVersion: RETENTION_SCHEMA_VERSION,
    code: null,
    reason: null,
  };
  for (const key of Object.keys(extras)) {
    if (extras[key] !== undefined) out[key] = extras[key];
  }
  return deepFreeze(out);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isHex64(value) {
  return typeof value === 'string' && HEX_64.test(value);
}

function isBoundedId(value, maxLength = LIMITS.maxIdCodeUnits) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isProtectedProtection(protection) {
  return protection !== RETENTION_PROTECTIONS.NONE;
}

function isProtectedArtifact(artifact) {
  return isProtectedProtection(artifact.protection) || PROTECTED_KIND_SET.has(artifact.kind);
}

function kindAllowedInDomain(kind, domain) {
  const allowed = KIND_ALLOWED_DOMAINS[kind];
  return Boolean(allowed && allowed.has(domain));
}

function compareOldestFirst(a, b) {
  if (a.sequence !== b.sequence) return a.sequence < b.sequence ? -1 : 1;
  return compareCodeUnits(a.artifactId, b.artifactId);
}

function compareLargestFirst(a, b) {
  const aBytes = a.ramBytes + a.dbBytes;
  const bBytes = b.ramBytes + b.dbBytes;
  if (aBytes !== bBytes) return bBytes - aBytes;
  return compareOldestFirst(a, b);
}

function compareArtifactsCanonical(a, b) {
  return compareCodeUnits(a.domain, b.domain)
    || compareOldestFirst(a, b);
}

function safeDigest(value) {
  try {
    return checkpointDigest(value);
  } catch {
    return null;
  }
}

function safeCanonical(value) {
  try {
    return canonicalCheckpointJSON(value);
  } catch {
    return null;
  }
}

function clipGroupKey(domain, clipId) {
  return `${domain}\u0000${clipId}`;
}

/* -------------------------------------------------------------------------- */
/* Quota validation                                                           */
/* -------------------------------------------------------------------------- */

function parseDomainQuota(candidate) {
  const read = readPlainRecord(candidate);
  if (!read.ok) return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_TABLE_INVALID);
  const { names, fields } = read;
  for (const name of names) {
    if (name !== 'ramBytes' && name !== 'durableBytes' && name !== 'dbBytes') {
      return refusal(CODES.QUOTA_MISSING, REASONS.UNSUPPORTED_QUOTA_FIELD, { field: name });
    }
  }
  if (!fields.has('ramBytes')) {
    return refusal(CODES.QUOTA_MISSING, REASONS.MISSING_RAM_BYTES);
  }
  const ramBytes = fields.get('ramBytes');
  if (!isNonNegativeSafeInteger(ramBytes)) {
    return refusal(CODES.QUOTA_MISSING, REASONS.INVALID_RAM_BYTES);
  }
  const hasDurable = fields.has('durableBytes');
  const hasDbAlias = fields.has('dbBytes');
  if (!hasDurable && !hasDbAlias) {
    return refusal(CODES.QUOTA_MISSING, REASONS.MISSING_DURABLE_BYTES);
  }
  if (hasDurable && hasDbAlias && fields.get('durableBytes') !== fields.get('dbBytes')) {
    return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_CONFLICT);
  }
  const durableBytes = hasDurable ? fields.get('durableBytes') : fields.get('dbBytes');
  if (!isNonNegativeSafeInteger(durableBytes)) {
    return refusal(CODES.QUOTA_MISSING, REASONS.INVALID_DURABLE_BYTES);
  }
  return success({
    quota: Object.freeze({
      ramBytes: Object.is(ramBytes, -0) ? 0 : ramBytes,
      durableBytes: Object.is(durableBytes, -0) ? 0 : durableBytes,
    }),
  });
}

/**
 * Validate a full versioned quota table (both domains) or use the published
 * proposal table when omitted. Any missing/null/infinite/negative/non-integer
 * byte quota is `QUOTA_MISSING`.
 */
export function validateRetentionQuotas(quotasInput) {
  if (quotasInput === undefined) {
    return success({
      quotaTableVersion: RETENTION_QUOTA_TABLE_VERSION,
      units: 'bytes',
      domains: deepFreeze({
        INTERVENTION_TELEMETRY: { ...RETENTION_QUOTA_TABLE.domains.INTERVENTION_TELEMETRY },
        WORLD_RECORDER: { ...RETENTION_QUOTA_TABLE.domains.WORLD_RECORDER },
      }),
    });
  }
  const read = readPlainRecord(quotasInput);
  if (!read.ok) return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_TABLE_INVALID);
  for (const name of read.names) {
    if (!DOMAIN_SET.has(name)) {
      return refusal(CODES.QUOTA_MISSING, REASONS.UNKNOWN_QUOTA_DOMAIN, { field: name });
    }
  }
  const domains = {};
  for (const domain of DOMAIN_VALUES) {
    if (!read.fields.has(domain)) {
      return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_DOMAIN_MISSING, { domain });
    }
    const parsed = parseDomainQuota(read.fields.get(domain));
    if (!parsed.ok) return parsed;
    domains[domain] = parsed.quota;
  }
  return success({
    quotaTableVersion: RETENTION_QUOTA_TABLE_VERSION,
    units: 'bytes',
    domains: deepFreeze(domains),
  });
}

/**
 * Resolve one domain's `{ ramBytes, durableBytes }` quota from either a
 * domain-keyed quota table, a direct quota object, or the published table
 * when omitted. Any invalid/missing byte quota is `QUOTA_MISSING`.
 */
export function resolveRetentionQuota(quotasInput, domainInput) {
  if (typeof domainInput !== 'string' || !DOMAIN_SET.has(domainInput)) {
    return refusal(CODES.DOMAIN_UNKNOWN, REASONS.UNKNOWN_DOMAIN, { domain: domainInput ?? null });
  }
  if (quotasInput === undefined) {
    const defaults = RETENTION_QUOTA_TABLE.domains[domainInput];
    return success({
      domain: domainInput,
      quota: Object.freeze({
        ramBytes: defaults.ramBytes,
        durableBytes: defaults.durableBytes,
      }),
    });
  }
  const read = readPlainRecord(quotasInput);
  if (!read.ok) return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_TABLE_INVALID);
  const hasDomainKey = read.names.some((name) => DOMAIN_SET.has(name));
  let candidate;
  if (hasDomainKey) {
    for (const name of read.names) {
      if (!DOMAIN_SET.has(name)) {
        return refusal(CODES.QUOTA_MISSING, REASONS.UNKNOWN_QUOTA_DOMAIN, { field: name });
      }
    }
    if (!read.fields.has(domainInput)) {
      return refusal(CODES.QUOTA_MISSING, REASONS.QUOTA_DOMAIN_MISSING, { domain: domainInput });
    }
    candidate = read.fields.get(domainInput);
  } else {
    candidate = quotasInput;
  }
  const parsed = parseDomainQuota(candidate);
  if (!parsed.ok) return parsed;
  return success({ domain: domainInput, quota: parsed.quota });
}

/* -------------------------------------------------------------------------- */
/* Validated artifact inventory                                               */
/* -------------------------------------------------------------------------- */

/**
 * Validate and normalize an artifact inventory. Artifact fields:
 * `artifactId`, `domain`, `kind`, `sequence`, `ramBytes`, `dbBytes`, `clipId`
 * (null or bounded ID), `protection`, `status`, optional `statusReason` and
 * `missingSequences`. Validation order is deterministic (request order for
 * top-level errors, array index order for rows, fixed field order per row)
 * and returns frozen sorted artifacts (`domain`, `sequence`, `artifactId`).
 */
export function validateRetentionInventory(inventoryInput) {
  if (!Array.isArray(inventoryInput)) {
    return refusal(CODES.INVENTORY_INVALID, REASONS.INVENTORY_NOT_ARRAY);
  }
  if (inventoryInput.length > LIMITS.maxArtifacts) {
    return refusal(CODES.INVENTORY_INVALID, REASONS.TOO_MANY_ARTIFACTS, {
      count: inventoryInput.length,
      limit: LIMITS.maxArtifacts,
    });
  }
  const artifacts = [];
  const seenArtifactIds = new Set();
  const seenClipSequences = new Set();
  const domainRamTotals = new Map(DOMAIN_VALUES.map((d) => [d, 0]));
  const domainDbTotals = new Map(DOMAIN_VALUES.map((d) => [d, 0]));
  let overallRam = 0;
  let overallDb = 0;
  const clipGroups = new Map();

  for (let index = 0; index < inventoryInput.length; index += 1) {
    if (!(index in inventoryInput)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.SPARSE_INVENTORY, { index });
    }
    const read = readPlainRecord(inventoryInput[index]);
    if (!read.ok) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_ARTIFACT, {
        index,
        detail: read.reason,
      });
    }
    const { names, fields } = read;
    for (const name of names) {
      if (!ARTIFACT_ALLOWED_FIELDS.has(name)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.UNKNOWN_FIELD, { index, field: name });
      }
    }
    for (const field of ARTIFACT_REQUIRED_FIELDS) {
      if (!fields.has(field)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.MISSING_FIELD, { index, field });
      }
    }

    const artifactId = fields.get('artifactId');
    if (!isBoundedId(artifactId)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_ARTIFACT_ID, { index });
    }
    if (seenArtifactIds.has(artifactId)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.DUPLICATE_ARTIFACT_ID, {
        index,
        artifactId,
      });
    }
    seenArtifactIds.add(artifactId);

    const domain = fields.get('domain');
    if (typeof domain !== 'string') {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_DOMAIN, { index });
    }
    if (!DOMAIN_SET.has(domain)) {
      return refusal(CODES.DOMAIN_UNKNOWN, REASONS.UNKNOWN_DOMAIN, { index, domain });
    }

    const kind = fields.get('kind');
    if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.UNKNOWN_KIND, {
        index,
        kind: typeof kind === 'string' ? kind : null,
      });
    }
    if (!kindAllowedInDomain(kind, domain)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.KIND_NOT_ALLOWED_IN_DOMAIN, {
        index,
        domain,
        kind,
      });
    }

    const sequence = fields.get('sequence');
    if (!isNonNegativeSafeInteger(sequence)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_SEQUENCE, { index });
    }
    const ramBytes = fields.get('ramBytes');
    const dbBytes = fields.get('dbBytes');
    if (!isNonNegativeSafeInteger(ramBytes)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_RAM_BYTES, { index });
    }
    if (!isNonNegativeSafeInteger(dbBytes)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_DB_BYTES, { index });
    }
    if (!Number.isSafeInteger(ramBytes + dbBytes)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.ARTIFACT_BYTES_OVERFLOW, { index });
    }
    const nextDomainRam = domainRamTotals.get(domain) + ramBytes;
    const nextDomainDb = domainDbTotals.get(domain) + dbBytes;
    const nextOverallRam = overallRam + ramBytes;
    const nextOverallDb = overallDb + dbBytes;
    if (!Number.isSafeInteger(nextDomainRam) || !Number.isSafeInteger(nextDomainDb)
      || !Number.isSafeInteger(nextOverallRam) || !Number.isSafeInteger(nextOverallDb)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.BYTE_TOTAL_OVERFLOW, { index });
    }
    domainRamTotals.set(domain, nextDomainRam);
    domainDbTotals.set(domain, nextDomainDb);
    overallRam = nextOverallRam;
    overallDb = nextOverallDb;

    const clipId = fields.get('clipId');
    if (clipId !== null && !isBoundedId(clipId)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_CLIP_ID, { index });
    }
    const protection = fields.get('protection');
    if (typeof protection !== 'string' || !PROTECTION_SET.has(protection)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_PROTECTION, { index });
    }
    if (PROTECTED_KIND_SET.has(kind)) {
      if (protection !== kind) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.PROTECTION_MISMATCH, {
          index,
          kind,
          protection,
        });
      }
    } else if (protection !== RETENTION_PROTECTIONS.NONE
      && protection !== RETENTION_PROTECTIONS.PINNED) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.PROTECTION_MISMATCH, {
        index,
        kind,
        protection,
      });
    }

    const status = fields.get('status');
    if (typeof status !== 'string' || !STATUS_SET.has(status)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_STATUS, { index });
    }
    const statusReason = fields.has('statusReason') ? fields.get('statusReason') : null;
    if (statusReason !== null && statusReason !== REASONS.RETENTION_EVICTED) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_STATUS_REASON, { index });
    }
    const rawMissing = fields.has('missingSequences') ? fields.get('missingSequences') : [];
    if (!Array.isArray(rawMissing)) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_MISSING_SEQUENCES, { index });
    }
    if (rawMissing.length > LIMITS.maxMissingSequences) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.TOO_MANY_MISSING_SEQUENCES, {
        index,
        count: rawMissing.length,
        limit: LIMITS.maxMissingSequences,
      });
    }
    const missingSequences = [];
    for (let m = 0; m < rawMissing.length; m += 1) {
      if (!(m in rawMissing)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_MISSING_SEQUENCES, { index });
      }
      const seq = rawMissing[m];
      if (!isNonNegativeSafeInteger(seq)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_MISSING_SEQUENCES, { index });
      }
      if (m > 0 && seq <= missingSequences[m - 1]) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.MISSING_SEQUENCES_UNSORTED, { index });
      }
      if (seq === sequence) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.MISSING_SEQUENCE_RETAINED, {
          index,
          sequence: seq,
        });
      }
      missingSequences.push(seq);
    }
    if (status === RETENTION_ARTIFACT_STATUSES.PARTIAL) {
      if (statusReason !== REASONS.RETENTION_EVICTED) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_STATUS_REASON, { index });
      }
      if (clipId === null) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.PARTIAL_REQUIRES_CLIP, { index });
      }
      if (missingSequences.length === 0) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_MISSING_SEQUENCES, { index });
      }
    } else {
      if (statusReason !== null) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_STATUS_REASON, { index });
      }
      if (missingSequences.length > 0) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_MISSING_SEQUENCES, { index });
      }
    }

    if (clipId !== null) {
      const clipSeqKey = `${domain}\u0000${clipId}\u0000${sequence}`;
      if (seenClipSequences.has(clipSeqKey)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.DUPLICATE_CLIP_SEQUENCE, {
          index,
          clipId,
          sequence,
        });
      }
      seenClipSequences.add(clipSeqKey);
    }

    const artifact = Object.freeze({
      artifactId,
      domain,
      kind,
      sequence,
      ramBytes,
      dbBytes,
      clipId,
      protection,
      status,
      statusReason,
      missingSequences: Object.freeze(missingSequences),
    });
    artifacts.push(artifact);
    if (clipId !== null) {
      const key = clipGroupKey(domain, clipId);
      let group = clipGroups.get(key);
      if (!group) {
        group = { domain, clipId, artifacts: [] };
        clipGroups.set(key, group);
      }
      group.artifacts.push(artifact);
    }
  }

  for (const group of clipGroups.values()) {
    const partialRows = group.artifacts.filter(
      (row) => row.status === RETENTION_ARTIFACT_STATUSES.PARTIAL,
    );
    if (partialRows.length === 0) continue;
    if (partialRows.length !== group.artifacts.length) {
      return refusal(CODES.INVENTORY_INVALID, REASONS.INCONSISTENT_PARTIAL_CLIP, {
        clipId: group.clipId,
      });
    }
    const reference = partialRows[0].missingSequences;
    for (const row of partialRows) {
      if (row.missingSequences.length !== reference.length
        || row.missingSequences.some((seq, i) => seq !== reference[i])) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.INCONSISTENT_PARTIAL_CLIP, {
          clipId: group.clipId,
        });
      }
    }
    const retainedSequences = new Set(group.artifacts.map((row) => row.sequence));
    for (const seq of reference) {
      if (retainedSequences.has(seq)) {
        return refusal(CODES.INVENTORY_INVALID, REASONS.MISSING_SEQUENCE_RETAINED, {
          clipId: group.clipId,
          sequence: seq,
        });
      }
    }
  }

  artifacts.sort(compareArtifactsCanonical);
  return success({
    artifacts: deepFreeze(artifacts),
    artifactCount: artifacts.length,
  });
}

/* -------------------------------------------------------------------------- */
/* Totals, summaries and export documents                                     */
/* -------------------------------------------------------------------------- */

function computeArtifactTotals(artifacts) {
  let ramBytes = 0;
  let dbBytes = 0;
  let protectedArtifactCount = 0;
  let protectedRamBytes = 0;
  let protectedDbBytes = 0;
  let evictableArtifactCount = 0;
  let evictableRamBytes = 0;
  let evictableDbBytes = 0;
  const clipIds = new Set();
  const partialClipIds = new Set();
  for (const artifact of artifacts) {
    ramBytes += artifact.ramBytes;
    dbBytes += artifact.dbBytes;
    if (artifact.clipId !== null) clipIds.add(artifact.clipId);
    if (artifact.clipId !== null && artifact.status === RETENTION_ARTIFACT_STATUSES.PARTIAL) {
      partialClipIds.add(artifact.clipId);
    }
    if (isProtectedArtifact(artifact)) {
      protectedArtifactCount += 1;
      protectedRamBytes += artifact.ramBytes;
      protectedDbBytes += artifact.dbBytes;
    } else {
      evictableArtifactCount += 1;
      evictableRamBytes += artifact.ramBytes;
      evictableDbBytes += artifact.dbBytes;
    }
  }
  return Object.freeze({
    artifactCount: artifacts.length,
    ramBytes,
    dbBytes,
    totalBytes: ramBytes + dbBytes,
    protectedArtifactCount,
    protectedRamBytes,
    protectedDbBytes,
    protectedTotalBytes: protectedRamBytes + protectedDbBytes,
    evictableArtifactCount,
    evictableRamBytes,
    evictableDbBytes,
    evictableTotalBytes: evictableRamBytes + evictableDbBytes,
    clipCount: clipIds.size,
    partialClipCount: partialClipIds.size,
  });
}

function buildDomainSummary(artifacts, quota, targetBytes) {
  const totals = computeArtifactTotals(artifacts);
  const overRam = totals.ramBytes > quota.ramBytes;
  const overDb = totals.dbBytes > quota.durableBytes;
  const overQuota = overRam || overDb;
  const overTarget = targetBytes !== null && totals.totalBytes > targetBytes;
  const protectedOverflow = totals.protectedRamBytes > quota.ramBytes
    || totals.protectedDbBytes > quota.durableBytes
    || (targetBytes !== null && totals.protectedTotalBytes > targetBytes);
  let state = RETENTION_STATES.WITHIN_QUOTA;
  if (protectedOverflow) state = RETENTION_STATES.PROTECTED_OVERFLOW;
  else if (overQuota || overTarget) state = RETENTION_STATES.OVER_QUOTA;
  return Object.freeze({
    ...totals,
    quota: Object.freeze({ ramBytes: quota.ramBytes, durableBytes: quota.durableBytes }),
    targetBytes,
    state,
    overQuota,
    overTarget,
    withinQuota: !overQuota,
    withinLimits: !overQuota && !overTarget,
    protectedOverflow,
    ramOverBytes: Math.max(0, totals.ramBytes - quota.ramBytes),
    durableOverBytes: Math.max(0, totals.dbBytes - quota.durableBytes),
    totalOverBytes: targetBytes === null ? 0 : Math.max(0, totals.totalBytes - targetBytes),
    protectedRamOverBytes: Math.max(0, totals.protectedRamBytes - quota.ramBytes),
    protectedDurableOverBytes: Math.max(0, totals.protectedDbBytes - quota.durableBytes),
  });
}

function buildExportDocument(domain, domainArtifacts) {
  const totals = computeArtifactTotals(domainArtifacts);
  const body = {
    format: RETENTION_EXPORT_FORMAT,
    formatVersion: RETENTION_EXPORT_FORMAT_VERSION,
    schemaVersion: RETENTION_SCHEMA_VERSION,
    version: RETENTION_VERSION,
    domain,
    artifacts: domainArtifacts,
    totals,
  };
  const checksum = checkpointDigest(body);
  const doc = deepFreeze({ ...body, checksum });
  return { doc, totals, checksum };
}

/**
 * Build the export document (`self-driving-academy-retention-export`, format
 * version 1) for the exact requested domain: deterministic artifacts sorted by
 * sequence then artifact ID, domain totals and SHA-256 checksum over canonical
 * JSON without the checksum field.
 */
export function createRetentionExport(inventoryInput, domainInput) {
  let domain = domainInput;
  if (domainInput !== null && typeof domainInput === 'object' && !Array.isArray(domainInput)) {
    const read = readPlainRecord(domainInput);
    if (!read.ok) return refusal(CODES.REQUEST_INVALID, REASONS.NON_PLAIN_REQUEST);
    for (const name of read.names) {
      if (name !== 'domain') {
        return refusal(CODES.REQUEST_INVALID, REASONS.UNKNOWN_REQUEST_FIELD, { field: name });
      }
    }
    domain = read.fields.has('domain') ? read.fields.get('domain') : undefined;
  }
  if (typeof domain !== 'string') {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_DOMAIN_FIELD);
  }
  if (!DOMAIN_SET.has(domain)) {
    return refusal(CODES.DOMAIN_UNKNOWN, REASONS.UNKNOWN_DOMAIN, { domain });
  }
  const validated = validateRetentionInventory(inventoryInput);
  if (!validated.ok) return validated;
  const domainArtifacts = validated.artifacts.filter((artifact) => artifact.domain === domain);
  const built = buildExportDocument(domain, domainArtifacts);
  return success({
    domain,
    exportDocument: built.doc,
    digest: built.checksum,
    checksum: built.checksum,
    totals: built.totals,
  });
}

/**
 * Verify a retention export document: format/version, SHA-256 checksum over
 * canonical JSON without the checksum, inventory shape/order, exact-domain
 * ownership and recomputed totals. Any failure is `EXPORT_MISMATCH` with a
 * closed reason token.
 */
export function verifyRetentionExport(exportInput) {
  const read = readPlainRecord(exportInput);
  if (!read.ok) return refusal(CODES.EXPORT_MISMATCH, REASONS.EXPORT_INVALID);
  for (const name of read.names) {
    if (!EXPORT_FIELDS.has(name)) {
      return refusal(CODES.EXPORT_MISMATCH, REASONS.UNKNOWN_FIELD, { field: name });
    }
  }
  for (const field of EXPORT_REQUIRED_FIELDS) {
    if (!read.fields.has(field)) {
      return refusal(CODES.EXPORT_MISMATCH, REASONS.MISSING_FIELD, { field });
    }
  }
  const { fields } = read;
  if (fields.get('format') !== RETENTION_EXPORT_FORMAT) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.UNSUPPORTED_FORMAT);
  }
  if (fields.get('formatVersion') !== RETENTION_EXPORT_FORMAT_VERSION) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.UNSUPPORTED_FORMAT_VERSION);
  }
  if (fields.get('schemaVersion') !== RETENTION_SCHEMA_VERSION) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.UNSUPPORTED_SCHEMA_VERSION);
  }
  if (fields.get('version') !== RETENTION_VERSION) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.UNSUPPORTED_VERSION);
  }
  const checksum = fields.get('checksum');
  if (!isHex64(checksum)) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.CHECKSUM_MISMATCH);
  }
  const body = {
    format: fields.get('format'),
    formatVersion: fields.get('formatVersion'),
    schemaVersion: fields.get('schemaVersion'),
    version: fields.get('version'),
    domain: fields.get('domain'),
    artifacts: fields.get('artifacts'),
    totals: fields.get('totals'),
  };
  let expectedChecksum;
  try {
    expectedChecksum = checkpointDigest(body);
  } catch {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.EXPORT_INVALID);
  }
  if (expectedChecksum !== checksum) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.CHECKSUM_MISMATCH);
  }
  const domain = fields.get('domain');
  if (typeof domain !== 'string' || !DOMAIN_SET.has(domain)) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.UNKNOWN_DOMAIN);
  }
  const validated = validateRetentionInventory(fields.get('artifacts'));
  if (!validated.ok) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.INVENTORY_INVALID_IN_EXPORT, {
      cause: validated.code,
      causeReason: validated.reason,
    });
  }
  for (const artifact of validated.artifacts) {
    if (artifact.domain !== domain) {
      return refusal(CODES.EXPORT_MISMATCH, REASONS.ARTIFACT_DOMAIN_MISMATCH, {
        domain,
        artifactId: artifact.artifactId,
      });
    }
  }
  if (safeCanonical(validated.artifacts) !== safeCanonical(fields.get('artifacts'))) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.ARTIFACT_ORDER_MISMATCH);
  }
  const expectedTotals = computeArtifactTotals(validated.artifacts);
  if (safeCanonical(expectedTotals) !== safeCanonical(fields.get('totals'))) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.TOTALS_MISMATCH);
  }
  return success({
    format: RETENTION_EXPORT_FORMAT,
    formatVersion: RETENTION_EXPORT_FORMAT_VERSION,
    domain,
    digest: checksum,
    checksum,
    totals: expectedTotals,
  });
}

/* -------------------------------------------------------------------------- */
/* Eviction projection (partial clips, totals)                                */
/* -------------------------------------------------------------------------- */

function projectEviction(domain, domainArtifacts, selectedArtifacts, quota, targetBytes) {
  const victimIds = new Set(selectedArtifacts.map((artifact) => artifact.artifactId));
  const retainedRaw = domainArtifacts.filter((artifact) => !victimIds.has(artifact.artifactId));
  const clipGroups = new Map();
  for (const artifact of domainArtifacts) {
    if (artifact.clipId === null) continue;
    const key = clipGroupKey(domain, artifact.clipId);
    let group = clipGroups.get(key);
    if (!group) {
      group = { clipId: artifact.clipId, kept: [], gone: [] };
      clipGroups.set(key, group);
    }
    if (victimIds.has(artifact.artifactId)) group.gone.push(artifact);
    else group.kept.push(artifact);
  }
  const updatedById = new Map();
  const partialClips = [];
  for (const group of clipGroups.values()) {
    if (group.gone.length === 0 || group.kept.length === 0) continue;
    const missingSet = new Set();
    for (const kept of group.kept) {
      for (const seq of kept.missingSequences) missingSet.add(seq);
    }
    for (const gone of group.gone) missingSet.add(gone.sequence);
    const missingSequences = Object.freeze([...missingSet].sort((a, b) => a - b));
    for (const kept of group.kept) {
      updatedById.set(kept.artifactId, Object.freeze({
        ...kept,
        status: RETENTION_ARTIFACT_STATUSES.PARTIAL,
        statusReason: REASONS.RETENTION_EVICTED,
        missingSequences,
      }));
    }
    partialClips.push(Object.freeze({
      domain,
      clipId: group.clipId,
      missingSequences,
      retainedArtifactIds: Object.freeze(group.kept.map((artifact) => artifact.artifactId)),
      evictedArtifactIds: Object.freeze(group.gone.map((artifact) => artifact.artifactId)),
    }));
  }
  partialClips.sort((a, b) => compareCodeUnits(a.clipId, b.clipId));
  const retained = Object.freeze(retainedRaw.map(
    (artifact) => updatedById.get(artifact.artifactId) ?? artifact,
  ));
  const evicted = Object.freeze([...selectedArtifacts]);
  const evictedBytes = Object.freeze({
    ramBytes: evicted.reduce((sum, artifact) => sum + artifact.ramBytes, 0),
    dbBytes: evicted.reduce((sum, artifact) => sum + artifact.dbBytes, 0),
    totalBytes: evicted.reduce((sum, artifact) => sum + artifact.ramBytes + artifact.dbBytes, 0),
  });
  const after = buildDomainSummary(retained, quota, targetBytes);
  return {
    evicted,
    evictedArtifactIds: Object.freeze(evicted.map((artifact) => artifact.artifactId)),
    evictedBytes,
    retained,
    partialClips: Object.freeze(partialClips),
    after,
  };
}

/* -------------------------------------------------------------------------- */
/* Deterministic cleanup planning                                             */
/* -------------------------------------------------------------------------- */

function buildPlanFromValidated(validated, domain, criterion, exportDigest, quota, targetBytes, maxEvictions) {
  const domainArtifacts = validated.artifacts.filter((artifact) => artifact.domain === domain);
  const before = buildDomainSummary(domainArtifacts, quota, targetBytes);
  const protectedArtifactIds = Object.freeze(
    domainArtifacts.filter(isProtectedArtifact).map((artifact) => artifact.artifactId),
  );
  const nothingBase = (reason) => refusal(CODES.NOTHING_TO_EVICT, reason, {
    domain,
    criterion,
    state: before.state,
    before,
    after: before,
    evicted: [],
    evictedArtifactIds: [],
    evictedBytes: { ramBytes: 0, dbBytes: 0, totalBytes: 0 },
    retained: domainArtifacts,
    partialClips: [],
    protectedArtifactIds,
  });

  if (before.protectedOverflow) {
    return refusal(CODES.NOTHING_TO_EVICT, REASONS.PROTECTED_OVERFLOW, {
      domain,
      criterion,
      state: RETENTION_STATES.PROTECTED_OVERFLOW,
      protectedOverflow: true,
      before,
      after: before,
      evicted: [],
      evictedArtifactIds: [],
      evictedBytes: { ramBytes: 0, dbBytes: 0, totalBytes: 0 },
      retained: domainArtifacts,
      partialClips: [],
      protectedArtifactIds,
    });
  }

  const evictable = domainArtifacts.filter((artifact) => !isProtectedArtifact(artifact));
  const selected = [];
  if (criterion === RETENTION_CRITERIA.WHOLE_DOMAIN) {
    const ordered = evictable.slice().sort(compareOldestFirst);
    for (const artifact of ordered) {
      if (maxEvictions !== null && selected.length >= maxEvictions) break;
      selected.push(artifact);
    }
    if (selected.length === 0) {
      return nothingBase(maxEvictions === 0
        ? REASONS.MAX_EVICTIONS_ZERO
        : REASONS.NO_EVICTABLE_ARTIFACTS);
    }
  } else {
    if (before.withinLimits) {
      return nothingBase(REASONS.WITHIN_QUOTA);
    }
    const ordered = evictable.slice().sort(
      criterion === RETENTION_CRITERIA.OLDEST_FIRST ? compareOldestFirst : compareLargestFirst,
    );
    let remainingRam = before.ramBytes;
    let remainingDb = before.dbBytes;
    for (const artifact of ordered) {
      if (maxEvictions !== null && selected.length >= maxEvictions) break;
      const withinNow = remainingRam <= quota.ramBytes
        && remainingDb <= quota.durableBytes
        && (targetBytes === null || remainingRam + remainingDb <= targetBytes);
      if (withinNow) break;
      selected.push(artifact);
      remainingRam -= artifact.ramBytes;
      remainingDb -= artifact.dbBytes;
    }
    if (selected.length === 0) {
      return nothingBase(maxEvictions === 0
        ? REASONS.MAX_EVICTIONS_ZERO
        : REASONS.EVICTION_LIMIT_REACHED);
    }
  }

  const projected = projectEviction(domain, domainArtifacts, selected, quota, targetBytes);
  const planBody = {
    format: RETENTION_PLAN_FORMAT,
    formatVersion: RETENTION_PLAN_FORMAT_VERSION,
    schemaVersion: RETENTION_SCHEMA_VERSION,
    version: RETENTION_VERSION,
    domain,
    criterion,
    exportDigest,
    quotas: { ramBytes: quota.ramBytes, durableBytes: quota.durableBytes },
    targetBytes,
    maxEvictions,
    before,
    after: projected.after,
    evicted: projected.evicted,
    evictedArtifactIds: projected.evictedArtifactIds,
    evictedBytes: projected.evictedBytes,
    retained: projected.retained,
    partialClips: projected.partialClips,
  };
  const planDigest = safeDigest(planBody);
  if (planDigest === null) {
    return refusal(CODES.INVENTORY_INVALID, REASONS.INVALID_ARTIFACT, { domain });
  }
  const plan = deepFreeze({ ...planBody, planDigest });
  return {
    ok: true,
    planBody,
    plan,
    projected,
  };
}

/**
 * Plan a deterministic cleanup for one domain. Requires the current domain
 * export digest (`EXPORT_REQUIRED` when absent) and verifies it against the
 * inventory (`EXPORT_MISMATCH`). Criteria: `OLDEST_FIRST`, `LARGEST_FIRST`,
 * `WHOLE_DOMAIN`; optional `targetBytes` (retained RAM+DB cap) and
 * `maxEvictions` (artifact count cap). Protected/pinned rows are never
 * candidates; non-evictable overflow returns `NOTHING_TO_EVICT` with state
 * `PROTECTED_OVERFLOW`. Returns a frozen plan (with `planDigest`) plus the
 * before/after/evicted/retained inspection view; no eviction is applied.
 */
export function planCleanup(inventoryInput, requestInput) {
  const read = readPlainRecord(requestInput);
  if (!read.ok) return refusal(CODES.REQUEST_INVALID, REASONS.NON_PLAIN_REQUEST);
  const { names, fields } = read;
  for (const name of names) {
    if (!PLAN_REQUEST_FIELDS.has(name)) {
      return refusal(CODES.REQUEST_INVALID, REASONS.UNKNOWN_REQUEST_FIELD, { field: name });
    }
  }
  if (!fields.has('domain')) {
    return refusal(CODES.REQUEST_INVALID, REASONS.MISSING_FIELD, { field: 'domain' });
  }
  const domain = fields.get('domain');
  if (typeof domain !== 'string') {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_DOMAIN_FIELD);
  }
  if (!DOMAIN_SET.has(domain)) {
    return refusal(CODES.DOMAIN_UNKNOWN, REASONS.UNKNOWN_DOMAIN, { domain });
  }
  if (!fields.has('criterion')) {
    return refusal(CODES.REQUEST_INVALID, REASONS.MISSING_FIELD, { field: 'criterion' });
  }
  const criterion = fields.get('criterion');
  if (typeof criterion !== 'string') {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_CRITERION_FIELD);
  }
  if (!CRITERION_SET.has(criterion)) {
    return refusal(CODES.CRITERION_UNKNOWN, REASONS.UNKNOWN_CRITERION, { criterion });
  }
  const targetRaw = fields.has('targetBytes') ? fields.get('targetBytes') : null;
  const targetBytes = targetRaw === null ? null : targetRaw;
  if (targetBytes !== null && !isNonNegativeSafeInteger(targetBytes)) {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_TARGET_BYTES);
  }
  if (criterion === RETENTION_CRITERIA.WHOLE_DOMAIN && targetBytes !== null) {
    return refusal(CODES.REQUEST_INVALID, REASONS.TARGET_BYTES_UNSUPPORTED_FOR_WHOLE_DOMAIN);
  }
  const maxEvictionsRaw = fields.has('maxEvictions') ? fields.get('maxEvictions') : null;
  const maxEvictions = maxEvictionsRaw === null ? null : maxEvictionsRaw;
  if (maxEvictions !== null && !isNonNegativeSafeInteger(maxEvictions)) {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_MAX_EVICTIONS);
  }
  const quotaInput = fields.has('quotas') ? fields.get('quotas') : undefined;
  const quotaResolved = resolveRetentionQuota(quotaInput, domain);
  if (!quotaResolved.ok) return quotaResolved;
  if (!fields.has('exportDigest') || fields.get('exportDigest') === null
    || fields.get('exportDigest') === '') {
    return refusal(CODES.EXPORT_REQUIRED, REASONS.EXPORT_REQUIRED, { domain });
  }
  const exportDigest = fields.get('exportDigest');
  if (!isHex64(exportDigest)) {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_EXPORT_DIGEST);
  }
  const validated = validateRetentionInventory(inventoryInput);
  if (!validated.ok) return validated;
  const domainArtifacts = validated.artifacts.filter((artifact) => artifact.domain === domain);
  const currentExport = buildExportDocument(domain, domainArtifacts);
  if (currentExport.checksum !== exportDigest) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.INVENTORY_CHANGED, {
      domain,
      expectedExportDigest: exportDigest,
      actualExportDigest: currentExport.checksum,
    });
  }
  const built = buildPlanFromValidated(
    validated, domain, criterion, exportDigest, quotaResolved.quota, targetBytes, maxEvictions,
  );
  if (!built.ok) return built;
  const { plan, projected } = built;
  return success({
    status: 'PLANNED',
    domain,
    criterion,
    exportDigest,
    quotas: plan.quotas,
    targetBytes,
    maxEvictions,
    state: projected.after.state,
    before: plan.before,
    after: plan.after,
    evicted: plan.evicted,
    evictedArtifactIds: plan.evictedArtifactIds,
    evictedBytes: plan.evictedBytes,
    retained: plan.retained,
    partialClips: plan.partialClips,
    plan,
    planDigest: plan.planDigest,
  });
}

/**
 * Apply a previously planned cleanup. The plan must be an unmodified plan
 * returned by `planCleanup` (or a result carrying `.plan`); an unknown or
 * modified plan is `PLAN_UNKNOWN`. The current inventory export digest is
 * recomputed; an inventory changed since planning is `EXPORT_MISMATCH` unless
 * it already equals the plan's retained state, which is refused as
 * `PLAN_STALE` (twice-applied). Returns the updated inventory, next export
 * document/digest, partial-clip declarations and before/after inspection.
 */
export function applyCleanup(inventoryInput, planInput) {
  let rawPlan = planInput;
  if (planInput !== null && typeof planInput === 'object' && !Array.isArray(planInput)
    && hasOwn(planInput, 'plan') && planInput.plan !== null
    && typeof planInput.plan === 'object' && !Array.isArray(planInput.plan)) {
    rawPlan = planInput.plan;
  }
  const read = readPlainRecord(rawPlan);
  if (!read.ok) return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_UNKNOWN);
  const { names, fields } = read;
  for (const name of names) {
    if (!PLAN_FIELDS.has(name)) {
      return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_UNKNOWN_FIELD, { field: name });
    }
  }
  for (const field of PLAN_REQUIRED_FIELDS) {
    if (!fields.has(field)) {
      return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_MISSING_FIELD, { field });
    }
  }
  if (fields.get('format') !== RETENTION_PLAN_FORMAT) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_UNSUPPORTED_FORMAT);
  }
  if (fields.get('formatVersion') !== RETENTION_PLAN_FORMAT_VERSION
    || fields.get('schemaVersion') !== RETENTION_SCHEMA_VERSION
    || fields.get('version') !== RETENTION_VERSION) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_UNSUPPORTED_VERSION);
  }
  const planDigest = fields.get('planDigest');
  if (!isHex64(planDigest)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_DIGEST_MISMATCH);
  }
  const bodyObj = {};
  for (const field of PLAN_REQUIRED_FIELDS) {
    if (field === 'planDigest') continue;
    bodyObj[field] = fields.get(field);
  }
  const recomputedDigest = safeDigest(bodyObj);
  if (recomputedDigest === null || recomputedDigest !== planDigest) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_DIGEST_MISMATCH);
  }
  const domain = bodyObj.domain;
  if (typeof domain !== 'string' || !DOMAIN_SET.has(domain)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  const criterion = bodyObj.criterion;
  if (typeof criterion !== 'string' || !CRITERION_SET.has(criterion)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  const exportDigest = bodyObj.exportDigest;
  if (!isHex64(exportDigest)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  const targetBytes = bodyObj.targetBytes;
  if (targetBytes !== null && !isNonNegativeSafeInteger(targetBytes)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  if (criterion === RETENTION_CRITERIA.WHOLE_DOMAIN && targetBytes !== null) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  const maxEvictions = bodyObj.maxEvictions;
  if (maxEvictions !== null && !isNonNegativeSafeInteger(maxEvictions)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  if (!Array.isArray(bodyObj.retained)) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_INVALID);
  }
  const quotaResolved = resolveRetentionQuota(bodyObj.quotas, domain);
  if (!quotaResolved.ok) return quotaResolved;
  const validated = validateRetentionInventory(inventoryInput);
  if (!validated.ok) return validated;
  const currentDomain = validated.artifacts.filter((artifact) => artifact.domain === domain);
  const currentExport = buildExportDocument(domain, currentDomain);
  if (currentExport.checksum !== exportDigest) {
    const currentCanonical = safeCanonical(currentDomain);
    const retainedCanonical = safeCanonical(bodyObj.retained);
    if (currentCanonical !== null && currentCanonical === retainedCanonical) {
      return refusal(CODES.PLAN_STALE, REASONS.ALREADY_APPLIED, { domain, planDigest });
    }
    return refusal(CODES.EXPORT_MISMATCH, REASONS.INVENTORY_CHANGED, {
      domain,
      expectedExportDigest: exportDigest,
      actualExportDigest: currentExport.checksum,
    });
  }
  const expected = buildPlanFromValidated(
    validated, domain, criterion, exportDigest, quotaResolved.quota, targetBytes, maxEvictions,
  );
  if (!expected.ok || !expected.planBody) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_NOT_REPRODUCIBLE, {
      domain,
      planDigest,
      cause: expected.code ?? null,
      causeReason: expected.reason ?? null,
    });
  }
  const expectedCanonical = safeCanonical(expected.planBody);
  const claimedCanonical = safeCanonical(bodyObj);
  if (expectedCanonical === null || expectedCanonical !== claimedCanonical) {
    return refusal(CODES.PLAN_UNKNOWN, REASONS.PLAN_NOT_REPRODUCIBLE, { domain, planDigest });
  }
  const otherArtifacts = validated.artifacts.filter((artifact) => artifact.domain !== domain);
  const updatedRaw = [...otherArtifacts, ...expected.projected.retained]
    .sort(compareArtifactsCanonical);
  const updatedValidated = validateRetentionInventory(updatedRaw);
  if (!updatedValidated.ok) return updatedValidated;
  const updatedDomain = updatedValidated.artifacts.filter((artifact) => artifact.domain === domain);
  const nextExport = buildExportDocument(domain, updatedDomain);
  const plan = expected.plan;
  return success({
    status: 'APPLIED',
    domain,
    criterion,
    exportDigest,
    quotas: plan.quotas,
    targetBytes,
    maxEvictions,
    state: plan.after.state,
    before: plan.before,
    after: plan.after,
    evicted: plan.evicted,
    evictedArtifactIds: plan.evictedArtifactIds,
    evictedBytes: plan.evictedBytes,
    retained: plan.retained,
    partialClips: plan.partialClips,
    plan,
    planDigest: plan.planDigest,
    updatedInventory: updatedValidated.artifacts,
    nextExport: nextExport.doc,
    nextExportDigest: nextExport.checksum,
  });
}

/**
 * Direct explicit artifact eviction (export-gated, same partial-clip rules).
 * Refuses if any requested artifact ID is protected/pinned with
 * `PROTECTED_EVICTION` and changes nothing; missing IDs are `REQUEST_INVALID`.
 */
export function evictArtifacts(inventoryInput, requestInput) {
  const read = readPlainRecord(requestInput);
  if (!read.ok) return refusal(CODES.REQUEST_INVALID, REASONS.NON_PLAIN_REQUEST);
  const { names, fields } = read;
  for (const name of names) {
    if (!DIRECT_REQUEST_FIELDS.has(name)) {
      return refusal(CODES.REQUEST_INVALID, REASONS.UNKNOWN_REQUEST_FIELD, { field: name });
    }
  }
  if (!fields.has('domain')) {
    return refusal(CODES.REQUEST_INVALID, REASONS.MISSING_FIELD, { field: 'domain' });
  }
  const domain = fields.get('domain');
  if (typeof domain !== 'string') {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_DOMAIN_FIELD);
  }
  if (!DOMAIN_SET.has(domain)) {
    return refusal(CODES.DOMAIN_UNKNOWN, REASONS.UNKNOWN_DOMAIN, { domain });
  }
  if (!fields.has('artifactIds')) {
    return refusal(CODES.REQUEST_INVALID, REASONS.MISSING_FIELD, { field: 'artifactIds' });
  }
  const artifactIdsRaw = fields.get('artifactIds');
  if (!Array.isArray(artifactIdsRaw) || artifactIdsRaw.length === 0
    || artifactIdsRaw.length > LIMITS.maxArtifacts) {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_ARTIFACT_IDS);
  }
  const artifactIds = [];
  const seenIds = new Set();
  for (let index = 0; index < artifactIdsRaw.length; index += 1) {
    if (!(index in artifactIdsRaw)) {
      return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_ARTIFACT_IDS);
    }
    const id = artifactIdsRaw[index];
    if (!isBoundedId(id) || seenIds.has(id)) {
      return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_ARTIFACT_IDS, { index });
    }
    seenIds.add(id);
    artifactIds.push(id);
  }
  const quotaInput = fields.has('quotas') ? fields.get('quotas') : undefined;
  const quotaResolved = resolveRetentionQuota(quotaInput, domain);
  if (!quotaResolved.ok) return quotaResolved;
  if (!fields.has('exportDigest') || fields.get('exportDigest') === null
    || fields.get('exportDigest') === '') {
    return refusal(CODES.EXPORT_REQUIRED, REASONS.EXPORT_REQUIRED, { domain });
  }
  const exportDigest = fields.get('exportDigest');
  if (!isHex64(exportDigest)) {
    return refusal(CODES.REQUEST_INVALID, REASONS.INVALID_EXPORT_DIGEST);
  }
  const validated = validateRetentionInventory(inventoryInput);
  if (!validated.ok) return validated;
  const domainArtifacts = validated.artifacts.filter((artifact) => artifact.domain === domain);
  const currentExport = buildExportDocument(domain, domainArtifacts);
  if (currentExport.checksum !== exportDigest) {
    return refusal(CODES.EXPORT_MISMATCH, REASONS.INVENTORY_CHANGED, {
      domain,
      expectedExportDigest: exportDigest,
      actualExportDigest: currentExport.checksum,
    });
  }
  const byId = new Map(domainArtifacts.map((artifact) => [artifact.artifactId, artifact]));
  const targets = [];
  for (const id of artifactIds) {
    const artifact = byId.get(id);
    if (!artifact) {
      return refusal(CODES.REQUEST_INVALID, REASONS.ARTIFACT_NOT_FOUND, {
        domain,
        artifactId: id,
      });
    }
    targets.push(artifact);
  }
  const protectedTargets = targets.filter(isProtectedArtifact);
  if (protectedTargets.length > 0) {
    const orderedProtected = protectedTargets.slice().sort(compareOldestFirst);
    return refusal(CODES.PROTECTED_EVICTION, REASONS.PROTECTED_EVICTION, {
      domain,
      protectedArtifactIds: orderedProtected.map((artifact) => artifact.artifactId),
    });
  }
  const selected = targets.slice().sort(compareOldestFirst);
  const before = buildDomainSummary(domainArtifacts, quotaResolved.quota, null);
  const projected = projectEviction(domain, domainArtifacts, selected, quotaResolved.quota, null);
  const otherArtifacts = validated.artifacts.filter((artifact) => artifact.domain !== domain);
  const updatedRaw = [...otherArtifacts, ...projected.retained].sort(compareArtifactsCanonical);
  const updatedValidated = validateRetentionInventory(updatedRaw);
  if (!updatedValidated.ok) return updatedValidated;
  const updatedDomain = updatedValidated.artifacts.filter((artifact) => artifact.domain === domain);
  const nextExport = buildExportDocument(domain, updatedDomain);
  return success({
    status: 'APPLIED',
    mode: 'DIRECT',
    domain,
    criterion: null,
    exportDigest,
    quotas: Object.freeze({
      ramBytes: quotaResolved.quota.ramBytes,
      durableBytes: quotaResolved.quota.durableBytes,
    }),
    targetBytes: null,
    maxEvictions: null,
    state: projected.after.state,
    before,
    after: projected.after,
    evicted: projected.evicted,
    evictedArtifactIds: projected.evictedArtifactIds,
    evictedBytes: projected.evictedBytes,
    retained: projected.retained,
    partialClips: projected.partialClips,
    updatedInventory: updatedValidated.artifacts,
    nextExport: nextExport.doc,
    nextExportDigest: nextExport.checksum,
  });
}

/**
 * Versioned read-model snapshot of a validated inventory: per-domain quota
 * summaries/state (`WITHIN_QUOTA`, `OVER_QUOTA`, `PROTECTED_OVERFLOW`),
 * combined totals and structural stats. Uses the published quota table when
 * `options.quotas` is omitted; any missing/invalid byte quota is
 * `QUOTA_MISSING`.
 */
export function createRetentionSnapshot(inventoryInput, optionsInput) {
  let quotaInput;
  if (optionsInput !== undefined) {
    const read = readPlainRecord(optionsInput);
    if (!read.ok) return refusal(CODES.REQUEST_INVALID, REASONS.NON_PLAIN_REQUEST);
    for (const name of read.names) {
      if (!SNAPSHOT_OPTIONS_FIELDS.has(name)) {
        return refusal(CODES.REQUEST_INVALID, REASONS.UNKNOWN_REQUEST_FIELD, { field: name });
      }
    }
    if (read.fields.has('quotas')) quotaInput = read.fields.get('quotas');
  }
  const quotas = validateRetentionQuotas(quotaInput);
  if (!quotas.ok) return quotas;
  const validated = validateRetentionInventory(inventoryInput);
  if (!validated.ok) return validated;
  const domains = {};
  for (const domain of DOMAIN_VALUES) {
    const domainArtifacts = validated.artifacts.filter((artifact) => artifact.domain === domain);
    domains[domain] = buildDomainSummary(domainArtifacts, quotas.domains[domain], null);
  }
  const totals = computeArtifactTotals(validated.artifacts);
  const stats = Object.freeze({
    domainCount: DOMAIN_VALUES.length,
    artifactCount: totals.artifactCount,
    protectedArtifactCount: totals.protectedArtifactCount,
    evictableArtifactCount: totals.evictableArtifactCount,
    clipCount: totals.clipCount,
    partialClipCount: totals.partialClipCount,
    overQuotaDomains: Object.freeze(DOMAIN_VALUES.filter((domain) => domains[domain].overQuota)),
    protectedOverflowDomains: Object.freeze(
      DOMAIN_VALUES.filter((domain) => domains[domain].protectedOverflow),
    ),
    withinQuotaDomains: Object.freeze(DOMAIN_VALUES.filter((domain) => domains[domain].withinQuota)),
  });
  return success({
    format: 'self-driving-academy-retention-snapshot',
    formatVersion: 1,
    quotaTableVersion: RETENTION_QUOTA_TABLE_VERSION,
    units: 'bytes',
    quotas: quotas.domains,
    domains: deepFreeze(domains),
    totals,
    stats,
  });
}
