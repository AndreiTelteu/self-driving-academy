/**
 * Deterministic tests for the local IndexedDB persistence repository (PBI 337).
 *
 * Pure Node tests only: every open/operation uses the injected in-memory
 * storage adapter (no DOM, real IndexedDB, network, wall clock or timers).
 * Covers schema v1 -> v2 migration, single-writer Web Locks roles, record
 * validation and size limits, atomic multi-store transactions with crash
 * injection, closed errors, and migration export/recovery.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DB_NAME,
  LOCAL_FORMAT,
  SCHEMA_VERSION,
  WRITER_LOCK_NAME,
  MIGRATION_EXPORT_FORMAT,
  DEFAULT_OPEN_TIMEOUT_MS,
  STORES,
  STORE_NAMES,
  STORE_DEFINITIONS,
  RECORD_LIMITS,
  REPOSITORY_STATES,
  REPOSITORY_ROLES,
  TRANSACTION_STATUSES,
  ERROR_CODES,
  PersistenceError,
  validateRecord,
  SCHEMA_STEPS,
  verifyMigrationExport,
  recoverMigrationExport,
  createMemoryLockManager,
  createMemoryStorageAdapter,
  createIndexedDbAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const V1_STORES = [
  'meta',
  'profiles',
  'profileActivations',
  'segments',
  'scenarios',
  'progress',
  'settings',
];

function sha256Node(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sortExportRows(rows) {
  const sorted = {};
  for (const storeName of Object.keys(rows).sort()) {
    sorted[storeName] = rows[storeName]
      .map((row) => canonicalClone(row))
      .sort((a, b) => (canonicalJSON(a) < canonicalJSON(b) ? -1 : canonicalJSON(a) > canonicalJSON(b) ? 1 : 0));
  }
  return sorted;
}

/** Recompute rowDigest and checksum after deliberately editing an export. */
function resignMigrationExport(document) {
  const rows = sortExportRows(document.rows);
  const rowDigest = sha256Node(canonicalJSON(rows));
  const body = { ...document, rows, rowDigest };
  const { checksum: _checksum, ...withoutChecksum } = body;
  return { ...body, checksum: sha256Node(canonicalJSON(withoutChecksum)) };
}

/** Create a schema-version-1 database fixture directly through the adapter. */
async function createV1Database(adapter, { rows = {}, connection = false } = {}) {
  let upgraded = false;
  const conn = await adapter.openDatabase({
    name: DB_NAME,
    version: 1,
    onUpgrade: async (upgrade) => {
      upgraded = true;
      await SCHEMA_STEPS.find((step) => step.version === 1).apply(upgrade);
      await upgrade.put('meta', { key: 'format', format: LOCAL_FORMAT });
      await upgrade.put('meta', {
        key: 'migrations',
        entries: [{ fromVersion: 0, toVersion: 1, steps: [1] }],
      });
      await upgrade.put('meta', { key: 'schema', schemaVersion: 1 });
      for (const [storeName, storeRows] of Object.entries(rows)) {
        for (const row of storeRows) await upgrade.put(storeName, row);
      }
    },
  });
  assert.equal(upgraded, true);
  if (!connection) conn.close();
  return conn;
}

/** Wrap an adapter to inject a failure inside step 2 when creating an index. */
function adapterFailingSchemaUpgrade(adapter, indexNameToFail) {
  return {
    ...adapter,
    openDatabase(options) {
      return adapter.openDatabase({
        ...options,
        onUpgrade: async (ctx) => {
          const proxy = new Proxy(ctx, {
            get(target, property) {
              if (property === 'createIndex') {
                return (storeName, indexName, keyPath, indexOptions) => {
                  if (indexName === indexNameToFail) {
                    throw new Error(`INJECTED_UPGRADE_FAILURE:${indexName}`);
                  }
                  return target.createIndex(storeName, indexName, keyPath, indexOptions);
                };
              }
              const value = target[property];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return options.onUpgrade(proxy);
        },
      });
    },
  };
}

/** Wrap an adapter connection to fail a matching put (quota simulation). */
function adapterWithFailingPut(adapter, predicate) {
  return {
    ...adapter,
    async openDatabase(options) {
      const connection = await adapter.openDatabase(options);
      return {
        get name() {
          return connection.name;
        },
        get version() {
          return connection.version;
        },
        get closed() {
          return connection.closed;
        },
        close() {
          connection.close();
        },
        runTransaction(storeNames, mode, executor) {
          return connection.runTransaction(storeNames, mode, (tx) =>
            executor({
              ...tx,
              async put(storeName, record) {
                if (predicate(storeName, record)) {
                  const error = new Error('Quota exceeded');
                  error.name = 'QuotaExceededError';
                  throw error;
                }
                return tx.put(storeName, record);
              },
            }),
          );
        },
      };
    },
  };
}

/** Wrap an adapter connection so writes are silently altered (adapter honesty probe). */
function adapterWithAlteredPut(adapter, alter) {
  return {
    ...adapter,
    async openDatabase(options) {
      const connection = await adapter.openDatabase(options);
      return {
        get name() {
          return connection.name;
        },
        get version() {
          return connection.version;
        },
        get closed() {
          return connection.closed;
        },
        close() {
          connection.close();
        },
        runTransaction(storeNames, mode, executor) {
          return connection.runTransaction(storeNames, mode, (tx) =>
            executor({
              ...tx,
              async put(storeName, record) {
                return tx.put(storeName, alter(storeName, record));
              },
            }),
          );
        },
      };
    },
  };
}

function recordWithDepth(depth) {
  const record = { playerId: 'depth-player' };
  if (depth <= 1) return record;
  let current = {};
  for (let level = 3; level <= depth; level++) current = { child: current };
  record.body = current;
  return record;
}

async function openWriter(adapter = createMemoryStorageAdapter()) {
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.state, 'READY');
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true);
  assert.equal(claimed.role, 'WRITER');
  return { adapter, repository };
}

async function makeMigrationExport(options = {}) {
  const adapter = createMemoryStorageAdapter();
  await createV1Database(adapter, options);
  const failing = adapterFailingSchemaUpgrade(adapter, 'byGeneration');
  const repository = createPersistenceRepository({ adapter: failing });
  const result = await repository.open();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MIGRATION_FAILED');
  assert.ok(result.migration && result.migration.export);
  return { result, exportDocument: result.migration.export, sourceAdapter: adapter };
}

/* -------------------------------------------------------------------------- */
/* Constants and schema definitions                                           */
/* -------------------------------------------------------------------------- */

test('persistence exports documented schema constants, stores, limits and vocabularies', () => {
  assert.equal(DB_NAME, 'self-driving-academy');
  assert.equal(LOCAL_FORMAT, 'self-driving-academy-local');
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(WRITER_LOCK_NAME, 'self-driving-academy-persistence-writer');
  assert.equal(MIGRATION_EXPORT_FORMAT, 'self-driving-academy-save-migration-export');
  assert.equal(DEFAULT_OPEN_TIMEOUT_MS, 10000);

  assert.deepEqual(STORES, {
    meta: 'meta',
    profiles: 'profiles',
    profileActivations: 'profileActivations',
    segments: 'segments',
    scenarios: 'scenarios',
    progress: 'progress',
    settings: 'settings',
    checkpoints: 'checkpoints',
  });
  assert.deepEqual([...STORE_NAMES], [
    'meta',
    'profiles',
    'profileActivations',
    'segments',
    'scenarios',
    'progress',
    'settings',
    'checkpoints',
  ]);

  const byName = Object.fromEntries(STORE_DEFINITIONS.map((definition) => [definition.name, definition]));
  assert.equal(byName.meta.keyPath, 'key');
  assert.equal(byName.profiles.keyPath, 'versionId');
  assert.deepEqual(byName.profiles.indexes.map((index) => [index.name, index.keyPath]), [
    ['byProfile', 'profileId'],
  ]);
  assert.equal(byName.profileActivations.keyPath, 'profileId');
  assert.equal(byName.segments.keyPath, 'recordId');
  assert.deepEqual(byName.segments.indexes.map((index) => [index.name, index.keyPath]), [
    ['bySession', 'sessionId'],
    ['byStatus', 'status'],
  ]);
  assert.equal(byName.scenarios.keyPath, 'recordId');
  assert.deepEqual(byName.scenarios.indexes.map((index) => [index.name, index.keyPath]), [
    ['bySession', 'sessionId'],
  ]);
  assert.equal(byName.progress.keyPath, 'recordId');
  assert.deepEqual(byName.progress.indexes.map((index) => [index.name, index.keyPath]), [
    ['bySession', 'sessionId'],
    ['byStatus', 'status'],
  ]);
  assert.equal(byName.settings.keyPath, 'playerId');
  assert.equal(byName.checkpoints.keyPath, 'checkpointId');
  assert.deepEqual(byName.checkpoints.indexes.map((index) => [index.name, index.keyPath]), [
    ['bySession', 'sessionId'],
    ['byGeneration', 'generation'],
  ]);
  assert.deepEqual(
    SCHEMA_STEPS.map((step) => step.version),
    [1, 2],
  );

  assert.deepEqual(RECORD_LIMITS, {
    maxDepth: 24,
    maxEntries: 20000,
    maxBodyBytes: 262144,
    maxRecordBytes: 1048576,
    maxListRows: 512,
  });
  assert.deepEqual(REPOSITORY_STATES, [
    'CLOSED',
    'OPENING',
    'READY',
    'BLOCKED_UPGRADE',
    'RELEASED_FOR_UPGRADE',
    'FAILED',
    'DISPOSED',
  ]);
  assert.deepEqual(REPOSITORY_ROLES, ['NONE', 'WRITER', 'READ_ONLY', 'WAITING', 'RELEASED']);
  assert.deepEqual(TRANSACTION_STATUSES, {
    COMMITTED: 'COMMITTED',
    CRASHED_AFTER_COMMIT: 'CRASHED_AFTER_COMMIT',
    REJECTED: 'REJECTED',
  });
  for (const [key, value] of Object.entries(ERROR_CODES)) assert.equal(key, value);
  for (const code of [
    'WRITER_REQUIRED',
    'WRITER_HELD_BY_OTHER_TAB',
    'WEB_LOCKS_UNAVAILABLE',
    'SCHEMA_TOO_NEW',
    'UPGRADE_BLOCKED',
    'OPEN_FAILED',
    'OPEN_TIMEOUT',
    'BODY_TOO_LARGE',
    'RECORD_TOO_LARGE',
    'LIST_LIMIT',
    'STORAGE_FULL',
    'MIGRATION_FAILED',
    'EXPORT_CHECKSUM_MISMATCH',
  ]) {
    assert.equal(ERROR_CODES[code], code);
  }
});

/* -------------------------------------------------------------------------- */
/* Open, schema creation and migration                                        */
/* -------------------------------------------------------------------------- */

test('fresh open creates schema v2, documented stores and meta markers', async () => {
  const adapter = createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  assert.equal(repository.state, 'CLOSED');
  assert.equal(repository.role, 'NONE');

  const opened = await repository.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.state, 'READY');
  assert.equal(opened.role, 'NONE');
  assert.equal(opened.code, null);
  assert.equal(opened.schemaVersion, 2);
  assert.equal(repository.state, 'READY');
  assert.equal(repository.role, 'NONE');
  assert.equal(repository.reason, null);
  assert.equal(repository.schemaVersion, 2);
  assert.equal(repository.dbName, DB_NAME);
  assert.equal(repository.lockName, WRITER_LOCK_NAME);

  const snapshot = repository.status();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.deepEqual(snapshot, {
    state: 'READY',
    role: 'NONE',
    reason: null,
    schemaVersion: 2,
    targetSchemaVersion: 2,
    format: LOCAL_FORMAT,
    dbName: DB_NAME,
    lockName: WRITER_LOCK_NAME,
    migration: null,
  });

  // Every documented store exists and starts empty (meta holds only markers).
  for (const storeName of STORE_NAMES) {
    if (storeName === 'meta') continue;
    assert.deepEqual(await repository.getAll(storeName), [], `${storeName} should be empty`);
  }
  assert.deepEqual(
    (await repository.getAll('meta')).map((row) => row.key).sort(),
    ['format', 'migrations', 'schema'],
  );
  assert.deepEqual(await repository.get('meta', 'format'), {
    key: 'format',
    format: LOCAL_FORMAT,
  });
  assert.deepEqual(await repository.get('meta', 'schema'), { key: 'schema', schemaVersion: 2 });
  assert.deepEqual(await repository.get('meta', 'migrations'), {
    key: 'migrations',
    entries: [{ fromVersion: 0, toVersion: 2, steps: [1, 2] }],
  });

  // Calling open again is idempotent and adds no migration rows.
  const reopened = await repository.open();
  assert.equal(reopened.ok, true);
  assert.equal(reopened.schemaVersion, 2);
  assert.equal((await repository.get('meta', 'migrations')).entries.length, 1);

  await repository.dispose();
});

test('close and reopen preserve rows without rerunning schema steps', async () => {
  const adapter = createMemoryStorageAdapter();
  const { repository } = await openWriter(adapter);
  const put = await repository.put('settings', {
    playerId: 'player-1',
    body: { units: 'SI', keys: { brake: 'Space' } },
  });
  assert.equal(put.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(put.committed, true);
  assert.equal(put.durable, true);
  assert.equal(put.value, 'player-1');

  const closed = await repository.close();
  assert.equal(closed.ok, true);
  assert.equal(repository.state, 'CLOSED');
  assert.equal(repository.role, 'NONE');

  const second = createPersistenceRepository({ adapter });
  const opened = await second.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.schemaVersion, 2);
  assert.deepEqual(await second.get('settings', 'player-1'), {
    playerId: 'player-1',
    body: { units: 'SI', keys: { brake: 'Space' } },
  });
  assert.deepEqual((await second.get('meta', 'migrations')).entries, [
    { fromVersion: 0, toVersion: 2, steps: [1, 2] },
  ]);
  assert.equal(second.role, 'NONE');
  await second.dispose();
});

test('schema step 2 upgrades a v1 database without rewriting rows and adds new indexes/store', async () => {
  const adapter = createMemoryStorageAdapter();
  const v1Rows = {
    profiles: [{ versionId: 'v1', profileId: 'profile-1', body: { checksum: 'abc' } }],
    profileActivations: [{ profileId: 'profile-1', versionId: 'v1', sequence: 1 }],
    segments: [
      { recordId: 'seg-open', sessionId: 's-1', status: 'OPEN', body: { n: 1 } },
      { recordId: 'seg-sealed', sessionId: 's-2', status: 'SEALED', body: { n: 2 } },
    ],
    scenarios: [{ recordId: 'sc-1', sessionId: 's-1', body: { name: 'STOP' } }],
    progress: [
      { recordId: 'prog-1', sessionId: 's-1', status: 'ACTIVE', body: { xp: 10 } },
      { recordId: 'prog-2', sessionId: 's-2', status: 'ARCHIVED', body: { xp: 20 } },
    ],
    settings: [{ playerId: 'player-1', body: { quality: 2 } }],
  };
  await createV1Database(adapter, { rows: v1Rows });
  const expectedRows = canonicalClone(v1Rows);

  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.schemaVersion, 2);

  for (const [storeName, rows] of Object.entries(expectedRows)) {
    const stored = await repository.getAll(storeName);
    assertCanonicalEqual(stored, rows, `${storeName} rows should be preserved verbatim`);
  }
  assert.deepEqual(await repository.get('meta', 'schema'), { key: 'schema', schemaVersion: 2 });
  assert.deepEqual(await repository.get('meta', 'migrations'), {
    key: 'migrations',
    entries: [
      { fromVersion: 0, toVersion: 1, steps: [1] },
      { fromVersion: 1, toVersion: 2, steps: [2] },
    ],
  });

  // New step-2 indexes index existing rows without rewriting them.
  const openSegments = await repository.getAll('segments', { index: 'byStatus', key: 'OPEN' });
  assertCanonicalEqual(openSegments, [expectedRows.segments[0]]);
  const sealedSegments = await repository.getAll('segments', { index: 'byStatus', key: 'SEALED' });
  assertCanonicalEqual(sealedSegments, [expectedRows.segments[1]]);
  const activeProgress = await repository.getAll('progress', {
    index: 'byStatus',
    key: 'ACTIVE',
  });
  assertCanonicalEqual(activeProgress, [expectedRows.progress[0]]);

  // Step 1 indexes still work.
  assertCanonicalEqual(
    await repository.getAll('profiles', { index: 'byProfile', key: 'profile-1' }),
    expectedRows.profiles,
  );
  assertCanonicalEqual(
    await repository.getAll('segments', { index: 'bySession', key: 's-2' }),
    [expectedRows.segments[1]],
  );

  // The checkpoints store is created and usable.
  assert.deepEqual(await repository.getAll('checkpoints'), []);
  await repository.claim();
  const cp = await repository.put('checkpoints', {
    checkpointId: 'cp-1',
    sessionId: 's-1',
    generation: 7,
    body: { tick: 1800 },
  });
  assert.equal(cp.status, TRANSACTION_STATUSES.COMMITTED);
  assert.deepEqual(
    await repository.getAll('checkpoints', { index: 'byGeneration', key: 7 }),
    [{ checkpointId: 'cp-1', sessionId: 's-1', generation: 7, body: { tick: 1800 } }],
  );
  await repository.dispose();
});

test('newer database version is refused as SCHEMA_TOO_NEW without destructive open', async () => {
  const adapter = createMemoryStorageAdapter();
  const future = await adapter.openDatabase({
    name: DB_NAME,
    version: 3,
    onUpgrade: async (ctx) => {
      ctx.createObjectStore('futureStore', { keyPath: 'id' });
      await ctx.put('futureStore', { id: 'future-1', body: { kept: true } });
    },
  });
  future.close();

  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, false);
  assert.equal(opened.state, 'FAILED');
  assert.equal(opened.code, 'SCHEMA_TOO_NEW');
  assert.equal(repository.state, 'FAILED');
  assert.equal(repository.reason, 'SCHEMA_TOO_NEW');
  assert.equal(repository.schemaVersion, null);
  assert.equal(opened.migration, null);

  const read = repository.get('settings', 'p');
  await assert.rejects(read, (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'SCHEMA_TOO_NEW');
    return true;
  });
  const write = await repository.put('settings', { playerId: 'p' });
  assert.equal(write.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(write.code, 'SCHEMA_TOO_NEW');

  // Nothing destructive happened: the v3 database and its row are intact.
  const verify = await adapter.openDatabase({ name: DB_NAME, version: 3, onUpgrade() {} });
  assert.equal(verify.version, 3);
  const rows = await verify.runTransaction(['futureStore'], 'readonly', (tx) => tx.getAll('futureStore'));
  assert.deepEqual(rows, [{ id: 'future-1', body: { kept: true } }]);
  verify.close();
  await repository.dispose();
});

test('blocked upgrade reports BLOCKED_UPGRADE and succeeds after retryBlockedUpgrade', async () => {
  const adapter = createMemoryStorageAdapter();
  const v1Connection = await createV1Database(adapter, {
    rows: { settings: [{ playerId: 'p1', body: { v: 1 } }] },
    connection: true,
  });

  const repository = createPersistenceRepository({ adapter });
  const blocked = await repository.open();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, 'BLOCKED_UPGRADE');
  assert.equal(blocked.code, 'UPGRADE_BLOCKED');
  assert.equal(repository.state, 'BLOCKED_UPGRADE');
  assert.equal(repository.reason, 'UPGRADE_BLOCKED');
  assert.equal(repository.migration, null);

  // Calling open while blocked reports the same state; nothing changed yet.
  const stillBlocked = await repository.open();
  assert.equal(stillBlocked.state, 'BLOCKED_UPGRADE');
  assert.equal(stillBlocked.code, 'UPGRADE_BLOCKED');
  assert.equal(v1Connection.version, 1);
  const sourceRows = await v1Connection.runTransaction(['settings'], 'readonly', (tx) =>
    tx.getAll('settings'),
  );
  assert.deepEqual(sourceRows, [{ playerId: 'p1', body: { v: 1 } }]);

  v1Connection.close();
  const retried = await repository.retryBlockedUpgrade();
  assert.equal(retried.ok, true);
  assert.equal(retried.state, 'READY');
  assert.equal(retried.schemaVersion, 2);
  assert.equal(repository.reason, null);
  assert.deepEqual(await repository.get('settings', 'p1'), { playerId: 'p1', body: { v: 1 } });
  assert.deepEqual((await repository.get('meta', 'migrations')).entries, [
    { fromVersion: 0, toVersion: 1, steps: [1] },
    { fromVersion: 1, toVersion: 2, steps: [2] },
  ]);
  assert.equal((await repository.claim()).role, 'WRITER');
  await repository.dispose();
});

test('versionchange releases writer lock, closes connection and enters RELEASED_FOR_UPGRADE', async () => {
  const adapter = createMemoryStorageAdapter();
  const { repository } = await openWriter(adapter);
  await repository.put('settings', { playerId: 'p1', body: { a: 1 } });

  // Another tab requests a newer schema version -> versionchange notification.
  const newer = await adapter.openDatabase({ name: DB_NAME, version: 3, onUpgrade() {} });
  assert.equal(repository.state, 'RELEASED_FOR_UPGRADE');
  assert.equal(repository.role, 'RELEASED');
  assert.equal(repository.reason, 'VERSION_CHANGE');
  assert.equal(repository.status().schemaVersion, null);

  const write = await repository.put('settings', { playerId: 'p2', body: { a: 2 } });
  assert.equal(write.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(write.code, 'VERSION_CHANGE');
  await assert.rejects(repository.get('settings', 'p1'), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'VERSION_CHANGE');
    return true;
  });

  // Writer lock was released by the versionchange handler.
  let lockAvailable = false;
  await adapter.locks.request(WRITER_LOCK_NAME, { ifAvailable: true }, (lock) => {
    lockAvailable = Boolean(lock);
  });
  assert.equal(lockAvailable, true);

  newer.close();
  const reopened = await repository.open();
  assert.equal(reopened.ok, false);
  assert.equal(reopened.code, 'VERSION_CHANGE');
  await repository.dispose();
  assert.equal(repository.state, 'DISPOSED');
});

test('fresh schema creation failure leaves no partial database and retry succeeds', async () => {
  const adapter = createMemoryStorageAdapter();
  const failing = adapterFailingSchemaUpgrade(adapter, 'byGeneration');
  const repository = createPersistenceRepository({ adapter: failing });
  const failed = await repository.open();
  assert.equal(failed.ok, false);
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.code, 'MIGRATION_FAILED');
  assert.equal(failed.migration.sourceVersion, 0);
  assert.equal(failed.migration.targetVersion, 2);
  assert.equal(failed.migration.untouched, true);
  assert.equal(failed.migration.export, null);
  assert.equal(repository.migration.untouched, true);

  // The in-memory database was rolled back and never published: a healthy
  // attempt creates the schema from scratch without stale objects.
  const healthy = createPersistenceRepository({ adapter });
  const opened = await healthy.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.schemaVersion, 2);
  assert.deepEqual((await healthy.getAll('meta')).map((row) => row.key).sort(), [
    'format',
    'migrations',
    'schema',
  ]);
  assert.deepEqual((await healthy.get('meta', 'migrations')).entries, [
    { fromVersion: 0, toVersion: 2, steps: [1, 2] },
  ]);
  await healthy.dispose();
});

/* -------------------------------------------------------------------------- */
/* Single writer and roles                                                    */
/* -------------------------------------------------------------------------- */

test('only the claimed writer can write; a second tab is READ_ONLY with WRITER_REQUIRED', async () => {
  const adapter = createMemoryStorageAdapter();
  const tabA = createPersistenceRepository({ adapter });
  const tabB = createPersistenceRepository({ adapter });
  assert.equal((await tabA.open()).state, 'READY');
  assert.equal((await tabB.open()).state, 'READY');
  assert.equal(tabA.role, 'NONE');
  assert.equal(tabB.role, 'NONE');

  // Reads work without the writer role, writes require it.
  assert.equal(await tabA.get('settings', 'p1'), undefined);
  const unclaimedWrite = await tabA.put('settings', { playerId: 'p1' });
  assert.equal(unclaimedWrite.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(unclaimedWrite.code, 'WRITER_REQUIRED');

  const claimA = await tabA.claim();
  assert.equal(claimA.ok, true);
  assert.equal(claimA.role, 'WRITER');
  assert.equal(tabA.role, 'WRITER');

  const claimB = await tabB.claim();
  assert.equal(claimB.ok, false);
  assert.equal(claimB.role, 'READ_ONLY');
  assert.equal(claimB.code, 'WRITER_HELD_BY_OTHER_TAB');
  assert.equal(tabB.role, 'READ_ONLY');
  assert.equal(tabB.reason, 'WRITER_HELD_BY_OTHER_TAB');

  const writeB = await tabB.put('settings', { playerId: 'p1' });
  assert.equal(writeB.ok, false);
  assert.equal(writeB.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(writeB.code, 'WRITER_REQUIRED');
  assert.equal(writeB.committed, false);
  assert.equal(writeB.durable, false);

  const txB = await tabB.runTransaction({
    stores: ['settings'],
    mode: 'readwrite',
    execute: (tx) => tx.put('settings', { playerId: 'p1' }),
  });
  assert.equal(txB.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(txB.code, 'WRITER_REQUIRED');

  // Second tab can still read through transactions.
  const readTxB = await tabB.runTransaction({
    stores: ['settings'],
    mode: 'readonly',
    execute: (tx) => tx.getAll('settings'),
  });
  assert.equal(readTxB.status, TRANSACTION_STATUSES.COMMITTED);
  assert.deepEqual(readTxB.value, []);
  assert.equal(await tabB.get('settings', 'p1'), undefined);

  const writeA = await tabA.put('settings', { playerId: 'p1', body: { value: 1 } });
  assert.equal(writeA.status, TRANSACTION_STATUSES.COMMITTED);
  assert.deepEqual(await tabB.get('settings', 'p1'), {
    playerId: 'p1',
    body: { value: 1 },
  });

  await tabA.dispose();
  await tabB.dispose();
});

test('wait queues as WAITING and transfers writer authority after explicit release or close', async () => {
  const adapter = createMemoryStorageAdapter();
  const tabA = createPersistenceRepository({ adapter });
  const tabB = createPersistenceRepository({ adapter });
  await tabA.open();
  await tabB.open();
  await tabA.claim();

  let waitSettled = false;
  const waiting = tabB.wait().then((result) => {
    waitSettled = true;
    return result;
  });
  assert.equal(tabB.role, 'WAITING');
  assert.equal(waitSettled, false);
  // Claim while queued does not bypass the wait.
  const claimWhileWaiting = await tabB.claim();
  assert.equal(claimWhileWaiting.ok, false);
  assert.equal(claimWhileWaiting.role, 'WAITING');

  const released = await tabA.releaseWriter();
  assert.equal(released.ok, true);
  assert.equal(released.role, 'RELEASED');
  assert.equal(tabA.role, 'RELEASED');

  const acquired = await waiting;
  assert.equal(acquired.ok, true);
  assert.equal(acquired.role, 'WRITER');
  assert.equal(tabB.role, 'WRITER');
  assert.equal(waitSettled, true);
  assert.equal((await tabB.put('settings', { playerId: 'p2' })).status, TRANSACTION_STATUSES.COMMITTED);

  // The released tab is now read-only until it explicitly waits again.
  const writeA = await tabA.put('settings', { playerId: 'p1' });
  assert.equal(writeA.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(writeA.code, 'WRITER_REQUIRED');
  const claimA = await tabA.claim();
  assert.equal(claimA.role, 'READ_ONLY');
  assert.equal(claimA.code, 'WRITER_HELD_BY_OTHER_TAB');

  // Closing the writer tab releases the lock for an explicit wait transfer.
  const closeB = await tabB.close();
  assert.equal(closeB.state, 'CLOSED');
  const acquiredByA = await tabA.wait();
  assert.equal(acquiredByA.ok, true);
  assert.equal(acquiredByA.role, 'WRITER');
  assert.equal(tabA.role, 'WRITER');

  await tabA.dispose();
  await tabB.dispose();
});

test('missing Web Locks fails closed with WEB_LOCKS_UNAVAILABLE and never falls back to writing', async () => {
  const adapter = createMemoryStorageAdapter({ locks: null });
  assert.equal(adapter.locks, null);
  const repository = createPersistenceRepository({ adapter });
  assert.equal((await repository.open()).state, 'READY');

  const claim = await repository.claim();
  assert.equal(claim.ok, false);
  assert.equal(claim.role, 'READ_ONLY');
  assert.equal(claim.code, 'WEB_LOCKS_UNAVAILABLE');
  assert.equal(repository.role, 'READ_ONLY');
  assert.equal(repository.reason, 'WEB_LOCKS_UNAVAILABLE');

  const write = await repository.put('settings', { playerId: 'p1' });
  assert.equal(write.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(write.code, 'WRITER_REQUIRED');

  const wait = await repository.wait();
  assert.equal(wait.ok, false);
  assert.equal(wait.role, 'READ_ONLY');
  assert.equal(wait.code, 'WEB_LOCKS_UNAVAILABLE');
  assert.equal(repository.role, 'READ_ONLY');
  assert.equal(await repository.get('settings', 'p1'), undefined);
  await repository.dispose();

  // A lock manager whose request throws is also refused fail-closed.
  const throwingAdapter = {
    ...createMemoryStorageAdapter(),
    locks: {
      request() {
        throw new Error('locks unavailable');
      },
    },
  };
  const second = createPersistenceRepository({ adapter: throwingAdapter });
  await second.open();
  const secondClaim = await second.claim();
  assert.equal(secondClaim.ok, false);
  assert.equal(secondClaim.role, 'READ_ONLY');
  assert.equal(secondClaim.code, 'WEB_LOCKS_UNAVAILABLE');
  assert.equal((await second.put('settings', { playerId: 'p1' })).code, 'WRITER_REQUIRED');
  await second.dispose();
});

test('browser adapter fails closed without DOM when IndexedDB/locks are absent', async () => {
  const adapter = createIndexedDbAdapter({
    indexedDB: null,
    locks: null,
    IDBKeyRange: undefined,
  });
  assert.equal(adapter.kind, 'indexeddb');
  assert.equal(adapter.locks, null);
  await assert.rejects(
    adapter.openDatabase({ name: DB_NAME, version: SCHEMA_VERSION, timeoutMs: 0, onUpgrade() {} }),
    (error) => {
      assert.ok(error instanceof PersistenceError);
      assert.equal(error.code, 'OPEN_FAILED');
      return true;
    },
  );

  const lockManager = createMemoryLockManager();
  const withLocks = createIndexedDbAdapter({ locks: lockManager });
  assert.equal(withLocks.locks, lockManager);

  // IndexedDB VersionError maps to SCHEMA_TOO_NEW without DOM.
  const versionErrorFactory = {
    open() {
      const request = {};
      Promise.resolve().then(() => {
        request.error = { name: 'VersionError' };
        request.onerror();
      });
      return request;
    },
  };
  const versionErrorAdapter = createIndexedDbAdapter({
    indexedDB: versionErrorFactory,
    locks: lockManager,
  });
  await assert.rejects(
    versionErrorAdapter.openDatabase({
      name: DB_NAME,
      version: SCHEMA_VERSION,
      timeoutMs: 0,
      onUpgrade() {},
    }),
    (error) => {
      assert.ok(error instanceof PersistenceError);
      assert.equal(error.code, 'SCHEMA_TOO_NEW');
      return true;
    },
  );

  // A blocked upgrade event maps to UPGRADE_BLOCKED.
  const blockedFactory = {
    open() {
      const request = {};
      Promise.resolve().then(() => {
        if (typeof request.onblocked === 'function') request.onblocked();
      });
      return request;
    },
  };
  const blockedAdapter = createIndexedDbAdapter({
    indexedDB: blockedFactory,
    locks: lockManager,
  });
  await assert.rejects(
    blockedAdapter.openDatabase({
      name: DB_NAME,
      version: SCHEMA_VERSION,
      timeoutMs: 0,
      onUpgrade() {},
    }),
    (error) => {
      assert.ok(error instanceof PersistenceError);
      assert.equal(error.code, 'UPGRADE_BLOCKED');
      return true;
    },
  );
});

/* -------------------------------------------------------------------------- */
/* Open failures and closed lifecycle                                         */
/* -------------------------------------------------------------------------- */

test('open errors map to FAILED with OPEN_FAILED or OPEN_TIMEOUT', async () => {
  const timeoutAdapter = {
    openDatabase() {
      throw new PersistenceError('OPEN_TIMEOUT', 'timed out');
    },
  };
  const timeoutRepo = createPersistenceRepository({ adapter: timeoutAdapter });
  const timedOut = await timeoutRepo.open();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.state, 'FAILED');
  assert.equal(timedOut.code, 'OPEN_TIMEOUT');
  assert.equal(timeoutRepo.reason, 'OPEN_TIMEOUT');
  assert.equal(timeoutRepo.schemaVersion, null);

  const brokenAdapter = {
    openDatabase() {
      throw new Error('disk on fire');
    },
  };
  const brokenRepo = createPersistenceRepository({ adapter: brokenAdapter });
  const broken = await brokenRepo.open();
  assert.equal(broken.ok, false);
  assert.equal(broken.state, 'FAILED');
  assert.equal(broken.code, 'OPEN_FAILED');
  assert.equal(broken.message, 'disk on fire');
  const brokenWrite = await brokenRepo.put('settings', { playerId: 'p' });
  assert.equal(brokenWrite.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(brokenWrite.code, 'OPEN_FAILED');
});

test('closed and disposed repositories reject operations with closed codes', async () => {
  const adapter = createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  assert.equal(repository.state, 'CLOSED');
  assert.equal((await repository.put('settings', { playerId: 'p' })).code, 'CLOSED');
  await assert.rejects(repository.get('settings', 'p'), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'CLOSED');
    return true;
  });
  const closedClaim = await repository.claim();
  assert.equal(closedClaim.ok, false);
  assert.equal(closedClaim.code, 'CLOSED');
  const closedWait = await repository.wait();
  assert.equal(closedWait.ok, false);
  assert.equal(closedWait.code, 'CLOSED');

  const opened = await repository.open();
  assert.equal(opened.ok, true);
  await repository.claim();
  assert.equal((await repository.close()).state, 'CLOSED');
  assert.equal((await repository.close()).state, 'CLOSED');
  assert.equal((await repository.open()).ok, true);
  assert.equal((await repository.claim()).role, 'WRITER');

  const disposed = await repository.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(repository.state, 'DISPOSED');
  assert.equal(repository.role, 'NONE');
  assert.equal((await repository.dispose()).state, 'DISPOSED');
  assert.equal((await repository.open()).ok, false);
  assert.equal((await repository.open()).code, 'DISPOSED');
  assert.equal((await repository.put('settings', { playerId: 'p' })).code, 'DISPOSED');
  await assert.rejects(repository.get('settings', 'p'), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'DISPOSED');
    return true;
  });
  const tx = await repository.runTransaction({
    stores: ['settings'],
    mode: 'readonly',
    execute: (tx) => tx.getAll('settings'),
  });
  assert.equal(tx.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(tx.code, 'DISPOSED');
});

/* -------------------------------------------------------------------------- */
/* Record validation and limits                                               */
/* -------------------------------------------------------------------------- */

test('validateRecord accepts plain JSON records and measures canonical bytes', () => {
  const record = {
    playerId: 'p1',
    body: { text: 'héllo 世界 😀', nested: [1, -0, null, true] },
  };
  const snapshot = canonicalClone(record);
  const result = validateRecord('settings', record);
  assert.equal(result.ok, true);
  assert.equal(result.store, 'settings');
  assert.equal(result.key, 'p1');
  assert.equal(result.depth, 3);
  assert.equal(result.entries, 8);
  assert.equal(result.bytes, Buffer.byteLength(canonicalJSON(record), 'utf8'));
  assert.equal(result.bodyBytes, Buffer.byteLength(canonicalJSON(record.body), 'utf8'));
  assertCanonicalEqual(record, snapshot);

  // No body property: the whole record is the body budget.
  const flat = validateRecord('settings', { playerId: 'p2', flag: true });
  assert.equal(flat.ok, true);
  assert.equal(flat.bytes, flat.bodyBytes);
  assert.equal(flat.depth, 1);
});

test('validateRecord rejects invalid records with closed codes and reasons', () => {
  assert.equal(validateRecord('missing', {}).code, 'INVALID_STORE');
  assert.deepEqual(
    [validateRecord('settings', null).code, validateRecord('settings', null).reason],
    ['INVALID_RECORD', 'NOT_PLAIN_OBJECT'],
  );
  assert.equal(validateRecord('settings', []).code, 'INVALID_RECORD');
  class Box {}
  assert.equal(validateRecord('settings', new Box()).code, 'INVALID_RECORD');

  const missingKey = validateRecord('settings', { body: {} });
  assert.equal(missingKey.code, 'INVALID_RECORD');
  assert.equal(missingKey.reason, 'MISSING_KEY');

  for (const badKey of ['', Number.NaN, true, {}, null]) {
    const invalid = validateRecord('settings', { playerId: badKey });
    assert.equal(invalid.code, 'INVALID_RECORD');
    assert.equal(invalid.reason, 'INVALID_KEY');
  }

  for (const badNumber of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const invalid = validateRecord('settings', { playerId: 'p', body: { badNumber } });
    assert.equal(invalid.code, 'INVALID_RECORD');
    assert.equal(invalid.reason, 'NON_FINITE_NUMBER');
  }

  const sparse = [];
  sparse[1] = 'x';
  const sparseResult = validateRecord('settings', { playerId: 'p', body: { sparse } });
  assert.equal(sparseResult.code, 'INVALID_RECORD');
  assert.equal(sparseResult.reason, 'SPARSE_ARRAY');

  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicResult = validateRecord('settings', { playerId: 'p', body: cyclic });
  assert.equal(cyclicResult.code, 'INVALID_RECORD');
  assert.equal(cyclicResult.reason, 'CYCLIC_REFERENCE');

  for (const dangerous of ['__proto__', 'constructor', 'prototype']) {
    const record = { playerId: 'p', body: {} };
    Object.defineProperty(record.body, dangerous, {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const invalid = validateRecord('settings', record);
    assert.equal(invalid.code, 'INVALID_RECORD');
    assert.equal(invalid.reason, 'DANGEROUS_KEY');
  }

  class Custom {}
  for (const value of [() => 1, undefined, Symbol('s'), 1n, new Set([1]), new Map(), new Custom()]) {
    const invalid = validateRecord('settings', { playerId: 'p', body: { value } });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_RECORD');
    assert.ok(['UNSUPPORTED_VALUE', 'NON_PLAIN_OBJECT'].includes(invalid.reason));
  }

  const hidden = {};
  Object.defineProperty(hidden, 'secret', { value: 1, enumerable: false });
  const hiddenResult = validateRecord('settings', { playerId: 'p', body: hidden });
  assert.equal(hiddenResult.code, 'INVALID_RECORD');
  assert.equal(hiddenResult.reason, 'UNSUPPORTED_VALUE');
});

test('validateRecord enforces depth, entries, body and record size limits without truncation', () => {
  const depth24 = validateRecord('settings', recordWithDepth(24));
  assert.equal(depth24.ok, true);
  assert.equal(depth24.depth, 24);
  const depth25 = validateRecord('settings', recordWithDepth(25));
  assert.equal(depth25.ok, false);
  assert.equal(depth25.code, 'DEPTH_EXCEEDED');
  assert.equal(depth25.details.limit, RECORD_LIMITS.maxDepth);

  const maxEntriesRecord = { playerId: 'p', items: new Array(19998).fill(0) };
  const acceptedEntries = validateRecord('settings', maxEntriesRecord);
  assert.equal(acceptedEntries.ok, true);
  assert.equal(acceptedEntries.entries, 20000);
  const overEntriesRecord = { playerId: 'p', items: new Array(19999).fill(0) };
  const rejectedEntries = validateRecord('settings', overEntriesRecord);
  assert.equal(rejectedEntries.ok, false);
  assert.equal(rejectedEntries.code, 'ENTRY_LIMIT');
  assert.equal(rejectedEntries.details.limit, RECORD_LIMITS.maxEntries);

  const underBody = validateRecord('settings', {
    playerId: 'p',
    body: { data: 'x'.repeat(100000) },
  });
  assert.equal(underBody.ok, true);
  assert.ok(underBody.bodyBytes <= RECORD_LIMITS.maxBodyBytes);
  assert.ok(underBody.bytes <= RECORD_LIMITS.maxRecordBytes);

  const overBody = validateRecord('settings', {
    playerId: 'p',
    body: { data: 'x'.repeat(RECORD_LIMITS.maxBodyBytes) },
  });
  assert.equal(overBody.ok, false);
  assert.equal(overBody.code, 'BODY_TOO_LARGE');
  assert.equal(overBody.details.limit, RECORD_LIMITS.maxBodyBytes);
  assert.ok(overBody.details.bytes > RECORD_LIMITS.maxBodyBytes);
  assert.equal('value' in overBody, false);

  const overRecord = validateRecord('settings', {
    playerId: 'p',
    body: { ok: true },
    extra: 'x'.repeat(RECORD_LIMITS.maxRecordBytes),
  });
  assert.equal(overRecord.ok, false);
  assert.equal(overRecord.code, 'RECORD_TOO_LARGE');
  assert.equal(overRecord.details.limit, RECORD_LIMITS.maxRecordBytes);
  assert.ok(overRecord.details.bytes > RECORD_LIMITS.maxRecordBytes);
});

test('repository refuses invalid and oversized records with reasons, never truncating stored rows', async () => {
  const { repository } = await openWriter();
  const original = {
    playerId: 'p1',
    body: { name: 'original', items: [1, 2, 3] },
  };
  assert.equal((await repository.put('settings', original)).status, TRANSACTION_STATUSES.COMMITTED);

  // Mutating the caller's object after put does not change the stored row.
  original.body.name = 'mutated-locally';
  assert.deepEqual(await repository.get('settings', 'p1'), {
    playerId: 'p1',
    body: { name: 'original', items: [1, 2, 3] },
  });

  const oversizedBody = await repository.put('settings', {
    playerId: 'p1',
    body: { data: 'x'.repeat(RECORD_LIMITS.maxBodyBytes) },
  });
  assert.equal(oversizedBody.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(oversizedBody.code, 'BODY_TOO_LARGE');
  assert.equal(oversizedBody.details.reason, 'BODY_TOO_LARGE');
  assert.equal(oversizedBody.committed, false);
  assert.equal(oversizedBody.durable, false);

  const oversizedRecord = await repository.put('settings', {
    playerId: 'p1',
    body: { ok: true },
    extra: 'x'.repeat(RECORD_LIMITS.maxRecordBytes),
  });
  assert.equal(oversizedRecord.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(oversizedRecord.code, 'RECORD_TOO_LARGE');
  assert.equal(oversizedRecord.details.reason, 'RECORD_TOO_LARGE');

  const invalid = await repository.put('settings', { playerId: 'p1', bad: Number.NaN });
  assert.equal(invalid.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(invalid.code, 'INVALID_RECORD');
  assert.equal(invalid.details.reason, 'NON_FINITE_NUMBER');

  const missingKey = await repository.put('settings', { body: { a: 1 } });
  assert.equal(missingKey.code, 'INVALID_RECORD');
  assert.equal(missingKey.details.reason, 'MISSING_KEY');

  const unknownStore = await repository.put('not-a-store', { id: 1 });
  assert.equal(unknownStore.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(unknownStore.code, 'INVALID_STORE');

  // Oversized/invalid writes never replaced or truncated the prior row.
  assert.deepEqual(await repository.get('settings', 'p1'), {
    playerId: 'p1',
    body: { name: 'original', items: [1, 2, 3] },
  });

  // Invalid new rows were not stored at all.
  const newInvalid = await repository.put('settings', {
    playerId: 'p2',
    body: { value: undefined },
  });
  assert.equal(newInvalid.code, 'INVALID_RECORD');
  assert.equal(await repository.get('settings', 'p2'), undefined);

  // Under-limit larger rows are accepted intact.
  const bigButValid = await repository.put('settings', {
    playerId: 'p3',
    body: { data: 'y'.repeat(100000) },
  });
  assert.equal(bigButValid.status, TRANSACTION_STATUSES.COMMITTED);
  const storedBig = await repository.get('settings', 'p3');
  assert.equal(storedBig.body.data.length, 100000);
});

/* -------------------------------------------------------------------------- */
/* Transactions, crash injection and error mapping                            */
/* -------------------------------------------------------------------------- */

test('multi-store transactions commit atomically and reject without partial writes', async () => {
  const { repository } = await openWriter();

  const committed = await repository.runTransaction({
    stores: ['profiles', 'settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v1', profileId: 'p1', body: { a: 1 } });
      await tx.put('settings', { playerId: 'p1', body: { b: 2 } });
      return { written: 2 };
    },
  });
  assert.equal(committed.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(committed.ok, true);
  assert.equal(committed.code, null);
  assert.equal(committed.committed, true);
  assert.equal(committed.durable, true);
  assert.equal(committed.rolledBack, false);
  assert.deepEqual(committed.value, { written: 2 });
  assert.deepEqual(await repository.get('profiles', 'v1'), {
    versionId: 'v1',
    profileId: 'p1',
    body: { a: 1 },
  });
  assert.deepEqual(await repository.get('settings', 'p1'), {
    playerId: 'p1',
    body: { b: 2 },
  });

  // Executor throw after writes aborts the whole transaction.
  const thrown = await repository.runTransaction({
    stores: ['profiles', 'settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v2', profileId: 'p1', body: { a: 9 } });
      await tx.put('settings', { playerId: 'p2', body: { b: 9 } });
      throw new Error('executor failed');
    },
  });
  assert.equal(thrown.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(thrown.code, 'TRANSACTION_FAILED');
  assert.equal(thrown.committed, false);
  assert.equal(thrown.durable, false);
  assert.equal(thrown.rolledBack, true);
  assert.equal(thrown.message, 'executor failed');
  assert.equal(await repository.get('profiles', 'v2'), undefined);
  assert.equal(await repository.get('settings', 'p2'), undefined);
  assert.deepEqual(await repository.get('profiles', 'v1'), {
    versionId: 'v1',
    profileId: 'p1',
    body: { a: 1 },
  });

  // Closed errors thrown by the executor keep their code and roll back.
  const closedError = await repository.runTransaction({
    stores: ['profiles', 'settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('settings', { playerId: 'p3', body: { b: 3 } });
      throw new PersistenceError('STORAGE_FULL', 'no space');
    },
  });
  assert.equal(closedError.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(closedError.code, 'STORAGE_FULL');
  assert.equal(await repository.get('settings', 'p3'), undefined);

  // A validation failure on a later write rolls back the earlier write.
  const invalidLater = await repository.runTransaction({
    stores: ['profiles', 'settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('settings', { playerId: 'p4', body: { b: 4 } });
      await tx.put('profiles', {
        versionId: 'v4',
        profileId: 'p1',
        body: { data: 'x'.repeat(RECORD_LIMITS.maxBodyBytes) },
      });
      return 'unreachable';
    },
  });
  assert.equal(invalidLater.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(invalidLater.code, 'BODY_TOO_LARGE');
  assert.equal(await repository.get('settings', 'p4'), undefined);
  assert.equal(await repository.get('profiles', 'v4'), undefined);
});

test('transaction crash injection: beforeCommit rolls back, afterCommit leaves rows durable', async () => {
  const { repository } = await openWriter();

  const before = await repository.runTransaction({
    stores: ['profiles', 'profileActivations'],
    mode: 'readwrite',
    crashAt: 'beforeCommit',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v1', profileId: 'p1', body: { a: 1 } });
      await tx.put('profileActivations', { profileId: 'p1', versionId: 'v1', sequence: 1 });
      return 'should-not-commit';
    },
  });
  assert.equal(before.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(before.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(before.committed, false);
  assert.equal(before.durable, false);
  assert.equal(before.rolledBack, true);
  assert.equal(before.value, undefined);
  assert.equal(await repository.get('profiles', 'v1'), undefined);
  assert.equal(await repository.get('profileActivations', 'p1'), undefined);

  const after = await repository.runTransaction({
    stores: ['profiles', 'profileActivations'],
    mode: 'readwrite',
    crashAt: 'afterCommit',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v2', profileId: 'p1', body: { a: 2 } });
      await tx.put('profileActivations', { profileId: 'p1', versionId: 'v2', sequence: 2 });
      return 'committed';
    },
  });
  assert.equal(after.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.equal(after.code, 'CRASHED_AFTER_COMMIT');
  assert.equal(after.committed, true);
  assert.equal(after.durable, true);
  assert.equal(after.rolledBack, false);
  assert.equal(after.value, 'committed');

  // Both rows are present after the modeled death after commit.
  assert.deepEqual(await repository.get('profiles', 'v2'), {
    versionId: 'v2',
    profileId: 'p1',
    body: { a: 2 },
  });
  assert.deepEqual(await repository.get('profileActivations', 'p1'), {
    profileId: 'p1',
    versionId: 'v2',
    sequence: 2,
  });
});

test('quota exhaustion maps to STORAGE_FULL and rolls back all stores', async () => {
  const baseAdapter = createMemoryStorageAdapter();
  const adapter = adapterWithFailingPut(baseAdapter, (storeName) => storeName === 'settings');
  const { repository } = await openWriter(adapter);

  const result = await repository.runTransaction({
    stores: ['profiles', 'settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v1', profileId: 'p1', body: { ok: true } });
      await tx.put('settings', { playerId: 'p1', body: { quota: 'exceeded' } });
      return 'unreachable';
    },
  });
  assert.equal(result.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(result.code, 'STORAGE_FULL');
  assert.equal(result.committed, false);
  assert.equal(result.durable, false);
  assert.equal(result.rolledBack, true);
  assert.equal(await repository.get('profiles', 'v1'), undefined);
  assert.equal(await repository.get('settings', 'p1'), undefined);
});

test('transaction argument and readonly errors use closed codes', async () => {
  const { repository } = await openWriter();

  const readonlyWrite = await repository.runTransaction({
    stores: ['settings'],
    mode: 'readonly',
    execute: (tx) => tx.put('settings', { playerId: 'p1' }),
  });
  assert.equal(readonlyWrite.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(readonlyWrite.code, 'INVALID_TRANSACTION');

  const readonlyRead = await repository.runTransaction({
    stores: ['settings'],
    mode: 'readonly',
    execute: (tx) => tx.count('settings'),
  });
  assert.equal(readonlyRead.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(readonlyRead.value, 0);

  const outsideStore = await repository.runTransaction({
    stores: ['profiles'],
    mode: 'readwrite',
    execute: (tx) => tx.put('settings', { playerId: 'p1' }),
  });
  assert.equal(outsideStore.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(outsideStore.code, 'INVALID_TRANSACTION');
  assert.equal(outsideStore.details.reason, 'STORE_NOT_IN_TRANSACTION');

  const cases = [
    [repoRun(repository, null), 'INVALID_TRANSACTION'],
    [repoRun(repository, { stores: ['settings'], mode: 'readwrite' }), 'INVALID_TRANSACTION'],
    [
      repoRun(repository, { stores: [], mode: 'readwrite', execute: () => 1 }),
      'INVALID_TRANSACTION',
    ],
    [
      repoRun(repository, {
        stores: ['nope'],
        mode: 'readwrite',
        execute: () => 1,
      }),
      'INVALID_STORE',
    ],
    [
      repoRun(repository, {
        stores: ['settings'],
        mode: 'write',
        execute: () => 1,
      }),
      'INVALID_TRANSACTION',
    ],
    [
      repoRun(repository, {
        stores: ['settings'],
        mode: 'readwrite',
        crashAt: 'midCommit',
        execute: () => 1,
      }),
      'INVALID_TRANSACTION',
    ],
    [
      repoRun(repository, {
        stores: ['settings'],
        mode: 'readonly',
        crashAt: 'afterCommit',
        execute: () => 1,
      }),
      'INVALID_TRANSACTION',
    ],
  ];
  for (const [promise, expectedCode] of cases) {
    const result = await promise;
    assert.equal(result.status, TRANSACTION_STATUSES.REJECTED);
    assert.equal(result.code, expectedCode);
  }
});

function repoRun(repository, options) {
  return repository.runTransaction(options);
}

/* -------------------------------------------------------------------------- */
/* CRUD, indexes and list limits                                              */
/* -------------------------------------------------------------------------- */

test('CRUD helpers delete/clear/count respect roles and closed options', async () => {
  const { repository } = await openWriter();
  await repository.put('settings', { playerId: 'p1', body: { n: 1 } });
  await repository.put('settings', { playerId: 'p2', body: { n: 2 } });
  assert.equal(await repository.count('settings'), 2);
  assert.equal(await repository.count('settings', { key: 'p1' }), 1);
  assert.equal(await repository.count('settings', { key: 'missing' }), 0);

  const removed = await repository.delete('settings', 'p1');
  assert.equal(removed.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(await repository.get('settings', 'p1'), undefined);
  assert.equal(await repository.count('settings'), 1);

  await repository.put('settings', { playerId: 'p3', body: { n: 3 } });
  const cleared = await repository.clear('settings');
  assert.equal(cleared.status, TRANSACTION_STATUSES.COMMITTED);
  assert.deepEqual(await repository.getAll('settings'), []);

  const removeAlias = await repository.put('settings', { playerId: 'p4', body: { n: 4 } });
  assert.equal(removeAlias.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal((await repository.remove('settings', 'p4')).status, TRANSACTION_STATUSES.COMMITTED);

  await assert.rejects(repository.get('unknown', 'x'), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'INVALID_STORE');
    return true;
  });
  await assert.rejects(repository.get('settings', ''), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'INVALID_QUERY');
    assert.equal(error.details.reason, 'INVALID_KEY');
    return true;
  });
});

test('list queries enforce the 512-row cap with LIST_LIMIT and validate query options', async () => {
  const { repository } = await openWriter();
  const put512 = await repository.runTransaction({
    stores: ['settings'],
    mode: 'readwrite',
    execute: async (tx) => {
      for (let i = 0; i < RECORD_LIMITS.maxListRows; i++) {
        await tx.put('settings', { playerId: `p-${String(i).padStart(4, '0')}`, body: { i } });
      }
    },
  });
  assert.equal(put512.status, TRANSACTION_STATUSES.COMMITTED);

  const all = await repository.getAll('settings');
  assert.equal(all.length, 512);
  assert.equal((await repository.list('settings')).length, 512);
  assert.equal(await repository.count('settings'), 512);
  assert.equal(
    (await repository.getAll('settings', { limit: RECORD_LIMITS.maxListRows })).length,
    512,
  );

  await repository.put('settings', { playerId: 'p-9999', body: { i: 9999 } });
  assert.equal(await repository.count('settings'), 513);

  await assert.rejects(repository.getAll('settings'), (error) => {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.code, 'LIST_LIMIT');
    assert.equal(error.details.maxListRows, 512);
    return true;
  });
  await assert.rejects(repository.getAll('settings', { limit: 512 }), (error) => {
    assert.equal(error.code, 'LIST_LIMIT');
    return true;
  });
  await assert.rejects(repository.getAll('settings', { limit: 10 }), (error) => {
    assert.equal(error.code, 'LIST_LIMIT');
    return true;
  });
  await assert.rejects(repository.getAll('settings', { limit: 513 }), (error) => {
    assert.equal(error.code, 'LIST_LIMIT');
    return true;
  });
  for (const badOptions of [
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { index: 'byProfile' },
    { key: '' },
    'nope',
  ]) {
    await assert.rejects(repository.getAll('settings', badOptions), (error) => {
      assert.ok(error instanceof PersistenceError);
      assert.equal(error.code, 'INVALID_QUERY');
      return true;
    });
  }
  await assert.rejects(repository.getAll('settings', { limit: 400 }), (error) => {
    assert.equal(error.code, 'LIST_LIMIT');
    return true;
  });

  const txResult = await repository.runTransaction({
    stores: ['settings'],
    mode: 'readonly',
    execute: (tx) => tx.list('settings'),
  });
  assert.equal(txResult.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(txResult.code, 'LIST_LIMIT');
});

test('index queries filter by exact index key across stores', async () => {
  const { repository } = await openWriter();
  const tx = await repository.runTransaction({
    stores: ['profiles', 'segments', 'scenarios', 'progress', 'checkpoints'],
    mode: 'readwrite',
    execute: async (tx) => {
      await tx.put('profiles', { versionId: 'v1', profileId: 'p1', body: { n: 1 } });
      await tx.put('profiles', { versionId: 'v2', profileId: 'p2', body: { n: 2 } });
      await tx.put('profiles', { versionId: 'v3', profileId: 'p1', body: { n: 3 } });
      await tx.put('segments', { recordId: 's-a', sessionId: 'sess-1', status: 'OPEN', body: {} });
      await tx.put('segments', { recordId: 's-b', sessionId: 'sess-2', status: 'SEALED', body: {} });
      await tx.put('scenarios', { recordId: 'sc-1', sessionId: 'sess-1', body: {} });
      await tx.put('progress', { recordId: 'pr-1', sessionId: 'sess-1', status: 'ACTIVE', body: {} });
      await tx.put('checkpoints', {
        checkpointId: 'cp-1',
        sessionId: 'sess-1',
        generation: 3,
        body: {},
      });
      await tx.put('checkpoints', {
        checkpointId: 'cp-2',
        sessionId: 'sess-1',
        generation: 4,
        body: {},
      });
    },
  });
  assert.equal(tx.status, TRANSACTION_STATUSES.COMMITTED);

  assert.deepEqual(
    (await repository.getAll('profiles', { index: 'byProfile', key: 'p1' })).map((row) => row.versionId),
    ['v1', 'v3'],
  );
  assert.equal(await repository.count('profiles', { index: 'byProfile', key: 'p1' }), 2);
  assert.deepEqual(
    (await repository.getAll('segments', { index: 'bySession', key: 'sess-2' })).map(
      (row) => row.recordId,
    ),
    ['s-b'],
  );
  assert.deepEqual(
    (await repository.getAll('segments', { index: 'byStatus', key: 'OPEN' })).map(
      (row) => row.recordId,
    ),
    ['s-a'],
  );
  assert.deepEqual(
    (await repository.getAll('scenarios', { index: 'bySession', key: 'sess-1' })).map(
      (row) => row.recordId,
    ),
    ['sc-1'],
  );
  assert.deepEqual(
    (await repository.getAll('progress', { index: 'byStatus', key: 'ACTIVE' })).map(
      (row) => row.recordId,
    ),
    ['pr-1'],
  );
  assert.deepEqual(
    (await repository.getAll('checkpoints', { index: 'byGeneration', key: 3 })).map(
      (row) => row.checkpointId,
    ),
    ['cp-1'],
  );
  assert.deepEqual(await repository.getAll('segments', { index: 'bySession', key: 'missing' }), []);

  // tx-level index query and count work too.
  const inside = await repository.runTransaction({
    stores: ['profiles', 'segments'],
    mode: 'readonly',
    execute: async (tx) => {
      const p1 = await tx.getAll('profiles', { index: 'byProfile', key: 'p1' });
      const count = await tx.count('segments', { index: 'byStatus', key: 'OPEN' });
      return { p1: p1.map((row) => row.versionId), count };
    },
  });
  assert.equal(inside.status, TRANSACTION_STATUSES.COMMITTED);
  assert.deepEqual(inside.value, { p1: ['v1', 'v3'], count: 1 });
});

/* -------------------------------------------------------------------------- */
/* Migration export, recovery and integrity                                   */
/* -------------------------------------------------------------------------- */

test('failed migration exports source rows, reports untouched digest and leaves v1 byte-identical', async () => {
  const adapter = createMemoryStorageAdapter();
  const v1Rows = {
    profiles: [{ versionId: 'v1', profileId: 'p1', body: { checksum: 'abc' } }],
    segments: [{ recordId: 'seg-1', sessionId: 's1', status: 'OPEN', body: { events: [] } }],
    settings: [{ playerId: 'p1', body: { units: 'SI', text: 'héllo 世界' } }],
  };
  await createV1Database(adapter, { rows: v1Rows });
  const failing = adapterFailingSchemaUpgrade(adapter, 'byGeneration');
  const repository = createPersistenceRepository({ adapter: failing });
  const result = await repository.open();

  assert.equal(result.ok, false);
  assert.equal(result.state, 'FAILED');
  assert.equal(result.code, 'MIGRATION_FAILED');
  assert.equal(result.reason, 'MIGRATION_FAILED');
  assert.equal(repository.state, 'FAILED');
  assert.equal(repository.reason, 'MIGRATION_FAILED');
  assert.equal(repository.migration, result.migration);

  const migration = result.migration;
  assert.equal(migration.sourceVersion, 1);
  assert.equal(migration.targetVersion, 2);
  assert.equal(migration.untouched, true);
  assert.equal(migration.export.rowDigest, migration.preMigrationRowDigest);
  assert.equal(migration.rowDigest, migration.export.rowDigest);

  const exportDocument = migration.export;
  assert.equal(exportDocument.format, MIGRATION_EXPORT_FORMAT);
  assert.equal(exportDocument.formatVersion, 1);
  assert.equal(exportDocument.sourceSchemaVersion, 1);
  assert.equal(exportDocument.targetSchemaVersion, 2);
  assert.deepEqual(exportDocument.schemaMarker, { source: 1, target: 2 });
  assert.equal(exportDocument.rows.meta.some((row) => row.key === 'schema'), false);
  assert.deepEqual(exportDocument.rows.meta.map((row) => row.key).sort(), ['format', 'migrations']);
  assertCanonicalEqual(exportDocument.rows.profiles, v1Rows.profiles);
  assertCanonicalEqual(exportDocument.rows.segments, v1Rows.segments);
  assertCanonicalEqual(exportDocument.rows.settings, v1Rows.settings);
  assert.deepEqual(Object.keys(exportDocument.rows).sort(), [...V1_STORES].sort());
  assert.match(exportDocument.checksum, /^[0-9a-f]{64}$/);
  assert.match(exportDocument.rowDigest, /^[0-9a-f]{64}$/);

  // Document checksum and row digest match independent canonical JSON + SHA-256.
  const { checksum, ...withoutChecksum } = exportDocument;
  assert.equal(checksum, sha256Node(canonicalJSON(withoutChecksum)));
  assert.equal(exportDocument.rowDigest, sha256Node(canonicalJSON(exportDocument.rows)));

  const verified = verifyMigrationExport(exportDocument);
  assert.equal(verified.ok, true);
  assert.equal(verified.code, null);
  assert.equal(verified.rowDigest, exportDocument.rowDigest);

  // Source database is still version 1, unchanged, and has no step-2 store.
  const source = await adapter.openDatabase({ name: DB_NAME, version: 1, onUpgrade() {} });
  assert.equal(source.version, 1);
  const sourceRows = {};
  for (const storeName of V1_STORES) {
    let rows = await source.runTransaction([storeName], 'readonly', (tx) => tx.getAll(storeName));
    if (storeName === 'meta') rows = rows.filter((row) => row.key !== 'schema');
    sourceRows[storeName] = rows
      .map((row) => canonicalClone(row))
      .sort((a, b) => (canonicalJSON(a) < canonicalJSON(b) ? -1 : canonicalJSON(a) > canonicalJSON(b) ? 1 : 0));
  }
  assert.equal(
    sha256Node(canonicalJSON(sourceRows)),
    exportDocument.rowDigest,
  );
  assert.deepEqual(
    await source.runTransaction(['meta'], 'readonly', (tx) => tx.get('meta', 'schema')),
    { key: 'schema', schemaVersion: 1 },
  );
  await assert.rejects(
    source.runTransaction(['checkpoints'], 'readonly', (tx) => tx.getAll('checkpoints')),
    (error) => error instanceof PersistenceError,
  );
  source.close();

  // A healthy adapter can retry the migration on the untouched v1 database.
  const healthy = createPersistenceRepository({ adapter });
  const retried = await healthy.open();
  assert.equal(retried.ok, true);
  assert.equal(retried.schemaVersion, 2);
  assertCanonicalEqual(await healthy.getAll('profiles'), v1Rows.profiles);
  assertCanonicalEqual(await healthy.getAll('settings'), v1Rows.settings);
  await healthy.dispose();
});

test('recoverMigrationExport writes exported rows into an empty target in one transaction', async () => {
  const { exportDocument } = await makeMigrationExport({
    rows: {
      profiles: [{ versionId: 'v1', profileId: 'p1', body: { a: 1 } }],
      settings: [{ playerId: 'p1', body: { units: 'SI' } }],
      segments: [{ recordId: 'seg-1', sessionId: 's1', status: 'OPEN', body: {} }],
    },
  });
  const targetAdapter = createMemoryStorageAdapter();
  const recovered = await recoverMigrationExport({
    adapter: targetAdapter,
    exportDocument,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 'RECOVERED');
  assert.equal(recovered.code, null);
  assert.equal(recovered.rowDigest, exportDocument.rowDigest);
  assert.equal(recovered.committed, true);
  assert.equal(recovered.durable, true);

  const repository = createPersistenceRepository({ adapter: targetAdapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true);
  assert.equal(opened.schemaVersion, 2);
  assert.deepEqual(await repository.get('profiles', 'v1'), {
    versionId: 'v1',
    profileId: 'p1',
    body: { a: 1 },
  });
  assert.deepEqual(await repository.get('settings', 'p1'), {
    playerId: 'p1',
    body: { units: 'SI' },
  });
  assert.deepEqual(await repository.get('segments', 'seg-1'), {
    recordId: 'seg-1',
    sessionId: 's1',
    status: 'OPEN',
    body: {},
  });
  assert.deepEqual(await repository.get('meta', 'format'), {
    key: 'format',
    format: LOCAL_FORMAT,
  });
  assert.deepEqual(await repository.get('meta', 'schema'), { key: 'schema', schemaVersion: 2 });
  assert.deepEqual(await repository.getAll('checkpoints'), []);
  await repository.dispose();
});

test('verifyMigrationExport rejects edited or malformed exports before any write', async () => {
  const { exportDocument } = await makeMigrationExport({
    rows: { settings: [{ playerId: 'p1', body: { a: 1 } }] },
  });

  const editedRow = canonicalClone(exportDocument);
  editedRow.rows.settings[0].body.a = 99;
  const editedResult = verifyMigrationExport(editedRow);
  assert.equal(editedResult.ok, false);
  assert.equal(editedResult.code, 'EXPORT_CHECKSUM_MISMATCH');

  const editedChecksum = canonicalClone(exportDocument);
  editedChecksum.checksum = '0'.repeat(64);
  assert.equal(verifyMigrationExport(editedChecksum).code, 'EXPORT_CHECKSUM_MISMATCH');

  // Valid document checksum over a wrong row digest is still refused.
  const wrongDigest = canonicalClone(exportDocument);
  wrongDigest.rowDigest = 'f'.repeat(64);
  const { checksum: _dropped, ...wrongDigestBody } = wrongDigest;
  wrongDigest.checksum = sha256Node(canonicalJSON(wrongDigestBody));
  const wrongDigestResult = verifyMigrationExport(wrongDigest);
  assert.equal(wrongDigestResult.ok, false);
  assert.equal(wrongDigestResult.code, 'EXPORT_CHECKSUM_MISMATCH');
  assert.equal(wrongDigestResult.reason, 'ROW_DIGEST_MISMATCH');

  for (const malformed of [
    null,
    {},
    { ...exportDocument, format: 'other' },
    { ...exportDocument, formatVersion: 2 },
    { ...exportDocument, schemaMarker: { source: 2, target: 1 } },
    { ...exportDocument, rows: [] },
    { ...exportDocument, rows: { unknownStore: [] } },
    {
      ...exportDocument,
      rows: { ...exportDocument.rows, meta: [{ key: 'schema', schemaVersion: 1 }] },
    },
  ]) {
    const result = verifyMigrationExport(malformed);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXPORT_INVALID');
  }

  // Recovery rejects an edited export before opening/writing the target.
  const tampered = canonicalClone(exportDocument);
  tampered.rows.settings[0].body.a = 5;
  const targetAdapter = createMemoryStorageAdapter();
  const rejected = await recoverMigrationExport({
    adapter: targetAdapter,
    exportDocument: tampered,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.code, 'EXPORT_CHECKSUM_MISMATCH');
  assert.equal(rejected.committed, false);
  assert.equal(rejected.durable, false);
  const targetRepo = createPersistenceRepository({ adapter: targetAdapter });
  await targetRepo.open();
  assert.equal(await targetRepo.get('settings', 'p1'), undefined);
  await targetRepo.dispose();
});

test('recovery refuses non-empty targets and rolls back failed recovery writes', async () => {
  const { exportDocument } = await makeMigrationExport({
    rows: { settings: [{ playerId: 'p1', body: { a: 1 } }] },
  });

  // Non-empty v2 target (existing user row) is refused untouched.
  const nonEmptyAdapter = createMemoryStorageAdapter();
  const existingRepo = createPersistenceRepository({ adapter: nonEmptyAdapter });
  await existingRepo.open();
  await existingRepo.claim();
  await existingRepo.put('settings', { playerId: 'keep', body: { kept: true } });
  await existingRepo.dispose();
  const refused = await recoverMigrationExport({
    adapter: nonEmptyAdapter,
    exportDocument,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'REJECTED');
  assert.equal(refused.code, 'RECOVERY_TARGET_NOT_EMPTY');
  const checkRepo = createPersistenceRepository({ adapter: nonEmptyAdapter });
  await checkRepo.open();
  assert.deepEqual(await checkRepo.get('settings', 'keep'), {
    playerId: 'keep',
    body: { kept: true },
  });
  assert.equal(await checkRepo.get('settings', 'p1'), undefined);
  await checkRepo.dispose();

  // Non-empty v1 target is also refused without changing its rows.
  const nonEmptyV1 = createMemoryStorageAdapter();
  await createV1Database(nonEmptyV1, {
    rows: { settings: [{ playerId: 'v1-keep', body: { a: 1 } }] },
  });
  const refusedV1 = await recoverMigrationExport({
    adapter: nonEmptyV1,
    exportDocument,
  });
  assert.equal(refusedV1.code, 'RECOVERY_TARGET_NOT_EMPTY');
  const sourceV1 = await nonEmptyV1.openDatabase({ name: DB_NAME, version: 1, onUpgrade() {} });
  assert.deepEqual(
    await sourceV1.runTransaction(['settings'], 'readonly', (tx) => tx.getAll('settings')),
    [{ playerId: 'v1-keep', body: { a: 1 } }],
  );
  sourceV1.close();

  // Recovery writes rows and sets the target schema marker; a second recovery
  // refuses because the target is now non-empty.
  const recoveredAdapter = createMemoryStorageAdapter();
  assert.equal(
    (await recoverMigrationExport({ adapter: recoveredAdapter, exportDocument })).code,
    null,
  );
  const second = await recoverMigrationExport({
    adapter: recoveredAdapter,
    exportDocument,
  });
  assert.equal(second.code, 'RECOVERY_TARGET_NOT_EMPTY');

  // A record missing its store primary key fails the recovery write; the
  // transaction rolls back and the target stays empty.
  const broken = canonicalClone(exportDocument);
  broken.rows.profiles = [{ profileId: 'p-no-version', body: { bad: true } }];
  const brokenExport = resignMigrationExport(broken);
  assert.equal(verifyMigrationExport(brokenExport).ok, true);
  const rollbackAdapter = createMemoryStorageAdapter();
  const failed = await recoverMigrationExport({
    adapter: rollbackAdapter,
    exportDocument: brokenExport,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'REJECTED');
  assert.equal(failed.code, 'RECOVERY_WRITE_FAILED');
  assert.equal(failed.committed, false);
  assert.equal(failed.durable, false);
  const afterRollback = createPersistenceRepository({ adapter: rollbackAdapter });
  await afterRollback.open();
  assert.equal(await afterRollback.get('settings', 'p1'), undefined);
  assert.deepEqual(await afterRollback.get('meta', 'schema'), {
    key: 'schema',
    schemaVersion: 2,
  });
  assert.deepEqual(await afterRollback.get('meta', 'format'), {
    key: 'format',
    format: LOCAL_FORMAT,
  });
  await afterRollback.dispose();

  // A storage anomaly that changes a row on write is caught by recomputing
  // the row digest inside the recovery transaction; the whole write rolls back.
  const digestBase = createMemoryStorageAdapter();
  const digestAdapter = adapterWithAlteredPut(digestBase, (storeName, record) =>
    storeName === 'settings' ? { ...record, body: { altered: true } } : record,
  );
  const digestExport = (await makeMigrationExport({
    rows: { settings: [{ playerId: 'p1', body: { a: 1 } }] },
  })).exportDocument;
  const digestFailed = await recoverMigrationExport({
    adapter: digestAdapter,
    exportDocument: digestExport,
  });
  assert.equal(digestFailed.ok, false);
  assert.equal(digestFailed.code, 'RECOVERY_WRITE_FAILED');
  assert.equal(digestFailed.details.reason, 'ROW_DIGEST_MISMATCH');
  const afterDigestRollback = createPersistenceRepository({ adapter: digestBase });
  await afterDigestRollback.open();
  assert.equal(await afterDigestRollback.get('settings', 'p1'), undefined);
  assert.deepEqual(await afterDigestRollback.get('meta', 'schema'), {
    key: 'schema',
    schemaVersion: 2,
  });
  await afterDigestRollback.dispose();
});

/* -------------------------------------------------------------------------- */
/* Determinism                                                                */
/* -------------------------------------------------------------------------- */

test('repository scenario replays to byte-identical canonical results', async () => {
  const runScenario = async () => {
    const adapter = createMemoryStorageAdapter();
    const tabA = createPersistenceRepository({ adapter });
    const tabB = createPersistenceRepository({ adapter });
    const results = {};
    results.openA = await tabA.open();
    results.openB = await tabB.open();
    results.claimA = await tabA.claim();
    results.claimB = await tabB.claim();
    results.refused = await tabB.put('settings', { playerId: 'p1', body: { a: 1 } });
    results.commit = await tabA.runTransaction({
      stores: ['profiles', 'settings'],
      mode: 'readwrite',
      execute: async (tx) => {
        const validation = validateRecord('settings', { playerId: 'p1', body: { a: 1 } });
        await tx.put('profiles', { versionId: 'v1', profileId: 'p1', body: { checksum: 'x' } });
        await tx.put('settings', { playerId: 'p1', body: { a: 1 } });
        return validation;
      },
    });
    results.beforeCrash = await tabA.runTransaction({
      stores: ['profiles', 'settings'],
      mode: 'readwrite',
      crashAt: 'beforeCommit',
      execute: async (tx) => {
        await tx.put('settings', { playerId: 'p2', body: { b: 2 } });
        return 'x';
      },
    });
    results.afterCrash = await tabA.runTransaction({
      stores: ['profiles'],
      mode: 'readwrite',
      crashAt: 'afterCommit',
      execute: async (tx) => {
        await tx.put('profiles', { versionId: 'v2', profileId: 'p1', body: { checksum: 'y' } });
        return 'y';
      },
    });
    results.rows = {
      profiles: await tabA.getAll('profiles'),
      settings: await tabA.getAll('settings'),
      meta: await tabA.getAll('meta'),
    };
    await tabA.dispose();
    await tabB.dispose();
    return results;
  };

  const first = await runScenario();
  const second = await runScenario();
  assertCanonicalEqual(first, second);
  assert.equal(first.claimA.role, 'WRITER');
  assert.equal(first.claimB.code, 'WRITER_HELD_BY_OTHER_TAB');
  assert.equal(first.refused.code, 'WRITER_REQUIRED');
  assert.equal(first.commit.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(first.beforeCrash.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(first.afterCrash.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.deepEqual(first.rows.settings.map((row) => row.playerId), ['p1']);
  assert.deepEqual(first.rows.profiles.map((row) => row.versionId), ['v1', 'v2']);
});
