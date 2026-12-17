/**
 * Local IndexedDB persistence repository (PBI 337).
 *
 * Owns the versioned local database contract from Docs/PERSISTENCE.md §4 and
 * §10: database `self-driving-academy` (local format
 * `self-driving-academy-local`, target schema version 2), explicit schema
 * upgrade steps, the Web Locks single-writer role, JSON record validation and
 * size limits, atomic multi-store transactions with deterministic crash
 * injection, closed result/error codes, and the migration export/recovery
 * path.
 *
 * Nothing is opened at import time. `createPersistenceRepository()` accepts a
 * storage adapter:
 *
 *   createIndexedDbAdapter()      browser adapter (globalThis.indexedDB +
 *                                 navigator.locks; no unsafe fallback when Web
 *                                 Locks are unavailable)
 *   createMemoryStorageAdapter()  pure deterministic in-memory adapter used by
 *                                 tests and fake-adapter probes (optionally
 *                                 `{ locks: null }` to model missing Web Locks)
 *
 * Adapter port (all methods are async unless noted):
 *   adapter.locks: { request(name, { ifAvailable, signal }, callback) } | null
 *     Web Locks-compatible request; callback receives a lock object when
 *     granted, `null` when `ifAvailable` is denied, and the lock is held until
 *     the callback's returned promise settles.
 *   adapter.openDatabase({
 *     name, version, timeoutMs, onUpgrade, onBlocked, onVersionChange
 *   }) -> connection
 *     `onUpgrade(ctx)` runs inside the versionchange transaction and may be
 *     async while it issues ctx reads/writes. ctx = {
 *       oldVersion, newVersion,
 *       storeNames() -> string[],
 *       hasStore(name) -> boolean,
 *       hasIndex(storeName, indexName) -> boolean,
 *       createObjectStore(name, { keyPath }),
 *       createIndex(storeName, indexName, keyPath, { unique }),
 *       get(storeName, key) -> value | undefined,
 *       getAll(storeName) -> values[],
 *       put(storeName, record) -> key
 *     }
 *     Duplicate connection names: database name is fixed to DB_NAME.
 *   connection.name, connection.version, connection.closed,
 *   connection.close(),
 *   connection.runTransaction(storeNames, mode, executor) -> Promise<result>
 *     executor(tx) receives {
 *       get(store, key) -> value | undefined,
 *       getAll(store, { index?, key?, limit? }) -> values[],
 *       count(store, { index?, key? }) -> number,
 *       put(store, record) -> key,
 *       delete(store, key), clear(store)
 *     }
 *     A throw/rejection from executor aborts the transaction; results are only
 *     visible after the returned promise resolves.
 *
 * Repository lifecycle:
 *   state: CLOSED | OPENING | READY | BLOCKED_UPGRADE |
 *          RELEASED_FOR_UPGRADE | FAILED | DISPOSED
 *   role:  NONE | WRITER | READ_ONLY | WAITING | RELEASED
 *   `open()` resolves to an explicit status result. `claim()` is non-blocking
 *   (WRITER, or READ_ONLY with WRITER_HELD_BY_OTHER_TAB /
 *   WEB_LOCKS_UNAVAILABLE). `wait()` queues explicitly (role WAITING) and
 *   resolves with WRITER once the current holder releases. Reads require
 *   READY; writes additionally require role WRITER or are rejected with
 *   WRITER_REQUIRED. A versionchange closes the connection, releases the
 *   writer lock and enters RELEASED_FOR_UPGRADE (`VERSION_CHANGE`). A blocked
 *   upgrade enters BLOCKED_UPGRADE (`UPGRADE_BLOCKED`) and can be retried with
 *   `retryBlockedUpgrade()`. A newer database becomes FAILED / SCHEMA_TOO_NEW.
 *
 * Transactions:
 *   repo.runTransaction({ stores, mode = 'readwrite', crashAt, execute })
 *   resolves to one of TRANSACTION_STATUSES:
 *     { status: 'COMMITTED', committed: true, durable: true, value }
 *     { status: 'CRASHED_AFTER_COMMIT', committed: true, durable: true, value }
 *     { status: 'REJECTED', committed: false, durable: false, code, ... }
 *   `crashAt: 'beforeCommit'` throws inside the transaction after the executor
 *   writes (rolls back, REJECTED / CRASH_BEFORE_COMMIT); `crashAt:
 *   'afterCommit'` throws after durable commit (CRASHED_AFTER_COMMIT, rows
 *   durable). Writes validate and measure every record before it is issued.
 *   Convenience mutations (`put`, `delete`/`remove`, `clear`) return the same
 *   result shape. Reads (`get`, `getAll`/`list`, `count`) resolve to the value
 *   and throw PersistenceError with a closed `code` on failure.
 *
 * Record limits (Docs/PERSISTENCE.md §4.3): plain JSON with finite values,
 * depth <= 24, entries <= 20,000, `record.body` (or the whole record when no
 * `body` property exists) <= 262,144 canonical UTF-8 bytes, complete record
 * <= 1,048,576 canonical UTF-8 bytes, list queries <= 512 rows (`LIST_LIMIT`).
 * Invalid/oversized records are rejected with a closed code and reason; they
 * are never truncated.
 */

/** Database name (Docs/PERSISTENCE.md §4.1). */
export const DB_NAME = 'self-driving-academy';

/** Local record envelope/format identifier (Docs/PERSISTENCE.md §4.1, §10). */
export const LOCAL_FORMAT = 'self-driving-academy-local';

/** Target local schema version (Docs/PERSISTENCE.md §4.1). */
export const SCHEMA_VERSION = 2;

/** Exclusive Web Lock name for the single-writer role. */
export const WRITER_LOCK_NAME = 'self-driving-academy-persistence-writer';

/** Migration export document format identifier (Docs/PERSISTENCE.md §10). */
export const MIGRATION_EXPORT_FORMAT = 'self-driving-academy-save-migration-export';

/** Explicit default timeout for opening a database, in milliseconds. */
export const DEFAULT_OPEN_TIMEOUT_MS = 10000;

/** Exact store names from Docs/PERSISTENCE.md §4.1. */
export const STORES = Object.freeze({
  meta: 'meta',
  profiles: 'profiles',
  profileActivations: 'profileActivations',
  segments: 'segments',
  scenarios: 'scenarios',
  progress: 'progress',
  settings: 'settings',
  checkpoints: 'checkpoints',
});

/** Frozen list of store names in schema definition order. */
export const STORE_NAMES = Object.freeze(Object.values(STORES));

/**
 * Store definitions: primary key, indexes and the schema step that creates
 * each object. Indexes carry their own creation version because step 2 adds
 * `byStatus` to existing stores without rewriting rows.
 */
export const STORE_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'meta',
    keyPath: 'key',
    sinceVersion: 1,
    indexes: Object.freeze([]),
  }),
  Object.freeze({
    name: 'profiles',
    keyPath: 'versionId',
    sinceVersion: 1,
    indexes: Object.freeze([
      Object.freeze({ name: 'byProfile', keyPath: 'profileId', sinceVersion: 1, unique: false }),
    ]),
  }),
  Object.freeze({
    name: 'profileActivations',
    keyPath: 'profileId',
    sinceVersion: 1,
    indexes: Object.freeze([]),
  }),
  Object.freeze({
    name: 'segments',
    keyPath: 'recordId',
    sinceVersion: 1,
    indexes: Object.freeze([
      Object.freeze({ name: 'bySession', keyPath: 'sessionId', sinceVersion: 1, unique: false }),
      Object.freeze({ name: 'byStatus', keyPath: 'status', sinceVersion: 2, unique: false }),
    ]),
  }),
  Object.freeze({
    name: 'scenarios',
    keyPath: 'recordId',
    sinceVersion: 1,
    indexes: Object.freeze([
      Object.freeze({ name: 'bySession', keyPath: 'sessionId', sinceVersion: 1, unique: false }),
    ]),
  }),
  Object.freeze({
    name: 'progress',
    keyPath: 'recordId',
    sinceVersion: 1,
    indexes: Object.freeze([
      Object.freeze({ name: 'bySession', keyPath: 'sessionId', sinceVersion: 1, unique: false }),
      Object.freeze({ name: 'byStatus', keyPath: 'status', sinceVersion: 2, unique: false }),
    ]),
  }),
  Object.freeze({
    name: 'settings',
    keyPath: 'playerId',
    sinceVersion: 1,
    indexes: Object.freeze([]),
  }),
  Object.freeze({
    name: 'checkpoints',
    keyPath: 'checkpointId',
    sinceVersion: 2,
    indexes: Object.freeze([
      Object.freeze({ name: 'bySession', keyPath: 'sessionId', sinceVersion: 2, unique: false }),
      Object.freeze({ name: 'byGeneration', keyPath: 'generation', sinceVersion: 2, unique: false }),
    ]),
  }),
]);

/** Record/list limits (Docs/PERSISTENCE.md §4.3). */
export const RECORD_LIMITS = Object.freeze({
  maxDepth: 24,
  maxEntries: 20000,
  maxBodyBytes: 262144,
  maxRecordBytes: 1048576,
  maxListRows: 512,
});

/** Repository state vocabulary (Docs/PERSISTENCE.md §4.2). */
export const REPOSITORY_STATES = Object.freeze([
  'CLOSED',
  'OPENING',
  'READY',
  'BLOCKED_UPGRADE',
  'RELEASED_FOR_UPGRADE',
  'FAILED',
  'DISPOSED',
]);

/** Writer role vocabulary (Docs/PERSISTENCE.md §4.2). */
export const REPOSITORY_ROLES = Object.freeze([
  'NONE',
  'WRITER',
  'READ_ONLY',
  'WAITING',
  'RELEASED',
]);

/** Explicit transaction result statuses (Docs/PERSISTENCE.md §4.3). */
export const TRANSACTION_STATUSES = Object.freeze({
  COMMITTED: 'COMMITTED',
  CRASHED_AFTER_COMMIT: 'CRASHED_AFTER_COMMIT',
  REJECTED: 'REJECTED',
});

/** Closed vocabulary of persistence result and error codes. */
export const ERROR_CODES = Object.freeze({
  WRITER_REQUIRED: 'WRITER_REQUIRED',
  WRITER_HELD_BY_OTHER_TAB: 'WRITER_HELD_BY_OTHER_TAB',
  WEB_LOCKS_UNAVAILABLE: 'WEB_LOCKS_UNAVAILABLE',
  UPGRADE_BLOCKED: 'UPGRADE_BLOCKED',
  VERSION_CHANGE: 'VERSION_CHANGE',
  OPEN_FAILED: 'OPEN_FAILED',
  OPEN_TIMEOUT: 'OPEN_TIMEOUT',
  SCHEMA_TOO_NEW: 'SCHEMA_TOO_NEW',
  MIGRATION_FAILED: 'MIGRATION_FAILED',
  CLOSED: 'CLOSED',
  DISPOSED: 'DISPOSED',
  NOT_READY: 'NOT_READY',
  INVALID_STORE: 'INVALID_STORE',
  INVALID_TRANSACTION: 'INVALID_TRANSACTION',
  INVALID_QUERY: 'INVALID_QUERY',
  INVALID_RECORD: 'INVALID_RECORD',
  DEPTH_EXCEEDED: 'DEPTH_EXCEEDED',
  ENTRY_LIMIT: 'ENTRY_LIMIT',
  BODY_TOO_LARGE: 'BODY_TOO_LARGE',
  RECORD_TOO_LARGE: 'RECORD_TOO_LARGE',
  LIST_LIMIT: 'LIST_LIMIT',
  STORAGE_FULL: 'STORAGE_FULL',
  TRANSACTION_FAILED: 'TRANSACTION_FAILED',
  CRASH_BEFORE_COMMIT: 'CRASH_BEFORE_COMMIT',
  CRASHED_AFTER_COMMIT: 'CRASHED_AFTER_COMMIT',
  EXPORT_INVALID: 'EXPORT_INVALID',
  EXPORT_CHECKSUM_MISMATCH: 'EXPORT_CHECKSUM_MISMATCH',
  RECOVERY_TARGET_NOT_EMPTY: 'RECOVERY_TARGET_NOT_EMPTY',
  RECOVERY_WRITE_FAILED: 'RECOVERY_WRITE_FAILED',
  RECOVERED: 'RECOVERED',
  // Documented core persistence vocabulary (Docs/PERSISTENCE.md §11) shared
  // with later persistence PBIs; not all are produced by this module yet.
  SAVE_FAILED: 'SAVE_FAILED',
  IMMUTABLE_RECORD: 'IMMUTABLE_RECORD',
  STALE_REVISION: 'STALE_REVISION',
  REFERENCE_MISSING: 'REFERENCE_MISSING',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  FOREIGN_CHECKPOINT: 'FOREIGN_CHECKPOINT',
  CHECKPOINT_INVALID: 'CHECKPOINT_INVALID',
  TICK_NOT_BOUNDARY: 'TICK_NOT_BOUNDARY',
  SUBSYSTEM_TICK_MISMATCH: 'SUBSYSTEM_TICK_MISMATCH',
  STALE_TICK: 'STALE_TICK',
  STALE_GENERATION: 'STALE_GENERATION',
  COMMIT_IN_PROGRESS: 'COMMIT_IN_PROGRESS',
  PROTECTED_OVERFLOW: 'PROTECTED_OVERFLOW',
  CHUNK_TOO_LARGE: 'CHUNK_TOO_LARGE',
  CHECKPOINT_COMMIT_FAILED: 'CHECKPOINT_COMMIT_FAILED',
  SCENARIO_RESET: 'SCENARIO_RESET',
  WORLD_RESET: 'WORLD_RESET',
  SESSION_SWITCH: 'SESSION_SWITCH',
  PROFILE_MISMATCH: 'PROFILE_MISMATCH',
  LEARNING_EPOCH_MISMATCH: 'LEARNING_EPOCH_MISMATCH',
});

/** Error thrown for closed-code persistence failures. */
export class PersistenceError extends Error {
  /**
   * @param {string} code closed code from ERROR_CODES
   * @param {string} [message]
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'PersistenceError';
    this.code = code;
    this.details = details && typeof details === 'object' ? { ...details } : {};
  }
}

const STORE_BY_NAME = new Map(STORE_DEFINITIONS.map((definition) => [definition.name, definition]));
const STORE_NAME_SET = new Set(STORE_NAMES);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const META_MARKER_KEYS = new Set(['format', 'schema', 'migrations']);
const HEX_64 = /^[0-9a-f]{64}$/;

/* -------------------------------------------------------------------------- */
/* Shared pure helpers                                                        */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidKey(key) {
  if (typeof key === 'string') return key.length > 0;
  return typeof key === 'number' && Number.isFinite(key);
}

function setOwnProperty(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

function clonePlainValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => clonePlainValue(entry));
  const copy = {};
  for (const key of Object.keys(value)) {
    setOwnProperty(copy, key, clonePlainValue(value[key]));
  }
  return copy;
}

function compareKeys(a, b) {
  const rank = (value) => {
    if (typeof value === 'number') return 0;
    if (typeof value === 'string') return 1;
    return 2;
  };
  const rankA = rank(a);
  const rankB = rank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return compareCodeUnits(String(a), String(b));
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function utf8Encode(text) {
  const out = new Uint8Array(utf8ByteLength(text));
  let offset = 0;
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      out[offset++] = code;
    } else if (code < 0x800) {
      out[offset++] = 0xc0 | (code >> 6);
      out[offset++] = 0x80 | (code & 0x3f);
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
        out[offset++] = 0xf0 | (code >> 18);
        out[offset++] = 0x80 | ((code >> 12) & 0x3f);
        out[offset++] = 0x80 | ((code >> 6) & 0x3f);
        out[offset++] = 0x80 | (code & 0x3f);
      } else {
        out[offset++] = 0xe0 | (code >> 12);
        out[offset++] = 0x80 | ((code >> 6) & 0x3f);
        out[offset++] = 0x80 | (code & 0x3f);
      }
    } else {
      out[offset++] = 0xe0 | (code >> 12);
      out[offset++] = 0x80 | ((code >> 6) & 0x3f);
      out[offset++] = 0x80 | (code & 0x3f);
    }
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

/** Pure synchronous SHA-256 over UTF-8 text, 64 lowercase hex characters. */
function sha256Hex(text) {
  const bytes = utf8Encode(text);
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
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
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

/**
 * Canonical JSON without whitespace (sorted keys by UTF-16 code units,
 * `-0` -> 0, finite numbers only). Used for the migration export document and
 * its row digest; strictly rejects unsupported values.
 */
function canonicalizeJson(value) {
  const stack = new Set();
  const serialize = (node, depth) => {
    if (node === null) return 'null';
    const type = typeof node;
    if (type === 'boolean') return node ? 'true' : 'false';
    if (type === 'string') return JSON.stringify(node);
    if (type === 'number') {
      if (!Number.isFinite(node)) throw new TypeError('canonicalizeJson: non-finite number');
      return JSON.stringify(Object.is(node, -0) ? 0 : node);
    }
    if (type !== 'object') throw new TypeError(`canonicalizeJson: unsupported value of type ${type}`);
    if (depth > 128) throw new TypeError('canonicalizeJson: maximum depth exceeded');
    if (stack.has(node)) throw new TypeError('canonicalizeJson: cyclic structure');
    stack.add(node);
    try {
      if (Array.isArray(node)) {
        const parts = [];
        for (let i = 0; i < node.length; i++) {
          if (!(i in node)) throw new TypeError('canonicalizeJson: sparse arrays are not supported');
          parts.push(serialize(node[i], depth + 1));
        }
        return `[${parts.join(',')}]`;
      }
      if (!isPlainObject(node)) throw new TypeError('canonicalizeJson: only plain objects and arrays are supported');
      if (Object.getOwnPropertySymbols(node).length > 0) {
        throw new TypeError('canonicalizeJson: symbol keys are not supported');
      }
      const keys = Object.keys(node).sort(compareCodeUnits);
      if (Object.getOwnPropertyNames(node).length !== keys.length) {
        throw new TypeError('canonicalizeJson: non-enumerable properties are not supported');
      }
      const parts = [];
      for (const key of keys) {
        if (DANGEROUS_KEYS.has(key)) throw new TypeError(`canonicalizeJson: dangerous key "${key}"`);
        const child = node[key];
        if (child === undefined) throw new TypeError('canonicalizeJson: undefined is not a JSON value');
        parts.push(`${JSON.stringify(key)}:${serialize(child, depth + 1)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      stack.delete(node);
    }
  };
  return serialize(value, 1);
}

/* -------------------------------------------------------------------------- */
/* Record validation and size limits                                          */
/* -------------------------------------------------------------------------- */

function recordFailure(code, reason, message, details = {}) {
  return { ok: false, code, reason, message, details };
}

function rejectRecord(code, reason, message, details = {}) {
  // Internal control-flow signal caught by validateRecord().
  // eslint-disable-next-line no-throw-literal
  throw { __recordRejection: true, code, reason, message, details };
}

function serializeRecordNode(value, level, path, ancestors, state, isRoot = false) {
  if (value === null) return { text: 'null', bytes: 4 };
  const type = typeof value;
  if (type === 'boolean') return value ? { text: 'true', bytes: 4 } : { text: 'false', bytes: 5 };
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      rejectRecord('INVALID_RECORD', 'NON_FINITE_NUMBER', `Non-finite number at ${path}`, { path });
    }
    const text = JSON.stringify(Object.is(value, -0) ? 0 : value);
    return { text, bytes: utf8ByteLength(text) };
  }
  if (type === 'string') {
    const text = JSON.stringify(value);
    return { text, bytes: utf8ByteLength(text) };
  }
  if (type !== 'object') {
    rejectRecord('INVALID_RECORD', 'UNSUPPORTED_VALUE', `Unsupported value of type ${type} at ${path}`, { path });
  }
  if (ancestors.has(value)) {
    rejectRecord('INVALID_RECORD', 'CYCLIC_REFERENCE', `Cyclic reference at ${path}`, { path });
  }
  if (level > RECORD_LIMITS.maxDepth) {
    rejectRecord(
      'DEPTH_EXCEEDED',
      'DEPTH_EXCEEDED',
      `Record nesting depth exceeds ${RECORD_LIMITS.maxDepth} at ${path}`,
      { path, depth: level, limit: RECORD_LIMITS.maxDepth },
    );
  }
  if (level > state.maxDepth) state.maxDepth = level;
  if (Object.getOwnPropertySymbols(value).length > 0) {
    rejectRecord('INVALID_RECORD', 'UNSUPPORTED_VALUE', `Symbol keys are not supported at ${path}`, { path });
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      let bytes = 2;
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) {
          rejectRecord('INVALID_RECORD', 'SPARSE_ARRAY', `Sparse array at ${path}`, { path });
        }
        state.entries += 1;
        if (state.entries > RECORD_LIMITS.maxEntries) {
          rejectRecord(
            'ENTRY_LIMIT',
            'ENTRY_LIMIT',
            `Record entries exceed ${RECORD_LIMITS.maxEntries} at ${path}[${i}]`,
            { path: `${path}[${i}]`, limit: RECORD_LIMITS.maxEntries },
          );
        }
        const child = serializeRecordNode(value[i], level + 1, `${path}[${i}]`, ancestors, state);
        if (i > 0) bytes += 1;
        bytes += child.bytes;
        parts.push(child.text);
      }
      return { text: `[${parts.join(',')}]`, bytes };
    }
    if (!isPlainObject(value)) {
      rejectRecord('INVALID_RECORD', 'NON_PLAIN_OBJECT', `Non-plain object at ${path}`, { path });
    }
    const keys = Object.keys(value).sort(compareCodeUnits);
    if (Object.getOwnPropertyNames(value).length !== keys.length) {
      rejectRecord(
        'INVALID_RECORD',
        'UNSUPPORTED_VALUE',
        `Non-enumerable properties are not supported at ${path}`,
        { path },
      );
    }
    const parts = [];
    let bytes = 2;
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) {
        rejectRecord('INVALID_RECORD', 'DANGEROUS_KEY', `Dangerous key "${key}" at ${path}`, { path, key });
      }
      state.entries += 1;
      if (state.entries > RECORD_LIMITS.maxEntries) {
        rejectRecord(
          'ENTRY_LIMIT',
          'ENTRY_LIMIT',
          `Record entries exceed ${RECORD_LIMITS.maxEntries} at ${path}.${key}`,
          { path: `${path}.${key}`, limit: RECORD_LIMITS.maxEntries },
        );
      }
      const childPath = `${path}.${key}`;
      const child = serializeRecordNode(value[key], level + 1, childPath, ancestors, state);
      if (isRoot && key === 'body') state.bodyBytes = child.bytes;
      const keyToken = JSON.stringify(key);
      const keyBytes = utf8ByteLength(keyToken);
      if (parts.length > 0) bytes += 1;
      bytes += keyBytes + 1 + child.bytes;
      parts.push(`${keyToken}:${child.text}`);
    }
    return { text: `{${parts.join(',')}}`, bytes };
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Validate and measure a repository record for a store.
 *
 * Returns `{ ok: true, store, key, bytes, bodyBytes, depth, entries }` or
 * `{ ok: false, code, reason, message, details }` with a closed code
 * (`INVALID_STORE`, `INVALID_RECORD`, `DEPTH_EXCEEDED`, `ENTRY_LIMIT`,
 * `BODY_TOO_LARGE`, `RECORD_TOO_LARGE`). Never mutates or truncates the record.
 */
export function validateRecord(storeName, record) {
  const definition = STORE_BY_NAME.get(storeName);
  if (!definition) {
    return recordFailure(
      'INVALID_STORE',
      'INVALID_STORE',
      `Unknown store "${storeName}"`,
      { store: storeName },
    );
  }
  if (!isPlainObject(record)) {
    return recordFailure(
      'INVALID_RECORD',
      'NOT_PLAIN_OBJECT',
      'Record must be a plain JSON object',
      { store: storeName },
    );
  }
  if (!hasOwn(record, definition.keyPath)) {
    return recordFailure(
      'INVALID_RECORD',
      'MISSING_KEY',
      `Record is missing primary key property "${definition.keyPath}"`,
      { store: storeName, keyPath: definition.keyPath },
    );
  }
  const key = record[definition.keyPath];
  if (!isValidKey(key)) {
    return recordFailure(
      'INVALID_RECORD',
      'INVALID_KEY',
      `Record primary key "${definition.keyPath}" must be a non-empty string or finite number`,
      { store: storeName, keyPath: definition.keyPath },
    );
  }
  const state = { entries: 0, maxDepth: 0, bodyBytes: null };
  try {
    const root = serializeRecordNode(record, 1, '$', new Set(), state, true);
    const bytes = root.bytes;
    const bodyBytes = state.bodyBytes === null ? bytes : state.bodyBytes;
    if (bodyBytes > RECORD_LIMITS.maxBodyBytes) {
      return recordFailure(
        'BODY_TOO_LARGE',
        'BODY_TOO_LARGE',
        `Record body is ${bodyBytes} bytes, exceeding ${RECORD_LIMITS.maxBodyBytes}`,
        { store: storeName, bytes: bodyBytes, limit: RECORD_LIMITS.maxBodyBytes },
      );
    }
    if (bytes > RECORD_LIMITS.maxRecordBytes) {
      return recordFailure(
        'RECORD_TOO_LARGE',
        'RECORD_TOO_LARGE',
        `Record is ${bytes} bytes, exceeding ${RECORD_LIMITS.maxRecordBytes}`,
        { store: storeName, bytes, limit: RECORD_LIMITS.maxRecordBytes },
      );
    }
    return {
      ok: true,
      store: storeName,
      key,
      bytes,
      bodyBytes,
      depth: state.maxDepth,
      entries: state.entries,
    };
  } catch (signal) {
    if (signal && signal.__recordRejection) {
      return recordFailure(signal.code, signal.reason, signal.message, {
        ...signal.details,
        store: storeName,
      });
    }
    throw signal;
  }
}

/* -------------------------------------------------------------------------- */
/* Schema upgrade steps and migration export/recovery                         */
/* -------------------------------------------------------------------------- */

/**
 * Explicit versioned schema upgrade steps (Docs/PERSISTENCE.md §4.1, §10).
 * Step 1 creates the core stores; step 2 adds `checkpoints` and the `byStatus`
 * indexes on `segments` and `progress` without rewriting rows.
 */
export const SCHEMA_STEPS = Object.freeze([
  Object.freeze({
    version: 1,
    description:
      'Create meta, profiles, profileActivations, segments, scenarios, progress and settings stores',
    apply(upgradeContext) {
      for (const definition of STORE_DEFINITIONS) {
        if (definition.sinceVersion > 1) continue;
        if (!upgradeContext.hasStore(definition.name)) {
          upgradeContext.createObjectStore(definition.name, { keyPath: definition.keyPath });
        }
        for (const index of definition.indexes) {
          if (index.sinceVersion > 1) continue;
          if (!upgradeContext.hasIndex(definition.name, index.name)) {
            upgradeContext.createIndex(definition.name, index.name, index.keyPath, {
              unique: index.unique,
            });
          }
        }
      }
    },
  }),
  Object.freeze({
    version: 2,
    description:
      'Add checkpoints store and byStatus indexes on segments and progress without rewriting rows',
    apply(upgradeContext) {
      for (const definition of STORE_DEFINITIONS) {
        if (definition.sinceVersion === 2 && !upgradeContext.hasStore(definition.name)) {
          upgradeContext.createObjectStore(definition.name, { keyPath: definition.keyPath });
        }
        for (const index of definition.indexes) {
          if (index.sinceVersion !== 2) continue;
          if (!upgradeContext.hasIndex(definition.name, index.name)) {
            upgradeContext.createIndex(definition.name, index.name, index.keyPath, {
              unique: index.unique,
            });
          }
        }
      }
    },
  }),
]);

function sortRowsForMigration(rows) {
  return rows
    .map((row) => clonePlainValue(row))
    .sort((a, b) => compareCodeUnits(canonicalizeJson(a), canonicalizeJson(b)));
}

function normalizeMigrationRows(rows) {
  const normalized = {};
  const storeNames = Object.keys(rows).sort(compareCodeUnits);
  for (const storeName of storeNames) {
    const storeRows = rows[storeName];
    if (!Array.isArray(storeRows)) throw new TypeError(`rows.${storeName} must be an array`);
    normalized[storeName] = storeRows
      .map((row) => clonePlainValue(row))
      .sort((a, b) => compareCodeUnits(canonicalizeJson(a), canonicalizeJson(b)));
  }
  return normalized;
}

function computeMigrationRowsDigest(rows) {
  return sha256Hex(canonicalizeJson(normalizeMigrationRows(rows)));
}

function buildMigrationExportDocument({ sourceSchemaVersion, targetSchemaVersion, rows }) {
  const normalizedRows = normalizeMigrationRows(rows);
  const rowDigest = sha256Hex(canonicalizeJson(normalizedRows));
  const document = {
    format: MIGRATION_EXPORT_FORMAT,
    formatVersion: 1,
    sourceSchemaVersion,
    targetSchemaVersion,
    schemaMarker: { source: sourceSchemaVersion, target: targetSchemaVersion },
    rows: normalizedRows,
    rowDigest,
  };
  const checksum = sha256Hex(canonicalizeJson(document));
  return { ...document, checksum };
}

/**
 * Run the explicit schema upgrade steps inside an adapter upgrade transaction.
 * For existing schemas (oldVersion > 0) a pre-migration export document is
 * built before any schema change and reported through
 * `options.onMigrationExport`; `schema` marker rows are declared as
 * source/target rather than copied as user rows.
 */
export async function applySchemaUpgrade(upgradeContext, options = {}) {
  const oldVersion = upgradeContext.oldVersion;
  const newVersion = upgradeContext.newVersion;
  if (!Number.isInteger(newVersion) || newVersion < 1) {
    throw new PersistenceError('MIGRATION_FAILED', `Invalid target schema version ${newVersion}`);
  }
  if (newVersion > SCHEMA_VERSION) {
    throw new PersistenceError(
      'SCHEMA_TOO_NEW',
      `Schema version ${newVersion} is newer than supported version ${SCHEMA_VERSION}`,
      { currentVersion: newVersion, supportedVersion: SCHEMA_VERSION },
    );
  }
  if (!Number.isInteger(oldVersion) || oldVersion < 0 || oldVersion > newVersion) {
    throw new PersistenceError(
      'MIGRATION_FAILED',
      `Invalid migration source version ${oldVersion} -> ${newVersion}`,
    );
  }

  let migrationExport = null;
  if (oldVersion > 0 && oldVersion < newVersion) {
    const storeNames = [...upgradeContext.storeNames()].sort(compareCodeUnits);
    const rows = {};
    for (const storeName of storeNames) {
      let storeRows = await upgradeContext.getAll(storeName);
      if (storeName === 'meta') {
        storeRows = storeRows.filter((row) => !(row && row.key === 'schema'));
      }
      rows[storeName] = sortRowsForMigration(storeRows);
    }
    migrationExport = buildMigrationExportDocument({
      sourceSchemaVersion: oldVersion,
      targetSchemaVersion: newVersion,
      rows,
    });
    if (typeof options.onMigrationExport === 'function') {
      options.onMigrationExport(migrationExport);
    }
  }

  const appliedSteps = [];
  for (let version = oldVersion + 1; version <= newVersion; version++) {
    const step = SCHEMA_STEPS.find((candidate) => candidate.version === version);
    if (!step) {
      throw new PersistenceError('MIGRATION_FAILED', `No schema step defined for version ${version}`);
    }
    const applied = step.apply(upgradeContext);
    if (applied && typeof applied.then === 'function') await applied;
    appliedSteps.push(version);
  }

  let previousMigrations = null;
  try {
    previousMigrations = await upgradeContext.get('meta', 'migrations');
  } catch {
    previousMigrations = null;
  }
  const entries =
    previousMigrations && Array.isArray(previousMigrations.entries)
      ? previousMigrations.entries.map((entry) => clonePlainValue(entry))
      : [];
  entries.push({ fromVersion: oldVersion, toVersion: newVersion, steps: appliedSteps });

  await upgradeContext.put('meta', { key: 'format', format: LOCAL_FORMAT });
  await upgradeContext.put('meta', { key: 'migrations', entries });
  await upgradeContext.put('meta', { key: 'schema', schemaVersion: newVersion });

  return { oldVersion, newVersion, appliedSteps, migrationExport };
}

function exportFailure(code, reason, message, details = {}) {
  return { ok: false, code, reason, message, details };
}

/**
 * Verify a pre-migration export document: format/shape, schema marker
 * declaration, store names, document checksum and separate row digest.
 * Returns `{ ok: true, code: null, sourceSchemaVersion, targetSchemaVersion,
 * rowDigest }` or a closed failure (`EXPORT_INVALID`,
 * `EXPORT_CHECKSUM_MISMATCH`). Writes nothing.
 */
export function verifyMigrationExport(exportDocument) {
  if (!isPlainObject(exportDocument)) {
    return exportFailure('EXPORT_INVALID', 'NOT_OBJECT', 'Migration export must be a plain object');
  }
  if (exportDocument.format !== MIGRATION_EXPORT_FORMAT) {
    return exportFailure('EXPORT_INVALID', 'FORMAT_MISMATCH', 'Unknown migration export format');
  }
  if (exportDocument.formatVersion !== 1) {
    return exportFailure(
      'EXPORT_INVALID',
      'FORMAT_VERSION_UNSUPPORTED',
      `Unsupported migration export formatVersion ${exportDocument.formatVersion}`,
    );
  }
  const sourceVersion = exportDocument.sourceSchemaVersion;
  const targetVersion = exportDocument.targetSchemaVersion;
  if (!Number.isInteger(sourceVersion) || sourceVersion < 1) {
    return exportFailure('EXPORT_INVALID', 'INVALID_SOURCE_VERSION', 'Invalid sourceSchemaVersion');
  }
  if (!Number.isInteger(targetVersion) || targetVersion <= sourceVersion) {
    return exportFailure('EXPORT_INVALID', 'INVALID_TARGET_VERSION', 'Invalid targetSchemaVersion');
  }
  const marker = exportDocument.schemaMarker;
  if (
    !isPlainObject(marker) ||
    marker.source !== sourceVersion ||
    marker.target !== targetVersion
  ) {
    return exportFailure(
      'EXPORT_INVALID',
      'SCHEMA_MARKER_MISMATCH',
      'schemaMarker must declare the source and target schema versions',
    );
  }
  if (!isPlainObject(exportDocument.rows)) {
    return exportFailure('EXPORT_INVALID', 'INVALID_ROWS', 'rows must be a plain object');
  }
  const rowStoreNames = Object.keys(exportDocument.rows);
  for (const storeName of rowStoreNames) {
    if (!STORE_NAME_SET.has(storeName)) {
      return exportFailure('EXPORT_INVALID', 'UNKNOWN_STORE', `Unknown store "${storeName}" in export`, {
        store: storeName,
      });
    }
    const rows = exportDocument.rows[storeName];
    if (!Array.isArray(rows)) {
      return exportFailure('EXPORT_INVALID', 'INVALID_ROWS', `rows.${storeName} must be an array`, {
        store: storeName,
      });
    }
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (!isPlainObject(row)) {
        return exportFailure(
          'EXPORT_INVALID',
          'INVALID_ROW',
          `rows.${storeName}[${index}] must be a plain object`,
          { store: storeName, index },
        );
      }
      if (storeName === 'meta' && row.key === 'schema') {
        return exportFailure(
          'EXPORT_INVALID',
          'SCHEMA_MARKER_IN_ROWS',
          'The meta schema marker is declared as source/target, not copied in rows',
          { store: storeName, index },
        );
      }
    }
  }

  let normalizedRows;
  let canonicalDocument;
  try {
    normalizedRows = normalizeMigrationRows(exportDocument.rows);
    const { checksum: _checksum, ...documentWithoutChecksum } = exportDocument;
    canonicalDocument = canonicalizeJson(documentWithoutChecksum);
  } catch (error) {
    return exportFailure('EXPORT_INVALID', 'INVALID_JSON', `Export is not plain JSON: ${error.message}`);
  }

  const checksum = exportDocument.checksum;
  if (typeof checksum !== 'string' || !HEX_64.test(checksum)) {
    return exportFailure(
      'EXPORT_CHECKSUM_MISMATCH',
      'CHECKSUM_FORMAT',
      'Migration export checksum must be 64 lowercase hex characters',
    );
  }
  const expectedChecksum = sha256Hex(canonicalDocument);
  if (expectedChecksum !== checksum) {
    return exportFailure(
      'EXPORT_CHECKSUM_MISMATCH',
      'CHECKSUM_MISMATCH',
      'Migration export checksum does not match its contents',
    );
  }
  const expectedRowDigest = sha256Hex(canonicalizeJson(normalizedRows));
  if (exportDocument.rowDigest !== expectedRowDigest) {
    return exportFailure(
      'EXPORT_CHECKSUM_MISMATCH',
      'ROW_DIGEST_MISMATCH',
      'Migration export row digest does not match its rows',
    );
  }
  return {
    ok: true,
    code: null,
    sourceSchemaVersion: sourceVersion,
    targetSchemaVersion: targetVersion,
    rowDigest: expectedRowDigest,
  };
}


/**
 * Verify a pre-migration export document and recover its rows into an empty
 * target database at the current schema version.
 *
 * Order: verify checksum/digest before touching storage; refuse a non-empty
 * target (RECOVERY_TARGET_NOT_EMPTY); write all exported rows plus the target
 * schema marker in one transaction and recompute the row digest inside that
 * transaction (mismatch rolls back with RECOVERY_WRITE_FAILED). Returns
 * { ok, status: 'RECOVERED' | 'REJECTED', code, rowDigest, ... }.
 */
export async function recoverMigrationExport(options = {}) {
  const adapter =
    options.adapter !== undefined ? options.adapter : createIndexedDbAdapter();
  if (!adapter || typeof adapter.openDatabase !== 'function') {
    throw new TypeError('recoverMigrationExport requires an adapter with openDatabase()');
  }
  const openTimeoutMs =
    options.openTimeoutMs !== undefined ? options.openTimeoutMs : DEFAULT_OPEN_TIMEOUT_MS;
  const exportDocument = options.exportDocument;
  const rejected = (code, message, details = {}, extra = {}) => ({
    ok: false,
    status: 'REJECTED',
    code,
    reason: code,
    message: message || code,
    details,
    committed: false,
    durable: false,
    rolledBack: false,
    rowDigest: null,
    ...extra,
  });

  const verified = verifyMigrationExport(exportDocument);
  if (!verified.ok) {
    return rejected(verified.code, verified.message, {
      reason: verified.reason,
      ...verified.details,
    });
  }
  if (
    verified.sourceSchemaVersion > SCHEMA_VERSION ||
    verified.targetSchemaVersion > SCHEMA_VERSION
  ) {
    return rejected(
      'SCHEMA_TOO_NEW',
      'Migration export targets a schema newer than this build',
      {
        sourceSchemaVersion: verified.sourceSchemaVersion,
        targetSchemaVersion: verified.targetSchemaVersion,
        supportedVersion: SCHEMA_VERSION,
      },
    );
  }
  if (verified.targetSchemaVersion !== SCHEMA_VERSION) {
    return rejected(
      'EXPORT_INVALID',
      'Migration export target schema does not match this build',
      { reason: 'TARGET_VERSION_UNSUPPORTED', targetSchemaVersion: verified.targetSchemaVersion },
    );
  }

  let detectedNonEmpty = false;
  let targetConn = null;
  try {
    targetConn = await adapter.openDatabase({
      name: DB_NAME,
      version: SCHEMA_VERSION,
      timeoutMs: openTimeoutMs,
      onBlocked: () => {},
      onVersionChange: () => {
        if (targetConn) {
          try {
            targetConn.close();
          } catch {
            // Ignore.
          }
        }
      },
      onUpgrade: async (upgradeContext) => {
        if (upgradeContext.oldVersion > 0) {
          const names = [...upgradeContext.storeNames()].sort(compareCodeUnits);
          for (const storeName of names) {
            const rows = await upgradeContext.getAll(storeName);
            for (const row of rows) {
              if (storeName === 'meta' && row && META_MARKER_KEYS.has(row.key)) continue;
              detectedNonEmpty = true;
              break;
            }
            if (detectedNonEmpty) break;
          }
          if (detectedNonEmpty) {
            throw new PersistenceError(
              'RECOVERY_TARGET_NOT_EMPTY',
              'Recovery target database is not empty',
            );
          }
        }
        await applySchemaUpgrade(upgradeContext);
      },
    });
  } catch (error) {
    if (detectedNonEmpty) {
      return rejected('RECOVERY_TARGET_NOT_EMPTY', 'Recovery target database is not empty');
    }
    const code =
      error instanceof PersistenceError && error.code ? error.code : 'OPEN_FAILED';
    const mapped =
      code === 'UPGRADE_BLOCKED' ||
      code === 'SCHEMA_TOO_NEW' ||
      code === 'OPEN_TIMEOUT'
        ? code
        : 'OPEN_FAILED';
    return rejected(mapped, error && error.message ? error.message : mapped, {
      causeCode: code,
    });
  }

  try {
    let targetIsEmpty = true;
    try {
      await targetConn.runTransaction(STORE_NAMES, 'readonly', async (tx) => {
        for (const storeName of STORE_NAMES) {
          if (storeName === 'meta') {
            const rows = await tx.getAll(storeName);
            for (const row of rows) {
              if (row && META_MARKER_KEYS.has(row.key)) continue;
              targetIsEmpty = false;
              return;
            }
          } else {
            const rows = await tx.getAll(storeName, { limit: 1 });
            if (rows.length > 0) {
              targetIsEmpty = false;
              return;
            }
          }
        }
      });
    } catch (error) {
      return rejected('OPEN_FAILED', error && error.message ? error.message : 'Target inspection failed');
    }
    if (!targetIsEmpty) {
      return rejected('RECOVERY_TARGET_NOT_EMPTY', 'Recovery target database is not empty');
    }

    const exportStoreNames = Object.keys(exportDocument.rows).sort(compareCodeUnits);
    const targetStores = [...STORE_NAMES];
    try {
      await targetConn.runTransaction(targetStores, 'readwrite', async (tx) => {
        for (const storeName of targetStores) {
          await tx.clear(storeName);
        }
        for (const storeName of exportStoreNames) {
          for (const row of exportDocument.rows[storeName]) {
            await tx.put(storeName, row);
          }
        }
        await tx.put('meta', { key: 'schema', schemaVersion: SCHEMA_VERSION });
        const restoredRows = {};
        for (const storeName of exportStoreNames) {
          let rows = await tx.getAll(storeName);
          if (storeName === 'meta') {
            rows = rows.filter((row) => !(row && row.key === 'schema'));
          }
          restoredRows[storeName] = rows;
        }
        const restoredDigest = computeMigrationRowsDigest(restoredRows);
        if (restoredDigest !== verified.rowDigest) {
          throw new PersistenceError(
            'RECOVERY_WRITE_FAILED',
            'Recovered row digest does not match the export',
            { reason: 'ROW_DIGEST_MISMATCH' },
          );
        }
      });
    } catch (error) {
      return rejected('RECOVERY_WRITE_FAILED', 'Recovery write failed and was rolled back', {
        causeCode: error && error.code ? error.code : null,
        causeMessage: error && error.message ? error.message : String(error),
        reason: error && error.details && error.details.reason ? error.details.reason : null,
      });
    }
    return {
      ok: true,
      status: 'RECOVERED',
      code: null,
      reason: null,
      message: '',
      details: {},
      committed: true,
      durable: true,
      rolledBack: false,
      rowDigest: verified.rowDigest,
    };
  } finally {
    try {
      targetConn.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* In-memory lock manager (Web Locks-compatible port)                         */
/* -------------------------------------------------------------------------- */

function makeAbortError() {
  const error = new Error('The lock request was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Deterministic in-memory lock manager with Web Locks request semantics:
 * exclusive named locks, FIFO waiters, `ifAvailable` immediate denial when
 * held, and optional `AbortSignal` cancellation while queued. Used by the
 * memory storage adapter and pure tests.
 */
export function createMemoryLockManager() {
  const locks = new Map();

  function stateOf(name) {
    let entry = locks.get(name);
    if (!entry) {
      entry = { held: false, queue: [] };
      locks.set(name, entry);
    }
    return entry;
  }

  function pump(name) {
    const entry = stateOf(name);
    if (entry.held) return;
    const task = entry.queue.shift();
    if (!task) return;
    if (task.done) {
      pump(name);
      return;
    }
    if (task.signal && task.signal.aborted) {
      task.done = true;
      if (task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
      task.reject(makeAbortError());
      pump(name);
      return;
    }
    entry.held = true;
    task.granted = true;
    if (task.onAbort && task.signal) task.signal.removeEventListener('abort', task.onAbort);
    let callbackPromise;
    try {
      callbackPromise = Promise.resolve(task.callback({ name, mode: 'exclusive' }));
    } catch (error) {
      callbackPromise = Promise.reject(error);
    }
    callbackPromise.then(
      (result) => {
        entry.held = false;
        task.done = true;
        task.resolve(result);
        pump(name);
      },
      (error) => {
        entry.held = false;
        task.done = true;
        task.reject(error);
        pump(name);
      },
    );
  }

  function request(name, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (typeof callback !== 'function') throw new TypeError('lock callback must be a function');
    const config = options && typeof options === 'object' ? options : {};
    const ifAvailable = Boolean(config.ifAvailable);
    const signal = config.signal ?? null;
    return new Promise((resolve, reject) => {
      const entry = stateOf(name);
      if (signal && signal.aborted) {
        reject(makeAbortError());
        return;
      }
      if (ifAvailable && entry.held) {
        Promise.resolve()
          .then(() => callback(null))
          .then(resolve, reject);
        return;
      }
      const task = {
        callback,
        resolve,
        reject,
        ifAvailable,
        signal,
        done: false,
        granted: false,
        onAbort: null,
      };
      if (signal && typeof signal.addEventListener === 'function') {
        task.onAbort = () => {
          if (task.granted || task.done) return;
          const index = entry.queue.indexOf(task);
          if (index !== -1) entry.queue.splice(index, 1);
          task.done = true;
          task.signal.removeEventListener('abort', task.onAbort);
          task.reject(makeAbortError());
          pump(name);
        };
        signal.addEventListener('abort', task.onAbort, { once: true });
      }
      entry.queue.push(task);
      pump(name);
    });
  }

  return { request };
}

/* -------------------------------------------------------------------------- */
/* In-memory storage adapter (fake adapter for pure tests)                    */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure in-memory storage adapter sharing one browser-origin-like
 * namespace per adapter instance (databases + lock manager). Repositories that
 * share an adapter instance model two tabs of the same origin:
 *
 *   const adapter = createMemoryStorageAdapter();
 *   const tabA = createPersistenceRepository({ adapter });
 *   const tabB = createPersistenceRepository({ adapter });
 *
 * Options:
 *   locks: custom Web Locks-compatible manager (default: a fresh memory lock
 *          manager); pass `null` to model missing Web Locks and verify the
 *          fail-closed WEB_LOCKS_UNAVAILABLE path.
 *
 * The adapter enforces explicit versioned upgrades, rejects requests for older
 * versions with SCHEMA_TOO_NEW, fires versionchange notifications on existing
 * connections, reports UPGRADE_BLOCKED when an old connection stays open,
 * rolls back failed upgrades and transactions, and clones stored values like
 * IndexedDB structured cloning. It uses no DOM, timers, wall clock or random.
 */
export function createMemoryStorageAdapter(options = {}) {
  const lockManager =
    options.locks !== undefined
      ? options.locks
      : createMemoryLockManager();
  const databases = new Map();

  function createConnection(db, onVersionChange) {
    let closed = false;
    const connection = {
      name: db.name,
      get version() {
        return db.version;
      },
      get closed() {
        return closed;
      },
      close() {
        if (closed) return;
        closed = true;
        db.connections.delete(connection);
      },
      _notifyVersionChange() {
        if (typeof onVersionChange === 'function') {
          try {
            onVersionChange();
          } catch {
            // A versionchange listener error must not cancel the upgrade attempt.
          }
        }
      },
      runTransaction(storeNames, mode, executor) {
        if (closed) {
          return Promise.reject(new PersistenceError('CLOSED', 'Database connection is closed'));
        }
        const task = () => executeMemoryTransaction(db, connection, storeNames, mode, executor);
        const run = db.queue.then(task, task);
        db.queue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    };
    db.connections.add(connection);
    return connection;
  }

  async function openDatabase(openOptions = {}) {
    const { name, version, onUpgrade, onBlocked, onVersionChange } = openOptions;
    if (typeof name !== 'string' || name.length === 0) {
      throw new PersistenceError('OPEN_FAILED', 'Database name must be a non-empty string');
    }
    if (!Number.isInteger(version) || version < 1) {
      throw new PersistenceError('OPEN_FAILED', `Invalid database version ${version}`);
    }
    let db = databases.get(name);
    if (db && db.version > version) {
      throw new PersistenceError(
        'SCHEMA_TOO_NEW',
        `Database "${name}" is at schema version ${db.version}, newer than requested ${version}`,
        { currentVersion: db.version, requestedVersion: version },
      );
    }
    if (db && db.version === version) {
      return createConnection(db, onVersionChange);
    }

    const isNew = !db;
    if (isNew) {
      db = {
        name,
        version: 0,
        stores: new Map(),
        connections: new Set(),
        queue: Promise.resolve(),
      };
    }

    if (db.connections.size > 0) {
      for (const connection of [...db.connections]) {
        connection._notifyVersionChange();
      }
      if (db.connections.size > 0) {
        try {
          if (typeof onBlocked === 'function') onBlocked();
        } catch {
          // Ignore observer errors; the blocked outcome is still reported.
        }
        throw new PersistenceError(
          'UPGRADE_BLOCKED',
          `Database "${name}" upgrade is blocked by another open connection`,
        );
      }
    }

    const previousVersion = db.version;
    const previousStores = cloneStoreMap(db.stores);
    const upgradeContext = createMemoryUpgradeContext(db, previousVersion, version);
    try {
      if (typeof onUpgrade === 'function') await onUpgrade(upgradeContext);
    } catch (error) {
      db.version = previousVersion;
      db.stores = previousStores;
      throw new PersistenceError(
        'MIGRATION_FAILED',
        error && error.message ? error.message : 'Database migration failed',
        { causeCode: error && error.code ? error.code : null },
      );
    }
    db.version = version;
    if (isNew) databases.set(name, db);
    return createConnection(db, onVersionChange);
  }

  return {
    kind: 'memory',
    locks:
      lockManager && typeof lockManager.request === 'function' ? lockManager : null,
    openDatabase,
  };
}

function cloneStoreMap(stores) {
  const copy = new Map();
  for (const [storeName, store] of stores) {
    const indexes = new Map();
    for (const [indexName, index] of store.indexes) {
      indexes.set(indexName, { ...index });
    }
    const rows = new Map();
    for (const [key, row] of store.rows) rows.set(key, clonePlainValue(row));
    copy.set(storeName, {
      name: store.name,
      keyPath: store.keyPath,
      indexes,
      rows,
    });
  }
  return copy;
}

function createMemoryUpgradeContext(db, oldVersion, newVersion) {
  const requireStore = (storeName) => {
    const store = db.stores.get(storeName);
    if (!store) throw new PersistenceError('INVALID_STORE', `Unknown store "${storeName}"`);
    return store;
  };
  return {
    oldVersion,
    newVersion,
    storeNames() {
      return [...db.stores.keys()];
    },
    hasStore(storeName) {
      return db.stores.has(storeName);
    },
    hasIndex(storeName, indexName) {
      const store = db.stores.get(storeName);
      return Boolean(store && store.indexes.has(indexName));
    },
    createObjectStore(storeName, storeOptions = {}) {
      if (db.stores.has(storeName)) {
        throw new PersistenceError('OPEN_FAILED', `Store "${storeName}" already exists`);
      }
      if (typeof storeOptions.keyPath !== 'string' || storeOptions.keyPath.length === 0) {
        throw new PersistenceError('OPEN_FAILED', 'Upgrade createObjectStore requires a keyPath');
      }
      db.stores.set(storeName, {
        name: storeName,
        keyPath: storeOptions.keyPath,
        indexes: new Map(),
        rows: new Map(),
      });
    },
    createIndex(storeName, indexName, keyPath, indexOptions = {}) {
      const store = requireStore(storeName);
      if (store.indexes.has(indexName)) {
        throw new PersistenceError('OPEN_FAILED', `Index "${indexName}" already exists on "${storeName}"`);
      }
      if (typeof keyPath !== 'string' || keyPath.length === 0) {
        throw new PersistenceError('OPEN_FAILED', 'Upgrade createIndex requires a keyPath');
      }
      store.indexes.set(indexName, {
        name: indexName,
        keyPath,
        unique: Boolean(indexOptions.unique),
      });
    },
    get(storeName, key) {
      const store = requireStore(storeName);
      const value = store.rows.get(key);
      return value === undefined ? undefined : clonePlainValue(value);
    },
    getAll(storeName) {
      const store = requireStore(storeName);
      return [...store.rows.entries()]
        .sort((a, b) => compareKeys(a[0], b[0]))
        .map(([, row]) => clonePlainValue(row));
    },
    put(storeName, record) {
      const store = requireStore(storeName);
      if (!isPlainObject(record)) {
        throw new PersistenceError('INVALID_RECORD', 'Upgrade put requires a plain object record');
      }
      const key = record[store.keyPath];
      if (!isValidKey(key)) {
        throw new PersistenceError(
          'INVALID_RECORD',
          `Upgrade put record is missing a valid key "${store.keyPath}"`,
        );
      }
      store.rows.set(key, clonePlainValue(record));
      return key;
    },
  };
}

function memoryTxGetAll(store, options = {}) {
  const { index: indexName, key, limit } = options;
  const entries = [...store.rows.entries()];
  if (indexName !== undefined && indexName !== null) {
    const index = store.indexes.get(indexName);
    if (!index) {
      throw new PersistenceError('INVALID_QUERY', `Unknown index "${indexName}" on store "${store.name}"`);
    }
    const matched = [];
    for (const [primaryKey, row] of entries) {
      const indexValue = row && typeof row === 'object' ? row[index.keyPath] : undefined;
      if (!isValidKey(indexValue)) continue;
      if (key !== undefined && indexValue !== key) continue;
      matched.push([indexValue, primaryKey, row]);
    }
    matched.sort((a, b) => compareKeys(a[0], b[0]) || compareKeys(a[1], b[1]));
    const rows = matched.map(([, , row]) => clonePlainValue(row));
    return limit === undefined ? rows : rows.slice(0, limit);
  }
  entries.sort((a, b) => compareKeys(a[0], b[0]));
  let rows = entries.map(([, row]) => clonePlainValue(row));
  if (key !== undefined) rows = rows.filter((row, i) => entries[i][0] === key);
  return limit === undefined ? rows : rows.slice(0, limit);
}

function memoryTxCount(store, options = {}) {
  const { index: indexName, key } = options;
  if (indexName !== undefined && indexName !== null) {
    return memoryTxGetAll(store, { index: indexName, key }).length;
  }
  if (key !== undefined) {
    return store.rows.has(key) ? 1 : 0;
  }
  return store.rows.size;
}

async function executeMemoryTransaction(db, connection, storeNames, mode, executor) {
  if (connection.closed) {
    throw new PersistenceError('CLOSED', 'Database connection is closed');
  }
  if (mode !== 'readonly' && mode !== 'readwrite') {
    throw new PersistenceError('INVALID_TRANSACTION', `Unsupported transaction mode "${mode}"`);
  }
  if (typeof executor !== 'function') {
    throw new PersistenceError('INVALID_TRANSACTION', 'Transaction executor must be a function');
  }
  if (!Array.isArray(storeNames) || storeNames.length === 0) {
    throw new PersistenceError('INVALID_TRANSACTION', 'Transaction requires at least one store');
  }
  const names = [...new Set(storeNames)];
  for (const storeName of names) {
    if (!db.stores.has(storeName)) {
      throw new PersistenceError('INVALID_STORE', `Unknown store "${storeName}"`);
    }
  }
  const backups = new Map();
  for (const storeName of names) backups.set(storeName, cloneStoreMap(new Map([[storeName, db.stores.get(storeName)]])).get(storeName).rows);

  const requireStore = (storeName) => {
    if (!names.includes(storeName)) {
      throw new PersistenceError(
        'INVALID_TRANSACTION',
        `Store "${storeName}" is not part of this transaction`,
        { reason: 'STORE_NOT_IN_TRANSACTION', store: storeName },
      );
    }
    return db.stores.get(storeName);
  };
  const ensureWritable = () => {
    if (mode !== 'readwrite') {
      throw new PersistenceError('INVALID_TRANSACTION', 'Transaction is read-only', {
        reason: 'READ_ONLY',
      });
    }
  };

  const tx = {
    async get(storeName, key) {
      const store = requireStore(storeName);
      if (!isValidKey(key)) {
        throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
      }
      const value = store.rows.get(key);
      return value === undefined ? undefined : clonePlainValue(value);
    },
    async getAll(storeName, options = {}) {
      const store = requireStore(storeName);
      return memoryTxGetAll(store, options);
    },
    async count(storeName, options = {}) {
      const store = requireStore(storeName);
      return memoryTxCount(store, options);
    },
    async put(storeName, record) {
      ensureWritable();
      const store = requireStore(storeName);
      if (!isPlainObject(record)) {
        throw new PersistenceError('INVALID_RECORD', 'Record must be a plain object');
      }
      const key = record[store.keyPath];
      if (!isValidKey(key)) {
        throw new PersistenceError(
          'INVALID_RECORD',
          `Record is missing a valid primary key "${store.keyPath}"`,
          { reason: 'INVALID_KEY' },
        );
      }
      store.rows.set(key, clonePlainValue(record));
      return key;
    },
    async delete(storeName, key) {
      ensureWritable();
      const store = requireStore(storeName);
      if (!isValidKey(key)) {
        throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
      }
      store.rows.delete(key);
      return undefined;
    },
    async clear(storeName) {
      ensureWritable();
      const store = requireStore(storeName);
      store.rows.clear();
      return undefined;
    },
  };

  try {
    return await executor(tx);
  } catch (error) {
    for (const storeName of names) {
      const store = db.stores.get(storeName);
      store.rows = backups.get(storeName);
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Browser IndexedDB + Web Locks adapter                                      */
/* -------------------------------------------------------------------------- */

function mapIdbRequestError(error) {
  if (error instanceof PersistenceError) return error;
  const name = error && error.name ? error.name : null;
  const message = error && error.message ? error.message : String(error);
  if (name === 'QuotaExceededError') {
    return new PersistenceError('STORAGE_FULL', 'Storage quota exceeded', { causeName: name });
  }
  if (name === 'ConstraintError') {
    return new PersistenceError('INVALID_RECORD', message, { reason: 'CONSTRAINT' });
  }
  if (name === 'DataCloneError') {
    return new PersistenceError('INVALID_RECORD', message, { reason: 'DATA_CLONE' });
  }
  if (name === 'DataError' || name === 'NotFoundError') {
    return new PersistenceError('INVALID_QUERY', message, { causeName: name });
  }
  return new PersistenceError('TRANSACTION_FAILED', message, { causeName: name });
}

function mapIdbUpgradeError(error) {
  if (error instanceof PersistenceError && error.code === 'MIGRATION_FAILED') return error;
  return new PersistenceError(
    'MIGRATION_FAILED',
    error && error.message ? error.message : 'Database migration failed',
    { causeCode: error && error.code ? error.code : null },
  );
}

function mapIdbOpenError(error, blocked) {
  if (error instanceof PersistenceError) {
    if (error.code === 'SCHEMA_TOO_NEW' || error.code === 'UPGRADE_BLOCKED' || error.code === 'OPEN_TIMEOUT') {
      return error;
    }
    if (error.code === 'MIGRATION_FAILED') return error;
  }
  const name = error && error.name ? error.name : null;
  const message = error && error.message ? error.message : String(error || 'IndexedDB open failed');
  if (blocked || name === 'BlockedError') {
    return new PersistenceError('UPGRADE_BLOCKED', message);
  }
  if (name === 'VersionError') {
    return new PersistenceError('SCHEMA_TOO_NEW', 'Database is at a newer schema version than this build');
  }
  if (name === 'AbortError') {
    return new PersistenceError('MIGRATION_FAILED', message, { causeName: name });
  }
  return new PersistenceError('OPEN_FAILED', message, { causeName: name });
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(mapIdbRequestError(request.error));
  });
}

function domStringListContains(list, value) {
  if (!list) return false;
  if (typeof list.contains === 'function') return list.contains(value);
  return Array.from(list).includes(value);
}

function createIdbUpgradeContext(db, tx, oldVersion, newVersion) {
  const requireTxStore = (storeName) => tx.objectStore(storeName);
  return {
    oldVersion,
    newVersion,
    storeNames() {
      return Array.from(db.objectStoreNames);
    },
    hasStore(storeName) {
      return domStringListContains(db.objectStoreNames, storeName);
    },
    hasIndex(storeName, indexName) {
      if (!domStringListContains(db.objectStoreNames, storeName)) return false;
      return domStringListContains(tx.objectStore(storeName).indexNames, indexName);
    },
    createObjectStore(storeName, options = {}) {
      db.createObjectStore(storeName, { keyPath: options.keyPath });
    },
    createIndex(storeName, indexName, keyPath, options = {}) {
      tx.objectStore(storeName).createIndex(indexName, keyPath, { unique: Boolean(options.unique) });
    },
    get(storeName, key) {
      return idbRequest(requireTxStore(storeName).get(key));
    },
    getAll(storeName) {
      return idbRequest(requireTxStore(storeName).getAll());
    },
    put(storeName, record) {
      return idbRequest(requireTxStore(storeName).put(record));
    },
  };
}

function createIdbTxApi(dbTx, storeNames, mode, keyRangeFactory) {
  const names = new Set(storeNames);
  const requireStore = (storeName) => {
    if (!names.has(storeName)) {
      throw new PersistenceError(
        'INVALID_TRANSACTION',
        `Store "${storeName}" is not part of this transaction`,
        { reason: 'STORE_NOT_IN_TRANSACTION', store: storeName },
      );
    }
    return dbTx.objectStore(storeName);
  };
  const ensureWritable = () => {
    if (mode !== 'readwrite') {
      throw new PersistenceError('INVALID_TRANSACTION', 'Transaction is read-only', {
        reason: 'READ_ONLY',
      });
    }
  };
  const makeQuery = (key) => {
    if (key === undefined) return undefined;
    if (!keyRangeFactory || typeof keyRangeFactory.only !== 'function') {
      throw new PersistenceError('INVALID_QUERY', 'IDBKeyRange is unavailable for keyed queries');
    }
    return keyRangeFactory.only(key);
  };
  const sourceFor = (storeName, indexName) => {
    const store = requireStore(storeName);
    if (indexName === undefined || indexName === null) return store;
    return store.index(indexName);
  };
  const getAllRequest = (source, query, limit) => {
    if (query === undefined) {
      return limit === undefined ? source.getAll() : source.getAll(undefined, limit);
    }
    return limit === undefined ? source.getAll(query) : source.getAll(query, limit);
  };
  return {
    async get(storeName, key) {
      const store = requireStore(storeName);
      if (!isValidKey(key)) {
        throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
      }
      return idbRequest(store.get(key));
    },
    async getAll(storeName, options = {}) {
      const source = sourceFor(storeName, options.index);
      const query = makeQuery(options.key);
      const request = getAllRequest(source, query, options.limit);
      return idbRequest(request);
    },
    async count(storeName, options = {}) {
      const source = sourceFor(storeName, options.index);
      const query = makeQuery(options.key);
      const request = query === undefined ? source.count() : source.count(query);
      return idbRequest(request);
    },
    async put(storeName, record) {
      ensureWritable();
      const store = requireStore(storeName);
      return idbRequest(store.put(record));
    },
    async delete(storeName, key) {
      ensureWritable();
      const store = requireStore(storeName);
      if (!isValidKey(key)) {
        throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
      }
      await idbRequest(store.delete(key));
      return undefined;
    },
    async clear(storeName) {
      ensureWritable();
      const store = requireStore(storeName);
      await idbRequest(store.clear());
      return undefined;
    },
  };
}

function runIdbTransaction(db, storeNames, mode, executor, keyRangeFactory) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (error) {
      reject(mapIdbRequestError(error));
      return;
    }
    let settled = false;
    let completed = false;
    let executorSettled = false;
    let executorError = null;
    let result;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error instanceof PersistenceError ? error : mapIdbRequestError(error));
    };
    const maybeResolve = () => {
      if (settled || !completed || !executorSettled) return;
      if (executorError) {
        fail(executorError);
        return;
      }
      settled = true;
      resolve(result);
    };

    tx.oncomplete = () => {
      completed = true;
      maybeResolve();
    };
    tx.onabort = () => {
      fail(executorError || mapIdbRequestError(tx.error || new Error('Transaction aborted')));
    };
    tx.onerror = () => {
      // The request promise rejects and the executor aborts; keep the event
      // from surfacing as an unhandled transaction error.
    };

    const adapterTx = createIdbTxApi(tx, storeNames, mode, keyRangeFactory);
    let executorPromise;
    try {
      executorPromise = Promise.resolve(executor(adapterTx));
    } catch (error) {
      executorSettled = true;
      executorError = error;
      try {
        tx.abort();
      } catch {
        fail(error);
      }
      return;
    }
    executorPromise.then(
      (value) => {
        executorSettled = true;
        result = value;
        if (completed) maybeResolve();
      },
      (error) => {
        executorSettled = true;
        executorError = error;
        try {
          tx.abort();
        } catch {
          fail(error);
        }
        if (completed) fail(error);
      },
    );
  });
}

/**
 * Browser storage adapter using global IndexedDB and Web Locks.
 *
 * `indexedDB` and `locks` may be injected for probes; by default they are read
 * from `globalThis` at open time. If Web Locks are missing the adapter exposes
 * `locks: null` and the repository fails closed with WEB_LOCKS_UNAVAILABLE.
 * `timeoutMs` bounds database open/upgrade with an explicit timer.
 */
export function createIndexedDbAdapter(options = {}) {
  const lockManager =
    options.locks !== undefined
      ? options.locks
      : (globalThis.navigator && globalThis.navigator.locks) || null;
  const keyRange =
    options.IDBKeyRange !== undefined
      ? options.IDBKeyRange
      : globalThis.IDBKeyRange;

  function openDatabase(openOptions = {}) {
    const {
      name,
      version,
      onUpgrade,
      onBlocked,
      onVersionChange,
      timeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
    } = openOptions;
    return new Promise((resolve, reject) => {
      const factory = options.indexedDB !== undefined ? options.indexedDB : globalThis.indexedDB;
      if (!factory || typeof factory.open !== 'function') {
        reject(new PersistenceError('OPEN_FAILED', 'IndexedDB is unavailable'));
        return;
      }
      let settled = false;
      let upgradeError = null;
      let request = null;
      let upgradeTx = null;
      let timer = null;

      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(error instanceof PersistenceError ? error : mapIdbOpenError(error, false));
      };
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (upgradeTx) {
            try {
              upgradeTx.abort();
            } catch {
              // Ignore aborts on an already finished upgrade transaction.
            }
          }
          fail(
            new PersistenceError(
              'OPEN_TIMEOUT',
              `IndexedDB open timed out after ${timeoutMs} ms`,
            ),
          );
        }, timeoutMs);
      }
      try {
        request = factory.open(name, version);
      } catch (error) {
        fail(mapIdbOpenError(error, false));
        return;
      }

      request.onupgradeneeded = (event) => {
        const db = request.result;
        const tx = request.transaction;
        if (settled) {
          // A blocked/timed-out open request that fires an upgrade later must
          // not silently mutate the database; abort it and keep the failure.
          try {
            tx.abort();
          } catch {
            // Ignore aborts on an already finished transaction.
          }
          return;
        }
        upgradeTx = tx;
        const upgradeContext = createIdbUpgradeContext(
          db,
          tx,
          event.oldVersion,
          event.newVersion,
        );
        let upgradePromise;
        try {
          if (typeof onUpgrade === 'function') upgradePromise = onUpgrade(upgradeContext);
        } catch (error) {
          upgradeError = mapIdbUpgradeError(error);
          try {
            tx.abort();
          } catch {
            // Ignore: open request error/abort will settle the open promise.
          }
          return;
        }
        if (upgradePromise && typeof upgradePromise.then === 'function') {
          upgradePromise.then(undefined, (error) => {
            upgradeError = mapIdbUpgradeError(error);
            try {
              tx.abort();
            } catch {
              // Ignore: open request error/abort will settle the open promise.
            }
          });
        }
      };

      request.onblocked = () => {
        try {
          if (typeof onBlocked === 'function') onBlocked();
        } catch {
          // Observer errors must not change the blocked outcome.
        }
        fail(
          new PersistenceError(
            'UPGRADE_BLOCKED',
            'IndexedDB upgrade is blocked by another connection',
          ),
        );
      };

      request.onerror = () => {
        if (upgradeError) {
          fail(upgradeError);
          return;
        }
        fail(mapIdbOpenError(request.error, false));
      };

      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // Ignore late connection.
          }
          return;
        }
        let closed = false;
        const connection = {
          name: db.name,
          version: db.version,
          get closed() {
            return closed;
          },
          close() {
            if (closed) return;
            closed = true;
            try {
              db.onversionchange = null;
            } catch {
              // Ignore.
            }
            try {
              db.close();
            } catch {
              // Ignore.
            }
          },
          runTransaction(storeNames, mode, executor) {
            if (closed) {
              return Promise.reject(new PersistenceError('CLOSED', 'Database connection is closed'));
            }
            return runIdbTransaction(db, storeNames, mode, executor, keyRange);
          },
        };
        try {
          db.onversionchange = () => {
            if (typeof onVersionChange === 'function') {
              try {
                onVersionChange();
              } catch {
                // Versionchange observer errors must not block the other tab's upgrade.
              }
            }
          };
        } catch {
          // Ignore.
        }
        settled = true;
        clearTimer();
        resolve(connection);
      };
    });
  }

  return {
    kind: 'indexeddb',
    locks: lockManager && typeof lockManager.request === 'function' ? lockManager : null,
    openDatabase,
  };
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

function rejectedResult(code, message, details = {}, extra = {}) {
  return {
    status: TRANSACTION_STATUSES.REJECTED,
    ok: false,
    code,
    message: message || code,
    details: details && typeof details === 'object' ? details : {},
    value: undefined,
    committed: false,
    durable: false,
    rolledBack: false,
    ...extra,
  };
}

function mapTransactionError(error) {
  if (error instanceof PersistenceError) {
    return {
      code: error.code,
      message: error.message,
      details: error.details || {},
    };
  }
  const name = error && error.name ? error.name : null;
  if (name === 'QuotaExceededError' || (error && error.code === 'STORAGE_FULL')) {
    return {
      code: 'STORAGE_FULL',
      message: 'Storage quota exceeded',
      details: { causeName: name },
    };
  }
  return {
    code: 'TRANSACTION_FAILED',
    message: error && error.message ? error.message : String(error),
    details: { causeName: name },
  };
}

/**
 * Create the local persistence repository.
 *
 * `options.adapter` is a storage adapter (default: `createIndexedDbAdapter()`);
 * `options.openTimeoutMs` is the explicit open timeout in milliseconds
 * (default 10000). Nothing is opened until `open()` is called.
 */
export function createPersistenceRepository(options = {}) {
  const adapter =
    options.adapter !== undefined ? options.adapter : createIndexedDbAdapter();
  if (!adapter || typeof adapter.openDatabase !== 'function') {
    throw new TypeError('createPersistenceRepository requires an adapter with openDatabase()');
  }
  const openTimeoutMs =
    options.openTimeoutMs !== undefined ? options.openTimeoutMs : DEFAULT_OPEN_TIMEOUT_MS;

  let state = 'CLOSED';
  let role = 'NONE';
  let reason = null;
  let connection = null;
  let migration = null;
  let openPromise = null;
  let openEpoch = 0;
  let waitPromise = null;
  let lockEpoch = 0;
  let lockHeld = null;
  let currentWaitAbort = null;

  const getLockManager = () => {
    const locks = adapter.locks;
    return locks && typeof locks.request === 'function' ? locks : null;
  };

  function stateCode() {
    switch (state) {
      case 'CLOSED':
        return 'CLOSED';
      case 'DISPOSED':
        return 'DISPOSED';
      case 'BLOCKED_UPGRADE':
        return 'UPGRADE_BLOCKED';
      case 'RELEASED_FOR_UPGRADE':
        return 'VERSION_CHANGE';
      case 'OPENING':
        return 'NOT_READY';
      case 'FAILED':
        return reason || 'OPEN_FAILED';
      default:
        return 'NOT_READY';
    }
  }

  function statusResult() {
    if (state === 'READY') {
      return {
        ok: true,
        state,
        role,
        code: null,
        reason: reason ?? null,
        schemaVersion: connection ? connection.version : SCHEMA_VERSION,
        message: null,
        details: null,
        migration: null,
      };
    }
    return {
      ok: false,
      state,
      role,
      code: stateCode(),
      reason: reason ?? null,
      schemaVersion: null,
      message: null,
      details: null,
      migration: state === 'FAILED' && migration ? migration : null,
    };
  }

  function startWriterLockRequest({ ifAvailable, abortable }) {
    const locks = getLockManager();
    if (!locks) {
      return { promise: Promise.resolve({ outcome: 'unavailable' }), abort() {} };
    }
    const epoch = ++lockEpoch;
    let abortController = null;
    let signal;
    if (abortable && typeof AbortController === 'function') {
      abortController = new AbortController();
      signal = abortController.signal;
    }
    let resolveAcquired;
    const acquired = new Promise((resolve) => {
      resolveAcquired = resolve;
    });
    let resolveHold;
    const hold = new Promise((resolve) => {
      resolveHold = resolve;
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      resolveHold();
    };
    const lockOptions = { ifAvailable: Boolean(ifAvailable) };
    if (signal) lockOptions.signal = signal;

    let requestPromise;
    try {
      requestPromise = Promise.resolve(
        locks.request(WRITER_LOCK_NAME, lockOptions, (lock) => {
          if (!lock) {
            resolveAcquired({ granted: false, denied: true });
            return undefined;
          }
          if (epoch !== lockEpoch || state !== 'READY') {
            resolveAcquired({ granted: false, stale: true });
            return undefined;
          }
          role = 'WRITER';
          reason = null;
          lockHeld = { epoch, release };
          resolveAcquired({ granted: true });
          return hold;
        }),
      );
    } catch (error) {
      return {
        promise: Promise.resolve({ outcome: 'unavailable', error }),
        abort() {},
      };
    }
    requestPromise.then(
      () => {
        if (lockHeld && lockHeld.epoch === epoch && role !== 'WRITER') lockHeld = null;
      },
      () => {
        // Rejections (including AbortError) are observed by the race below.
      },
    );
    const raced = Promise.race([
      acquired,
      requestPromise.then(
        () => ({ granted: false, requestResolved: true }),
        (error) => ({ granted: false, requestRejected: true, error }),
      ),
    ]).then((settled) => {
      if (settled.granted === true) return { outcome: 'granted', epoch };
      if (settled.stale) return { outcome: 'stale', epoch };
      if (epoch !== lockEpoch || state !== 'READY') return { outcome: 'stale', epoch };
      if (settled.requestRejected) return { outcome: 'unavailable', epoch };
      if (settled.denied || settled.requestResolved) return { outcome: 'denied', epoch };
      return { outcome: 'unavailable', epoch };
    });
    return {
      promise: raced,
      abort() {
        if (abortController) {
          try {
            abortController.abort();
          } catch {
            // Ignore abort errors.
          }
        }
      },
    };
  }

  function releaseWriterLock() {
    lockEpoch += 1;
    if (currentWaitAbort) {
      const abort = currentWaitAbort;
      currentWaitAbort = null;
      try {
        abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const held = lockHeld;
    lockHeld = null;
    if (held) held.release();
  }

  function handleVersionChange() {
    if (state !== 'READY' && state !== 'OPENING') return;
    releaseWriterLock();
    const conn = connection;
    connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore close errors during versionchange.
      }
    }
    state = 'RELEASED_FOR_UPGRADE';
    role = 'RELEASED';
    reason = 'VERSION_CHANGE';
    if (waitPromise) waitPromise = null;
  }

  async function inspectFailedMigration(upgradeTrace) {
    const sourceVersion = upgradeTrace ? upgradeTrace.oldVersion : null;
    const targetVersion = upgradeTrace ? upgradeTrace.newVersion : SCHEMA_VERSION;
    const exportDoc = upgradeTrace ? upgradeTrace.exportDoc : null;
    if (!exportDoc) {
      return {
        sourceVersion,
        targetVersion,
        untouched: sourceVersion === 0,
        export: null,
        rowDigest: null,
        preMigrationRowDigest: null,
      };
    }
    let untouched = false;
    let currentRowDigest = null;
    if (Number.isInteger(sourceVersion) && sourceVersion > 0) {
      let sourceConn = null;
      try {
        sourceConn = await adapter.openDatabase({
          name: DB_NAME,
          version: sourceVersion,
          timeoutMs: openTimeoutMs,
          onUpgrade: () => {},
          onBlocked: () => {},
          onVersionChange: () => {},
        });
        const storeNames = Object.keys(exportDoc.rows).sort(compareCodeUnits);
        const currentRows = await sourceConn.runTransaction(storeNames, 'readonly', async (tx) => {
          const rows = {};
          for (const storeName of storeNames) {
            let storeRows = await tx.getAll(storeName);
            if (storeName === 'meta') {
              storeRows = storeRows.filter((row) => !(row && row.key === 'schema'));
            }
            rows[storeName] = storeRows;
          }
          return rows;
        });
        currentRowDigest = computeMigrationRowsDigest(currentRows);
        untouched = currentRowDigest === exportDoc.rowDigest;
      } catch {
        untouched = false;
      } finally {
        if (sourceConn) {
          try {
            sourceConn.close();
          } catch {
            // Ignore.
          }
        }
      }
    }
    return {
      sourceVersion,
      targetVersion,
      untouched,
      export: exportDoc,
      rowDigest: currentRowDigest,
      preMigrationRowDigest: exportDoc.rowDigest,
    };
  }

  async function handleOpenError(error, upgradeTrace, epoch) {
    if (epoch !== openEpoch || state !== 'OPENING') return statusResult();
    const rawCode = error instanceof PersistenceError ? error.code : 'OPEN_FAILED';
    let code = rawCode;
    if (
      code !== 'UPGRADE_BLOCKED' &&
      code !== 'SCHEMA_TOO_NEW' &&
      code !== 'OPEN_TIMEOUT' &&
      code !== 'MIGRATION_FAILED'
    ) {
      code = 'OPEN_FAILED';
    }
    const message = error && error.message ? error.message : code;
    const details = error && error.details && typeof error.details === 'object' ? error.details : null;
    if (code === 'UPGRADE_BLOCKED') {
      state = 'BLOCKED_UPGRADE';
      role = 'NONE';
      reason = 'UPGRADE_BLOCKED';
      migration = null;
      return statusResult();
    }
    if (code === 'MIGRATION_FAILED') {
      const info = await inspectFailedMigration(upgradeTrace);
      if (epoch !== openEpoch || state !== 'OPENING') return statusResult();
      migration = info;
      state = 'FAILED';
      role = 'NONE';
      reason = 'MIGRATION_FAILED';
      return {
        ...statusResult(),
        message,
        details,
      };
    }
    state = 'FAILED';
    role = 'NONE';
    reason = code;
    migration = null;
    return {
      ok: false,
      state,
      role,
      code,
      reason: code,
      schemaVersion: null,
      message,
      details,
      migration: null,
    };
  }

  function performOpen() {
    const epoch = ++openEpoch;
    state = 'OPENING';
    role = 'NONE';
    reason = null;
    connection = null;
    migration = null;
    waitPromise = null;
    const upgradeTrace = { oldVersion: null, newVersion: null, exportDoc: null };

    const promise = (async () => {
      let conn = null;
      try {
        conn = await adapter.openDatabase({
          name: DB_NAME,
          version: SCHEMA_VERSION,
          timeoutMs: openTimeoutMs,
          onBlocked: () => {},
          onVersionChange: () => {
            handleVersionChange();
          },
          onUpgrade: async (upgradeContext) => {
            upgradeTrace.oldVersion = upgradeContext.oldVersion;
            upgradeTrace.newVersion = upgradeContext.newVersion;
            const upgraded = await applySchemaUpgrade(upgradeContext, {
              onMigrationExport: (document) => {
                upgradeTrace.exportDoc = document;
              },
            });
            if (upgraded && upgraded.migrationExport && !upgradeTrace.exportDoc) {
              upgradeTrace.exportDoc = upgraded.migrationExport;
            }
          },
        });
      } catch (error) {
        if (epoch !== openEpoch || state !== 'OPENING') return statusResult();
        return handleOpenError(error, upgradeTrace, epoch);
      }
      if (epoch !== openEpoch || state !== 'OPENING') {
        try {
          conn.close();
        } catch {
          // Ignore close of a superseded connection.
        }
        return statusResult();
      }
      connection = conn;
      state = 'READY';
      role = 'NONE';
      reason = null;
      migration = null;
      return {
        ok: true,
        state,
        role,
        code: null,
        reason: null,
        schemaVersion: conn.version ?? SCHEMA_VERSION,
        message: null,
        details: null,
        migration: null,
      };
    })();

    promise.then(
      () => {
        if (openPromise === promise) openPromise = null;
      },
      () => {
        if (openPromise === promise) openPromise = null;
      },
    );
    return promise;
  }

  function open() {
    if (state === 'OPENING' && openPromise) return openPromise;
    if (state === 'READY') return Promise.resolve(statusResult());
    if (state === 'CLOSED') {
      openPromise = performOpen();
      return openPromise;
    }
    return Promise.resolve(statusResult());
  }

  function retryBlockedUpgrade() {
    if (state === 'OPENING' && openPromise) return openPromise;
    if (state === 'READY') return Promise.resolve(statusResult());
    if (state !== 'BLOCKED_UPGRADE') return Promise.resolve(statusResult());
    openPromise = performOpen();
    return openPromise;
  }

  async function claim() {
    if (state !== 'READY') {
      return { ok: false, state, role, code: stateCode(), reason: reason ?? null };
    }
    if (role === 'WRITER') {
      return { ok: true, state, role: 'WRITER', code: null, reason: null };
    }
    if (role === 'WAITING') {
      return { ok: false, state, role: 'WAITING', code: null, reason: null };
    }
    const request = startWriterLockRequest({ ifAvailable: true, abortable: false });
    const settled = await request.promise;
    if (state !== 'READY') {
      return { ok: false, state, role, code: stateCode(), reason: reason ?? null };
    }
    if (settled.outcome === 'granted') {
      return { ok: true, state, role: 'WRITER', code: null, reason: null };
    }
    if (settled.outcome === 'unavailable') {
      role = 'READ_ONLY';
      reason = 'WEB_LOCKS_UNAVAILABLE';
      return { ok: false, state, role, code: 'WEB_LOCKS_UNAVAILABLE', reason };
    }
    if (settled.outcome === 'denied') {
      role = 'READ_ONLY';
      reason = 'WRITER_HELD_BY_OTHER_TAB';
      return { ok: false, state, role, code: 'WRITER_HELD_BY_OTHER_TAB', reason };
    }
    // Stale request while still READY (for example an overlapping role change).
    return { ok: false, state, role, code: role === 'WRITER' ? null : 'WRITER_REQUIRED', reason };
  }

  function wait() {
    if (state !== 'READY') {
      return Promise.resolve({ ok: false, state, role, code: stateCode(), reason: reason ?? null });
    }
    if (role === 'WRITER') {
      return Promise.resolve({ ok: true, state, role: 'WRITER', code: null, reason: null });
    }
    if (waitPromise) return waitPromise;
    if (!getLockManager()) {
      role = 'READ_ONLY';
      reason = 'WEB_LOCKS_UNAVAILABLE';
      return Promise.resolve({
        ok: false,
        state,
        role,
        code: 'WEB_LOCKS_UNAVAILABLE',
        reason,
      });
    }
    role = 'WAITING';
    reason = null;
    const request = startWriterLockRequest({ ifAvailable: false, abortable: true });
    currentWaitAbort = request.abort;
    const promise = request.promise.then((settled) => {
      if (currentWaitAbort === request.abort) currentWaitAbort = null;
      if (waitPromise === promise) waitPromise = null;
      if (state !== 'READY') {
        return { ok: false, state, role, code: stateCode(), reason: reason ?? null };
      }
      if (settled.outcome === 'granted') {
        return { ok: true, state, role: 'WRITER', code: null, reason: null };
      }
      if (settled.outcome === 'unavailable') {
        role = 'READ_ONLY';
        reason = 'WEB_LOCKS_UNAVAILABLE';
        return { ok: false, state, role, code: 'WEB_LOCKS_UNAVAILABLE', reason };
      }
      if (settled.outcome === 'denied') {
        role = 'READ_ONLY';
        reason = 'WRITER_HELD_BY_OTHER_TAB';
        return { ok: false, state, role, code: 'WRITER_HELD_BY_OTHER_TAB', reason };
      }
      if (role === 'WAITING') role = 'RELEASED';
      return { ok: false, state, role, code: 'WRITER_REQUIRED', reason };
    });
    waitPromise = promise;
    return promise;
  }

  async function releaseWriter() {
    if (state === 'READY' && (role === 'WRITER' || role === 'WAITING')) {
      if (role === 'WAITING') {
        lockEpoch += 1;
        if (currentWaitAbort) {
          const abort = currentWaitAbort;
          currentWaitAbort = null;
          try {
            abort();
          } catch {
            // Ignore abort errors.
          }
        }
      }
      releaseWriterLock();
      role = 'RELEASED';
      reason = null;
      return { ok: true, state, role, code: null, reason: null };
    }
    if (state !== 'READY' && state !== 'RELEASED_FOR_UPGRADE') {
      return { ok: false, state, role, code: stateCode(), reason: reason ?? null };
    }
    return { ok: true, state, role, code: null, reason: reason ?? null };
  }

  async function close() {
    if (state === 'CLOSED' || state === 'DISPOSED') {
      return { ok: true, state, role, code: null };
    }
    openEpoch += 1;
    releaseWriterLock();
    const conn = connection;
    connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore close errors.
      }
    }
    state = 'CLOSED';
    role = 'NONE';
    reason = null;
    waitPromise = null;
    return { ok: true, state, role, code: null };
  }

  async function dispose() {
    if (state === 'DISPOSED') {
      return { ok: true, state, role, code: null };
    }
    openEpoch += 1;
    releaseWriterLock();
    const conn = connection;
    connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore close errors.
      }
    }
    state = 'DISPOSED';
    role = 'NONE';
    reason = null;
    waitPromise = null;
    return { ok: true, state, role, code: null };
  }

  function validateInTransactionStore(storeNames, storeName) {
    if (!STORE_NAME_SET.has(storeName)) {
      throw new PersistenceError('INVALID_STORE', `Unknown store "${storeName}"`, {
        store: storeName,
      });
    }
    if (!storeNames.includes(storeName)) {
      throw new PersistenceError(
        'INVALID_TRANSACTION',
        `Store "${storeName}" is not part of this transaction`,
        { reason: 'STORE_NOT_IN_TRANSACTION', store: storeName },
      );
    }
  }

  function validateIndexOption(storeName, indexName) {
    if (indexName === undefined || indexName === null) return;
    const definition = STORE_BY_NAME.get(storeName);
    if (!definition || !definition.indexes.some((index) => index.name === indexName)) {
      throw new PersistenceError(
        'INVALID_QUERY',
        `Unknown index "${indexName}" on store "${storeName}"`,
        { store: storeName, index: indexName },
      );
    }
  }

  function normalizeListOptions(storeName, options) {
    if (options === undefined || options === null) {
      return { index: undefined, key: undefined, limit: RECORD_LIMITS.maxListRows };
    }
    if (!isPlainObject(options)) {
      throw new PersistenceError('INVALID_QUERY', 'List options must be a plain object');
    }
    const { index, key, limit: rawLimit } = options;
    if (index !== undefined && index !== null && typeof index !== 'string') {
      throw new PersistenceError('INVALID_QUERY', 'Index name must be a string', {
        reason: 'INVALID_INDEX',
      });
    }
    const indexName = index === null ? undefined : index;
    validateIndexOption(storeName, indexName);
    if (key !== undefined && !isValidKey(key)) {
      throw new PersistenceError('INVALID_QUERY', 'Invalid query key', {
        reason: 'INVALID_KEY',
      });
    }
    let limit = RECORD_LIMITS.maxListRows;
    if (rawLimit !== undefined) {
      if (!Number.isInteger(rawLimit) || rawLimit < 1) {
        throw new PersistenceError('INVALID_QUERY', 'List limit must be a positive integer', {
          reason: 'INVALID_LIMIT',
          limit: rawLimit,
        });
      }
      if (rawLimit > RECORD_LIMITS.maxListRows) {
        throw new PersistenceError(
          'LIST_LIMIT',
          `List limit ${rawLimit} exceeds ${RECORD_LIMITS.maxListRows} rows`,
          { limit: rawLimit, maxListRows: RECORD_LIMITS.maxListRows },
        );
      }
      limit = rawLimit;
    }
    return { index: indexName, key, limit };
  }

  function normalizeCountOptions(storeName, options) {
    if (options === undefined || options === null) return { index: undefined, key: undefined };
    if (!isPlainObject(options)) {
      throw new PersistenceError('INVALID_QUERY', 'Count options must be a plain object');
    }
    const { index, key } = options;
    if (index !== undefined && index !== null && typeof index !== 'string') {
      throw new PersistenceError('INVALID_QUERY', 'Index name must be a string', {
        reason: 'INVALID_INDEX',
      });
    }
    const indexName = index === null ? undefined : index;
    validateIndexOption(storeName, indexName);
    if (key !== undefined && !isValidKey(key)) {
      throw new PersistenceError('INVALID_QUERY', 'Invalid query key', {
        reason: 'INVALID_KEY',
      });
    }
    return { index: indexName, key };
  }

  function createRepositoryTransaction(adapterTx, storeNames, mode) {
    const names = [...storeNames];
    const tx = {
      stores: Object.freeze(names.slice()),
      mode,
      async get(storeName, key) {
        validateInTransactionStore(names, storeName);
        if (!isValidKey(key)) {
          throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
        }
        return adapterTx.get(storeName, key);
      },
      async getAll(storeName, options) {
        validateInTransactionStore(names, storeName);
        const normalized = normalizeListOptions(storeName, options);
        const rows = await adapterTx.getAll(storeName, {
          index: normalized.index,
          key: normalized.key,
          limit: normalized.limit + 1,
        });
        if (rows.length > normalized.limit) {
          throw new PersistenceError(
            'LIST_LIMIT',
            `List query returned more than ${normalized.limit} rows`,
            { limit: normalized.limit, maxListRows: RECORD_LIMITS.maxListRows },
          );
        }
        return rows;
      },
      async list(storeName, options) {
        return tx.getAll(storeName, options);
      },
      async count(storeName, options) {
        validateInTransactionStore(names, storeName);
        const normalized = normalizeCountOptions(storeName, options);
        return adapterTx.count(storeName, normalized);
      },
      async put(storeName, record) {
        validateInTransactionStore(names, storeName);
        if (mode !== 'readwrite') {
          throw new PersistenceError('INVALID_TRANSACTION', 'Transaction is read-only', {
            reason: 'READ_ONLY',
          });
        }
        const validation = validateRecord(storeName, record);
        if (!validation.ok) {
          throw new PersistenceError(validation.code, validation.message, {
            reason: validation.reason,
            ...validation.details,
          });
        }
        return adapterTx.put(storeName, record);
      },
      async delete(storeName, key) {
        validateInTransactionStore(names, storeName);
        if (mode !== 'readwrite') {
          throw new PersistenceError('INVALID_TRANSACTION', 'Transaction is read-only', {
            reason: 'READ_ONLY',
          });
        }
        if (!isValidKey(key)) {
          throw new PersistenceError('INVALID_QUERY', 'Invalid key', { reason: 'INVALID_KEY' });
        }
        return adapterTx.delete(storeName, key);
      },
      async remove(storeName, key) {
        return tx.delete(storeName, key);
      },
      async clear(storeName) {
        validateInTransactionStore(names, storeName);
        if (mode !== 'readwrite') {
          throw new PersistenceError('INVALID_TRANSACTION', 'Transaction is read-only', {
            reason: 'READ_ONLY',
          });
        }
        return adapterTx.clear(storeName);
      },
    };
    return tx;
  }

  async function runTransaction(options) {
    if (state !== 'READY' || !connection) {
      return rejectedResult(stateCode(), stateCode());
    }
    if (!isPlainObject(options)) {
      return rejectedResult('INVALID_TRANSACTION', 'runTransaction expects an options object');
    }
    const { stores, mode = 'readwrite', crashAt = null, execute } = options;
    if (typeof execute !== 'function') {
      return rejectedResult('INVALID_TRANSACTION', 'Transaction execute must be a function');
    }
    if (!Array.isArray(stores) || stores.length === 0) {
      return rejectedResult('INVALID_TRANSACTION', 'Transaction requires a non-empty stores array');
    }
    const storeNames = [];
    for (const storeName of stores) {
      if (typeof storeName !== 'string' || !STORE_NAME_SET.has(storeName)) {
        return rejectedResult('INVALID_STORE', `Unknown store "${String(storeName)}"`, {
          store: storeName,
        });
      }
      if (!storeNames.includes(storeName)) storeNames.push(storeName);
    }
    if (mode !== 'readonly' && mode !== 'readwrite') {
      return rejectedResult('INVALID_TRANSACTION', `Unsupported transaction mode "${String(mode)}"`);
    }
    if (mode === 'readwrite' && role !== 'WRITER') {
      return rejectedResult(
        'WRITER_REQUIRED',
        'Only the tab holding the exclusive writer lock may write',
        { role, state },
      );
    }
    if (crashAt !== null && crashAt !== undefined && crashAt !== 'beforeCommit' && crashAt !== 'afterCommit') {
      return rejectedResult('INVALID_TRANSACTION', `Unknown crash injection point "${String(crashAt)}"`);
    }
    if (mode === 'readonly' && crashAt !== null && crashAt !== undefined) {
      return rejectedResult('INVALID_TRANSACTION', 'Crash injection requires a readwrite transaction');
    }

    let started = false;
    let value;
    try {
      started = true;
      value = await connection.runTransaction(storeNames, mode, async (adapterTx) => {
        const tx = createRepositoryTransaction(adapterTx, storeNames, mode);
        const result = await execute(tx);
        if (mode === 'readwrite' && crashAt === 'beforeCommit') {
          throw new PersistenceError(
            'CRASH_BEFORE_COMMIT',
            'Injected crash before transaction commit',
            { crashPoint: 'beforeCommit' },
          );
        }
        return result;
      });
    } catch (error) {
      const mapped = mapTransactionError(error);
      return rejectedResult(mapped.code, mapped.message, mapped.details, {
        rolledBack: started,
      });
    }
    if (mode === 'readwrite' && crashAt === 'afterCommit') {
      return {
        status: TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT,
        ok: false,
        code: 'CRASHED_AFTER_COMMIT',
        message: 'Injected crash after durable commit',
        details: { crashPoint: 'afterCommit' },
        value,
        committed: true,
        durable: true,
        rolledBack: false,
      };
    }
    return {
      status: TRANSACTION_STATUSES.COMMITTED,
      ok: true,
      code: null,
      message: '',
      details: {},
      value,
      committed: true,
      durable: true,
      rolledBack: false,
    };
  }

  async function runRead(storeName, execute) {
    if (state !== 'READY' || !connection) {
      throw new PersistenceError(stateCode(), stateCode());
    }
    if (typeof storeName !== 'string' || !STORE_NAME_SET.has(storeName)) {
      throw new PersistenceError('INVALID_STORE', `Unknown store "${String(storeName)}"`, {
        store: storeName,
      });
    }
    const result = await runTransaction({
      stores: [storeName],
      mode: 'readonly',
      execute,
    });
    if (result.status !== TRANSACTION_STATUSES.COMMITTED) {
      throw new PersistenceError(result.code, result.message, result.details);
    }
    return result.value;
  }

  function put(storeName, record, mutationOptions = {}) {
    return runTransaction({
      stores: [storeName],
      mode: 'readwrite',
      crashAt: mutationOptions && mutationOptions.crashAt,
      execute: (tx) => tx.put(storeName, record),
    });
  }

  function remove(storeName, key, mutationOptions = {}) {
    return runTransaction({
      stores: [storeName],
      mode: 'readwrite',
      crashAt: mutationOptions && mutationOptions.crashAt,
      execute: (tx) => tx.delete(storeName, key),
    });
  }

  function clear(storeName, mutationOptions = {}) {
    return runTransaction({
      stores: [storeName],
      mode: 'readwrite',
      crashAt: mutationOptions && mutationOptions.crashAt,
      execute: (tx) => tx.clear(storeName),
    });
  }

  function get(storeName, key) {
    return runRead(storeName, (tx) => tx.get(storeName, key));
  }

  function getAll(storeName, queryOptions) {
    return runRead(storeName, (tx) => tx.getAll(storeName, queryOptions));
  }

  function count(storeName, queryOptions) {
    return runRead(storeName, (tx) => tx.count(storeName, queryOptions));
  }

  function status() {
    return Object.freeze({
      state,
      role,
      reason: reason ?? null,
      schemaVersion: state === 'READY' && connection ? connection.version : null,
      targetSchemaVersion: SCHEMA_VERSION,
      format: LOCAL_FORMAT,
      dbName: DB_NAME,
      lockName: WRITER_LOCK_NAME,
      migration,
    });
  }

  return {
    get state() {
      return state;
    },
    get role() {
      return role;
    },
    get reason() {
      return reason;
    },
    get schemaVersion() {
      return state === 'READY' && connection ? connection.version : null;
    },
    get migration() {
      return migration;
    },
    get dbName() {
      return DB_NAME;
    },
    get lockName() {
      return WRITER_LOCK_NAME;
    },
    status,
    open,
    retryBlockedUpgrade,
    claim,
    wait,
    releaseWriter,
    close,
    dispose,
    get,
    getAll,
    list: getAll,
    count,
    put,
    delete: remove,
    remove,
    clear,
    runTransaction,
  };
}
