/**
 * Deterministic tests for PBI 341: retention quotas, validated artifact
 * inventories, export-before-delete with SHA-256 export digests, deterministic
 * eviction criteria/plans, protected rows and overflow, partial-clip
 * re-declaration and closed refusal codes.
 *
 * Pure Node tests: no DOM, wall clock, timers, network or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  RETENTION_ARTIFACT_STATUSES,
  RETENTION_CODES,
  RETENTION_CRITERIA,
  RETENTION_DOMAINS,
  RETENTION_EXPORT_FORMAT,
  RETENTION_EXPORT_FORMAT_VERSION,
  RETENTION_KINDS,
  RETENTION_LIMITS,
  RETENTION_PLAN_FORMAT,
  RETENTION_PLAN_FORMAT_VERSION,
  RETENTION_PROTECTED_KINDS,
  RETENTION_PROTECTIONS,
  RETENTION_QUOTA_TABLE,
  RETENTION_QUOTA_TABLE_VERSION,
  RETENTION_REASONS,
  RETENTION_SCHEMA_VERSION,
  RETENTION_STATES,
  RETENTION_VERSION,
  applyCleanup,
  createRetentionExport,
  createRetentionSnapshot,
  evictArtifacts,
  planCleanup,
  resolveRetentionQuota,
  validateRetentionInventory,
  validateRetentionQuotas,
  verifyRetentionExport,
} from '../src/core/retention.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const TELEMETRY = RETENTION_DOMAINS.INTERVENTION_TELEMETRY;
const RECORDER = RETENTION_DOMAINS.WORLD_RECORDER;
const MIB = 1024 * 1024;

function nodeSha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function artifact(overrides = {}) {
  return {
    artifactId: 'art-1',
    domain: TELEMETRY,
    kind: RETENTION_KINDS.SEGMENT,
    sequence: 1,
    ramBytes: 10,
    dbBytes: 4,
    clipId: null,
    protection: RETENTION_PROTECTIONS.NONE,
    status: RETENTION_ARTIFACT_STATUSES.SEALED,
    ...overrides,
  };
}

function protectedRow(kind, overrides = {}) {
  return artifact({
    artifactId: `${kind.toLowerCase()}-1`,
    kind,
    protection: kind,
    status: RETENTION_ARTIFACT_STATUSES.PROTECTED,
    ...overrides,
  });
}

function quotaTable(ramBytes, durableBytes) {
  return {
    INTERVENTION_TELEMETRY: { ramBytes, durableBytes },
    WORLD_RECORDER: { ramBytes, durableBytes },
  };
}

function singleQuota(domain, ramBytes, durableBytes) {
  return { [domain]: { ramBytes, durableBytes } };
}

function exportOf(inventory, domain = TELEMETRY) {
  const result = createRetentionExport(inventory, domain);
  assert.equal(result.ok, true, `export failed: ${result.code}/${result.reason}`);
  return result;
}

function assertFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, 'result must be frozen');
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) assertFrozen(value[key], seen);
}

function restampExport(document) {
  const { checksum: _ignored, ...body } = document;
  return { ...document, checksum: nodeSha256(canonicalJSON(body)) };
}

function restampPlan(plan) {
  const { planDigest: _ignored, ...body } = plan;
  return { ...plan, planDigest: nodeSha256(canonicalJSON(body)) };
}

function labelFor(value) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/* -------------------------------------------------------------------------- */
/* Quotas and domain separation                                               */
/* -------------------------------------------------------------------------- */

test('published quota table is versioned, byte-based and separate per domain', () => {
  assert.equal(RETENTION_VERSION, '341-retention-v1');
  assert.equal(RETENTION_SCHEMA_VERSION, 1);
  assert.equal(RETENTION_EXPORT_FORMAT, 'self-driving-academy-retention-export');
  assert.equal(RETENTION_EXPORT_FORMAT_VERSION, 1);
  assert.equal(RETENTION_PLAN_FORMAT, 'self-driving-academy-retention-plan');
  assert.equal(RETENTION_PLAN_FORMAT_VERSION, 1);
  assert.equal(RETENTION_QUOTA_TABLE_VERSION, '341-retention-quotas-v1');
  assert.equal(RETENTION_QUOTA_TABLE.version, RETENTION_QUOTA_TABLE_VERSION);
  assert.equal(RETENTION_QUOTA_TABLE.units, 'bytes');
  assert.equal(Object.isFrozen(RETENTION_QUOTA_TABLE), true);
  assert.equal(Object.isFrozen(RETENTION_QUOTA_TABLE.domains), true);
  assert.equal(Object.isFrozen(RETENTION_QUOTA_TABLE.domains.INTERVENTION_TELEMETRY), true);
  assert.equal(Object.isFrozen(RETENTION_QUOTA_TABLE.domains.WORLD_RECORDER), true);
  assert.deepEqual(
    { ...RETENTION_QUOTA_TABLE.domains.INTERVENTION_TELEMETRY },
    { ramBytes: 32 * MIB, durableBytes: 16 * MIB },
  );
  assert.deepEqual(
    { ...RETENTION_QUOTA_TABLE.domains.WORLD_RECORDER },
    { ramBytes: 32 * MIB, durableBytes: 128 * MIB },
  );
  assert.deepEqual(RETENTION_DOMAINS, { INTERVENTION_TELEMETRY: TELEMETRY, WORLD_RECORDER: RECORDER });
  assert.deepEqual(RETENTION_CRITERIA, {
    OLDEST_FIRST: 'OLDEST_FIRST',
    LARGEST_FIRST: 'LARGEST_FIRST',
    WHOLE_DOMAIN: 'WHOLE_DOMAIN',
  });
  assert.deepEqual(RETENTION_STATES, {
    WITHIN_QUOTA: 'WITHIN_QUOTA',
    OVER_QUOTA: 'OVER_QUOTA',
    PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
  });
  assert.deepEqual(
    Object.keys(RETENTION_CODES).sort(),
    [
      'CRITERION_UNKNOWN', 'DOMAIN_UNKNOWN', 'EXPORT_MISMATCH', 'EXPORT_REQUIRED',
      'INVENTORY_INVALID', 'NOTHING_TO_EVICT', 'PLAN_STALE', 'PLAN_UNKNOWN',
      'PROTECTED_EVICTION', 'QUOTA_MISSING', 'REQUEST_INVALID',
    ],
  );
  assert.equal(RETENTION_CODES.PROTECTED_OVERFLOW, undefined);
  assert.equal(RETENTION_STATES.PROTECTED_OVERFLOW, 'PROTECTED_OVERFLOW');
  assert.equal(RETENTION_REASONS.RETENTION_EVICTED, 'RETENTION_EVICTED');
});

test('quota table validation resolves both domains and defaults only when omitted', () => {
  const defaults = validateRetentionQuotas(undefined);
  assert.equal(defaults.ok, true);
  assert.equal(defaults.quotaTableVersion, RETENTION_QUOTA_TABLE_VERSION);
  assert.equal(defaults.units, 'bytes');
  assert.equal(defaults.domains.INTERVENTION_TELEMETRY.ramBytes, 32 * MIB);
  assert.equal(defaults.domains.INTERVENTION_TELEMETRY.durableBytes, 16 * MIB);
  assert.equal(defaults.domains.WORLD_RECORDER.durableBytes, 128 * MIB);
  assertFrozen(defaults);

  const table = quotaTable(100, 50);
  const validated = validateRetentionQuotas(table);
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.domains.INTERVENTION_TELEMETRY, { ramBytes: 100, durableBytes: 50 });
  assert.deepEqual(validated.domains.WORLD_RECORDER, { ramBytes: 100, durableBytes: 50 });

  const domainQuota = resolveRetentionQuota(singleQuota(TELEMETRY, 70, 30), TELEMETRY);
  assert.equal(domainQuota.ok, true);
  assert.deepEqual(domainQuota.quota, { ramBytes: 70, durableBytes: 30 });

  const directQuota = resolveRetentionQuota({ ramBytes: 70, dbBytes: 30 }, TELEMETRY);
  assert.equal(directQuota.ok, true);
  assert.deepEqual(directQuota.quota, { ramBytes: 70, durableBytes: 30 });

  const defaultQuota = resolveRetentionQuota(undefined, RECORDER);
  assert.equal(defaultQuota.ok, true);
  assert.deepEqual(defaultQuota.quota, { ramBytes: 32 * MIB, durableBytes: 128 * MIB });

  const unknown = resolveRetentionQuota(table, 'OTHER_DOMAIN');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, RETENTION_CODES.DOMAIN_UNKNOWN);
  assert.equal(Object.isFrozen(domainQuota), true);
});

test('missing, null, infinite, negative, fractional or duration quotas are QUOTA_MISSING', () => {
  const inventory = [artifact({ artifactId: 'seg-1', ramBytes: 10, dbBytes: 5 })];
  const digest = exportOf(inventory).digest;
  const badQuotas = [
    null,
    [],
    'bytes',
    60,
    {},
    { OTHER_DOMAIN: { ramBytes: 10, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: null },
    { INTERVENTION_TELEMETRY: {} },
    { INTERVENTION_TELEMETRY: { ramBytes: 10 } },
    { INTERVENTION_TELEMETRY: { durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: null, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: undefined, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: Infinity, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: NaN, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: -1, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 1.5, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: '10', durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: true, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: null } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: Infinity } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: -5 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: 2.25 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: Number.MAX_SAFE_INTEGER + 1 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: 10, units: 'seconds' } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: 10, retentionSeconds: 60 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, dbBytes: 20, durableBytes: 10 } },
    { INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: 10, dbBytes: 20 } },
  ];
  for (const quotas of badQuotas) {
    const direct = resolveRetentionQuota(quotas, TELEMETRY);
    assert.equal(direct.ok, false, `resolve should refuse ${labelFor(quotas)}`);
    assert.equal(direct.code, RETENTION_CODES.QUOTA_MISSING, labelFor(quotas));

    const planned = planCleanup(inventory, {
      domain: TELEMETRY,
      criterion: 'OLDEST_FIRST',
      exportDigest: digest,
      quotas,
    });
    assert.equal(planned.ok, false, `plan should refuse ${labelFor(quotas)}`);
    assert.equal(planned.code, RETENTION_CODES.QUOTA_MISSING, labelFor(quotas));
    assert.equal(planned.evicted, undefined);
  }

  const wholeTableMissing = validateRetentionQuotas({ INTERVENTION_TELEMETRY: { ramBytes: 10, durableBytes: 10 } });
  assert.equal(wholeTableMissing.ok, false);
  assert.equal(wholeTableMissing.code, RETENTION_CODES.QUOTA_MISSING);
  assert.equal(wholeTableMissing.reason, 'QUOTA_DOMAIN_MISSING');

  const clean = validateRetentionQuotas({ ...quotaTable(10, 10), extra: { ramBytes: 1, durableBytes: 1 } });
  assert.equal(clean.ok, false);
  assert.equal(clean.code, RETENTION_CODES.QUOTA_MISSING);
  assert.equal(clean.reason, 'UNKNOWN_QUOTA_DOMAIN');

  // Zero is an explicit byte quota (never treated as unlimited).
  const zero = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 0, 0),
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.evicted.length, 1);
  assert.equal(zero.after.ramBytes, 0);
  assert.equal(zero.after.dbBytes, 0);
});

test('separate domains have separate byte quotas and cleanup never touches the other domain', () => {
  const inventory = [
    artifact({ artifactId: 'tel-1', domain: TELEMETRY, kind: 'SEGMENT', sequence: 1, ramBytes: 100, dbBytes: 10 }),
    artifact({ artifactId: 'tel-2', domain: TELEMETRY, kind: 'TELEMETRY_CHUNK', sequence: 2, ramBytes: 100, dbBytes: 10 }),
    artifact({ artifactId: 'rec-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 1, ramBytes: 50, dbBytes: 500 }),
    artifact({ artifactId: 'rec-2', domain: RECORDER, kind: 'ANCHORED_CHECKPOINT', sequence: 2, ramBytes: 50, dbBytes: 500 }),
  ];
  const mixedQuotas = {
    INTERVENTION_TELEMETRY: { ramBytes: 100, durableBytes: 100 },
    WORLD_RECORDER: { ramBytes: 1000, durableBytes: 1000 },
  };
  const telDigest = exportOf(inventory, TELEMETRY).digest;
  const recDigest = exportOf(inventory, RECORDER).digest;
  assert.notEqual(telDigest, recDigest);
  assert.equal(exportOf(inventory, TELEMETRY).exportDocument.artifacts.length, 2);
  assert.equal(exportOf(inventory, RECORDER).exportDocument.artifacts.length, 2);

  const planTel = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: telDigest,
    quotas: mixedQuotas,
  });
  assert.equal(planTel.ok, true);
  assert.deepEqual(planTel.evictedArtifactIds, ['tel-1']);
  assert.equal(planTel.after.ramBytes, 100);
  assert.equal(planTel.before.artifactCount, 2, 'telemetry totals exclude recorder rows');
  const appliedTel = applyCleanup(inventory, planTel);
  assert.equal(appliedTel.ok, true);
  assert.deepEqual(
    appliedTel.updatedInventory.filter((row) => row.domain === RECORDER).map((row) => row.artifactId),
    ['rec-1', 'rec-2'],
  );
  assert.equal(appliedTel.updatedInventory.length, 3);

  // Recorder remains over its own durable quota until separately exported/planned.
  const recExport = createRetentionExport(appliedTel.updatedInventory, RECORDER);
  assert.equal(recExport.ok, true);
  assert.equal(recExport.totals.dbBytes, 1000);
  const planRec = planCleanup(appliedTel.updatedInventory, {
    domain: RECORDER,
    criterion: 'OLDEST_FIRST',
    exportDigest: recExport.digest,
    quotas: { ...mixedQuotas, WORLD_RECORDER: { ramBytes: 1000, durableBytes: 500 } },
  });
  assert.equal(planRec.ok, true);
  assert.deepEqual(planRec.evictedArtifactIds, ['rec-1']);
  assert.equal(planRec.after.dbBytes, 500);
  const appliedRec = applyCleanup(appliedTel.updatedInventory, planRec);
  assert.equal(appliedRec.ok, true);
  assert.deepEqual(appliedRec.updatedInventory.map((row) => row.artifactId), ['tel-2', 'rec-2']);
});

/* -------------------------------------------------------------------------- */
/* Inventory validation                                                       */
/* -------------------------------------------------------------------------- */

test('inventory validation accepts all documented kinds and normalizes deterministically', () => {
  const inventory = [
    artifact({
      artifactId: 'z-clip-member', domain: TELEMETRY, kind: 'TELEMETRY_CHUNK', sequence: 4,
      clipId: 'clip-z', ramBytes: 1, dbBytes: 2, protection: RETENTION_PROTECTIONS.PINNED,
    }),
    artifact({
      artifactId: 'a-segment', domain: TELEMETRY, kind: 'SEGMENT', sequence: 2,
      clipId: 'clip-z', ramBytes: 3, dbBytes: 4,
    }),
    artifact({
      artifactId: 'rec-anchor', domain: RECORDER, kind: 'ANCHORED_CHECKPOINT', sequence: 9,
      clipId: null, ramBytes: 5, dbBytes: 6,
    }),
    artifact({
      artifactId: 'rec-replay', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 8,
      clipId: 'replay-1', ramBytes: 7, dbBytes: 8,
    }),
    ...RETENTION_PROTECTED_KINDS.map((kind, index) => protectedRow(kind, {
      artifactId: `protected-${index}`,
      sequence: index,
      ramBytes: 1,
      dbBytes: 1,
      clipId: null,
    })),
  ];
  const before = canonicalJSON(inventory);
  const first = validateRetentionInventory(inventory);
  assert.equal(first.ok, true);
  assert.equal(first.artifactCount, inventory.length);
  assert.equal(canonicalJSON(inventory), before, 'input must not be mutated');
  assertFrozen(first);
  const reversed = validateRetentionInventory(inventory.slice().reverse());
  assert.equal(reversed.ok, true);
  assertCanonicalEqual(reversed.artifacts, first.artifacts);
  assert.deepEqual(
    first.artifacts.map((row) => `${row.domain}:${row.sequence}:${row.artifactId}`),
    [...first.artifacts]
      .sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0)
        || a.sequence - b.sequence
        || (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0))
      .map((row) => `${row.domain}:${row.sequence}:${row.artifactId}`),
  );
  // Optional fields normalize to explicit null/empty values.
  for (const row of first.artifacts) {
    assert.equal(row.statusReason, null);
    assert.deepEqual([...row.missingSequences], []);
  }
  // A clipped kind with a pinned protection is valid; only inherent protected
  // kinds require their matching protection token.
  assert.equal(first.artifacts.find((row) => row.artifactId === 'z-clip-member').protection, 'PINNED');
  assert.equal(Object.isFrozen(RETENTION_PROTECTED_KINDS), true);
  assert.deepEqual([...RETENTION_PROTECTED_KINDS].sort(), [
    'ACTIVE_CHECKPOINT', 'AGGREGATE_EVIDENCE', 'COMMERCIAL_LEDGER',
    'DEDUP_LEDGER', 'PROFILE', 'PROGRESS',
  ]);
});

test('inventory validation refuses unknown domains, recorder telemetry, unknown kinds and malformed rows with closed codes', () => {
  const cases = [];
  const add = (inventory, code, reason = null) => cases.push({ inventory, code, reason });

  add(null, 'INVENTORY_INVALID', 'INVENTORY_NOT_ARRAY');
  add({}, 'INVENTORY_INVALID', 'INVENTORY_NOT_ARRAY');
  add('rows', 'INVENTORY_INVALID', 'INVENTORY_NOT_ARRAY');
  const sparse = [artifact()];
  sparse.length = 2;
  add(sparse, 'INVENTORY_INVALID', 'SPARSE_INVENTORY');
  add(new Array(RETENTION_LIMITS.maxArtifacts + 1), 'INVENTORY_INVALID', 'TOO_MANY_ARTIFACTS');
  add([null], 'INVENTORY_INVALID', 'INVALID_ARTIFACT');
  add([[]], 'INVENTORY_INVALID', 'INVALID_ARTIFACT');
  add([new Map()], 'INVENTORY_INVALID', 'INVALID_ARTIFACT');
  add([{ ...artifact(), extra: 1 }], 'INVENTORY_INVALID', 'UNKNOWN_FIELD');
  const missingField = artifact();
  delete missingField.ramBytes;
  add([missingField], 'INVENTORY_INVALID', 'MISSING_FIELD');
  add([artifact({ artifactId: '' })], 'INVENTORY_INVALID', 'INVALID_ARTIFACT_ID');
  add([artifact({ artifactId: '  ' })], 'INVENTORY_INVALID', 'INVALID_ARTIFACT_ID');
  add([artifact({ artifactId: 7 })], 'INVENTORY_INVALID', 'INVALID_ARTIFACT_ID');
  add([artifact({ artifactId: 'bad\u0000id' })], 'INVENTORY_INVALID', 'INVALID_ARTIFACT_ID');
  add([artifact({ artifactId: 'x'.repeat(RETENTION_LIMITS.maxIdCodeUnits + 1) })], 'INVENTORY_INVALID', 'INVALID_ARTIFACT_ID');
  add([artifact({ artifactId: 'dup' }), artifact({ artifactId: 'dup', sequence: 2 })], 'INVENTORY_INVALID', 'DUPLICATE_ARTIFACT_ID');
  add([artifact({ domain: 'BOGUS' })], 'DOMAIN_UNKNOWN', 'UNKNOWN_DOMAIN');
  add([artifact({ domain: 5 })], 'INVENTORY_INVALID', 'INVALID_DOMAIN');
  add([artifact({ kind: 'NOT_A_KIND' })], 'INVENTORY_INVALID', 'UNKNOWN_KIND');
  add([artifact({ kind: 1 })], 'INVENTORY_INVALID', 'UNKNOWN_KIND');
  // Segments/telemetry chunk in the recorder domain are refused.
  add([artifact({ domain: RECORDER, kind: 'SEGMENT' })], 'INVENTORY_INVALID', 'KIND_NOT_ALLOWED_IN_DOMAIN');
  add([artifact({ domain: RECORDER, kind: 'TELEMETRY_CHUNK' })], 'INVENTORY_INVALID', 'KIND_NOT_ALLOWED_IN_DOMAIN');
  add([artifact({ domain: RECORDER, kind: 'UNKNOWN_RECORDER_KIND' })], 'INVENTORY_INVALID', 'UNKNOWN_KIND');
  add([artifact({ domain: TELEMETRY, kind: 'REPLAY_CHUNK' })], 'INVENTORY_INVALID', 'KIND_NOT_ALLOWED_IN_DOMAIN');
  add([artifact({ domain: TELEMETRY, kind: 'ANCHORED_CHECKPOINT' })], 'INVENTORY_INVALID', 'KIND_NOT_ALLOWED_IN_DOMAIN');
  add([artifact({ sequence: -1 })], 'INVENTORY_INVALID', 'INVALID_SEQUENCE');
  add([artifact({ sequence: 1.5 })], 'INVENTORY_INVALID', 'INVALID_SEQUENCE');
  add([artifact({ sequence: '1' })], 'INVENTORY_INVALID', 'INVALID_SEQUENCE');
  add([artifact({ sequence: Number.MAX_SAFE_INTEGER + 1 })], 'INVENTORY_INVALID', 'INVALID_SEQUENCE');
  add([artifact({ ramBytes: -1 })], 'INVENTORY_INVALID', 'INVALID_RAM_BYTES');
  add([artifact({ ramBytes: 1.2 })], 'INVENTORY_INVALID', 'INVALID_RAM_BYTES');
  add([artifact({ ramBytes: '10' })], 'INVENTORY_INVALID', 'INVALID_RAM_BYTES');
  add([artifact({ dbBytes: -1 })], 'INVENTORY_INVALID', 'INVALID_DB_BYTES');
  add([artifact({ dbBytes: null })], 'INVENTORY_INVALID', 'INVALID_DB_BYTES');
  add([artifact({ ramBytes: Number.MAX_SAFE_INTEGER, dbBytes: 1 })], 'INVENTORY_INVALID', 'ARTIFACT_BYTES_OVERFLOW');
  add([
    artifact({ artifactId: 'a', sequence: 1, ramBytes: Number.MAX_SAFE_INTEGER, dbBytes: 0 }),
    artifact({ artifactId: 'b', sequence: 2, ramBytes: 1, dbBytes: 0 }),
  ], 'INVENTORY_INVALID', 'BYTE_TOTAL_OVERFLOW');
  add([artifact({
    status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 5,
    missingSequences: Array(RETENTION_LIMITS.maxMissingSequences + 1).fill(0),
  })], 'INVENTORY_INVALID', 'TOO_MANY_MISSING_SEQUENCES');
  add([artifact({ clipId: '' })], 'INVENTORY_INVALID', 'INVALID_CLIP_ID');
  add([artifact({ clipId: 3 })], 'INVENTORY_INVALID', 'INVALID_CLIP_ID');
  add([artifact({ protection: 'SOMETHING' })], 'INVENTORY_INVALID', 'INVALID_PROTECTION');
  add([artifact({ kind: 'PROFILE', protection: 'NONE' })], 'INVENTORY_INVALID', 'PROTECTION_MISMATCH');
  add([artifact({ kind: 'PROGRESS', protection: 'PROFILE' })], 'INVENTORY_INVALID', 'PROTECTION_MISMATCH');
  add([artifact({ kind: 'SEGMENT', protection: 'PROFILE' })], 'INVENTORY_INVALID', 'PROTECTION_MISMATCH');
  add([artifact({ kind: 'SEGMENT', protection: 'AGGREGATE_EVIDENCE' })], 'INVENTORY_INVALID', 'PROTECTION_MISMATCH');
  add([artifact({ status: 'LIVE' })], 'INVENTORY_INVALID', 'INVALID_STATUS');
  add([artifact({ statusReason: 'OTHER' })], 'INVENTORY_INVALID', 'INVALID_STATUS_REASON');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: null, missingSequences: [0] })],
    'INVENTORY_INVALID', 'PARTIAL_REQUIRES_CLIP');
  add([artifact({ status: 'PARTIAL', statusReason: null, clipId: 'c', missingSequences: [0] })],
    'INVENTORY_INVALID', 'INVALID_STATUS_REASON');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', missingSequences: [] })],
    'INVENTORY_INVALID', 'INVALID_MISSING_SEQUENCES');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 5, missingSequences: [2, 1] })],
    'INVENTORY_INVALID', 'MISSING_SEQUENCES_UNSORTED');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 5, missingSequences: [1, 1] })],
    'INVENTORY_INVALID', 'MISSING_SEQUENCES_UNSORTED');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 5, missingSequences: [1, 5] })],
    'INVENTORY_INVALID', 'MISSING_SEQUENCE_RETAINED');
  add([artifact({ status: 'SEALED', sequence: 5, missingSequences: [1] })], 'INVENTORY_INVALID', 'INVALID_MISSING_SEQUENCES');
  add([artifact({ status: 'COMPLETE', statusReason: 'RETENTION_EVICTED' })], 'INVENTORY_INVALID', 'INVALID_STATUS_REASON');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 3, missingSequences: [1, 1.5] })],
    'INVENTORY_INVALID', 'INVALID_MISSING_SEQUENCES');
  add([artifact({ status: 'PARTIAL', statusReason: 'RETENTION_EVICTED', clipId: 'c', sequence: 3, missingSequences: [-1, 1] })],
    'INVENTORY_INVALID', 'INVALID_MISSING_SEQUENCES');
  add([
    artifact({ artifactId: 'c0', clipId: 'clip', sequence: 0 }),
    artifact({ artifactId: 'c0b', clipId: 'clip', sequence: 0 }),
  ], 'INVENTORY_INVALID', 'DUPLICATE_CLIP_SEQUENCE');
  add([
    artifact({
      artifactId: 'p0', clipId: 'clip', sequence: 0, status: 'PARTIAL',
      statusReason: 'RETENTION_EVICTED', missingSequences: [3],
    }),
    artifact({ artifactId: 'p1', clipId: 'clip', sequence: 1, status: 'SEALED' }),
  ], 'INVENTORY_INVALID', 'INCONSISTENT_PARTIAL_CLIP');
  add([
    artifact({
      artifactId: 'q0', clipId: 'clip', sequence: 0, status: 'PARTIAL',
      statusReason: 'RETENTION_EVICTED', missingSequences: [3],
    }),
    artifact({
      artifactId: 'q1', clipId: 'clip', sequence: 1, status: 'PARTIAL',
      statusReason: 'RETENTION_EVICTED', missingSequences: [4],
    }),
  ], 'INVENTORY_INVALID', 'INCONSISTENT_PARTIAL_CLIP');
  add([
    artifact({
      artifactId: 'r0', clipId: 'clip', sequence: 0, status: 'PARTIAL',
      statusReason: 'RETENTION_EVICTED', missingSequences: [1],
    }),
    artifact({
      artifactId: 'r1', clipId: 'clip', sequence: 1, status: 'PARTIAL',
      statusReason: 'RETENTION_EVICTED', missingSequences: [1],
    }),
  ], 'INVENTORY_INVALID', 'MISSING_SEQUENCE_RETAINED');

  for (const item of cases) {
    const result = validateRetentionInventory(item.inventory);
    assert.equal(result.ok, false, `expected refusal for ${labelFor(item.inventory).slice(0, 120)}`);
    assert.equal(result.code, item.code, `code for ${labelFor(item.inventory).slice(0, 120)}`);
    if (item.reason) {
      assert.equal(result.reason, item.reason, `reason for ${labelFor(item.inventory).slice(0, 120)}`);
    }
    assertFrozen(result);
  }

  // Deterministic ordered validation: field checks happen in fixed order and
  // the first invalid row wins.
  const ordered1 = validateRetentionInventory([
    artifact({ artifactId: 'ok' }),
    { ...artifact({ artifactId: 'bad' }), extra: true, kind: 'NOPE' },
  ]);
  assert.equal(ordered1.code, 'INVENTORY_INVALID');
  assert.equal(ordered1.reason, 'UNKNOWN_FIELD');
  assert.equal(ordered1.index, 1);
  const ordered2 = validateRetentionInventory([
    artifact({ artifactId: 'first', sequence: -1 }),
    artifact({ artifactId: 'second', domain: 'BOGUS' }),
  ]);
  assert.equal(ordered2.reason, 'INVALID_SEQUENCE');
  assert.equal(ordered2.index, 0);

  // Unknown domain in a cleanup request is DOMAIN_UNKNOWN too.
  const digest = exportOf([artifact()]).digest;
  const unknownRequest = planCleanup([artifact()], {
    domain: 'BOGUS_DOMAIN', criterion: 'OLDEST_FIRST', exportDigest: digest,
  });
  assert.equal(unknownRequest.ok, false);
  assert.equal(unknownRequest.code, RETENTION_CODES.DOMAIN_UNKNOWN);
});

/* -------------------------------------------------------------------------- */
/* Export document and checksum                                               */
/* -------------------------------------------------------------------------- */

test('export document has exact format, deterministic inventory/totals and SHA-256 checksum', () => {
  const inventory = [
    artifact({
      artifactId: 'b-seg', domain: TELEMETRY, kind: 'SEGMENT', sequence: 2,
      clipId: 'clip-1', ramBytes: 20, dbBytes: 5,
    }),
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 0, ramBytes: 7, dbBytes: 3 }),
    artifact({
      artifactId: 'a-seg', domain: TELEMETRY, kind: 'SEGMENT', sequence: 1,
      clipId: 'clip-1', ramBytes: 10, dbBytes: 2,
    }),
    artifact({
      artifactId: 'r-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 1,
      clipId: 'replay-1', ramBytes: 99, dbBytes: 99,
    }),
    protectedRow('AGGREGATE_EVIDENCE', {
      artifactId: 'agg-1', domain: TELEMETRY, sequence: 5, ramBytes: 1, dbBytes: 1,
    }),
  ];
  const before = canonicalJSON(inventory);
  const result = createRetentionExport(inventory, TELEMETRY);
  assert.equal(result.ok, true);
  assertFrozen(result);
  assert.equal(canonicalJSON(inventory), before, 'export must not mutate input');
  const doc = result.exportDocument;
  assert.equal(doc.format, RETENTION_EXPORT_FORMAT);
  assert.equal(doc.format, 'self-driving-academy-retention-export');
  assert.equal(doc.formatVersion, 1);
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.version, RETENTION_VERSION);
  assert.equal(doc.domain, TELEMETRY);
  assert.equal(doc.artifacts.length, 4);
  assert.deepEqual(
    doc.artifacts.map((row) => row.artifactId),
    ['profile-1', 'a-seg', 'b-seg', 'agg-1'],
  );
  assert.equal(doc.totals.artifactCount, 4);
  assert.equal(doc.totals.ramBytes, 7 + 20 + 10 + 1);
  assert.equal(doc.totals.dbBytes, 3 + 5 + 2 + 1);
  assert.equal(doc.totals.totalBytes, 38 + 11);
  assert.equal(doc.totals.protectedArtifactCount, 2);
  assert.equal(doc.totals.protectedRamBytes, 8);
  assert.equal(doc.totals.protectedDbBytes, 4);
  assert.equal(doc.totals.evictableArtifactCount, 2);
  assert.equal(doc.totals.evictableRamBytes, 30);
  assert.equal(doc.totals.evictableDbBytes, 7);
  assert.equal(doc.totals.clipCount, 1);
  assert.equal(doc.totals.partialClipCount, 0);
  assert.equal(result.digest, doc.checksum);
  assert.match(doc.checksum, /^[0-9a-f]{64}$/);

  // Independent SHA-256 over canonical JSON of the body without checksum.
  const { checksum, ...body } = doc;
  assert.equal(nodeSha256(canonicalJSON(body)), checksum);
  assert.equal(result.digest, nodeSha256(canonicalJSON(body)));

  const verified = verifyRetentionExport(doc);
  assert.equal(verified.ok, true);
  assert.equal(verified.domain, TELEMETRY);
  assert.equal(verified.digest, checksum);
  assert.deepEqual(verified.totals, doc.totals);
  assertFrozen(verified);

  // Order-independent input -> identical export and digest.
  const reversed = createRetentionExport(inventory.slice().reverse(), TELEMETRY);
  assertCanonicalEqual(reversed.exportDocument, doc);

  // Exporting the other domain yields a different document/digest.
  const recorder = createRetentionExport(inventory, RECORDER);
  assert.equal(recorder.ok, true);
  assert.equal(recorder.exportDocument.artifacts.length, 1);
  assert.equal(recorder.exportDocument.artifacts[0].artifactId, 'r-1');
  assert.equal(recorder.exportDocument.totals.ramBytes, 99);
  assert.notEqual(recorder.digest, checksum);

  // Empty domain export is valid, deterministic and verifiable.
  const empty = createRetentionExport([], TELEMETRY);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.exportDocument.artifacts, []);
  assert.equal(empty.exportDocument.totals.artifactCount, 0);
  assert.equal(verifyRetentionExport(empty.exportDocument).ok, true);

  // Unknown export domain and malformed arguments.
  const unknown = createRetentionExport(inventory, 'BOGUS');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, RETENTION_CODES.DOMAIN_UNKNOWN);
  const missing = createRetentionExport(inventory);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, RETENTION_CODES.REQUEST_INVALID);
  const wrapper = createRetentionExport(inventory, { domain: TELEMETRY });
  assert.equal(wrapper.ok, true);
  assert.equal(wrapper.digest, checksum);
  const badWrapper = createRetentionExport(inventory, { domain: TELEMETRY, extra: 1 });
  assert.equal(badWrapper.ok, false);
  assert.equal(badWrapper.code, RETENTION_CODES.REQUEST_INVALID);
});

test('export verification rejects tampering, wrong format/version, bad order/totals and domain mixing with EXPORT_MISMATCH', () => {
  const inventory = [
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 10, dbBytes: 2 }),
    artifact({ artifactId: 'seg-2', sequence: 2, ramBytes: 20, dbBytes: 3 }),
  ];
  const { exportDocument: doc, digest } = exportOf(inventory);
  assert.equal(verifyRetentionExport(doc).ok, true);

  const tamperedArtifact = canonicalClone(doc);
  tamperedArtifact.artifacts[0].ramBytes = 999;
  const r1 = verifyRetentionExport(tamperedArtifact);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, RETENTION_CODES.EXPORT_MISMATCH);
  assert.equal(r1.reason, 'CHECKSUM_MISMATCH');

  const tamperedChecksum = { ...canonicalClone(doc), checksum: '0'.repeat(64) };
  assert.equal(verifyRetentionExport(tamperedChecksum).code, RETENTION_CODES.EXPORT_MISMATCH);

  const badFormat = { ...canonicalClone(doc), format: 'other-format' };
  assert.equal(verifyRetentionExport(badFormat).reason, 'UNSUPPORTED_FORMAT');
  const badFormatVersion = { ...canonicalClone(doc), formatVersion: 2 };
  assert.equal(verifyRetentionExport(badFormatVersion).reason, 'UNSUPPORTED_FORMAT_VERSION');
  // A newer format is refused before checksum interpretation.
  const newer = { ...canonicalClone(doc), formatVersion: 2, checksum: 'not-a-checksum' };
  assert.equal(verifyRetentionExport(newer).reason, 'UNSUPPORTED_FORMAT_VERSION');
  const badSchema = { ...canonicalClone(doc), schemaVersion: 2 };
  assert.equal(verifyRetentionExport(badSchema).reason, 'UNSUPPORTED_SCHEMA_VERSION');
  const badVersion = { ...canonicalClone(doc), version: 'future' };
  assert.equal(verifyRetentionExport(badVersion).reason, 'UNSUPPORTED_VERSION');
  const missingField = canonicalClone(doc);
  delete missingField.totals;
  assert.equal(verifyRetentionExport(missingField).reason, 'MISSING_FIELD');
  const unknownField = { ...canonicalClone(doc), extra: true };
  assert.equal(verifyRetentionExport(unknownField).reason, 'UNKNOWN_FIELD');

  // Malformed non-plain documents and missing checksum.
  for (const bad of [null, undefined, [], 'doc', 5]) {
    const result = verifyRetentionExport(bad);
    assert.equal(result.ok, false);
    assert.equal(result.code, RETENTION_CODES.EXPORT_MISMATCH);
  }
  const noChecksum = canonicalClone(doc);
  delete noChecksum.checksum;
  assert.equal(verifyRetentionExport(noChecksum).reason, 'MISSING_FIELD');

  // Re-stamped tampering reaches semantic validation.
  const restampedTotals = canonicalClone(doc);
  restampedTotals.totals.ramBytes += 1;
  const totalsCheck = verifyRetentionExport(restampExport(restampedTotals));
  assert.equal(totalsCheck.ok, false);
  assert.equal(totalsCheck.code, RETENTION_CODES.EXPORT_MISMATCH);
  assert.equal(totalsCheck.reason, 'TOTALS_MISMATCH');

  const reordered = canonicalClone(doc);
  reordered.artifacts.reverse();
  const orderCheck = verifyRetentionExport(restampExport(reordered));
  assert.equal(orderCheck.ok, false);
  assert.equal(orderCheck.reason, 'ARTIFACT_ORDER_MISMATCH');

  const foreign = canonicalClone(doc);
  foreign.artifacts.push(artifact({
    artifactId: 'rec-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 9,
  }));
  const foreignCheck = verifyRetentionExport(restampExport(foreign));
  assert.equal(foreignCheck.ok, false);
  assert.equal(foreignCheck.reason, 'ARTIFACT_DOMAIN_MISMATCH');

  const invalidArtifact = canonicalClone(doc);
  invalidArtifact.artifacts[0].ramBytes = -1;
  const invalidCheck = verifyRetentionExport(restampExport(invalidArtifact));
  assert.equal(invalidCheck.ok, false);
  assert.equal(invalidCheck.code, RETENTION_CODES.EXPORT_MISMATCH);
  assert.equal(invalidCheck.reason, 'INVENTORY_INVALID_IN_EXPORT');

  const badDomain = canonicalClone(doc);
  badDomain.domain = 'BOGUS';
  const domainCheck = verifyRetentionExport(restampExport(badDomain));
  assert.equal(domainCheck.ok, false);
  assert.equal(domainCheck.reason, 'UNKNOWN_DOMAIN');
});

/* -------------------------------------------------------------------------- */
/* Criteria, plans and results                                                */
/* -------------------------------------------------------------------------- */

test('planCleanup requires the current export digest and exposes before/after/evicted/retained', () => {
  const inventory = [
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 40, dbBytes: 10 }),
    artifact({ artifactId: 'seg-2', sequence: 2, ramBytes: 40, dbBytes: 10 }),
    artifact({ artifactId: 'seg-3', sequence: 3, ramBytes: 40, dbBytes: 10 }),
  ];
  const digest = exportOf(inventory).digest;
  const base = { domain: TELEMETRY, criterion: 'OLDEST_FIRST', quotas: singleQuota(TELEMETRY, 80, 100) };

  const noDigest = planCleanup(inventory, base);
  assert.equal(noDigest.ok, false);
  assert.equal(noDigest.code, RETENTION_CODES.EXPORT_REQUIRED);
  assertFrozen(noDigest);
  for (const missing of [null, '']) {
    const refused = planCleanup(inventory, { ...base, exportDigest: missing });
    assert.equal(refused.code, RETENTION_CODES.EXPORT_REQUIRED);
  }
  for (const malformed of ['abc', 'ABC', 'g'.repeat(64), 7, {}]) {
    const refused = planCleanup(inventory, { ...base, exportDigest: malformed });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, RETENTION_CODES.REQUEST_INVALID);
    assert.equal(refused.reason, 'INVALID_EXPORT_DIGEST');
  }
  const wrongDigest = planCleanup(inventory, {
    ...base, exportDigest: 'f'.repeat(64),
  });
  assert.equal(wrongDigest.ok, false);
  assert.equal(wrongDigest.code, RETENTION_CODES.EXPORT_MISMATCH);
  assert.equal(wrongDigest.reason, 'INVENTORY_CHANGED');
  assert.equal(wrongDigest.actualExportDigest, digest);

  const changedInventory = [...inventory, artifact({ artifactId: 'seg-4', sequence: 4, ramBytes: 1, dbBytes: 1 })];
  const staleDigest = planCleanup(changedInventory, { ...base, exportDigest: digest });
  assert.equal(staleDigest.ok, false);
  assert.equal(staleDigest.code, RETENTION_CODES.EXPORT_MISMATCH);

  const beforeInput = canonicalJSON(inventory);
  const planned = planCleanup(inventory, { ...base, exportDigest: digest });
  assert.equal(planned.ok, true);
  assertFrozen(planned);
  assert.equal(planned.status, 'PLANNED');
  assert.equal(planned.domain, TELEMETRY);
  assert.equal(planned.criterion, 'OLDEST_FIRST');
  assert.equal(planned.exportDigest, digest);
  assert.equal(planned.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.equal(planned.before.artifactCount, 3);
  assert.equal(planned.before.ramBytes, 120);
  assert.equal(planned.before.dbBytes, 30);
  assert.equal(planned.before.overQuota, true);
  assert.equal(planned.before.state, RETENTION_STATES.OVER_QUOTA);
  assert.equal(planned.after.artifactCount, 2);
  assert.equal(planned.after.ramBytes, 80);
  assert.equal(planned.after.dbBytes, 20);
  assert.equal(planned.after.withinQuota, true);
  assert.equal(planned.after.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.deepEqual(planned.evictedArtifactIds, ['seg-1']);
  assert.deepEqual(planned.evicted.map((row) => row.artifactId), ['seg-1']);
  assert.equal(planned.evictedBytes.ramBytes, 40);
  assert.equal(planned.evictedBytes.dbBytes, 10);
  assert.equal(planned.evictedBytes.totalBytes, 50);
  assert.deepEqual(planned.retained.map((row) => row.artifactId), ['seg-2', 'seg-3']);
  assert.deepEqual(planned.partialClips, []);
  assert.equal(planned.plan.format, RETENTION_PLAN_FORMAT);
  assert.equal(planned.plan.formatVersion, 1);
  assert.equal(planned.plan.schemaVersion, 1);
  assert.equal(planned.plan.version, RETENTION_VERSION);
  assert.match(planned.plan.planDigest, /^[0-9a-f]{64}$/);
  assert.equal(planned.planDigest, planned.plan.planDigest);
  assert.equal(canonicalJSON(inventory), beforeInput, 'planning must not mutate input');

  // Within quota: no plan, explicit WITHIN_QUOTA state and NOTHING_TO_EVICT.
  const within = planCleanup(inventory, {
    ...base,
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 1000),
  });
  assert.equal(within.ok, false);
  assert.equal(within.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(within.reason, 'WITHIN_QUOTA');
  assert.equal(within.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.deepEqual(within.evicted, []);
  assert.equal(within.before.ramBytes, within.after.ramBytes);

  // Published default quotas apply when request.quotas is omitted.
  const defaultPlan = planCleanup(
    [artifact({ artifactId: 'tiny', ramBytes: 10, dbBytes: 10 })],
    { domain: TELEMETRY, criterion: 'OLDEST_FIRST', exportDigest: exportOf([artifact({ artifactId: 'tiny', ramBytes: 10, dbBytes: 10 })]).digest },
  );
  assert.equal(defaultPlan.ok, false);
  assert.equal(defaultPlan.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(defaultPlan.state, RETENTION_STATES.WITHIN_QUOTA);
});

test('OLDEST_FIRST orders by ascending sequence with UTF-16 code-unit artifact ID ties', () => {
  const inventory = [
    artifact({ artifactId: 'tie-b', sequence: 2, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'old-z', sequence: 1, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'tie-A', sequence: 2, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'tie-a', sequence: 2, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'tie-\u{1F600}', sequence: 2, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'tie-\uE000', sequence: 2, ramBytes: 10, dbBytes: 0 }),
  ];
  const digest = exportOf(inventory).digest;
  const request = {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 30, 0),
  };
  const planned = planCleanup(inventory, request);
  assert.equal(planned.ok, true);
  // Need to drop 3 of 6 units: oldest sequence first, then ties in UTF-16
  // code-unit order: 'tie-A' (65) < 'tie-a' (97) < 'tie-b' (98); E000 sorts
  // after the surrogate pair, and 'old-z' is already oldest by sequence.
  assert.deepEqual(planned.evictedArtifactIds, ['old-z', 'tie-A', 'tie-a']);
  assert.equal(planned.after.ramBytes, 30);
  assert.equal(planned.after.artifactCount, 3);
  assert.deepEqual(
    planned.retained.map((row) => row.artifactId),
    ['tie-b', 'tie-\u{1F600}', 'tie-\uE000'],
  );

  // Same input in reverse order and repeated planning are canonical-identical.
  const reversed = planCleanup(inventory.slice().reverse(), request);
  assert.equal(reversed.ok, true);
  assertCanonicalEqual(reversed, planned);
  assertCanonicalEqual(planCleanup(inventory, request), planned);

  // UTF-16 tie: surrogate lead D83D < E000, so the emoji ID is evicted first.
  const tieInventory = [
    artifact({ artifactId: 'art-\u{1F600}', sequence: 7, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'art-\uE000', sequence: 7, ramBytes: 10, dbBytes: 0 }),
  ];
  const tiePlan = planCleanup(tieInventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: exportOf(tieInventory).digest,
    quotas: singleQuota(TELEMETRY, 10, 0),
  });
  assert.equal(tiePlan.ok, true);
  assert.deepEqual(tiePlan.evictedArtifactIds, ['art-\u{1F600}']);
  assert.equal(tiePlan.retained[0].artifactId, 'art-\uE000');
});

test('LARGEST_FIRST orders by declared RAM+DB bytes descending with deterministic ties', () => {
  const inventory = [
    artifact({ artifactId: 'small', sequence: 1, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'big-B', sequence: 5, ramBytes: 30, dbBytes: 20 }),
    artifact({ artifactId: 'big-A', sequence: 3, ramBytes: 0, dbBytes: 50 }),
    artifact({ artifactId: 'medium', sequence: 2, ramBytes: 20, dbBytes: 10 }),
  ];
  const digest = exportOf(inventory).digest;
  const request = {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 100, 100),
    targetBytes: 40,
  };
  const planned = planCleanup(inventory, request);
  assert.equal(planned.ok, true);
  // Total 140 -> target 40: evict 50 (big-A, seq 3 tie on 50 with big-B seq 5
  // => seq 3 wins), then 50 big-B => remaining 40 <= 40.
  assert.deepEqual(planned.evictedArtifactIds, ['big-A', 'big-B']);
  assert.deepEqual(planned.evicted.map((row) => row.ramBytes + row.dbBytes), [50, 50]);
  assert.equal(planned.after.totalBytes, 40);
  assert.equal(planned.before.totalBytes, 140);
  assert.equal(planned.before.artifactCount, 4);
  assert.equal(planned.after.artifactCount, 2);
  assert.deepEqual(planned.retained.map((row) => row.artifactId), ['small', 'medium']);
  assert.equal(planned.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.equal(planned.before.overTarget, true);
  assert.equal(planned.before.overQuota, false);
  assert.equal(planned.before.withinLimits, false);
  assert.equal(planned.after.overTarget, false);
  assert.equal(planned.after.withinLimits, true);
  assert.equal(planned.after.targetBytes, 40);

  const reversed = planCleanup(inventory.slice().reverse(), request);
  assertCanonicalEqual(reversed, planned);

  // Tie on 50 bytes breaks by ascending sequence first.
  const sameBytes = [
    artifact({ artifactId: 'zz', sequence: 9, ramBytes: 25, dbBytes: 25 }),
    artifact({ artifactId: 'aa', sequence: 4, ramBytes: 25, dbBytes: 25 }),
    artifact({ artifactId: 'mm', sequence: 4, ramBytes: 0, dbBytes: 50 }),
  ];
  const tie = planCleanup(sameBytes, {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: exportOf(sameBytes).digest,
    quotas: singleQuota(TELEMETRY, 50, 50),
  });
  assert.equal(tie.ok, true);
  assert.deepEqual(tie.evictedArtifactIds, ['aa', 'mm']);
  assert.equal(tie.after.totalBytes, 50);

  // Durable quota is enforced independently of RAM usage.
  const dbHeavy = [
    artifact({ artifactId: 'db-old', sequence: 1, ramBytes: 1, dbBytes: 100 }),
    artifact({ artifactId: 'db-mid', sequence: 2, ramBytes: 1, dbBytes: 60 }),
    artifact({ artifactId: 'db-new', sequence: 3, ramBytes: 1, dbBytes: 20 }),
  ];
  const dbPlan = planCleanup(dbHeavy, {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: exportOf(dbHeavy).digest,
    quotas: singleQuota(TELEMETRY, 999, 80),
  });
  assert.equal(dbPlan.ok, true);
  assert.deepEqual(dbPlan.evictedArtifactIds, ['db-old']);
  assert.equal(dbPlan.after.dbBytes, 80);
  assert.equal(dbPlan.after.overQuota, false);
});

test('targetBytes and maxEvictions are honoured and after-state stays honest', () => {
  const inventory = [
    artifact({ artifactId: 's1', sequence: 1, ramBytes: 40, dbBytes: 0 }),
    artifact({ artifactId: 's2', sequence: 2, ramBytes: 40, dbBytes: 0 }),
    artifact({ artifactId: 's3', sequence: 3, ramBytes: 40, dbBytes: 0 }),
    artifact({ artifactId: 's4', sequence: 4, ramBytes: 40, dbBytes: 0 }),
  ];
  const digest = exportOf(inventory).digest;

  const capped = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 10, 0),
    targetBytes: 20,
    maxEvictions: 2,
  });
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.evictedArtifactIds, ['s1', 's2']);
  assert.equal(capped.evicted.length, 2);
  assert.equal(capped.after.ramBytes, 80);
  assert.equal(capped.after.artifactCount, 2);
  assert.equal(capped.after.withinQuota, false);
  assert.equal(capped.after.overQuota, true);
  assert.equal(capped.state, RETENTION_STATES.OVER_QUOTA);

  const reachedTarget = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 1000),
    targetBytes: 80,
    maxEvictions: 10,
  });
  assert.equal(reachedTarget.ok, true);
  assert.deepEqual(reachedTarget.evictedArtifactIds, ['s1', 's2']);
  assert.equal(reachedTarget.after.totalBytes, 80);
  assert.equal(reachedTarget.evicted.length, 2, 'stops at target, evicts no extra rows');

  const zeroCap = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 10, 0),
    maxEvictions: 0,
  });
  assert.equal(zeroCap.ok, false);
  assert.equal(zeroCap.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(zeroCap.reason, 'MAX_EVICTIONS_ZERO');
  assert.deepEqual(zeroCap.evicted, []);
  assert.equal(zeroCap.state, RETENTION_STATES.OVER_QUOTA);

  // Target already satisfied despite over-target flag false, quotas met.
  const already = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 1000),
    targetBytes: 1000,
  });
  assert.equal(already.ok, false);
  assert.equal(already.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(already.reason, 'WITHIN_QUOTA');
});

test('WHOLE_DOMAIN evicts all evictable artifacts, never protected rows, and rejects targetBytes', () => {
  const inventory = [
    artifact({ artifactId: 'seg-3', sequence: 3, ramBytes: 10, dbBytes: 0 }),
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 0, ramBytes: 5, dbBytes: 5 }),
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'rec-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 1, ramBytes: 10, dbBytes: 0 }),
    protectedRow('DEDUP_LEDGER', { artifactId: 'dedup-1', sequence: 2, ramBytes: 1, dbBytes: 1 }),
    artifact({ artifactId: 'seg-2', sequence: 2, ramBytes: 10, dbBytes: 0 }),
  ];
  const digest = exportOf(inventory).digest;
  const request = {
    domain: TELEMETRY,
    criterion: 'WHOLE_DOMAIN',
    exportDigest: digest,
    quotas: quotaTable(100000, 100000),
  };
  const planned = planCleanup(inventory, request);
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.evictedArtifactIds, ['seg-1', 'seg-2', 'seg-3']);
  assert.equal(planned.before.artifactCount, 5);
  assert.equal(planned.after.artifactCount, 2);
  assert.equal(planned.after.protectedArtifactCount, 2);
  assert.equal(planned.after.ramBytes, 6);
  assert.deepEqual(planned.retained.map((row) => row.artifactId), ['profile-1', 'dedup-1']);
  assertFrozen(planned);

  const applied = applyCleanup(inventory, planned);
  assert.equal(applied.ok, true);
  assert.deepEqual(
    applied.updatedInventory.map((row) => row.artifactId),
    ['profile-1', 'dedup-1', 'rec-1'],
  );
  assert.equal(
    applied.updatedInventory.find((row) => row.artifactId === 'rec-1').domain,
    RECORDER,
  );
  assert.equal(verifyRetentionExport(applied.nextExport).ok, true);

  // maxEvictions caps WHOLE_DOMAIN in deterministic oldest order.
  const capped = planCleanup(inventory, { ...request, maxEvictions: 2 });
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.evictedArtifactIds, ['seg-1', 'seg-2']);
  assert.equal(capped.after.artifactCount, 3);

  const targetRefused = planCleanup(inventory, { ...request, targetBytes: 10 });
  assert.equal(targetRefused.ok, false);
  assert.equal(targetRefused.code, RETENTION_CODES.REQUEST_INVALID);
  assert.equal(targetRefused.reason, 'TARGET_BYTES_UNSUPPORTED_FOR_WHOLE_DOMAIN');

  // No evictable artifacts -> NOTHING_TO_EVICT, protected rows unchanged.
  const onlyProtected = [protectedRow('PROFILE', { artifactId: 'profile-only', sequence: 0 })];
  const nothing = planCleanup(onlyProtected, {
    domain: TELEMETRY,
    criterion: 'WHOLE_DOMAIN',
    exportDigest: exportOf(onlyProtected).digest,
    quotas: quotaTable(1000, 1000),
  });
  assert.equal(nothing.ok, false);
  assert.equal(nothing.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(nothing.reason, 'NO_EVICTABLE_ARTIFACTS');
  assert.equal(nothing.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.deepEqual(nothing.evicted, []);
  assert.deepEqual(nothing.retained.map((row) => row.artifactId), ['profile-only']);
});

test('unknown criteria and invalid requests return CRITERION_UNKNOWN / REQUEST_INVALID', () => {
  const inventory = [artifact()];
  const digest = exportOf(inventory).digest;
  const base = { domain: TELEMETRY, criterion: 'OLDEST_FIRST', exportDigest: digest };

  const unknownCriterion = planCleanup(inventory, { ...base, criterion: 'NEWEST_FIRST' });
  assert.equal(unknownCriterion.ok, false);
  assert.equal(unknownCriterion.code, RETENTION_CODES.CRITERION_UNKNOWN);

  const invalidRequests = [
    [null, 'NON_PLAIN_REQUEST'],
    [[], 'NON_PLAIN_REQUEST'],
    ['request', 'NON_PLAIN_REQUEST'],
    [{ ...base, extra: true }, 'UNKNOWN_REQUEST_FIELD'],
    [{ criterion: 'OLDEST_FIRST', exportDigest: digest }, 'MISSING_FIELD'],
    [{ ...base, domain: 7 }, 'INVALID_DOMAIN_FIELD'],
    [{ ...base, criterion: 7 }, 'INVALID_CRITERION_FIELD'],
    [{ ...base, targetBytes: -1 }, 'INVALID_TARGET_BYTES'],
    [{ ...base, targetBytes: 1.5 }, 'INVALID_TARGET_BYTES'],
    [{ ...base, targetBytes: '10' }, 'INVALID_TARGET_BYTES'],
    [{ ...base, targetBytes: Infinity }, 'INVALID_TARGET_BYTES'],
    [{ ...base, maxEvictions: -1 }, 'INVALID_MAX_EVICTIONS'],
    [{ ...base, maxEvictions: 2.5 }, 'INVALID_MAX_EVICTIONS'],
    [{ ...base, maxEvictions: '2' }, 'INVALID_MAX_EVICTIONS'],
    [{ ...base, maxEvictions: NaN }, 'INVALID_MAX_EVICTIONS'],
  ];
  for (const [request, reason] of invalidRequests) {
    const result = planCleanup(inventory, request);
    assert.equal(result.ok, false, `request ${labelFor(request)}`);
    assert.equal(result.code, RETENTION_CODES.REQUEST_INVALID, `request ${labelFor(request)}`);
    assert.equal(result.reason, reason, `request ${labelFor(request)}`);
  }

  // Documented deterministic order: domain -> criterion -> optional fields ->
  // quotas -> export digest -> inventory -> digest match.
  const badBoth = planCleanup(inventory, { domain: TELEMETRY, criterion: 'NOPE', maxEvictions: -1 });
  assert.equal(badBoth.code, RETENTION_CODES.CRITERION_UNKNOWN);
  const missingDigestAndBadInventory = planCleanup([{ bogus: true }], {
    domain: TELEMETRY, criterion: 'OLDEST_FIRST',
  });
  assert.equal(missingDigestAndBadInventory.code, RETENTION_CODES.EXPORT_REQUIRED);
  const badInventoryWithGoodDigestFormat = planCleanup([{ bogus: true }], {
    domain: TELEMETRY, criterion: 'OLDEST_FIRST', exportDigest: digest,
  });
  assert.equal(badInventoryWithGoodDigestFormat.code, RETENTION_CODES.INVENTORY_INVALID);
});

/* -------------------------------------------------------------------------- */
/* Protected rows, overflow and direct eviction refusal                       */
/* -------------------------------------------------------------------------- */

test('protected rows consume quota but are never eviction candidates under any criterion', () => {
  const protectedKinds = RETENTION_PROTECTED_KINDS;
  const protectedArtifacts = protectedKinds.map((kind, index) => protectedRow(kind, {
    artifactId: `prot-${kind}`,
    sequence: index,
    ramBytes: 10,
    dbBytes: 5,
  }));
  const segments = Array.from({ length: 10 }, (_, index) => artifact({
    artifactId: `seg-${String(index).padStart(2, '0')}`,
    sequence: 100 + index,
    ramBytes: 10,
    dbBytes: 0,
  }));
  const inventory = [...segments, ...protectedArtifacts];
  const beforeInput = canonicalJSON(inventory);
  const digest = exportOf(inventory).digest;
  const protectedIds = protectedArtifacts.map((row) => row.artifactId);
  const normalizedProtected = validateRetentionInventory(protectedArtifacts).artifacts;
  const protectedRam = 10 * protectedKinds.length;
  const protectedDb = 5 * protectedKinds.length;

  for (const criterion of ['OLDEST_FIRST', 'LARGEST_FIRST']) {
    const planned = planCleanup(inventory, {
      domain: TELEMETRY,
      criterion,
      exportDigest: digest,
      quotas: singleQuota(TELEMETRY, 100, 50),
    });
    assert.equal(planned.ok, true, criterion);
    // Total RAM 160 -> need <=100; evict 6 segment rows (60 RAM), leaving 40
    // unprotected + 60 protected = 100; DB 50 + 0 = 50 (fits exactly).
    assert.equal(planned.evicted.length, 6, criterion);
    assert.equal(planned.after.ramBytes, 100, criterion);
    assert.equal(planned.after.dbBytes, protectedDb, criterion);
    assert.equal(planned.after.protectedArtifactCount, protectedKinds.length, criterion);
    assert.equal(planned.after.protectedRamBytes, protectedRam, criterion);
    assert.equal(planned.after.protectedDbBytes, protectedDb, criterion);
    assert.equal(planned.before.protectedArtifactCount, protectedKinds.length, criterion);
    assert.equal(planned.before.totalBytes, 160 + protectedDb, criterion);
    assert.equal(planned.after.totalBytes, 100 + protectedDb, criterion);
    for (const row of planned.evicted) {
      assert.equal(row.kind, 'SEGMENT', `${criterion} must only evict segments`);
      assert.equal(row.protection, 'NONE');
    }
    for (const id of protectedIds) {
      assert.equal(planned.retained.some((row) => row.artifactId === id), true);
      assert.equal(planned.evicted.some((row) => row.artifactId === id), false);
    }
    const applied = applyCleanup(inventory, planned);
    assert.equal(applied.ok, true);
    for (const id of protectedIds) {
      assert.deepEqual(
        applied.updatedInventory.find((row) => row.artifactId === id),
        normalizedProtected.find((row) => row.artifactId === id),
      );
    }
    assert.equal(applied.updatedInventory.length, 10 + protectedKinds.length - 6, criterion);
    assert.equal(verifyRetentionExport(applied.nextExport).ok, true);
  }

  // WHOLE_DOMAIN also preserves every protected artifact.
  const whole = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'WHOLE_DOMAIN',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 1000),
  });
  assert.equal(whole.ok, true);
  assert.equal(whole.evicted.length, segments.length);
  assert.equal(whole.after.artifactCount, protectedKinds.length);
  assert.equal(canonicalJSON(inventory), beforeInput, 'inventory unchanged by planning');
});

test('protected-only overflow reports PROTECTED_OVERFLOW and NOTHING_TO_EVICT without any eviction', () => {
  const inventory = [
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 1, ramBytes: 40, dbBytes: 10 }),
    protectedRow('PROGRESS', { artifactId: 'progress-1', sequence: 2, ramBytes: 30, dbBytes: 5 }),
    artifact({ artifactId: 'seg-1', sequence: 3, ramBytes: 100, dbBytes: 0 }),
  ];
  const digest = exportOf(inventory).digest;
  const beforeInput = canonicalJSON(inventory);

  // Protected rows alone (70 RAM > 50) exceed quota, even though an evictable
  // segment exists: nothing is deleted and overflow is explicit.
  const plan = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 50, 100),
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(plan.reason, 'PROTECTED_OVERFLOW');
  assert.equal(plan.state, RETENTION_STATES.PROTECTED_OVERFLOW);
  assert.equal(plan.protectedOverflow, true);
  assert.deepEqual(plan.evicted, []);
  assert.deepEqual(plan.evictedArtifactIds, []);
  assert.equal(plan.evictedBytes.totalBytes, 0);
  assert.equal(plan.after.artifactCount, 3);
  assert.equal(plan.after.ramBytes, 170);
  assert.equal(plan.before.ramBytes, 170);
  assert.equal(plan.protectedArtifactIds.length, 2);
  assert.equal(plan.plan, undefined, 'no stale plan is produced on overflow');
  assert.equal(canonicalJSON(inventory), beforeInput);

  // Protected overflow in the durable dimension too.
  const dbOverflow = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 10),
  });
  assert.equal(dbOverflow.ok, false);
  assert.equal(dbOverflow.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(dbOverflow.state, RETENTION_STATES.PROTECTED_OVERFLOW);

  // Protected-only inventory overflow under WHOLE_DOMAIN also evicts nothing.
  const protectedOnly = [
    protectedRow('PROFILE', { artifactId: 'p-1', sequence: 1, ramBytes: 60, dbBytes: 0 }),
    protectedRow('DEDUP_LEDGER', { artifactId: 'd-1', sequence: 2, ramBytes: 60, dbBytes: 0 }),
  ];
  const whole = planCleanup(protectedOnly, {
    domain: TELEMETRY,
    criterion: 'WHOLE_DOMAIN',
    exportDigest: exportOf(protectedOnly).digest,
    quotas: singleQuota(TELEMETRY, 50, 100),
  });
  assert.equal(whole.ok, false);
  assert.equal(whole.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(whole.state, RETENTION_STATES.PROTECTED_OVERFLOW);
  assert.deepEqual(whole.evicted, []);

  // Target below protected totals is likewise an explicit overflow.
  const targetOverflow = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 10000, 10000),
    targetBytes: 80,
  });
  assert.equal(targetOverflow.ok, false);
  assert.equal(targetOverflow.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(targetOverflow.state, RETENTION_STATES.PROTECTED_OVERFLOW);

  // Mixed overflow where protected fits: only evictable rows are removed.
  const mixedPlan = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 100, 100),
  });
  assert.equal(mixedPlan.ok, true);
  assert.deepEqual(mixedPlan.evictedArtifactIds, ['seg-1']);
  assert.equal(mixedPlan.after.ramBytes, 70);
  assert.equal(mixedPlan.after.protectedArtifactCount, 2);
  assert.equal(mixedPlan.after.state, RETENTION_STATES.WITHIN_QUOTA);
});

test('direct eviction refuses protected and pinned rows with PROTECTED_EVICTION and changes nothing', () => {
  const inventory = [
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'seg-pinned', sequence: 2, ramBytes: 10, dbBytes: 0, protection: 'PINNED' }),
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 3, ramBytes: 5, dbBytes: 1 }),
    protectedRow('PROGRESS', { artifactId: 'progress-1', sequence: 4, ramBytes: 5, dbBytes: 1 }),
    protectedRow('ACTIVE_CHECKPOINT', {
      artifactId: 'checkpoint-active', sequence: 5, ramBytes: 5, dbBytes: 1, domain: RECORDER,
      kind: 'ACTIVE_CHECKPOINT', protection: 'ACTIVE_CHECKPOINT',
    }),
    protectedRow('DEDUP_LEDGER', { artifactId: 'dedup-1', sequence: 6, ramBytes: 5, dbBytes: 1 }),
    protectedRow('COMMERCIAL_LEDGER', { artifactId: 'ledger-1', sequence: 7, ramBytes: 5, dbBytes: 1 }),
    protectedRow('AGGREGATE_EVIDENCE', {
      artifactId: 'aggregate-1', sequence: 8, ramBytes: 5, dbBytes: 1, domain: RECORDER,
      kind: 'AGGREGATE_EVIDENCE', protection: 'AGGREGATE_EVIDENCE',
    }),
  ];
  const digest = exportOf(inventory).digest;
  const beforeInput = canonicalJSON(inventory);
  const protectedIds = [
    'seg-pinned', 'profile-1', 'progress-1', 'dedup-1', 'ledger-1',
  ];
  for (const id of protectedIds) {
    const refused = evictArtifacts(inventory, {
      domain: TELEMETRY, artifactIds: [id], exportDigest: digest,
    });
    assert.equal(refused.ok, false, id);
    assert.equal(refused.code, RETENTION_CODES.PROTECTED_EVICTION, id);
    assert.equal(refused.reason, 'PROTECTED_EVICTION', id);
    assert.deepEqual(refused.protectedArtifactIds, [id], id);
  }
  // Protected active checkpoint and aggregate evidence in the recorder domain.
  const recDigest = exportOf(inventory, RECORDER).digest;
  for (const id of ['checkpoint-active', 'aggregate-1']) {
    const refused = evictArtifacts(inventory, {
      domain: RECORDER, artifactIds: [id], exportDigest: recDigest,
    });
    assert.equal(refused.ok, false, id);
    assert.equal(refused.code, RETENTION_CODES.PROTECTED_EVICTION, id);
    assert.deepEqual(refused.protectedArtifactIds, [id], id);
  }
  protectedIds.push('checkpoint-active', 'aggregate-1');

  // A mixed request is refused atomically (no partial deletion).
  const mixed = evictArtifacts(inventory, {
    domain: TELEMETRY,
    artifactIds: ['seg-1', 'profile-1'],
    exportDigest: digest,
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, RETENTION_CODES.PROTECTED_EVICTION);
  assert.deepEqual(mixed.protectedArtifactIds, ['profile-1']);
  assert.equal(canonicalJSON(inventory), beforeInput);

  // Direct eviction of unprotected rows works (export-gated) and preserves
  // all protected rows.
  const direct = evictArtifacts(inventory, {
    domain: TELEMETRY, artifactIds: ['seg-1'], exportDigest: digest,
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.status, 'APPLIED');
  assert.equal(direct.mode, 'DIRECT');
  assert.deepEqual(direct.evictedArtifactIds, ['seg-1']);
  assert.equal(direct.updatedInventory.some((row) => row.artifactId === 'seg-1'), false);
  for (const id of protectedIds) {
    assert.equal(direct.updatedInventory.some((row) => row.artifactId === id), true, id);
  }
  assert.equal(verifyRetentionExport(direct.nextExport).ok, true);

  // Missing IDs, malformed IDs, unknown fields and missing export are closed.
  const notFound = evictArtifacts(inventory, {
    domain: TELEMETRY, artifactIds: ['missing'], exportDigest: digest,
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, RETENTION_CODES.REQUEST_INVALID);
  assert.equal(notFound.reason, 'ARTIFACT_NOT_FOUND');
  for (const ids of [[], ['seg-1', 'seg-1'], ['seg-1', 7], ['seg-1', '']]) {
    const bad = evictArtifacts(inventory, { domain: TELEMETRY, artifactIds: ids, exportDigest: digest });
    assert.equal(bad.ok, false, canonicalJSON(ids));
    assert.equal(bad.code, RETENTION_CODES.REQUEST_INVALID, canonicalJSON(ids));
  }
  const noExport = evictArtifacts(inventory, { domain: TELEMETRY, artifactIds: ['seg-1'] });
  assert.equal(noExport.ok, false);
  assert.equal(noExport.code, RETENTION_CODES.EXPORT_REQUIRED);
  const staleExport = evictArtifacts(inventory, {
    domain: TELEMETRY, artifactIds: ['seg-1'], exportDigest: 'a'.repeat(64),
  });
  assert.equal(staleExport.ok, false);
  assert.equal(staleExport.code, RETENTION_CODES.EXPORT_MISMATCH);
  const unknownField = evictArtifacts(inventory, {
    domain: TELEMETRY, artifactIds: ['seg-1'], exportDigest: digest, criterion: 'OLDEST_FIRST',
  });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.code, RETENTION_CODES.REQUEST_INVALID);
});

/* -------------------------------------------------------------------------- */
/* Apply, stale/modified/unknown plans, partial clips                         */
/* -------------------------------------------------------------------------- */

test('applyCleanup applies a valid plan, returns updated inventory and next export, and refuses stale/modified/unknown plans', () => {
  const inventory = [
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 30, dbBytes: 5 }),
    artifact({ artifactId: 'seg-2', sequence: 2, ramBytes: 30, dbBytes: 5 }),
    artifact({ artifactId: 'seg-3', sequence: 3, ramBytes: 30, dbBytes: 5 }),
    artifact({ artifactId: 'rec-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 1, ramBytes: 1, dbBytes: 1 }),
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 0, ramBytes: 3, dbBytes: 1 }),
  ];
  const digest = exportOf(inventory).digest;
  const request = {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 40, 20),
  };
  const planned = planCleanup(inventory, request);
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.evictedArtifactIds, ['seg-1', 'seg-2']);
  const plan = planned.plan;

  // Unknown plan shapes.
  for (const bad of [null, undefined, [], 'plan', 5, {}, { foo: 1 }]) {
    const refused = applyCleanup(inventory, bad);
    assert.equal(refused.ok, false, `plan ${labelFor(bad)}`);
    assert.equal(refused.code, RETENTION_CODES.PLAN_UNKNOWN, `plan ${labelFor(bad)}`);
  }

  // Modified plan without digest update -> digest mismatch.
  const modified = canonicalClone(plan);
  modified.evictedArtifactIds = ['seg-3'];
  const modifiedRefusal = applyCleanup(inventory, modified);
  assert.equal(modifiedRefusal.ok, false);
  assert.equal(modifiedRefusal.code, RETENTION_CODES.PLAN_UNKNOWN);
  assert.equal(modifiedRefusal.reason, 'PLAN_DIGEST_MISMATCH');

  // Modified plan WITH recomputed digest -> recomputation disagrees.
  const recomputedTamper = applyCleanup(inventory, restampPlan(modified));
  assert.equal(recomputedTamper.ok, false);
  assert.equal(recomputedTamper.code, RETENTION_CODES.PLAN_UNKNOWN);

  const passedOff = canonicalClone(plan);
  passedOff.maxEvictions = 1;
  const passedOffRefusal = applyCleanup(inventory, restampPlan(passedOff));
  assert.equal(passedOffRefusal.ok, false);
  assert.equal(passedOffRefusal.code, RETENTION_CODES.PLAN_UNKNOWN);
  assert.equal(passedOffRefusal.reason, 'PLAN_NOT_REPRODUCIBLE');

  const unknownFieldPlan = { ...canonicalClone(plan), extra: 1 };
  assert.equal(applyCleanup(inventory, unknownFieldPlan).code, RETENTION_CODES.PLAN_UNKNOWN);
  const badFormatPlan = restampPlan({ ...canonicalClone(plan), format: 'other-plan' });
  assert.equal(applyCleanup(inventory, badFormatPlan).reason, 'PLAN_UNSUPPORTED_FORMAT');
  const badVersionPlan = restampPlan({ ...canonicalClone(plan), formatVersion: 2 });
  assert.equal(applyCleanup(inventory, badVersionPlan).reason, 'PLAN_UNSUPPORTED_VERSION');
  const missingDigestPlan = canonicalClone(plan);
  delete missingDigestPlan.planDigest;
  assert.equal(applyCleanup(inventory, missingDigestPlan).reason, 'PLAN_MISSING_FIELD');

  // Inventory changed since planning -> EXPORT_MISMATCH (no partial apply).
  const changed = [...inventory, artifact({ artifactId: 'seg-new', sequence: 9, ramBytes: 1, dbBytes: 1 })];
  const changedRefusal = applyCleanup(changed, plan);
  assert.equal(changedRefusal.ok, false);
  assert.equal(changedRefusal.code, RETENTION_CODES.EXPORT_MISMATCH);
  assert.equal(changedRefusal.updatedInventory, undefined);

  // Changed domain bytes also refuse.
  const changedBytes = canonicalClone(inventory);
  changedBytes[0].ramBytes += 1;
  const byteRefusal = applyCleanup(changedBytes, plan);
  assert.equal(byteRefusal.ok, false);
  assert.equal(byteRefusal.code, RETENTION_CODES.EXPORT_MISMATCH);

  // Valid apply.
  const beforeInput = canonicalJSON(inventory);
  const applied = applyCleanup(inventory, plan);
  assert.equal(applied.ok, true);
  assertFrozen(applied);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.domain, TELEMETRY);
  assert.equal(applied.planDigest, plan.planDigest);
  assert.equal(applied.exportDigest, digest);
  assert.equal(canonicalJSON(inventory), beforeInput, 'apply must not mutate input');
  assert.deepEqual(applied.evictedArtifactIds, ['seg-1', 'seg-2']);
  assert.deepEqual(
    applied.updatedInventory.map((row) => row.artifactId),
    ['profile-1', 'seg-3', 'rec-1'],
  );
  assert.equal(applied.updatedInventory.find((row) => row.artifactId === 'seg-3').ramBytes, 30);
  assert.equal(applied.nextExport.artifacts.length, 2);
  assert.equal(applied.nextExport.artifacts.some((row) => row.artifactId === 'seg-1'), false);
  assert.equal(applied.nextExportDigest, applied.nextExport.checksum);
  assert.equal(verifyRetentionExport(applied.nextExport).ok, true);
  assert.equal(validateRetentionInventory(applied.updatedInventory).ok, true);
  assert.equal(applied.after.artifactCount, 2);
  assert.equal(applied.after.ramBytes, 33);
  assert.equal(applied.after.state, RETENTION_STATES.WITHIN_QUOTA);

  // Applying via the plan result wrapper also works and is deterministic.
  const wrapped = applyCleanup(inventory, planned);
  assert.equal(wrapped.ok, true);
  assertCanonicalEqual(wrapped, applied);

  // Twice-applied plan on the updated inventory -> PLAN_STALE.
  const twice = applyCleanup(applied.updatedInventory, plan);
  assert.equal(twice.ok, false);
  assert.equal(twice.code, RETENTION_CODES.PLAN_STALE);
  assert.equal(twice.reason, 'ALREADY_APPLIED');
  assert.equal(twice.updatedInventory, undefined);

  // Repeating the original apply on the original inventory is deterministic.
  assertCanonicalEqual(applyCleanup(inventory, plan), applied);
});

test('partial clip eviction re-declares retained rows PARTIAL/RETENTION_EVICTED with sorted missingSequences in result, inventory and next export', () => {
  const inventory = [0, 1, 2, 3, 4].map((seq) => artifact({
    artifactId: `clip-row-${seq}`,
    sequence: seq,
    clipId: 'sealed-clip-1',
    ramBytes: 10,
    dbBytes: 2,
    status: RETENTION_ARTIFACT_STATUSES.SEALED,
  }));
  const digest = exportOf(inventory).digest;
  const planned = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 25, 100),
  });
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.evictedArtifactIds, ['clip-row-0', 'clip-row-1', 'clip-row-2']);
  assert.equal(planned.evicted.length, 3);
  assert.equal(planned.after.ramBytes, 20);
  assert.equal(planned.after.artifactCount, 2);
  assert.equal(planned.partialClips.length, 1);
  assert.deepEqual(planned.partialClips[0], {
    domain: TELEMETRY,
    clipId: 'sealed-clip-1',
    missingSequences: [0, 1, 2],
    retainedArtifactIds: ['clip-row-3', 'clip-row-4'],
    evictedArtifactIds: ['clip-row-0', 'clip-row-1', 'clip-row-2'],
  });
  assert.deepEqual(planned.retained.map((row) => row.artifactId), ['clip-row-3', 'clip-row-4']);
  for (const row of planned.retained) {
    assert.equal(row.status, RETENTION_ARTIFACT_STATUSES.PARTIAL);
    assert.equal(row.statusReason, 'RETENTION_EVICTED');
    assert.deepEqual([...row.missingSequences], [0, 1, 2]);
  }
  assertFrozen(planned);

  const applied = applyCleanup(inventory, planned);
  assert.equal(applied.ok, true);
  assertFrozen(applied);
  assert.deepEqual(applied.partialClips, planned.partialClips);
  assert.equal(applied.updatedInventory.length, 2);
  for (const row of applied.updatedInventory) {
    assert.equal(row.status, 'PARTIAL');
    assert.equal(row.statusReason, 'RETENTION_EVICTED');
    assert.deepEqual([...row.missingSequences], [0, 1, 2]);
  }
  assert.equal(validateRetentionInventory(applied.updatedInventory).ok, true);
  assert.equal(applied.nextExport.artifacts.length, 2);
  assert.deepEqual(
    applied.nextExport.artifacts.map((row) => row.missingSequences),
    [[0, 1, 2], [0, 1, 2]],
  );
  assert.deepEqual(
    applied.nextExport.artifacts.map((row) => row.status),
    ['PARTIAL', 'PARTIAL'],
  );
  assert.equal(verifyRetentionExport(applied.nextExport).ok, true);

  // Exporting the updated inventory reproduces the next export exactly.
  const reExport = createRetentionExport(applied.updatedInventory, TELEMETRY);
  assert.equal(reExport.ok, true);
  assertCanonicalEqual(reExport.exportDocument, applied.nextExport);

  // Accumulation: a second cleanup evicts another member of the partial clip.
  const plan2 = planCleanup(applied.updatedInventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: reExport.digest,
    quotas: singleQuota(TELEMETRY, 10, 100),
  });
  assert.equal(plan2.ok, true);
  assert.deepEqual(plan2.evictedArtifactIds, ['clip-row-3']);
  assert.deepEqual(plan2.partialClips[0].missingSequences, [0, 1, 2, 3]);
  const applied2 = applyCleanup(applied.updatedInventory, plan2);
  assert.equal(applied2.ok, true);
  assert.equal(applied2.updatedInventory.length, 1);
  assert.equal(applied2.updatedInventory[0].artifactId, 'clip-row-4');
  assert.equal(applied2.updatedInventory[0].status, 'PARTIAL');
  assert.deepEqual([...applied2.updatedInventory[0].missingSequences], [0, 1, 2, 3]);
  assert.deepEqual(applied2.nextExport.artifacts[0].missingSequences, [0, 1, 2, 3]);
  assert.equal(verifyRetentionExport(applied2.nextExport).ok, true);

  // Full-clip eviction removes every row with no partial declaration.
  const fullPlan = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'WHOLE_DOMAIN',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 1000, 1000),
  });
  assert.equal(fullPlan.ok, true);
  assert.equal(fullPlan.evicted.length, 5);
  assert.deepEqual(fullPlan.partialClips, []);
  assert.deepEqual(fullPlan.retained, []);
  const fullApplied = applyCleanup(inventory, fullPlan);
  assert.equal(fullApplied.ok, true);
  assert.deepEqual(fullApplied.updatedInventory, []);
  assert.deepEqual(fullApplied.nextExport.artifacts, []);
  assert.equal(verifyRetentionExport(fullApplied.nextExport).ok, true);
});

test('partial clip handling is deterministic across criteria and preserves pinned/retained rows', () => {
  const inventory = [0, 1, 2, 3].map((seq) => artifact({
    artifactId: `c-${seq}`,
    sequence: seq,
    clipId: 'shared-clip',
    ramBytes: seq === 2 ? 30 : seq === 3 ? 40 : 10,
    dbBytes: 0,
    status: RETENTION_ARTIFACT_STATUSES.SEALED,
  }));
  const digest = exportOf(inventory).digest;
  const oldest = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 45, 100),
  });
  assert.equal(oldest.ok, true);
  assert.deepEqual(oldest.evictedArtifactIds, ['c-0', 'c-1', 'c-2']);
  assert.deepEqual(oldest.partialClips[0].missingSequences, [0, 1, 2]);
  assert.equal(oldest.partialClips[0].retainedArtifactIds.length, 1);
  assert.equal(oldest.retained[0].artifactId, 'c-3');
  assert.equal(oldest.after.ramBytes, 40);

  const largest = planCleanup(inventory, {
    domain: TELEMETRY,
    criterion: 'LARGEST_FIRST',
    exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 45, 100),
  });
  assert.equal(largest.ok, true);
  assert.deepEqual(largest.evictedArtifactIds, ['c-3', 'c-2']);
  assert.deepEqual(largest.partialClips[0].missingSequences, [2, 3]);
  assert.deepEqual(largest.retained.map((row) => row.artifactId), ['c-0', 'c-1']);
  for (const row of largest.retained) {
    assert.equal(row.status, 'PARTIAL');
    assert.equal(row.statusReason, 'RETENTION_EVICTED');
    assert.deepEqual([...row.missingSequences], [2, 3]);
  }
  assert.equal(largest.after.ramBytes, 20);
  assertCanonicalEqual(
    planCleanup(inventory.slice().reverse(), {
      domain: TELEMETRY,
      criterion: 'LARGEST_FIRST',
      exportDigest: digest,
      quotas: singleQuota(TELEMETRY, 45, 100),
    }),
    largest,
  );
  const largestApplied = applyCleanup(inventory, largest);
  assert.equal(largestApplied.ok, true);
  assert.equal(validateRetentionInventory(largestApplied.updatedInventory).ok, true);
  assert.equal(verifyRetentionExport(largestApplied.nextExport).ok, true);

  // Pinned row survives partial eviction and stays declared PARTIAL.
  const pinnedClip = [
    artifact({ artifactId: 'pin-0', sequence: 0, clipId: 'pin-clip', ramBytes: 10, dbBytes: 0 }),
    artifact({
      artifactId: 'pin-1', sequence: 1, clipId: 'pin-clip', ramBytes: 10, dbBytes: 0,
      protection: RETENTION_PROTECTIONS.PINNED,
    }),
    artifact({ artifactId: 'pin-2', sequence: 2, clipId: 'pin-clip', ramBytes: 10, dbBytes: 0 }),
  ];
  const pinDigest = exportOf(pinnedClip).digest;
  const pinPlan = planCleanup(pinnedClip, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: pinDigest,
    quotas: singleQuota(TELEMETRY, 15, 100),
  });
  assert.equal(pinPlan.ok, true);
  assert.deepEqual(pinPlan.evictedArtifactIds, ['pin-0', 'pin-2']);
  assert.equal(pinPlan.retained.length, 1);
  assert.equal(pinPlan.retained[0].artifactId, 'pin-1');
  assert.equal(pinPlan.retained[0].protection, 'PINNED');
  assert.equal(pinPlan.retained[0].status, 'PARTIAL');
  assert.equal(pinPlan.retained[0].statusReason, 'RETENTION_EVICTED');
  assert.deepEqual([...pinPlan.retained[0].missingSequences], [0, 2]);
  const pinApplied = applyCleanup(pinnedClip, pinPlan);
  assert.equal(pinApplied.ok, true);
  assert.equal(pinApplied.updatedInventory.length, 1);
  assert.equal(pinApplied.updatedInventory[0].protection, 'PINNED');
  assert.equal(pinApplied.updatedInventory[0].status, 'PARTIAL');
  assert.deepEqual([...pinApplied.updatedInventory[0].missingSequences], [0, 2]);
  assert.deepEqual(pinApplied.nextExport.artifacts[0].missingSequences, [0, 2]);
  assert.equal(verifyRetentionExport(pinApplied.nextExport).ok, true);

  // The pinned row now exceeds quota alone -> explicit PROTECTED_OVERFLOW,
  // never evicted, and direct eviction refuses PROTECTED_EVICTION.
  const overflow = planCleanup(pinApplied.updatedInventory, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: pinApplied.nextExportDigest,
    quotas: singleQuota(TELEMETRY, 5, 100),
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, RETENTION_CODES.NOTHING_TO_EVICT);
  assert.equal(overflow.state, RETENTION_STATES.PROTECTED_OVERFLOW);
  assert.equal(overflow.protectedArtifactIds.includes('pin-1'), true);
  const directPin = evictArtifacts(pinApplied.updatedInventory, {
    domain: TELEMETRY,
    artifactIds: ['pin-1'],
    exportDigest: pinApplied.nextExportDigest,
  });
  assert.equal(directPin.ok, false);
  assert.equal(directPin.code, RETENTION_CODES.PROTECTED_EVICTION);

  // Multi-clip: one partial, one fully evicted, one untouched.
  const multi = [
    artifact({ artifactId: 'a-0', sequence: 0, clipId: 'clip-a', ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'a-1', sequence: 1, clipId: 'clip-a', ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'b-0', sequence: 2, clipId: 'clip-b', ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'b-1', sequence: 3, clipId: 'clip-b', ramBytes: 10, dbBytes: 0, protection: 'PINNED' }),
    artifact({ artifactId: 'c-0', sequence: 4, clipId: 'clip-c', ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'c-1', sequence: 5, clipId: 'clip-c', ramBytes: 10, dbBytes: 0 }),
    artifact({ artifactId: 'u-0', sequence: 6, clipId: null, ramBytes: 10, dbBytes: 0 }),
  ];
  // Protected bytes in clip-b = 10; quota 30 forces evicting 4 rows: oldest
  // unprotected a-0, a-1 (full clip-a evicted), b-0 (clip-b partial), c-0
  // (clip-c partial); clip-c keeps c-1, u-0 untouched, b-1 pinned retained.
  const multiPlan = planCleanup(multi, {
    domain: TELEMETRY,
    criterion: 'OLDEST_FIRST',
    exportDigest: exportOf(multi).digest,
    quotas: singleQuota(TELEMETRY, 30, 100),
  });
  assert.equal(multiPlan.ok, true);
  assert.deepEqual(multiPlan.evictedArtifactIds, ['a-0', 'a-1', 'b-0', 'c-0']);
  assert.deepEqual(multiPlan.partialClips.map((clip) => clip.clipId), ['clip-b', 'clip-c']);
  assert.deepEqual(multiPlan.partialClips[0].missingSequences, [2]);
  assert.deepEqual(multiPlan.partialClips[1].missingSequences, [4]);
  const multiApplied = applyCleanup(multi, multiPlan);
  assert.equal(multiApplied.ok, true);
  assert.deepEqual(
    multiApplied.updatedInventory.map((row) => [row.artifactId, row.status, row.statusReason]),
    [
      ['b-1', 'PARTIAL', 'RETENTION_EVICTED'],
      ['c-1', 'PARTIAL', 'RETENTION_EVICTED'],
      ['u-0', 'SEALED', null],
    ],
  );
  assert.equal(multiApplied.nextExport.artifacts.length, 3);
  assert.equal(verifyRetentionExport(multiApplied.nextExport).ok, true);
  assert.equal(validateRetentionInventory(multiApplied.updatedInventory).ok, true);
});

test('no deletion removes current profile, progress, XP/dedup evidence, active checkpoint or commercial ledger', () => {
  const protectedRows = [
    protectedRow('PROFILE', { artifactId: 'current-profile', domain: TELEMETRY, sequence: 0 }),
    protectedRow('PROGRESS', { artifactId: 'player-progress', domain: TELEMETRY, sequence: 1 }),
    protectedRow('DEDUP_LEDGER', { artifactId: 'xp-dedup', domain: TELEMETRY, sequence: 2 }),
    protectedRow('ACTIVE_CHECKPOINT', {
      artifactId: 'active-checkpoint', domain: RECORDER, sequence: 0,
    }),
    protectedRow('COMMERCIAL_LEDGER', { artifactId: 'commercial-ledger', domain: RECORDER, sequence: 1 }),
    protectedRow('AGGREGATE_EVIDENCE', {
      artifactId: 'aggregate-evidence', domain: TELEMETRY, sequence: 3,
    }),
  ];
  const evictable = [
    ...Array.from({ length: 5 }, (_, i) => artifact({
      artifactId: `telemetry-${i}`, domain: TELEMETRY, sequence: 10 + i, ramBytes: 20, dbBytes: 5,
    })),
    ...Array.from({ length: 5 }, (_, i) => artifact({
      artifactId: `recorder-${i}`, domain: RECORDER, kind: 'REPLAY_CHUNK',
      sequence: 10 + i, ramBytes: 20, dbBytes: 5, clipId: `replay-${i}`,
    })),
  ];
  let inventory = [...evictable, ...protectedRows];
  const expectedProtected = new Map(
    validateRetentionInventory(protectedRows).artifacts
      .map((row) => [row.artifactId, canonicalJSON(row)]),
  );
  const quotaByRound = {
    INTERVENTION_TELEMETRY: [{ ramBytes: 90, durableBytes: 36 }, { ramBytes: 60, durableBytes: 20 }],
    WORLD_RECORDER: [{ ramBytes: 80, durableBytes: 25 }, { ramBytes: 30, durableBytes: 10 }],
  };

  for (const domain of [TELEMETRY, RECORDER]) {
    const criteria = ['OLDEST_FIRST', 'LARGEST_FIRST'];
    for (let round = 0; round < criteria.length; round += 1) {
      const criterion = criteria[round];
      const exported = exportOf(inventory, domain);
      const planned = planCleanup(inventory, {
        domain,
        criterion,
        exportDigest: exported.digest,
        quotas: singleQuota(
          domain,
          quotaByRound[domain][round].ramBytes,
          quotaByRound[domain][round].durableBytes,
        ),
      });
      assert.equal(planned.ok, true, `${domain}/${criterion}`);
      assert.equal(planned.evicted.length > 0, true, `${domain}/${criterion}`);
      const applied = applyCleanup(inventory, planned);
      assert.equal(applied.ok, true);
      for (const [id, expected] of expectedProtected) {
        const row = applied.updatedInventory.find((item) => item.artifactId === id);
        assert.equal(row !== undefined, true, `${id} preserved after ${domain}/${criterion}`);
        assert.equal(canonicalJSON(row), expected, `${id} unchanged`);
      }
      assert.equal(verifyRetentionExport(applied.nextExport).ok, true);
      inventory = applied.updatedInventory;
    }
  }
  // After repeated telemetry/recorder cleanups only protected rows may remain.
  for (const [id, expected] of expectedProtected) {
    const row = inventory.find((item) => item.artifactId === id);
    assert.equal(row !== undefined, true, id);
    assert.equal(canonicalJSON(row), expected, id);
  }
  assert.equal(
    inventory.every((row) => expectedProtected.has(row.artifactId)),
    true,
    'no protected row was evicted and all unprotected rows could be cleaned',
  );
});

/* -------------------------------------------------------------------------- */
/* Snapshot read model, determinism and purity                                */
/* -------------------------------------------------------------------------- */

test('versioned retention snapshot reports per-domain states, totals and stats deterministically', () => {
  const inventory = [
    artifact({ artifactId: 'seg-2', sequence: 2, ramBytes: 60, dbBytes: 20 }),
    artifact({ artifactId: 'seg-1', sequence: 1, ramBytes: 60, dbBytes: 20 }),
    protectedRow('PROFILE', { artifactId: 'profile-1', sequence: 0, ramBytes: 10, dbBytes: 5 }),
    artifact({
      artifactId: 'rec-1', domain: RECORDER, kind: 'REPLAY_CHUNK', sequence: 1,
      ramBytes: 10, dbBytes: 10, clipId: 'replay-1',
    }),
  ];
  const quotas = {
    INTERVENTION_TELEMETRY: { ramBytes: 100, durableBytes: 30 },
    WORLD_RECORDER: { ramBytes: 100, durableBytes: 100 },
  };
  const snapshot = createRetentionSnapshot(inventory, { quotas });
  assert.equal(snapshot.ok, true);
  assertFrozen(snapshot);
  assert.equal(snapshot.format, 'self-driving-academy-retention-snapshot');
  assert.equal(snapshot.formatVersion, 1);
  assert.equal(snapshot.version, RETENTION_VERSION);
  assert.equal(snapshot.schemaVersion, RETENTION_SCHEMA_VERSION);
  assert.equal(snapshot.quotaTableVersion, RETENTION_QUOTA_TABLE_VERSION);
  assert.equal(snapshot.units, 'bytes');
  assert.deepEqual(snapshot.quotas, quotas);

  const tel = snapshot.domains.INTERVENTION_TELEMETRY;
  assert.equal(tel.artifactCount, 3);
  assert.equal(tel.ramBytes, 130);
  assert.equal(tel.dbBytes, 45);
  assert.equal(tel.protectedArtifactCount, 1);
  assert.equal(tel.protectedRamBytes, 10);
  assert.equal(tel.overQuota, true);
  assert.equal(tel.overTarget, false);
  assert.equal(tel.withinQuota, false);
  assert.equal(tel.state, RETENTION_STATES.OVER_QUOTA);
  assert.equal(tel.ramOverBytes, 30);
  assert.equal(tel.durableOverBytes, 15);
  const rec = snapshot.domains.WORLD_RECORDER;
  assert.equal(rec.artifactCount, 1);
  assert.equal(rec.ramBytes, 10);
  assert.equal(rec.dbBytes, 10);
  assert.equal(rec.overQuota, false);
  assert.equal(rec.state, RETENTION_STATES.WITHIN_QUOTA);
  assert.equal(snapshot.totals.artifactCount, 4);
  assert.equal(snapshot.totals.ramBytes, 140);
  assert.equal(snapshot.totals.dbBytes, 55);
  assert.equal(snapshot.totals.totalBytes, 195);
  assert.deepEqual(snapshot.stats.overQuotaDomains, [TELEMETRY]);
  assert.deepEqual(snapshot.stats.protectedOverflowDomains, []);
  assert.deepEqual(snapshot.stats.withinQuotaDomains, [RECORDER]);
  assert.equal(snapshot.stats.domainCount, 2);
  assert.equal(snapshot.stats.artifactCount, 4);
  assert.equal(snapshot.stats.clipCount, 1);
  assert.equal(snapshot.stats.partialClipCount, 0);

  assertCanonicalEqual(
    createRetentionSnapshot(inventory.slice().reverse(), { quotas }),
    snapshot,
  );
  // Default published quotas.
  const defaults = createRetentionSnapshot(inventory);
  assert.equal(defaults.ok, true);
  assert.equal(defaults.quotas.INTERVENTION_TELEMETRY.ramBytes, 32 * MIB);
  assert.equal(defaults.domains.INTERVENTION_TELEMETRY.state, RETENTION_STATES.WITHIN_QUOTA);
  // Protected overflow state surfaced per domain.
  const overflow = createRetentionSnapshot(
    [protectedRow('PROFILE', { artifactId: 'profile-1', ramBytes: 200, dbBytes: 0 })],
    { quotas: quotaTable(100, 100) },
  );
  assert.equal(overflow.ok, true);
  assert.equal(overflow.domains.INTERVENTION_TELEMETRY.state, RETENTION_STATES.PROTECTED_OVERFLOW);
  assert.equal(overflow.domains.INTERVENTION_TELEMETRY.protectedOverflow, true);
  assert.deepEqual(overflow.stats.protectedOverflowDomains, [TELEMETRY]);

  // Refusals.
  assert.equal(createRetentionSnapshot(inventory, { quotas: null }).code, RETENTION_CODES.QUOTA_MISSING);
  assert.equal(createRetentionSnapshot(inventory, { extra: 1 }).code, RETENTION_CODES.REQUEST_INVALID);
  assert.equal(createRetentionSnapshot(inventory, []).code, RETENTION_CODES.REQUEST_INVALID);
  assert.equal(createRetentionSnapshot(null).code, RETENTION_CODES.INVENTORY_INVALID);
  assert.equal(
    createRetentionSnapshot([artifact({ domain: 'BOGUS' })]).code,
    RETENTION_CODES.DOMAIN_UNKNOWN,
  );
});

test('retention is deterministic across replays, freezes results and leaves inputs untouched', () => {
  function scenario() {
    const inventory = [
      artifact({ artifactId: 'r2', sequence: 5, ramBytes: 15, dbBytes: 3, clipId: 'replay-a' }),
      artifact({ artifactId: 'r1', sequence: 4, ramBytes: 25, dbBytes: 2, clipId: 'replay-a' }),
      protectedRow('PROGRESS', { artifactId: 'progress-x', sequence: 0, ramBytes: 2, dbBytes: 1 }),
      artifact({ artifactId: 'r3', sequence: 6, ramBytes: 10, dbBytes: 5, clipId: 'replay-b' }),
    ];
    const beforeInventory = canonicalJSON(inventory);
    const exportResult = createRetentionExport(inventory, TELEMETRY);
    const request = {
      domain: TELEMETRY,
      criterion: 'LARGEST_FIRST',
      exportDigest: exportResult.digest,
      quotas: singleQuota(TELEMETRY, 20, 20),
      maxEvictions: 2,
    };
    const beforeRequest = canonicalJSON(request);
    const planned = planCleanup(inventory, request);
    const applied = applyCleanup(inventory, planned);
    const verified = verifyRetentionExport(applied.nextExport);
    const snapshot = createRetentionSnapshot(applied.updatedInventory, {
      quotas: quotaTable(20, 20),
    });
    assert.equal(canonicalJSON(inventory), beforeInventory);
    assert.equal(canonicalJSON(request), beforeRequest);
    assert.equal(canonicalJSON(planned.plan) !== '', true);
    assertFrozen(exportResult);
    assertFrozen(planned);
    assertFrozen(applied);
    assertFrozen(verified);
    assertFrozen(snapshot);
    return { exportResult, planned, applied, verified, snapshot };
  }
  const first = scenario();
  const second = scenario();
  assertCanonicalEqual(second.exportResult, first.exportResult);
  assertCanonicalEqual(second.planned, first.planned);
  assertCanonicalEqual(second.applied, first.applied);
  assertCanonicalEqual(second.verified, first.verified);
  assertCanonicalEqual(second.snapshot, first.snapshot);
  assert.equal(first.planned.ok, true);
  assert.equal(first.applied.ok, true);
  assert.equal(first.verified.ok, true);
  assert.equal(first.snapshot.ok, true);

  // Input inventory must not be mutable through a result reference.
  const inventory = [artifact({ artifactId: 'a', sequence: 1, ramBytes: 40, dbBytes: 0 })];
  const digest = exportOf(inventory).digest;
  const plan = planCleanup(inventory, {
    domain: TELEMETRY, criterion: 'OLDEST_FIRST', exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 10, 0),
  });
  assert.equal(plan.ok, true);
  assert.equal(Object.isFrozen(plan.plan), true);
  assert.equal(Object.isFrozen(plan.plan.evicted), true);
  assert.equal(Object.isFrozen(plan.plan.evicted[0]), true);
  assert.throws(() => { plan.plan.evicted[0].ramBytes = 1; }, TypeError);
  // Subsequent calls remain independent.
  const planAgain = planCleanup(inventory, {
    domain: TELEMETRY, criterion: 'OLDEST_FIRST', exportDigest: digest,
    quotas: singleQuota(TELEMETRY, 10, 0),
  });
  assertCanonicalEqual(planAgain, plan);
});

test('structural purity: no wall clock, timers, DOM, randomness, renderer or storage/repository imports', async () => {
  const source = await readFile(new URL('../src/core/retention.js', import.meta.url), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const forbidden = [
    /\bnew\s+Date\b/,
    /\bDate\.now\b/,
    /\bperformance\.now\b/,
    /\bMath\.random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bindexedDB\b/,
    /\bWebSocket\b/,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bglobalThis\b/,
    /\bcreatePersistenceRepository\b/,
    /\bcreateIndexedDbAdapter\b/,
    /\bcreateMemoryStorageAdapter\b/,
    /\bTHREE\b/,
    /\bEden\b/,
    /\bgetPack\b/,
    /\bimport\s*\(/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(stripped), false, `forbidden token ${pattern} in retention.js`);
  }
  // Only the shared canonical JSON/SHA-256 helper module is imported.
  const imports = [...stripped.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(imports, ['./checkpoints.js']);
  assert.equal(/from\s+['"]\.\.\/(?:render|ui|world|fx)\//.test(stripped), false);
  assert.equal(/\brequire\s*\(/.test(stripped), false);
  // No hidden mutable module-level state: the module exports constants and
  // functions only (no singleton store/factory, no import-time side effects).
  const exportedConsts = [...stripped.matchAll(/^export const ([A-Za-z0-9_]+)\s*=/gm)]
    .map((match) => match[1]);
  assert.equal(exportedConsts.every((name) => name === name.toUpperCase()), true);
  assert.equal(/\bexport\s+(?:default|class)\b/.test(stripped), false);
  assert.equal(/^(?:let|var)\s/m.test(stripped), false);
});
