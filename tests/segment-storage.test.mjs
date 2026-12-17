/**
 * Deterministic tests for PBI 339: segment storage manifest/chunks/seal with
 * FNV-1a 64 digest, incomplete-read reasons, incremental bounded compaction,
 * bounded FIFO write queue (off-tick, overflow reported), aggregate evidence
 * linked to separate profiles and deletion/eviction isolation.
 *
 * Pure Node tests: in-memory PBI 337 adapter/repository, PBI 291 recorder and
 * segment ledger, PBI 292 opportunity registry, PBI 294 evidence ledger and
 * PBI 296 profile store; no DOM, wall clock, timers, network or unseeded
 * randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ANALYSIS_CADENCE_TICKS,
  SEGMENT_AGGREGATE_EVIDENCE_FORMAT,
  SEGMENT_COMPLETENESS,
  SEGMENT_DOMAINS,
  SEGMENT_EVENT_KINDS,
  SEGMENT_RECORD_KINDS,
  SEGMENT_ROW_STATUSES,
  SEGMENT_STORAGE_CODES,
  SEGMENT_STORAGE_LIMITS,
  SEGMENT_STORAGE_TICK_HZ,
  SEGMENT_STORAGE_VERSION,
  aggregateEvidenceRecordId,
  buildAggregateEvidence,
  chunkRecordId,
  computeSegmentDigest,
  createRecorderCompactionSource,
  createSegmentCompactor,
  createSegmentStorage,
  createSegmentWriteQueue,
  deleteStoredSegment,
  evictStoredSegments,
  fnv1a64Hex,
  linkAggregateEvidenceToProfile,
  manifestRecordId,
  prepareSegmentStoragePayload,
  readAggregateEvidence,
  readStoredSegment,
  saveAggregateEvidence,
  sealRecordId,
  sealStoredSegment,
  verifySegmentDigest,
  verifyStoredSegment,
  writeSegmentChunk,
  writeSegmentManifest,
  writeStoredSegment,
} from '../src/core/segment-storage.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  OVERFLOW_POLICIES,
  createTickRecorder,
} from '../src/sim/telemetry.js';
import {
  SEGMENT_CLOSE_REASONS,
  createSegmentLedger,
} from '../src/sim/segments.js';
import { createOpportunityRegistry } from '../src/sim/opportunities.js';
import { createEvidenceLedger } from '../src/sim/evidence.js';
import {
  createProfileStore,
  validateProfileDelta,
} from '../src/sim/profiles.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
  runTicks,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

async function openRepository(adapter = createMemoryStorageAdapter()) {
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  assert.equal(repository.role, 'WRITER');
  return repository;
}

function instrumentRepository(repository) {
  const puts = new Map();
  const deletes = new Map();
  const counters = { writeTransactions: 0, readTransactions: 0 };
  const proxy = {
    get state() { return repository.state; },
    get role() { return repository.role; },
    runTransaction(options) {
      if (options.mode !== 'readonly') {
        counters.writeTransactions += 1;
        const execute = options.execute;
        return repository.runTransaction({
          ...options,
          execute: async (tx) => execute({
            stores: tx.stores,
            mode: tx.mode,
            get: tx.get,
            getAll: tx.getAll,
            list: tx.list,
            count: tx.count,
            clear: tx.clear,
            remove: tx.remove,
            put: (store, record) => {
              puts.set(record.recordId, (puts.get(record.recordId) ?? 0) + 1);
              return tx.put(store, record);
            },
            delete: (store, key) => {
              deletes.set(key, (deletes.get(key) ?? 0) + 1);
              return tx.delete(store, key);
            },
          }),
        });
      }
      counters.readTransactions += 1;
      return repository.runTransaction(options);
    },
  };
  return { proxy, puts, deletes, counters };
}

function createGatedAdapter() {
  const base = createMemoryStorageAdapter();
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const counters = { transactionCalls: 0, released: false };
  const adapter = {
    kind: 'memory',
    locks: base.locks,
    async openDatabase(openOptions) {
      const conn = await base.openDatabase(openOptions);
      return {
        name: conn.name,
        get version() { return conn.version; },
        get closed() { return conn.closed; },
        close() { conn.close(); },
        runTransaction(storeNames, mode, executor) {
          counters.transactionCalls += 1;
          return gate.then(() => conn.runTransaction(storeNames, mode, executor));
        },
      };
    },
  };
  return {
    adapter,
    counters,
    release() {
      if (counters.released) return;
      counters.released = true;
      releaseGate();
    },
  };
}

function createFailingWriteRepository(repository) {
  let failureCode = null;
  const proxy = {
    get state() { return repository.state; },
    get role() { return repository.role; },
    setFailure(code) { failureCode = code; },
    runTransaction(options) {
      if (failureCode && options.mode !== 'readonly') {
        const code = failureCode;
        failureCode = null;
        return Promise.resolve({
          status: 'REJECTED',
          ok: false,
          code,
          message: code,
          details: {},
          value: undefined,
          committed: false,
          durable: false,
          rolledBack: false,
        });
      }
      return repository.runTransaction(options);
    },
  };
  return proxy;
}

function segmentHeaderInput(overrides = {}) {
  const {
    closeReason: _closeReason,
    closeTick: _closeTick,
    ...rest
  } = overrides;
  return {
    segmentId: 'seg:1',
    sessionId: 'session:1',
    worldEpoch: 2,
    playerId: 'player:1',
    profileId: 'profile:1',
    learningEpoch: 0,
    baseVersionId: 'base-v1',
    vehicleId: 'vehicle:1',
    incarnation: 0,
    classId: 'sedan',
    inputSource: 'PLAYER',
    mode: 'LEARNING',
    engineVersion: 'engine-v1',
    mapVersion: 'map-v1',
    catalogVersion: 'catalog-v1',
    controlPreferencesVersion: 'prefs-v1',
    openTick: 0,
    ...rest,
  };
}

function makeClosedSegment(overrides = {}) {
  const ledger = createSegmentLedger({ maxRetained: 8, maxSeen: 64 });
  const opened = ledger.openSegment(segmentHeaderInput(overrides));
  assert.equal(opened.ok, true, `openSegment failed: ${opened.reason}`);
  const closed = ledger.closeSegment(
    overrides.closeReason ?? SEGMENT_CLOSE_REASONS.MODE_CHANGE,
    overrides.closeTick ?? 120,
  );
  assert.equal(closed.ok, true, `closeSegment failed: ${closed.reason}`);
  return closed.segment;
}

function makeEvents(count = 20, startTick = 0, cadence = 6) {
  const events = [];
  for (let index = 0; index < count; index += 1) {
    const tick = startTick + index * cadence;
    events.push({
      kind: SEGMENT_EVENT_KINDS.SAMPLE,
      tick,
      sample: {
        tick,
        speed: 10 + index * 0.25,
        note: `sample-padding-${String(index).padStart(2, '0')}-${'x'.repeat(190)}`,
      },
    });
  }
  return events;
}

function wrapPayload(segment, events, overrides = {}) {
  return { segment, events, ...overrides };
}

function makeFrame(overrides = {}) {
  const tick = overrides.tick ?? 0;
  return {
    tick,
    x: 1.5,
    z: -2.5,
    yaw: 0.25,
    vx: 3.25,
    vz: -4.5,
    speed: 12.5,
    longAccel: 1.25,
    latAccel: -0.75,
    rawInput: { gas: 0.5, brake: 0, turn: 0.12, handbrake: 0 },
    command: { gas: 0.45, brake: 0, turn: 0.1, handbrake: 0 },
    classId: 'sedan',
    classMaxAcceleration: 4.2,
    classMaxBraking: 8.4,
    classMaxLateralAcceleration: 12.5,
    wheelbaseM: 2.72,
    trackM: 1.56,
    laneId: 'lane:1',
    roadKind: 'URBAN',
    postedSpeedLimitMps: 14,
    curveRadiusM: 120,
    leaderId: 'vehicle:leader',
    leaderGapM: 18.5,
    headwayS: 1.5,
    signalId: 'signal:1',
    signalMovementId: 'movement:1',
    signalPhase: 'GREEN',
    stopLineId: 'stop-line:1',
    stopLineDistanceM: 22,
    conflictId: 'conflict:1',
    ridePhase: 'TO_PICKUP',
    mode: 'LEARNING',
    inputSource: 'PLAYER',
    ...overrides,
  };
}

function makeEvidenceEntry(key, opportunityOverrides = {}, entryOverrides = {}) {
  const { windowOverrides, ...rest } = entryOverrides;
  const opportunity = {
    opportunityId: 'opp:1',
    occurrence: 0,
    kind: 'STOP',
    sessionId: 'session:ev',
    worldEpoch: 1,
    vehicleId: 'vehicle:1',
    incarnation: 0,
    segmentId: 'seg:ev:1',
    state: 'RESOLVED',
    learningEligible: true,
    outcome: 'STOPPED',
    ...opportunityOverrides,
  };
  const window = {
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: true,
    label: 'FREE_TRAFFIC',
    class: 'ELIGIBLE',
    observability: { observable: true, reason: 'CONTROLLED_FIXTURE' },
    ...(windowOverrides ?? {}),
  };
  return { key, opportunity, window, prefix: true, observedTicks: 60, ...rest };
}

/* -------------------------------------------------------------------------- */
/* Pure payload, digest and chunk contract                                    */
/* -------------------------------------------------------------------------- */

test('segment storage constants, FNV-1a 64 digest and chunk bounds match docs', () => {
  assert.equal(SEGMENT_STORAGE_VERSION, '339-segment-storage-v1');
  assert.equal(SEGMENT_STORAGE_TICK_HZ, 120);
  assert.equal(ANALYSIS_CADENCE_TICKS, 6);
  assert.equal(SEGMENT_STORAGE_LIMITS.chunkTargetBytes, 4096);
  assert.equal(SEGMENT_STORAGE_LIMITS.maxChunksPerSegment, 64);
  assert.equal(SEGMENT_STORAGE_LIMITS.maxSegmentBytes, 4 * 1024 * 1024);
  assert.equal(fnv1a64Hex(''), 'cbf29ce484222325');
  assert.match(computeSegmentDigest([]), /^[0-9a-f]{16}$/);
  assert.equal(computeSegmentDigest([]), computeSegmentDigest([]));
  assert.notEqual(computeSegmentDigest([{ tick: 0 }]), computeSegmentDigest([{ tick: 1 }]));
  assert.equal(verifySegmentDigest([{ tick: 0 }], computeSegmentDigest([{ tick: 0 }])).ok, true);
  assert.equal(verifySegmentDigest([{ tick: 1 }], computeSegmentDigest([{ tick: 0 }])).code, 'DIGEST_MISMATCH');
  assert.equal(verifySegmentDigest([], 'not-a-digest').code, 'INVALID_FIELD');

  const segment = makeClosedSegment({ closeTick: 120 });
  const events = makeEvents(20);
  const prepared = prepareSegmentStoragePayload(wrapPayload(segment, events));
  assert.equal(prepared.ok, true, prepared.message);
  assertFrozen(prepared);
  assert.equal(prepared.segmentId, 'seg:1');
  assert.equal(prepared.eventCount, 20);
  assert.equal(prepared.chunkCount >= 2 && prepared.chunkCount <= 64, true);
  assert.equal(prepared.totalBytes <= SEGMENT_STORAGE_LIMITS.maxSegmentBytes, true);
  assert.equal(prepared.digest, computeSegmentDigest(prepared.events));
  for (let index = 0; index < prepared.chunks.length; index += 1) {
    const chunk = prepared.chunks[index];
    assert.equal(chunk.sequence, index);
    assert.equal(chunk.chunkCount, prepared.chunkCount);
    assert.equal(chunk.byteLength <= 4096, true);
    assert.equal(chunk.cadenceTicks, 6);
    assert.equal(chunk.alignmentTick, 0);
    assert.equal(chunk.continuity.previousChunkSequence, index > 0 ? index - 1 : null);
    assert.equal(chunk.continuity.nextChunkSequence, index < prepared.chunkCount - 1 ? index + 1 : null);
    assert.equal(chunk.completeness.degree, 'COMPLETE');
    assert.equal(chunk.completeness.reason, null);
    assert.equal(chunk.events.every((event) => event.eventSeq >= 0), true);
  }
  assert.equal(prepared.manifestRow.status, SEGMENT_ROW_STATUSES.UNSEALED);
  assert.equal(prepared.manifestRow.sealed, false);
  assert.equal(prepared.manifestRow.kind, SEGMENT_RECORD_KINDS.MANIFEST);
  assert.equal(prepared.manifestRow.domain, SEGMENT_DOMAINS.INTERVENTION_TELEMETRY);
  assert.equal(prepared.manifestRow.chunkCount, prepared.chunkCount);
  assert.equal(prepared.manifestRow.eventCount, 20);
  assert.equal(prepared.chunkRows.length, prepared.chunkCount);
  assert.equal(prepared.chunkRows[0].recordId, chunkRecordId('seg:1', 0));
  assert.equal(prepared.manifestRecordId, manifestRecordId('seg:1'));

  // Deterministic preparation with explicit small chunk target yields bounded chunks.
  const smallEvents = Array.from({ length: 6 }, (_, index) => ({
    kind: SEGMENT_EVENT_KINDS.SAMPLE,
    tick: index * 6,
    sample: { tick: index * 6, speed: index },
  }));
  const small = prepareSegmentStoragePayload(wrapPayload(segment, smallEvents), {
    chunkTargetBytes: 256,
  });
  assert.equal(small.ok, true, small.message);
  assert.equal(small.chunkCount >= 2, true);
  assert.equal(small.chunkCount < smallEvents.length, true);
  assert.equal(small.chunks.every((chunk) => chunk.byteLength <= 256), true);

  const unknown = prepareSegmentStoragePayload(wrapPayload(segment, events), { bogus: 1 });
  assert.equal(unknown.code, 'UNKNOWN_FIELD');
  const tooLargeChunks = prepareSegmentStoragePayload(wrapPayload(segment, events), {
    maxChunksPerSegment: 1,
  });
  assert.equal(tooLargeChunks.code, 'CHUNK_LIMIT');
  const tooLargeBytes = prepareSegmentStoragePayload(wrapPayload(segment, events), {
    maxSegmentBytes: 256,
  });
  assert.equal(tooLargeBytes.code, 'SEGMENT_TOO_LARGE');
  const badDigest = prepareSegmentStoragePayload(wrapPayload(segment, events, {
    digest: '0000000000000000',
  }));
  assert.equal(badDigest.code, 'DIGEST_MISMATCH');
  const openSegment = makeClosedSegment({ segmentId: 'seg:open' });
  const openPayload = prepareSegmentStoragePayload(wrapPayload(
    { ...openSegment, state: 'OPEN' },
    [],
  ));
  assert.equal(openPayload.code, 'SEGMENT_NOT_CLOSED');
});

/* -------------------------------------------------------------------------- */
/* Three-step write, seal digest and incomplete reads                         */
/* -------------------------------------------------------------------------- */

test('three-step manifest -> chunks -> seal writes a closed segment once and verifies digest', async () => {
  const repository = await openRepository();
  const segment = makeClosedSegment({ segmentId: 'seg:write', closeTick: 120 });
  const events = makeEvents(20);
  const prepared = prepareSegmentStoragePayload(wrapPayload(segment, events));
  assert.equal(prepared.ok, true, prepared.message);

  const manifestResult = await writeSegmentManifest(repository, prepared);
  assert.equal(manifestResult.ok, true, manifestResult.message);
  assert.equal(manifestResult.status, 'UNSEALED');
  assert.equal(manifestResult.written, true);
  assert.equal(manifestResult.deduplicated, false);
  assert.equal(manifestResult.chunkCount, prepared.chunkCount);
  assert.equal(manifestResult.digest, prepared.digest);

  for (let sequence = 0; sequence < prepared.chunkCount; sequence += 1) {
    const chunkResult = await writeSegmentChunk(repository, prepared, sequence);
    assert.equal(chunkResult.ok, true, chunkResult.message);
    assert.equal(chunkResult.written, true);
    assert.equal(chunkResult.sequence, sequence);
    assert.equal(chunkResult.recordId, chunkRecordId('seg:write', sequence));
  }

  const sealResult = await sealStoredSegment(repository, 'seg:write', { digest: prepared.digest });
  assert.equal(sealResult.ok, true, sealResult.message);
  assert.equal(sealResult.status, 'SEALED');
  assert.equal(sealResult.sealed, true);
  assert.equal(sealResult.digest, prepared.digest);
  assert.equal(sealResult.written, true);
  assert.equal(sealResult.deduplicated, false);

  const read = await readStoredSegment(repository, 'seg:write');
  assert.equal(read.ok, true, read.code);
  assert.equal(read.status, 'COMPLETE');
  assert.equal(read.code, null);
  assert.deepEqual(read.reasons, []);
  assert.equal(read.verified, true);
  assert.equal(read.digest, prepared.digest);
  assert.equal(read.digest, computeSegmentDigest(read.events));
  assert.equal(read.eventCount, 20);
  assert.equal(read.chunkCount, prepared.chunkCount);
  assert.equal(read.segmentId, 'seg:write');
  assert.equal(read.sessionId, 'session:1');
  assertCanonicalEqual(read.events, prepared.events, 'stored ordered events round-trip');
  assertFrozen(read);
  assert.equal(read.manifest.status, 'SEALED');
  assert.equal(read.manifest.sealed, true);
  assert.equal(read.seal.digest, prepared.digest);
  assert.equal(read.chunks.length, prepared.chunkCount);
  assert.equal(read.chunks.every((chunk) => chunk.kind === SEGMENT_RECORD_KINDS.CHUNK), true);

  const verified = await verifyStoredSegment(repository, 'seg:write');
  assert.equal(verified.ok, true);
  assert.equal(verified.verified, true);
  assert.equal(verified.digest, prepared.digest);
  assert.equal(verified.expectedDigest, prepared.digest);
  assert.equal(verified.actualDigest, prepared.digest);
  assert.equal(verified.code, null);
  assertFrozen(verified);

  // Convenience writer is idempotent on the already sealed segment and never
  // overwrites or writes the rows a second time.
  const again = await writeStoredSegment(repository, prepared);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyStored, true);
  assert.equal(again.deduplicated, true);
  assert.equal(again.written, false);
  const sealedAgain = await sealStoredSegment(repository, 'seg:write');
  assert.equal(sealedAgain.ok, true);
  assert.equal(sealedAgain.alreadySealed, true);
  assert.equal(sealedAgain.written, false);
  const manifestAgain = await writeSegmentManifest(repository, prepared);
  assert.equal(manifestAgain.ok, true);
  assert.equal(manifestAgain.alreadySealed, true);
  assert.equal(manifestAgain.written, false);
  const chunkAgain = await writeSegmentChunk(repository, prepared, 0);
  assert.equal(chunkAgain.ok, true);
  assert.equal(chunkAgain.deduplicated, true);
  assert.equal(chunkAgain.written, false);

  const missing = await readStoredSegment(repository, 'seg:does-not-exist');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'NOT_FOUND');
  assert.equal(missing.code, 'SEGMENT_NOT_FOUND');
  assert.equal(missing.events, null);
});

test('incomplete stored reality reports UNSEALED_WRITE, MISSING_CHUNKS, ORDER_VIOLATION, DIGEST_MISMATCH and SOURCE_INCOMPLETE', async () => {
  const repository = await openRepository();
  const segment = makeClosedSegment({ segmentId: 'seg:incomplete', closeTick: 120 });
  const events = makeEvents(20);
  const prepared = prepareSegmentStoragePayload(wrapPayload(segment, events));
  assert.equal(prepared.ok, true, prepared.message);
  const chunkCount = prepared.chunkCount;
  assert.equal(chunkCount >= 2, true);

  // 1. Unsealed manifest only.
  assert.equal((await writeSegmentManifest(repository, prepared)).ok, true);
  let read = await readStoredSegment(repository, 'seg:incomplete');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'UNSEALED_WRITE');
  assert.equal(read.reasons.includes('UNSEALED_WRITE'), true);
  assert.equal(read.events, null);
  assert.equal(read.verified, false);

  // 2. All chunks present but still unsealed.
  for (let sequence = 0; sequence < chunkCount; sequence += 1) {
    assert.equal((await writeSegmentChunk(repository, prepared, sequence)).ok, true);
  }
  read = await readStoredSegment(repository, 'seg:incomplete');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'UNSEALED_WRITE');
  assert.deepEqual(read.reasons, ['UNSEALED_WRITE']);
  assert.equal(read.events, null);

  // 3. Missing chunk refuses seal without writing; repairing then seals.
  const missingKey = chunkRecordId('seg:incomplete', chunkCount - 1);
  assert.equal((await repository.delete('segments', missingKey)).status, 'COMMITTED');
  read = await readStoredSegment(repository, 'seg:incomplete');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.reasons.includes('MISSING_CHUNKS'), true);
  assert.equal(read.missingSequences.includes(chunkCount - 1), true);
  assert.equal(read.events, null);
  const refusedSeal = await sealStoredSegment(repository, 'seg:incomplete', { digest: prepared.digest });
  assert.equal(refusedSeal.ok, false);
  assert.equal(refusedSeal.code, 'MISSING_CHUNKS');
  assert.equal(await repository.get('segments', sealRecordId('seg:incomplete')), undefined);
  assert.equal((await repository.get('segments', manifestRecordId('seg:incomplete'))).sealed, false);
  assert.equal((await writeSegmentChunk(repository, prepared, chunkCount - 1)).ok, true);
  const sealed = await sealStoredSegment(repository, 'seg:incomplete', { digest: prepared.digest });
  assert.equal(sealed.ok, true, sealed.code);
  read = await readStoredSegment(repository, 'seg:incomplete');
  assert.equal(read.ok, true);
  assert.equal(read.status, 'COMPLETE');

  // 4. Sealed segment with a deleted chunk reports MISSING_CHUNKS alone.
  assert.equal((await repository.delete('segments', chunkRecordId('seg:incomplete', 1))).status, 'COMMITTED');
  read = await readStoredSegment(repository, 'seg:incomplete');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'MISSING_CHUNKS');
  assert.deepEqual(read.reasons, ['MISSING_CHUNKS']);
  assert.equal(read.events, null);

  // 5. Order violation: overwrite chunk 1 with sequence 0.
  const orderRepo = await openRepository();
  const orderSegment = makeClosedSegment({ segmentId: 'seg:order', closeTick: 120 });
  const orderPrepared = prepareSegmentStoragePayload(wrapPayload(orderSegment, makeEvents(20)));
  assert.equal((await writeStoredSegment(orderRepo, orderPrepared)).ok, true);
  const originalChunk = await orderRepo.get('segments', chunkRecordId('seg:order', 1));
  const tamperedOrder = canonicalClone(originalChunk);
  tamperedOrder.sequence = 0;
  const putTampered = await orderRepo.put('segments', tamperedOrder);
  assert.equal(putTampered.status, 'COMMITTED');
  read = await readStoredSegment(orderRepo, 'seg:order');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'ORDER_VIOLATION');
  assert.equal(read.reasons.includes('ORDER_VIOLATION'), true);
  assert.equal(read.events, null);

  // 6. Digest mismatch: alter a stored event without restamping digest/seal.
  const digestRepo = await openRepository();
  const digestSegment = makeClosedSegment({ segmentId: 'seg:digest', closeTick: 120 });
  const digestPrepared = prepareSegmentStoragePayload(wrapPayload(digestSegment, makeEvents(20)));
  assert.equal((await writeStoredSegment(digestRepo, digestPrepared)).ok, true);
  const digestChunk = canonicalClone(await digestRepo.get('segments', chunkRecordId('seg:digest', 0)));
  digestChunk.events[0].sample.speed = 999;
  assert.equal((await digestRepo.put('segments', digestChunk)).status, 'COMMITTED');
  read = await readStoredSegment(digestRepo, 'seg:digest');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'DIGEST_MISMATCH');
  assert.equal(read.reasons.includes('DIGEST_MISMATCH'), true);
  assert.equal(read.events, null);
  assert.equal(read.expectedDigest, digestPrepared.digest);
  assert.notEqual(read.actualDigest, digestPrepared.digest);

  // 7. Source incomplete: partial/truncated declaration and INCOMPLETE segment.
  const partialRepo = await openRepository();
  const partialSegment = makeClosedSegment({ segmentId: 'seg:partial', closeTick: 60 });
  const partialPrepared = prepareSegmentStoragePayload(wrapPayload(
    partialSegment,
    makeEvents(4),
    {
      sourceCompleteness: 'PARTIAL',
      sourceCompletenessReason: 'ARTIFACT_PREFIX_USABLE',
    },
  ));
  assert.equal(partialPrepared.ok, true, partialPrepared.message);
  assert.equal((await writeStoredSegment(partialRepo, partialPrepared)).ok, true);
  assert.equal((await readStoredSegment(partialRepo, 'seg:partial')).code, 'SOURCE_INCOMPLETE');
  const partialRead = await readStoredSegment(partialRepo, 'seg:partial');
  assert.equal(partialRead.status, 'INCOMPLETE');
  assert.equal(partialRead.code, 'SOURCE_INCOMPLETE');
  assert.deepEqual(partialRead.reasons, ['SOURCE_INCOMPLETE']);
  assert.equal(partialRead.events, null);
  assert.equal(partialRead.manifest.sourceCompleteness, 'PARTIAL');

  const incompleteRepo = await openRepository();
  const incompleteSegment = makeClosedSegment({ segmentId: 'seg:incomplete-state', closeTick: 60 });
  const incompletePrepared = prepareSegmentStoragePayload(wrapPayload(
    { ...incompleteSegment, state: 'INCOMPLETE' },
    makeEvents(4),
  ));
  assert.equal(incompletePrepared.ok, true, incompletePrepared.message);
  assert.equal(incompletePrepared.sourceCompleteness, 'INCOMPLETE');
  assert.equal((await writeStoredSegment(incompleteRepo, incompletePrepared)).ok, true);
  const incompleteRead = await readStoredSegment(incompleteRepo, 'seg:incomplete-state');
  assert.equal(incompleteRead.code, 'SOURCE_INCOMPLETE');
});

/* -------------------------------------------------------------------------- */
/* Bounded write queue: off-tick, overflow reported, coalescing, retry        */
/* -------------------------------------------------------------------------- */

test('bounded FIFO queue enqueues without I/O on the tick, refuses overflow explicitly and loses no accepted segment', async () => {
  const gated = createGatedAdapter();
  const repository = await openRepository(gated.adapter);
  const storage = createSegmentStorage({ repository, maxPending: 2, chunkTargetBytes: 1024 });
  const payloads = ['seg:q1', 'seg:q2', 'seg:q3'].map((segmentId) => {
    const segment = makeClosedSegment({ segmentId, closeTick: 40 });
    return wrapPayload(segment, makeEvents(4));
  });

  const first = storage.enqueue(payloads[0]);
  assert.equal(first.ok, true, first.message);
  assert.equal(first.status, 'QUEUED');
  assert.equal(first.accepted, true);
  assert.equal(first.pending, 1);
  const second = storage.enqueue(payloads[1]);
  assert.equal(second.ok, true, second.message);
  assert.equal(second.ticket > first.ticket, true);

  // Queue is full: refusal is explicit, retryable and reported in stats.
  const overflow = storage.enqueue(payloads[2]);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'STORAGE_FULL');
  assert.equal(overflow.retryable, true);
  assert.equal(overflow.pending, 2);
  assert.equal(overflow.maxPending, 2);
  assert.equal(overflow.overflowCount, 1);
  let queueStats = storage.queueStats();
  assert.equal(queueStats.pending, 2);
  assert.equal(queueStats.queued, 2);
  assert.equal(queueStats.writing, 0);
  assert.equal(queueStats.acceptedTotal, 2);
  assert.equal(queueStats.overflowCount, 1);
  assert.equal(queueStats.lastOverflow.code, 'STORAGE_FULL');
  assert.equal(queueStats.lastOverflow.segmentId, 'seg:q3');
  assert.equal(gated.counters.transactionCalls, 0, 'enqueue must not start synchronous I/O');

  // Let the microtask worker start and block on the gate; tick progress does
  // not wait for I/O and the accepted segments stay queued.
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  queueStats = storage.queueStats();
  assert.equal(queueStats.writing, 1);
  assert.equal(queueStats.pending, 2);
  assert.equal(gated.counters.transactionCalls >= 1, true);
  const tickEnd = runTicks(12, () => {});
  assert.equal(tickEnd, 12);
  assert.equal(storage.queueStats().pending, 2);
  assert.equal(storage.queueStats().writtenTotal, 0);

  gated.release();
  const flushed = await storage.flush();
  assert.equal(flushed.ok, true, flushed.code);
  assert.equal(flushed.pending, 0);
  assert.equal(flushed.failed, 0);
  assert.equal(flushed.writtenTotal, 2);
  assert.equal(flushed.acceptedTotal, 2);
  assert.equal(flushed.results.length, 2);
  assert.equal(flushed.results.every((row) => row.status === 'WRITTEN'), true);

  for (const payload of payloads.slice(0, 2)) {
    const read = await readStoredSegment(repository, payload.segment.segmentId);
    assert.equal(read.ok, true, read.code);
    assert.equal(read.status, 'COMPLETE');
    assert.equal(read.digest, payloadDigest(payload));
  }
  const notWritten = await readStoredSegment(repository, 'seg:q3');
  assert.equal(notWritten.status, 'NOT_FOUND');
  assert.equal(notWritten.code, 'SEGMENT_NOT_FOUND');
});

function payloadDigest(payload) {
  const prepared = prepareSegmentStoragePayload(payload);
  assert.equal(prepared.ok, true, prepared.message);
  return prepared.digest;
}

test('queue coalesces duplicate segment IDs, refuses conflicts, and writes each accepted segment once', async () => {
  const adapter = createMemoryStorageAdapter();
  const repository = await openRepository(adapter);
  const counting = instrumentRepository(repository);
  const storage = createSegmentStorage({
    repository: counting.proxy,
    maxPending: 4,
    duplicatePolicy: 'COALESCE',
  });
  const segment = makeClosedSegment({ segmentId: 'seg:once', closeTick: 120 });
  const payload = wrapPayload(segment, makeEvents(20));
  const prepared = prepareSegmentStoragePayload(payload);
  assert.equal(prepared.ok, true, prepared.message);
  assert.equal(prepared.chunkCount >= 2, true);

  const first = storage.enqueue(payload);
  assert.equal(first.ok, true, first.message);
  const coalesced = storage.enqueue(payload);
  assert.equal(coalesced.ok, true);
  assert.equal(coalesced.coalesced, true);
  assert.equal(coalesced.duplicate, true);
  assert.equal(coalesced.ticket, first.ticket);
  assert.equal(coalesced.pending, 1);
  assert.equal(storage.queueStats().coalescedTotal, 1);
  assert.equal(storage.queueStats().acceptedTotal, 1);

  const conflictSegment = { ...segment };
  const conflictPayload = wrapPayload(conflictSegment, makeEvents(18));
  const conflict = storage.enqueue(conflictPayload);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'DUPLICATE_SEGMENT_ID');
  assert.equal(conflict.conflict, true);
  assert.equal(storage.queueStats().refusedDuplicateTotal, 1);

  const flushed = await storage.flush();
  assert.equal(flushed.ok, true, flushed.code);
  assert.equal(flushed.writtenTotal, 1);

  // Row-level write-once proof: manifest written once initially and updated
  // once at seal, each chunk once, seal once.
  assert.equal(counting.puts.get(manifestRecordId('seg:once')), 2);
  assert.equal(counting.puts.get(sealRecordId('seg:once')), 1);
  for (let sequence = 0; sequence < prepared.chunkCount; sequence += 1) {
    assert.equal(counting.puts.get(chunkRecordId('seg:once', sequence)), 1);
  }
  const writesAfterFlush = counting.counters.writeTransactions;
  const putsTotalAfterFlush = [...counting.puts.values()].reduce((sum, count) => sum + count, 0);

  const read = await storage.read('seg:once');
  assert.equal(read.ok, true, read.code);
  assert.equal(read.digest, prepared.digest);
  assert.equal(computeSegmentDigest(read.events), prepared.digest);

  // Re-enqueueing the same segmentId after it is stored is idempotent and does
  // not schedule a second write.
  const duplicateAfterWrite = storage.enqueue(payload);
  assert.equal(duplicateAfterWrite.ok, true);
  assert.equal(duplicateAfterWrite.status, 'ALREADY_STORED');
  assert.equal(duplicateAfterWrite.deduplicated, true);
  assert.equal(duplicateAfterWrite.accepted, false);
  const flushAgain = await storage.flush();
  assert.equal(flushAgain.ok, true);
  assert.equal(counting.counters.writeTransactions, writesAfterFlush);
  assert.equal([...counting.puts.values()].reduce((sum, count) => sum + count, 0), putsTotalAfterFlush);

  // A fresh queue over the same repository detects the sealed manifest and
  // writes nothing a second time.
  const secondQueue = createSegmentStorage({ repository: counting.proxy, maxPending: 2 });
  const reenqueue = secondQueue.enqueue(payload);
  assert.equal(reenqueue.ok, true, reenqueue.message);
  const flushedSecond = await secondQueue.flush();
  assert.equal(flushedSecond.ok, true, flushedSecond.code);
  assert.equal(flushedSecond.results[0].result.alreadyStored, true);
  assert.equal([...counting.puts.values()].reduce((sum, count) => sum + count, 0), putsTotalAfterFlush);
  assert.equal(await repository.get('segments', sealRecordId('seg:once')).then((row) => row.digest), prepared.digest);

  // Duplicate policy REJECT refuses a second pending enqueue instead of coalescing.
  const rejectQueue = createSegmentWriteQueue({
    repository,
    maxPending: 2,
    duplicatePolicy: 'REJECT',
  });
  const hold = rejectQueue.enqueue(wrapPayload(makeClosedSegment({ segmentId: 'seg:reject', closeTick: 20 }), makeEvents(2)));
  assert.equal(hold.ok, true);
  const rejectedDuplicate = rejectQueue.enqueue(wrapPayload(makeClosedSegment({ segmentId: 'seg:reject', closeTick: 20 }), makeEvents(2)));
  assert.equal(rejectedDuplicate.ok, false);
  assert.equal(rejectedDuplicate.code, 'DUPLICATE_SEGMENT_ID');
  assert.equal(rejectedDuplicate.duplicate, true);
  assert.equal(rejectQueue.stats().refusedDuplicateTotal, 1);
  await rejectQueue.flush();
});

test('accepted failed writes stay retained for explicit retry or abandon', async () => {
  const repository = await openRepository();
  const failing = createFailingWriteRepository(repository);
  const storage = createSegmentStorage({ repository: failing, maxPending: 2 });
  const segment = makeClosedSegment({ segmentId: 'seg:retry', closeTick: 40 });
  const payload = wrapPayload(segment, makeEvents(4));
  const prepared = prepareSegmentStoragePayload(payload);
  assert.equal(prepared.ok, true, prepared.message);

  failing.setFailure('STORAGE_FULL');
  const enqueued = storage.enqueue(payload);
  assert.equal(enqueued.ok, true, enqueued.message);
  const ticket = enqueued.ticket;
  const failedFlush = await storage.flush();
  assert.equal(failedFlush.ok, false);
  assert.equal(failedFlush.code, 'STORAGE_FULL');
  assert.equal(failedFlush.failed, 1);
  assert.equal(failedFlush.pending, 1);
  assert.equal(storage.queueStats().failed, 1);
  assert.equal(storage.queueStats().lastError.code, 'STORAGE_FULL');
  assert.equal(storage.queueStats().pendingTickets[0].ticket, ticket);
  assert.equal(storage.queueStats().pendingTickets[0].status, 'FAILED');
  assert.equal(storage.queueStats().pendingTickets[0].stage, 'MANIFEST');
  assert.equal((await storage.read('seg:retry')).status, 'NOT_FOUND');

  const retried = storage.retry(ticket);
  assert.equal(retried.ok, true, retried.message);
  const flushed = await storage.flush();
  assert.equal(flushed.ok, true, flushed.code);
  assert.equal(flushed.writtenTotal, 1);
  assert.equal(flushed.failed, 0);
  const read = await storage.read('seg:retry');
  assert.equal(read.ok, true, read.code);
  assert.equal(read.digest, prepared.digest);

  // Second scenario: explicit abandon of a failed accepted entry.
  const abandonSegment = makeClosedSegment({ segmentId: 'seg:abandon', closeTick: 40 });
  const abandonPayload = wrapPayload(abandonSegment, makeEvents(4));
  failing.setFailure('STORAGE_FULL');
  const second = storage.enqueue(abandonPayload);
  assert.equal(second.ok, true);
  const failedAgain = await storage.flush();
  assert.equal(failedAgain.ok, false);
  assert.equal(storage.queueStats().pending, 1);
  const abandoned = storage.abandon(second.ticket);
  assert.equal(abandoned.ok, true);
  assert.equal(abandoned.status, 'ABANDONED');
  assert.equal(storage.queueStats().pending, 0);
  assert.equal(storage.queueStats().abandonedTotal, 1);
  assert.equal((await storage.read('seg:abandon')).status, 'NOT_FOUND');
  const idle = await storage.flush();
  assert.equal(idle.ok, true);
});

/* -------------------------------------------------------------------------- */
/* Segment compaction                                                         */
/* -------------------------------------------------------------------------- */

function recordLearningSegment({
  segmentId,
  ticks,
  closeTick,
  cadenceTicks = 1,
  overflowPolicy,
  maxSamples,
  maxSegments,
  incomplete = false,
}) {
  const recorderOptions = { sampleCadenceTicks: cadenceTicks };
  if (overflowPolicy !== undefined) recorderOptions.overflowPolicy = overflowPolicy;
  if (maxSamples !== undefined) recorderOptions.maxSamples = maxSamples;
  if (maxSegments !== undefined) recorderOptions.maxSegments = maxSegments;
  const recorder = createTickRecorder(recorderOptions);
  const opened = recorder.openSegment(segmentHeaderInput({
    segmentId,
    sessionId: 'session:compact',
    mode: 'LEARNING',
    openTick: ticks.length > 0 ? ticks[0] : 0,
    baseVersionId: 'base-v1',
  }));
  assert.equal(opened.ok, true, opened.reason);
  for (const tick of ticks) {
    const recorded = recorder.record(makeFrame({ tick, mode: 'LEARNING' }));
    assert.equal(recorded >= 0, true, `record refused at tick ${tick}`);
  }
  const closed = incomplete
    ? recorder.incompleteSegment(SEGMENT_CLOSE_REASONS.INCOMPLETE, closeTick)
    : recorder.closeSegment(SEGMENT_CLOSE_REASONS.RIDE_COMPLETED, closeTick);
  assert.equal(closed.ok, true, closed.reason);
  return recorder;
}

function runCompactionScenario() {
  const segmentId = 'seg:compact';
  const ticks = [];
  for (let tick = 0; tick < 60; tick += 1) ticks.push(tick);
  const recorder = recordLearningSegment({
    segmentId,
    ticks,
    closeTick: 60,
    cadenceTicks: 1,
  });
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const observed = registry.observe({
    kind: 'STOP',
    tick: 0,
    sessionId: 'session:compact',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 0,
    segmentId,
    learningEligible: true,
    stopLineId: 'stop-line:compact',
  });
  assert.equal(observed.ok, true, observed.reason);
  const resolved = registry.resolve({
    opportunityId: observed.opportunity.opportunityId,
    occurrence: observed.opportunity.occurrence,
    outcome: 'STOPPED',
    tick: 20,
  });
  assert.equal(resolved.ok, true, resolved.reason);

  const compactor = createSegmentCompactor({
    segmentId,
    recorder,
    opportunityRegistry: registry,
    events: [
      { eventId: 'signal:phase:change', tick: 58, event: { signalId: 'signal:1', phase: 'GREEN' } },
      { eventId: 'marker:finish', tick: 60, event: { marker: 'end' } },
    ],
  });
  const readSteps = [];
  let guard = 0;
  while (compactor.stats().sourceDone === false) {
    const step = compactor.compactAvailable(4);
    assert.equal(step.ok, true, step.code);
    assert.equal(step.read <= 4, true);
    assert.equal(step.retained <= step.read, true);
    readSteps.push(step);
    guard += 1;
    assert.equal(guard < 40, true);
  }
  const beforeFinalize = compactor.stats();
  assert.equal(beforeFinalize.rowsRead, 60);
  assert.equal(beforeFinalize.rowsRetained, 10);
  assert.equal(beforeFinalize.rowsSkipped, 50);

  const begin = compactor.beginFinalize();
  assert.equal(begin.ok, true, begin.code);
  assert.equal(begin.phase, 'FINALIZING');
  assert.equal(begin.pendingEvents, 2);

  const finalizeSteps = [];
  let result = null;
  guard = 0;
  while (result === null) {
    const step = compactor.finalizeStep(1);
    assert.equal(step.ok, true, step.code);
    finalizeSteps.push(step);
    if (step.done === true) result = step;
    guard += 1;
    assert.equal(guard < 10, true);
  }
  assert.equal(finalizeSteps.length >= 2, true);
  assert.equal(finalizeSteps[0].done, false);
  assert.equal(finalizeSteps[0].emittedThisStep, 1);
  assert.equal(finalizeSteps[0].remaining, 1);

  // Recorder data is untouched after finalization; result is an owned frozen copy.
  assert.equal(recorder.getSegment(segmentId).state, 'CLOSED');
  assert.equal(recorder.readSegmentSamples(segmentId).length, 60);
  assert.equal(recorder.readRow(0).tick, 0);
  assert.equal(recorder.readRow(59).tick, 59);
  assert.equal(compactor.getResult(), result);
  const stats = compactor.stats();
  assertFrozen(stats);
  assert.equal(stats.phase, 'FINALIZED');

  return {
    result,
    readSteps,
    recycle: {
      state: recorder.getSegment(segmentId).state,
      sampleCount: recorder.readSegmentSamples(segmentId).length,
      firstTick: recorder.readRow(0).tick,
      lastTick: recorder.readRow(59).tick,
    },
  };
}

test('compactor reads bounded batches, keeps 20 Hz samples plus exact discrete ticks, and finalizes owned copies', () => {
  const first = assertDeterministic(() => runCompactionScenario(), 'compactor replay');
  const result = first.result;
  assertFrozen(result);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.degree, 'COMPLETE');
  assert.equal(result.reason, null);
  assert.equal(result.segmentId, 'seg:compact');
  assert.equal(result.sourceCompleteness, 'COMPLETE');
  assert.equal(result.analysisCadenceTicks, 6);
  assert.equal(result.alignmentTick, 0);
  assert.equal(result.digest, computeSegmentDigest(result.events));
  assert.equal(verifySegmentDigest(result.events, result.digest).ok, true);
  assert.equal(result.chunkCount >= 1 && result.chunkCount <= 64, true);
  assert.equal(result.chunkCount, result.chunks.length);
  assert.equal(result.totalBytes <= SEGMENT_STORAGE_LIMITS.maxSegmentBytes, true);

  const sampleTicks = result.events
    .filter((event) => event.kind === 'SAMPLE')
    .map((event) => event.tick);
  assert.deepEqual(sampleTicks, [0, 6, 12, 18, 24, 30, 36, 42, 48, 54]);
  const opportunityEvents = result.events.filter((event) => event.kind === 'OPPORTUNITY');
  assert.equal(opportunityEvents.length, 1);
  assert.equal(opportunityEvents[0].tick, 20);
  assert.equal(opportunityEvents[0].eventId.includes('#'), true);
  const discreteEvents = result.events.filter((event) => event.kind === 'DISCRETE');
  assert.deepEqual(discreteEvents.map((event) => event.tick), [58, 60]);
  assert.deepEqual(discreteEvents.map((event) => event.eventId), ['signal:phase:change', 'marker:finish']);
  for (let index = 0; index < result.events.length; index += 1) {
    assert.equal(result.events[index].eventSeq, index);
    if (index > 0) assert.equal(result.events[index].tick >= result.events[index - 1].tick, true);
  }
  for (let sequence = 0; sequence < result.chunks.length; sequence += 1) {
    const chunk = result.chunks[sequence];
    assert.equal(chunk.sequence, sequence);
    assert.equal(chunk.cadenceTicks, 6);
    assert.equal(chunk.alignmentTick, 0);
    assert.equal(chunk.byteLength <= 4096, true);
    assert.deepEqual(chunk.completeness, { degree: 'COMPLETE', reason: null });
    assert.equal(chunk.continuity.previousChunkSequence, sequence > 0 ? sequence - 1 : null);
    assert.equal(chunk.continuity.nextChunkSequence, sequence < result.chunkCount - 1 ? sequence + 1 : null);
    assert.equal(chunk.continuity.previousSegmentId, null);
    assert.equal(chunk.continuity.nextSegmentId, null);
    assert.equal(chunk.continuity.rolloverIndex, 0);
  }
  assert.equal(first.readSteps.every((step) => step.read <= 4), true);
  assert.equal(first.recycle.state, 'CLOSED');
  assert.equal(first.recycle.sampleCount, 60);
  assert.equal(first.recycle.firstTick, 0);
  assert.equal(first.recycle.lastTick, 59);
});

test('compactor fails closed on incomplete sources and supports declared partial output', async () => {
  // Not fully read.
  const recorder = recordLearningSegment({
    segmentId: 'seg:not-read',
    ticks: [0, 6, 12],
    closeTick: 12,
    cadenceTicks: 6,
  });
  const notRead = createSegmentCompactor({ segmentId: 'seg:not-read', recorder });
  assert.equal(notRead.compactAvailable(1).ok, true);
  const refusedNotRead = notRead.beginFinalize();
  assert.equal(refusedNotRead.ok, false);
  assert.equal(refusedNotRead.code, 'SOURCE_INCOMPLETE');
  assert.equal(refusedNotRead.reasonDetail, 'NOT_FULLY_READ');
  assert.equal(notRead.finalizeStep(1).code, 'INVALID_STATE');

  // Open segment.
  const openRecorder = createTickRecorder({ sampleCadenceTicks: 6 });
  assert.equal(openRecorder.openSegment(segmentHeaderInput({
    segmentId: 'seg:open-compact', sessionId: 'session:compact', mode: 'LEARNING', openTick: 0,
  })).ok, true);
  assert.equal(openRecorder.record(makeFrame({ tick: 0, mode: 'LEARNING' })) >= 0, true);
  const openCompactor = createSegmentCompactor({ segmentId: 'seg:open-compact', recorder: openRecorder });
  assert.equal(openCompactor.compactAvailable(10).sourceDone, true);
  const refusedOpen = openCompactor.beginFinalize();
  assert.equal(refusedOpen.ok, false);
  assert.equal(refusedOpen.code, 'SEGMENT_NOT_CLOSED');

  // Truncated recorder source (DROP_OLDEST dropped a sample).
  const truncatedRecorder = recordLearningSegment({
    segmentId: 'seg:truncated',
    ticks: [0, 6, 12],
    closeTick: 12,
    cadenceTicks: 6,
    maxSamples: 2,
    overflowPolicy: OVERFLOW_POLICIES.DROP_OLDEST,
  });
  assert.equal(truncatedRecorder.getSegment('seg:truncated').samplesTruncated, true);
  const truncatedCompactor = createSegmentCompactor({ segmentId: 'seg:truncated', recorder: truncatedRecorder });
  while (truncatedCompactor.stats().sourceDone === false) {
    assert.equal(truncatedCompactor.compactAvailable(10).ok, true);
  }
  const refusedTruncated = truncatedCompactor.beginFinalize();
  assert.equal(refusedTruncated.ok, false);
  assert.equal(refusedTruncated.code, 'SOURCE_INCOMPLETE');
  assert.equal(refusedTruncated.reasonDetail, 'SAMPLES_TRUNCATED');

  // Segment closed INCOMPLETE.
  const incompleteRecorder = recordLearningSegment({
    segmentId: 'seg:incomplete-compact',
    ticks: [0, 6],
    closeTick: 6,
    cadenceTicks: 6,
    incomplete: true,
  });
  const incompleteCompactor = createSegmentCompactor({ segmentId: 'seg:incomplete-compact', recorder: incompleteRecorder });
  while (incompleteCompactor.stats().sourceDone === false) {
    assert.equal(incompleteCompactor.compactAvailable(10).ok, true);
  }
  const refusedIncomplete = incompleteCompactor.beginFinalize();
  assert.equal(refusedIncomplete.ok, false);
  assert.equal(refusedIncomplete.code, 'SOURCE_INCOMPLETE');
  assert.equal(refusedIncomplete.reasonDetail, 'SEGMENT_INCOMPLETE');

  // Declared PARTIAL artifact prefix: truthful status preserved and stored
  // source reads back as INCOMPLETE/SOURCE_INCOMPLETE.
  const partialRecorder = recordLearningSegment({
    segmentId: 'seg:partial-compact',
    ticks: [0, 6, 12],
    closeTick: 12,
    cadenceTicks: 6,
  });
  const partialCompactor = createSegmentCompactor({
    segmentId: 'seg:partial-compact',
    recorder: partialRecorder,
    completeness: { degree: 'PARTIAL', reason: 'ARTIFACT_PREFIX_USABLE' },
  });
  while (partialCompactor.stats().sourceDone === false) {
    assert.equal(partialCompactor.compactAvailable(10).ok, true);
  }
  assert.equal(partialCompactor.beginFinalize().ok, true);
  const partialResult = partialCompactor.finalizeStep(4);
  assert.equal(partialResult.ok, true);
  assert.equal(partialResult.status, 'PARTIAL');
  assert.equal(partialResult.reason, 'ARTIFACT_PREFIX_USABLE');
  assert.equal(partialResult.chunks.every((chunk) => chunk.completeness.degree === 'PARTIAL'), true);

  const repository = await openRepository();
  const written = await writeStoredSegment(repository, partialResult);
  assert.equal(written.ok, true, written.message);
  const read = await readStoredSegment(repository, 'seg:partial-compact');
  assert.equal(read.status, 'INCOMPLETE');
  assert.equal(read.code, 'SOURCE_INCOMPLETE');
});

test('compactor chunk limit fails closed and rollover continuity skips already stored event ids', async () => {
  // Chunk limit: 10 retained samples exceed one 4 KiB chunk.
  const limitRecorder = recordLearningSegment({
    segmentId: 'seg:chunk-limit',
    ticks: [0, 6, 12, 18, 24, 30, 36, 42, 48, 54],
    closeTick: 54,
    cadenceTicks: 6,
  });
  const limitCompactor = createSegmentCompactor({
    segmentId: 'seg:chunk-limit',
    recorder: limitRecorder,
    maxChunks: 1,
  });
  let step;
  do {
    step = limitCompactor.compactAvailable(10);
  } while (step.ok && step.sourceDone === false);
  assert.equal(step.ok, false);
  assert.equal(step.code, 'CHUNK_LIMIT');
  assert.equal(limitCompactor.stats().failureCode, 'CHUNK_LIMIT');
  assert.equal(limitCompactor.beginFinalize().ok, false);

  // Rollover continuity links and skipEventIds deduplication across segments.
  const recorderA = recordLearningSegment({
    segmentId: 'seg:roll:a',
    ticks: [0, 6, 12],
    closeTick: 12,
    cadenceTicks: 6,
  });
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const observed = registry.observe({
    kind: 'STOP',
    tick: 0,
    sessionId: 'session:compact',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 0,
    segmentId: 'seg:roll:a',
    learningEligible: true,
    stopLineId: 'stop-line:roll',
  });
  assert.equal(observed.ok, true);
  assert.equal(registry.resolve({
    opportunityId: observed.opportunity.opportunityId,
    occurrence: observed.opportunity.occurrence,
    outcome: 'STOPPED',
    tick: 6,
  }).ok, true);

  const compactorA = createSegmentCompactor({
    segmentId: 'seg:roll:a',
    recorder: recorderA,
    opportunityRegistry: registry,
    continuity: { previousSegmentId: null, nextSegmentId: 'seg:roll:b', rolloverIndex: 0 },
  });
  while (compactorA.stats().sourceDone === false) {
    assert.equal(compactorA.compactAvailable(10).ok, true);
  }
  assert.equal(compactorA.beginFinalize().ok, true);
  const resultA = compactorA.finalizeStep(10);
  assert.equal(resultA.ok, true);
  assert.equal(resultA.continuity.nextSegmentId, 'seg:roll:b');
  assert.equal(resultA.continuity.previousSegmentId, null);
  const opportunityId = resultA.events.find((event) => event.kind === 'OPPORTUNITY').eventId;

  const recorderB = recordLearningSegment({
    segmentId: 'seg:roll:b',
    ticks: [18, 24],
    closeTick: 24,
    cadenceTicks: 6,
  });
  const compactorB = createSegmentCompactor({
    segmentId: 'seg:roll:b',
    recorder: recorderB,
    skipEventIds: [opportunityId],
    events: [{ eventId: opportunityId, tick: 18, event: { duplicate: true } }],
    continuity: { previousSegmentId: 'seg:roll:a', nextSegmentId: null, rolloverIndex: 1 },
  });
  while (compactorB.stats().sourceDone === false) {
    assert.equal(compactorB.compactAvailable(10).ok, true);
  }
  assert.equal(compactorB.stats().duplicateEventsSkipped, 1);
  assert.equal(compactorB.beginFinalize().ok, true);
  const resultB = compactorB.finalizeStep(10);
  assert.equal(resultB.ok, true);
  assert.equal(resultB.continuity.previousSegmentId, 'seg:roll:a');
  assert.equal(resultB.continuity.rolloverIndex, 1);
  assert.equal(resultB.chunks.every((chunk) => chunk.continuity.previousSegmentId === 'seg:roll:a'), true);
  assert.equal(resultB.events.some((event) => event.eventId === opportunityId), false);

  // Compacted result can be written and verified through segment storage.
  const repository = await openRepository();
  const writtenA = await writeStoredSegment(repository, resultA);
  assert.equal(writtenA.ok, true, writtenA.message);
  const readA = await readStoredSegment(repository, 'seg:roll:a');
  assert.equal(readA.ok, true, readA.code);
  assert.equal(readA.digest, resultA.digest);
  assertCanonicalEqual(readA.events, resultA.events, 'compacted events stored exactly');
});

/* -------------------------------------------------------------------------- */
/* Aggregate evidence linked to separate profiles                             */
/* -------------------------------------------------------------------------- */

test('aggregate evidence summaries bind to distinct profiles without raw telemetry and survive telemetry deletion/eviction', async () => {
  const ledger = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    const recorded = ledger.record(makeEvidenceEntry('stop_full_probability', {
      opportunityId: `stop:ev:${index + 1}`,
      occurrence: index,
      segmentId: `seg:ev:${index + 1}`,
    }, {
      value: 1,
    }));
    assert.equal(recorded.ok, true, recorded.reason);
  }
  const other = ledger.record(makeEvidenceEntry('speed_delta_urban', {
    opportunityId: 'speed:ev:1',
    occurrence: 0,
    segmentId: 'seg:ev:speed',
  }, {
    observedTicks: 120,
    value: 1.5,
  }));
  assert.equal(other.ok, true, other.reason);

  const candidates = {
    stop_full_probability: {
      key: 'stop_full_probability',
      status: 'CANDIDATE',
      value: 1,
      unit: 'probability',
    },
  };
  const built = buildAggregateEvidence(ledger, {
    profileId: 'profile:1',
    versionId: 'profile:1-v1',
    candidates,
  });
  assert.equal(built.ok, true, built.message);
  assertFrozen(built);
  assert.equal(built.format, SEGMENT_AGGREGATE_EVIDENCE_FORMAT);
  assert.equal(built.profileId, 'profile:1');
  assert.equal(built.versionId, 'profile:1-v1');
  assert.equal(built.rawTelemetryIncluded, false);
  assert.equal(built.rawEventCount, 0);
  assert.equal(built.keys.length, 24);
  assert.equal(built.sourceSegmentIds.includes('seg:ev:1'), true);
  assert.equal(built.sourceSegmentIds.includes('seg:ev:speed'), true);
  assert.match(built.digest, /^[0-9a-f]{16}$/);
  for (const row of built.keys) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'episodes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'samples'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'events'), false);
  }
  const stopSummary = built.keys.find((row) => row.key === 'stop_full_probability');
  assert.equal(stopSummary.state, 'READY');
  assert.equal(stopSummary.effectiveEpisodeCount, 3);
  assert.equal(stopSummary.confidenceAssessed, true);
  assert.equal(['ZERO', 'OBSERVED'].includes(stopSummary.confidenceState), true);
  assert.equal(typeof stopSummary.quality, 'number');
  assert.equal(stopSummary.uncertainty !== null, true);
  assert.equal(built.totals.assessedKeys, 1);
  assert.equal(built.totals.keysWithEpisodes >= 2, true);
  const speedSummary = built.keys.find((row) => row.key === 'speed_delta_urban');
  assert.equal(speedSummary.confidenceAssessed, false);
  assert.equal(speedSummary.quality, null);
  assert.equal(speedSummary.uncertainty, null);
  assertCanonicalEqual(
    buildAggregateEvidence(ledger, { profileId: 'profile:1', versionId: 'profile:1-v1', candidates }),
    built,
    'aggregate evidence determinism',
  );

  // Distinct profiles get distinct aggregate evidence; linking validates identity.
  const store = createProfileStore({
    engineVersion: 'engine-v1',
    validateDelta: validateProfileDelta,
  });
  const baseOne = store.createBase({ profileId: 'profile:1', versionId: 'profile:1-v1', reason: 'BASE' });
  const baseTwo = store.createBase({ profileId: 'profile:2', versionId: 'profile:2-v1', reason: 'BASE' });
  assert.equal(baseOne.ok, true, baseOne.code);
  assert.equal(baseTwo.ok, true, baseTwo.code);
  const secondLedger = createEvidenceLedger();
  secondLedger.record(makeEvidenceEntry('stop_full_probability', {
    opportunityId: 'stop:other:1',
    occurrence: 0,
    segmentId: 'seg:ev:other',
  }, { value: 0 }));
  const builtTwo = buildAggregateEvidence(secondLedger, {
    profileId: 'profile:2',
    versionId: 'profile:2-v1',
  });
  assert.equal(builtTwo.ok, true, builtTwo.message);
  assert.notEqual(builtTwo.digest, built.digest);

  const linkedOne = linkAggregateEvidenceToProfile({
    profileVersion: baseOne.version,
    aggregateEvidence: built,
  });
  assert.equal(linkedOne.ok, true, linkedOne.code);
  assert.equal(linkedOne.status, 'LINKED');
  assert.equal(linkedOne.profileId, 'profile:1');
  assert.equal(linkedOne.versionId, 'profile:1-v1');
  assert.equal(linkedOne.profileChecksum, baseOne.version.checksum);
  assert.equal(linkedOne.rawTelemetryIncluded, false);
  const mismatched = linkAggregateEvidenceToProfile({
    profileVersion: baseTwo.version,
    aggregateEvidence: built,
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, 'EVIDENCE_INVALID');
  const linkedTwo = linkAggregateEvidenceToProfile({
    profileVersion: baseTwo.version,
    aggregateEvidence: builtTwo,
  });
  assert.equal(linkedTwo.ok, true);

  // Persist profiles, progress, aggregate evidence and telemetry segments; then
  // delete/evict telemetry and verify protected data is byte-identical.
  const repository = await openRepository();
  const profileRowOne = canonicalClone(baseOne.version);
  const profileRowTwo = canonicalClone(baseTwo.version);
  assert.equal((await repository.put('profiles', profileRowOne)).status, 'COMMITTED');
  assert.equal((await repository.put('profiles', profileRowTwo)).status, 'COMMITTED');
  const progressRow = {
    recordId: 'progress:session:1',
    sessionId: 'session:1',
    status: 'ACTIVE',
    body: { xp: 1234, daily: { day: '2026-12-17' } },
  };
  assert.equal((await repository.put('progress', progressRow)).status, 'COMMITTED');

  const saveOne = await saveAggregateEvidence(repository, built);
  assert.equal(saveOne.ok, true, saveOne.code);
  assert.equal(saveOne.written, true);
  assert.equal(saveOne.recordId, aggregateEvidenceRecordId('profile:1', 'profile:1-v1'));
  assert.equal(saveOne.rawTelemetryIncluded, false);
  const saveTwo = await saveAggregateEvidence(repository, builtTwo);
  assert.equal(saveTwo.ok, true, saveTwo.code);
  const saveAgain = await saveAggregateEvidence(repository, built);
  assert.equal(saveAgain.ok, true);
  assert.equal(saveAgain.written, false);
  assert.equal(saveAgain.deduplicated, true);

  const conflictingLedger = createEvidenceLedger();
  conflictingLedger.record(makeEvidenceEntry('stop_full_probability', {
    opportunityId: 'stop:conflict',
    occurrence: 0,
    segmentId: 'seg:conflict',
  }, { value: 1 }));
  const conflicting = buildAggregateEvidence(conflictingLedger, {
    profileId: 'profile:1',
    versionId: 'profile:1-v1',
  });
  const conflictSave = await saveAggregateEvidence(repository, conflicting);
  assert.equal(conflictSave.ok, false);
  assert.equal(conflictSave.code, 'IMMUTABLE_RECORD');

  const readOne = await readAggregateEvidence(repository, 'profile:1', 'profile:1-v1');
  assert.equal(readOne.ok, true, readOne.code);
  assertCanonicalEqual(readOne.evidence, built, 'aggregate evidence round-trip');
  assert.equal(readOne.rawTelemetryIncluded, false);
  const readMissing = await readAggregateEvidence(repository, 'profile:9', 'profile:9-v1');
  assert.equal(readMissing.ok, false);
  assert.equal(readMissing.code, 'EVIDENCE_NOT_FOUND');

  // Telemetry segments: two normal + one protected manifest.
  const segmentA = makeClosedSegment({ segmentId: 'seg:evict:a', closeTick: 60 });
  const segmentB = makeClosedSegment({ segmentId: 'seg:evict:b', closeTick: 70, openTick: 10 });
  const segmentP = makeClosedSegment({ segmentId: 'seg:evict:protected', closeTick: 80, openTick: 20 });
  for (const [segment, count] of [[segmentA, 4], [segmentB, 4], [segmentP, 4]]) {
    const events = makeEvents(count, segment.openTick);
    const written = await writeStoredSegment(repository, wrapPayload(segment, events));
    assert.equal(written.ok, true, `${segment.segmentId}: ${written.code}`);
  }
  const protectedManifestKey = manifestRecordId('seg:evict:protected');
  const protectedManifest = canonicalClone(await repository.get('segments', protectedManifestKey));
  protectedManifest.protected = true;
  assert.equal((await repository.put('segments', protectedManifest)).status, 'COMMITTED');

  const profilesBefore = canonicalJSON(await repository.getAll('profiles'));
  const progressBefore = canonicalJSON(await repository.getAll('progress'));
  const aggregateKeysBefore = canonicalJSON([
    await repository.get('segments', aggregateEvidenceRecordId('profile:1', 'profile:1-v1')),
    await repository.get('segments', aggregateEvidenceRecordId('profile:2', 'profile:2-v1')),
  ]);

  // Single delete only removes the requested segment's telemetry rows.
  const deleted = await deleteStoredSegment(repository, 'seg:evict:a');
  assert.equal(deleted.ok, true, deleted.code);
  assert.deepEqual(deleted.touchedStores, ['segments']);
  assert.equal(deleted.deletedRecords >= 3, true);
  assert.equal((await readStoredSegment(repository, 'seg:evict:a')).status, 'NOT_FOUND');
  assert.equal((await readStoredSegment(repository, 'seg:evict:b')).status, 'COMPLETE');

  // Eviction with maxSegmentsToKeep 0 removes remaining unprotected telemetry
  // segments but never the protected segment or protected rows.
  const evicted = await evictStoredSegments(repository, { maxSegmentsToKeep: 0 });
  assert.equal(evicted.ok, true, evicted.code);
  assert.deepEqual(evicted.evictedSegmentIds, ['seg:evict:b']);
  assert.deepEqual(evicted.protectedSegmentIds, ['seg:evict:protected']);
  assert.deepEqual(evicted.touchedStores, ['segments']);
  assert.equal((await readStoredSegment(repository, 'seg:evict:b')).status, 'NOT_FOUND');
  assert.equal((await readStoredSegment(repository, 'seg:evict:protected')).status, 'COMPLETE');

  // Protected manifest refuses explicit deletion.
  const protectedDelete = await deleteStoredSegment(repository, 'seg:evict:protected');
  assert.equal(protectedDelete.ok, false);
  assert.equal(protectedDelete.code, 'PROTECTED_EVICTION');
  assert.equal((await readStoredSegment(repository, 'seg:evict:protected')).status, 'COMPLETE');

  // Profiles, progress and aggregate evidence are byte-identical.
  assert.equal(canonicalJSON(await repository.getAll('profiles')), profilesBefore);
  assert.equal(canonicalJSON(await repository.getAll('progress')), progressBefore);
  assert.equal(canonicalJSON([
    await repository.get('segments', aggregateEvidenceRecordId('profile:1', 'profile:1-v1')),
    await repository.get('segments', aggregateEvidenceRecordId('profile:2', 'profile:2-v1')),
  ]), aggregateKeysBefore);
  const afterReadOne = await readAggregateEvidence(repository, 'profile:1', 'profile:1-v1');
  assertCanonicalEqual(afterReadOne.evidence, built, 'aggregate evidence survives eviction');
  const afterReadTwo = await readAggregateEvidence(repository, 'profile:2', 'profile:2-v1');
  assertCanonicalEqual(afterReadTwo.evidence, builtTwo, 'separate profile evidence survives eviction');

  // Export-style check: aggregate evidence never exposes raw episode/sample data.
  const aggregateSource = JSON.stringify(built);
  assert.equal(aggregateSource.includes('"episodes"'), false);
  assert.equal(aggregateSource.includes('"sample"'), false);
});

test('aggregate evidence rejects raw telemetry claims and malformed digests', () => {
  const built = buildAggregateEvidence(createEvidenceLedger(), {
    profileId: 'profile:x',
    versionId: 'v1',
  });
  assert.equal(built.ok, true);
  const tampered = canonicalClone(built);
  tampered.rawTelemetryIncluded = true;
  const linked = linkAggregateEvidenceToProfile({
    profileVersion: { profileId: 'profile:x', versionId: 'v1' },
    aggregateEvidence: tampered,
  });
  assert.equal(linked.ok, false);
  assert.equal(linked.code, 'EVIDENCE_INVALID');
  const badDigest = canonicalClone(built);
  badDigest.digest = '0000000000000000';
  const linkage = linkAggregateEvidenceToProfile({
    profileVersion: { profileId: 'profile:x', versionId: 'v1' },
    aggregateEvidence: badDigest,
  });
  assert.equal(linkage.ok, false);
  assert.equal(linkage.code, 'DIGEST_MISMATCH');
});

test('eviction request validation, dry-run and manual list-limit/code behavior are closed', async () => {
  const repository = await openRepository();
  assert.equal((await evictStoredSegments(repository)).code, 'REQUEST_INVALID');
  assert.equal((await evictStoredSegments(repository, {})).code, 'REQUEST_INVALID');
  assert.equal((await evictStoredSegments(repository, { bogus: 1 })).code, 'UNKNOWN_FIELD');
  assert.equal((await evictStoredSegments(repository, { maxSegmentsToKeep: -1 })).code, 'REQUEST_INVALID');
  assert.equal((await evictStoredSegments(repository, { maxEvictions: 0 })).code, 'REQUEST_INVALID');
  const nothing = await evictStoredSegments(repository, { maxSegmentsToKeep: 0 });
  assert.equal(nothing.ok, true);
  assert.equal(nothing.nothingToEvict, true);
  assert.equal(nothing.code, 'NOTHING_TO_EVICT');
  assert.deepEqual(nothing.evictedSegmentIds, []);

  const one = makeClosedSegment({ segmentId: 'seg:dry', closeTick: 20 });
  assert.equal((await writeStoredSegment(repository, wrapPayload(one, makeEvents(2)))).ok, true);
  const dry = await evictStoredSegments(repository, { maxSegmentsToKeep: 0, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.evictedSegmentIds, ['seg:dry']);
  assert.equal((await readStoredSegment(repository, 'seg:dry')).status, 'COMPLETE');
  const evictNow = await evictStoredSegments(repository, { maxSegmentsToKeep: 0, keepSegmentIds: ['seg:dry'] });
  assert.equal(evictNow.ok, true);
  assert.equal(evictNow.nothingToEvict, true);
  assert.equal((await readStoredSegment(repository, 'seg:dry')).status, 'COMPLETE');
});

test('segment storage source avoids wall clock, timers, DOM and implicit globals', async () => {
  const source = await readFile(new URL('../src/core/segment-storage.js', import.meta.url), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const token of [
    'Date.now', 'new Date', 'performance.now', 'Math.random', 'setTimeout',
    'setInterval', 'window.sim', 'window.EDEN_DATA', 'window.ARC', 'window.GARAGE',
    'window.FLEET', 'window.create',
  ]) {
    assert.equal(code.includes(token), false, `unexpected forbidden token ${token}`);
  }
  assert.equal(SEGMENT_STORAGE_TICK_HZ / ANALYSIS_CADENCE_TICKS, 20);
});
