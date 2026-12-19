/**
 * Deterministic tests for PBI 343: driving-profile export/import with
 * aggregated evidence, explicit raw-telemetry opt-in, strict reader limits,
 * validated atomic import without activation, explicit activation through the
 * real learning-epoch barrier, V1->V2 migration/rollback helpers and purity.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  createActivationController,
  createProfileBarrier,
  createProfileStore,
  sealProfileVersionRecord,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  RESERVED_PARAMETER_KEYS,
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import {
  createEvidenceLedger,
} from '../src/sim/evidence.js';
import {
  estimateKey,
} from '../src/sim/estimators.js';
import {
  LEARNING_REASONS,
  buildMissingEvidenceItems,
  createLearningWorker,
} from '../src/sim/learning.js';
import {
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  buildActivationRow,
  createProfilePersistence,
} from '../src/core/profile-store.js';
import {
  buildAggregateEvidence,
  readAggregateEvidence,
  saveAggregateEvidence,
} from '../src/core/segment-storage.js';
import {
  PROFILE_EXPORT_FORMAT,
  PROFILE_EXPORT_FORMAT_VERSION,
  PROFILE_EXPORT_SCHEMA_VERSION,
  PROFILE_EXPORT_UNITS,
  PROFILE_TRANSFER_CODES,
  PROFILE_TRANSFER_LIMITS,
  PROFILE_TRANSFER_VERSION,
  buildProfileExportDocument,
  createProfileTransfer,
  migrateProfileDocumentV1ToV2,
  readProfileExport,
  rollbackProfileV2ToV1,
  sealProfileExportDocument,
  validateProfileExportDocument,
} from '../src/core/profile-transfer.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const ENGINE = 'engine-1';
const OTHER_ENGINE = 'engine-2';
const PROFILE_ID = 'profile-1';
const OTHER_PROFILE_ID = 'profile-2';
const PLAYER = 'player:local';
const OTHER_PLAYER = 'player:other';
const SESSION = 'session-1';
const CREATED_AT = '2026-12-19T10:00:00.000Z';
const ACTIVATED_AT = '2026-12-19T10:05:00.000Z';

function assertFrozenDeep(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function resealDoc(documentInput) {
  return clone(sealProfileExportDocument(documentInput));
}

function resealVersionInDoc(documentInput, index, mutate) {
  const doc = clone(documentInput);
  const content = clone(doc.profile.versions[index]);
  delete content.checksum;
  mutate(content);
  doc.profile.versions[index] = clone(sealProfileVersionRecord(content));
  return resealDoc(doc);
}

/* -------------------------------------------------------------------------- */
/* Profile chain / aggregate evidence fixtures                                */
/* -------------------------------------------------------------------------- */

function createChainStore(options = {}) {
  const engineVersion = options.engineVersion ?? ENGINE;
  const profileId = options.profileId ?? PROFILE_ID;
  const baseUrban = options.baseUrban ?? 0;
  const manualValue = options.manualValue ?? 2;
  const learningValue = options.learningValue ?? 3;
  const store = createProfileStore({
    engineVersion,
    validateDelta: validateProfileDelta,
  });
  const baseParameters = Object.fromEntries(
    V1_PARAMETER_KEYS.map((key) => [key, getParameter(key).default]),
  );
  baseParameters.speed_delta_urban = baseUrban;
  const baseResult = store.createBase({
    profileId,
    versionId: 'v1',
    reason: 'BASE',
    parameters: baseParameters,
  });
  assert.equal(baseResult.ok, true, `createBase failed: ${baseResult.code}`);
  const base = baseResult.version;
  const urban = getParameter('speed_delta_urban');
  const manualResult = store.derive({
    baseVersionId: 'v1',
    profileId,
    profileVersionId: 'v2',
    validator: { contract: 'manual-tuning-test', version: 1 },
    segmentId: null,
    interventionId: 'intervention-v2',
    reason: 'MANUAL_TUNING',
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    changes: [{
      key: 'speed_delta_urban',
      unit: urban.unit,
      oldValue: base.parameters.speed_delta_urban,
      newValue: manualValue,
    }],
  });
  assert.equal(manualResult.ok, true, `derive manual failed: ${manualResult.code} ${JSON.stringify(manualResult.nestedReasons ?? [])}`);
  const manual = manualResult.version;
  const gap = getParameter('following_min_gap');
  const learningResult = store.derive({
    baseVersionId: 'v2',
    profileId,
    profileVersionId: 'v3',
    validator: { contract: 'learning-candidate-v1', version: 1 },
    segmentId: 'segment-v3',
    interventionId: null,
    reason: 'LEARNING',
    origin: PROFILE_VALUE_ORIGINS.LEARNED,
    changes: [{
      key: 'following_min_gap',
      unit: gap.unit,
      oldValue: manual.parameters.following_min_gap,
      newValue: manual.parameters.following_min_gap + 1,
      origin: PROFILE_VALUE_ORIGINS.LEARNED,
      reason: 'LEARNING',
      evidence: { episodes: 4, quality: 0.8 },
    }],
  });
  assert.equal(learningResult.ok, true, `derive learning failed: ${learningResult.code} ${JSON.stringify(learningResult.nestedReasons ?? [])}`);
  const learning = learningResult.version;
  return { store, versions: [base, manual, learning], base, manual, learning };
}

function makeStopEvidenceEntry(segmentId, index, overrides = {}) {
  const opportunityId = `stop:ev:${index}`;
  return {
    key: 'stop_full_probability',
    opportunity: {
      opportunityId,
      occurrence: index,
      kind: 'STOP',
      sessionId: SESSION,
      worldEpoch: 0,
      vehicleId: 'vehicle-1',
      incarnation: 0,
      segmentId,
      state: 'RESOLVED',
      learningEligible: true,
      outcome: 'STOPPED',
    },
    window: {
      opportunityId,
      occurrence: index,
      kind: 'STOP',
      sessionId: SESSION,
      worldEpoch: 0,
      vehicleId: 'vehicle-1',
      incarnation: 0,
      segmentId,
      segmentMode: 'LEARNING',
      learningEligible: true,
      label: 'FREE_TRAFFIC',
      class: 'ELIGIBLE',
      observability: { observable: true, reason: 'CONTROLLED_FIXTURE' },
    },
    prefix: true,
    observedTicks: 1200,
    value: 1,
    ...overrides,
  };
}

function buildRealAggregateEvidence(profileId, versionId) {
  const ledger = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    const recorded = ledger.record(makeStopEvidenceEntry(`segment-evidence-${index + 1}`, index));
    assert.equal(recorded.ok, true, recorded.reason);
  }
  const candidates = {
    stop_full_probability: {
      key: 'stop_full_probability',
      status: 'CANDIDATE',
      value: 1,
      unit: 'probability',
    },
  };
  const built = buildAggregateEvidence(ledger, { profileId, versionId, candidates });
  assert.equal(built.ok, true, built.message);
  return built;
}

async function openRepository(engineVersion = ENGINE) {
  const adapter = createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  const claimed = await repository.claim();
  assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  const service = createProfilePersistence({ repository, engineVersion });
  return { repository, service, adapter };
}

async function commitChain(service, activation = {}) {
  const chain = createChainStore();
  const [base, manual, learning] = chain.versions;
  const baseCommit = await service.commitProfileActivation({
    version: base,
    activation: {
      sequence: 1,
      learningEpoch: 0,
      tick: 0,
      activatedAt: ACTIVATED_AT,
      playerId: PLAYER,
      sessionId: SESSION,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      ...(activation.base ?? {}),
    },
  });
  assert.equal(baseCommit.status, 'COMMITTED', `${baseCommit.code} ${baseCommit.reason}`);
  const manualCommit = await service.commitProfileActivation({
    version: manual,
    activation: {
      sequence: 2,
      learningEpoch: 1,
      tick: 2,
      activatedAt: ACTIVATED_AT,
      playerId: PLAYER,
      sessionId: SESSION,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    },
  });
  assert.equal(manualCommit.status, 'COMMITTED', `${manualCommit.code} ${manualCommit.reason}`);
  const learningCommit = await service.commitProfileActivation({
    version: learning,
    activation: {
      sequence: 3,
      learningEpoch: 2,
      tick: 4,
      activatedAt: ACTIVATED_AT,
      playerId: PLAYER,
      sessionId: SESSION,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    },
  });
  assert.equal(learningCommit.status, 'COMMITTED', `${learningCommit.code} ${learningCommit.reason}`);
  return chain;
}

async function buildSourceDocumentFixture() {
  const { repository, service } = await openRepository();
  const chain = await commitChain(service);
  const aggregate = buildRealAggregateEvidence(PROFILE_ID, 'v3');
  const saved = await saveAggregateEvidence(repository, aggregate);
  assert.equal(saved.ok, true, saved.code);
  const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE, repository });
  const exported = await transfer.exportProfile({
    profileId: PROFILE_ID,
    createdAt: CREATED_AT,
    playerId: PLAYER,
  });
  assert.equal(exported.ok, true, `${exported.code} ${exported.message} ${exported.path}`);
  return { repository, service, chain, aggregate, transfer, exported, document: exported.document };
}

function makeImportFixture() {
  return openRepository();
}

/* -------------------------------------------------------------------------- */
/* Constants, purity and deterministic export                                 */
/* -------------------------------------------------------------------------- */

test('constants, closed codes, purity and deterministic export match the contract', async () => {
  assert.equal(PROFILE_TRANSFER_VERSION, '343-profile-transfer-v1');
  assert.equal(PROFILE_EXPORT_FORMAT, 'self-driving-academy-profile-export');
  assert.equal(PROFILE_EXPORT_FORMAT_VERSION, 1);
  assert.equal(PROFILE_EXPORT_SCHEMA_VERSION, 1);
  assert.equal(PROFILE_EXPORT_UNITS, 'SI');
  assert.equal(PROFILE_TRANSFER_LIMITS.maxFileBytes, 1048576);
  assert.equal(PROFILE_TRANSFER_LIMITS.maxDepth, 24);
  assert.equal(PROFILE_TRANSFER_LIMITS.maxTelemetryEvents, 512);
  for (const code of [
    'CHECKSUM_MISMATCH', 'DUPLICATE_KEY', 'PARSE_ERROR', 'TRAILING_CONTENT',
    'FILE_TOO_LARGE', 'DEPTH_EXCEEDED', 'INVALID_LITERAL', 'MISSING_FIELD',
    'UNSUPPORTED_ALGORITHM', 'UNSUPPORTED_CANONICALIZATION', 'UNSUPPORTED_INTEGRITY',
    'FORMAT_VERSION_TOO_NEW', 'SCHEMA_TOO_NEW', 'CATALOG_TOO_NEW', 'CATALOG_UNSUPPORTED',
    'INVALID_PROFILE', 'UNKNOWN_KEY', 'UNKNOWN_PARAMETER', 'UNIT_MISMATCH',
    'VALUE_OUT_OF_RANGE', 'ENGINE_INCOMPATIBLE', 'IMPORT_PROFILE_MISMATCH',
    'IMPORT_PLAYER_MISMATCH', 'HISTORY_TOO_DEEP', 'IMPORT_TARGET_NOT_FOUND',
    'IMPORT_TARGET_MISMATCH', 'IMPORT_STORE_REJECTED', 'IMPORT_WRITE_FAILED',
    'IMPORT_STALE_ACTIVATION', 'IMPORT_BARRIER_REJECTED', 'IMPORT_ACTIVATION_MISSING',
    'IMPORT_ACTIVATION_STALE_TICK', 'PROFILE_CHECKSUM_MISMATCH', 'HISTORY_INCOMPLETE',
    'RESERVED_KEY_SET', 'RESERVED_KEY_MISSING', 'RESERVED_KEY_INVALID',
    'RESERVED_KEY_IN_V1', 'AGGREGATE_MISMATCH', 'TELEMETRY_LIMIT_EXCEEDED',
  ]) {
    assert.equal(PROFILE_TRANSFER_CODES[code], code, code);
  }
  assert.equal(PROFILE_TRANSFER_CODES.TICK_NOT_REACHED, 'TICK_NOT_REACHED');
  assert.equal(PROFILE_TRANSFER_CODES.ALREADY_ACTIVE, 'ALREADY_ACTIVE');
  assert.equal(PROFILE_TRANSFER_CODES.MIGRATION_NOT_REPRESENTABLE, 'MIGRATION_NOT_REPRESENTABLE');

  const source = await readFile(new URL('../src/core/profile-transfer.js', import.meta.url), 'utf8');
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bDate\b/, /performance\.now/, /Math\.random/, /\bwindow\./,
    /\bglobalThis\.document\b/, /\bdocument\.(?:getElementById|querySelector|createElement|body|addEventListener)\b/,
    /localStorage/, /indexedDB/, /setTimeout/, /setInterval/,
    /createPersistenceRepository/, /createProfileStore/, /createLiveLearningLoop/,
  ]) {
    assert.equal(pattern.test(codeOnly), false, `profile-transfer must not use ${pattern}`);
  }
  const fixture = await buildSourceDocumentFixture();
  const transferAgain = createProfileTransfer({
    store: fixture.service,
    engineVersion: ENGINE,
    repository: fixture.repository,
  });
  const second = await transferAgain.exportProfile({
    profileId: PROFILE_ID,
    createdAt: CREATED_AT,
    playerId: PLAYER,
  });
  assert.equal(second.ok, true);
  assertCanonicalEqual(second.document, fixture.document, 'export deterministic canonical doc');
  assert.equal(second.checksum, fixture.exported.checksum);
  assertFrozenDeep(fixture.document);
  assertFrozenDeep(fixture.exported);
  const aggregateInput = buildRealAggregateEvidence(PROFILE_ID, 'v3');
  assert.equal(aggregateInput.ok, true);
});

test('default export contains aggregates and no raw telemetry; explicit raw telemetry is capped at 512', async () => {
  const fixture = await buildSourceDocumentFixture();
  const doc = fixture.document;
  assert.equal(doc.format, PROFILE_EXPORT_FORMAT);
  assert.equal(doc.formatVersion, 1);
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.units, 'SI');
  assert.equal(doc.createdAt, CREATED_AT);
  assert.equal(doc.engineVersion, ENGINE);
  assert.match(doc.checksum, /^[0-9a-f]{64}$/);
  assert.equal(Object.keys(doc.profile.reservedKeys).length, RESERVED_PARAMETER_KEYS.length);
  for (const key of RESERVED_PARAMETER_KEYS) assert.equal(doc.profile.reservedKeys[key], null);
  assert.deepEqual(doc.profile.versions.map((v) => v.versionId), ['v1', 'v2', 'v3']);
  assert.deepEqual(doc.profile.versions.map((v) => v.sourceCategory), [
    PROFILE_SOURCE_CATEGORIES.BASE,
    PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING,
    PROFILE_SOURCE_CATEGORIES.LEARNING,
  ]);
  assert.equal(doc.profile.activeVersionId, 'v3');
  assert.equal(doc.profile.activation.sequence, 3);
  assert.equal(doc.profile.activation.learningEpoch, 2);
  assert.equal(doc.profile.playerId, PLAYER);
  assert.equal(doc.telemetry.included, false);
  assert.equal(doc.telemetry.rawEventCount, 0);
  assert.deepEqual(doc.telemetry.events, []);
  assert.equal(doc.telemetry.segmentIds.includes('segment-v3'), true);
  assert.deepEqual(doc.aggregates.counts, {
    versions: 3,
    baseVersions: 1,
    derivedVersions: 2,
    manualTuningVersions: 1,
    learningVersions: 1,
    parameters: V1_PARAMETER_KEYS.length * 3,
    reservedParameters: RESERVED_PARAMETER_KEYS.length,
    sourceSegments: 1,
    sourceInterventions: 1,
  });
  assert.equal(doc.aggregates.indicators.length, V1_PARAMETER_KEYS.length);
  assert.equal(doc.aggregates.evidence.length, V1_PARAMETER_KEYS.length);
  const stopRow = doc.aggregates.evidence.find((row) => row.key === 'stop_full_probability');
  assert.equal(stopRow.versionId, 'v3');
  assert.equal(stopRow.state, 'READY');
  assert.equal(stopRow.effectiveCount, 3);
  assert.equal(typeof stopRow.quality, 'number');
  assert.equal(typeof stopRow.uncertainty, 'string');
  assert.equal(stopRow.sourceSegments.length, 3);
  const stopIndicator = doc.aggregates.indicators.find((row) => row.id === 'stop_full_probability');
  assert.equal(stopIndicator.state, 'READY');
  assert.equal(stopIndicator.sampleSize, 3);
  assert.equal(stopIndicator.value, doc.profile.versions[0].parameters.stop_full_probability);
  assert.equal(JSON.stringify(doc).includes('rawTelemetryIncluded'), false);

  // Repository export path never exposes raw telemetry.
  const rawAttempt = await fixture.transfer.exportProfile({
    profileId: PROFILE_ID,
    createdAt: CREATED_AT,
    includeRawTelemetry: true,
    rawTelemetryEvents: [{ tick: 1 }],
  });
  assert.equal(rawAttempt.ok, false);
  assert.equal(rawAttempt.code, 'INVALID_PROFILE');
  assert.equal(rawAttempt.reason, 'RAW_TELEMETRY_NOT_ALLOWED');

  // Pure builder supports explicit raw telemetry within the 512-event cap.
  const baseInput = {
    engineVersion: ENGINE,
    createdAt: CREATED_AT,
    profileId: PROFILE_ID,
    versions: fixture.chain.versions,
    aggregateEvidence: fixture.aggregate,
  };
  const events = [{ tick: 1, kind: 'sample' }, { tick: 2, kind: 'sample' }];
  const withRaw = buildProfileExportDocument({
    ...baseInput,
    includeRawTelemetry: true,
    rawTelemetryEvents: events,
  });
  assert.equal(withRaw.ok, true, withRaw.message);
  assert.equal(withRaw.document.telemetry.included, true);
  assert.equal(withRaw.document.telemetry.rawEventCount, 2);
  assert.equal(withRaw.document.telemetry.events.length, 2);
  const readRaw = readProfileExport(JSON.stringify(withRaw.document));
  assert.equal(readRaw.ok, true, readRaw.message);
  assert.equal(readRaw.telemetry.included, true);

  const tooMany = Array.from({ length: 513 }, (_, index) => ({ tick: index }));
  const overCap = buildProfileExportDocument({
    ...baseInput,
    includeRawTelemetry: true,
    rawTelemetryEvents: tooMany,
  });
  assert.equal(overCap.ok, false);
  assert.equal(overCap.code, 'TELEMETRY_LIMIT_EXCEEDED');
  assert.equal(overCap.details.limit, 512);

  // Reader refuses a tampered re-stamped document over the cap rather than truncating.
  const tampered = clone(withRaw.document);
  tampered.telemetry.rawEventCount = 513;
  tampered.telemetry.events = Array.from({ length: 513 }, (_, index) => ({ tick: index }));
  const restamped = resealDoc(tampered);
  const readerOverCap = readProfileExport(JSON.stringify(restamped));
  assert.equal(readerOverCap.ok, false);
  assert.equal(readerOverCap.code, 'TELEMETRY_LIMIT_EXCEEDED');

  // Aggregate evidence over limits is refused with a closed code, never truncated.
  const syntheticSummary = {
    profileId: PROFILE_ID,
    versionId: 'v3',
    rawTelemetryIncluded: false,
    rawEventCount: 0,
    keys: [{
      key: 'stop_full_probability',
      unit: 'probability',
      state: 'READY',
      effectiveEpisodeCount: 1,
      quality: 0.5,
      uncertainty: 'LOW',
      sourceSegments: Array.from({ length: 129 }, (_, index) => `seg-${index}`),
    }],
  };
  const evidenceOver = buildProfileExportDocument({
    ...baseInput,
    aggregateEvidence: syntheticSummary,
  });
  assert.equal(evidenceOver.ok, false);
  assert.equal(evidenceOver.code, 'TELEMETRY_LIMIT_EXCEEDED');
  assert.equal(evidenceOver.details.reason, 'EVIDENCE_LIMIT_EXCEEDED');
});

/* -------------------------------------------------------------------------- */
/* Tamper / refusal matrix                                                    */
/* -------------------------------------------------------------------------- */

test('reader strict parse, size/depth limits and version gates reject before values', async () => {
  const { document } = await buildSourceDocumentFixture();
  const text = canonicalJSON(document);

  const duplicate = readProfileExport('{"format":1,"format":2}');
  assert.equal(duplicate.code, 'DUPLICATE_KEY');
  const trailing = readProfileExport(`${text} {"x":1}`);
  assert.equal(trailing.code, 'TRAILING_CONTENT');
  const truncated = readProfileExport(text.slice(0, -5));
  assert.equal(truncated.code, 'PARSE_ERROR');
  const invalidLiteral = readProfileExport('{"a":NaN}');
  assert.equal(invalidLiteral.code, 'INVALID_LITERAL');
  const invalidInfinity = readProfileExport('{"a":-Infinity}');
  assert.equal(invalidInfinity.code, 'INVALID_LITERAL');
  const tooLarge = readProfileExport(' '.repeat(1048577));
  assert.equal(tooLarge.code, 'FILE_TOO_LARGE');
  const bytesTooLarge = readProfileExport(new Uint8Array(1048577));
  assert.equal(bytesTooLarge.code, 'FILE_TOO_LARGE');
  const tooDeep = readProfileExport(`${'['.repeat(26)}${']'.repeat(26)}`);
  assert.equal(tooDeep.code, 'DEPTH_EXCEEDED');

  const formatTooNew = clone(document);
  formatTooNew.formatVersion = 2;
  formatTooNew.checksum = '0'.repeat(64);
  const formatResult = readProfileExport(JSON.stringify(formatTooNew));
  assert.equal(formatResult.code, 'FORMAT_VERSION_TOO_NEW');

  const schemaTooNew = clone(document);
  schemaTooNew.schemaVersion = 2;
  schemaTooNew.checksum = '0'.repeat(64);
  const schemaResult = readProfileExport(JSON.stringify(schemaTooNew));
  assert.equal(schemaResult.code, 'SCHEMA_TOO_NEW');

  const missingTelemetry = clone(document);
  delete missingTelemetry.telemetry;
  assert.equal(readProfileExport(JSON.stringify(missingTelemetry)).code, 'MISSING_FIELD');

  for (const [field, value, code] of [
    ['integrityVersion', 2, 'UNSUPPORTED_INTEGRITY'],
    ['checksumAlgorithm', 'MD5', 'UNSUPPORTED_ALGORITHM'],
    ['canonicalization', 'RFC8785', 'UNSUPPORTED_CANONICALIZATION'],
  ]) {
    const tampered = clone(document);
    tampered[field] = value;
    const result = readProfileExport(JSON.stringify(tampered));
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
  }

  const badDocChecksum = clone(document);
  badDocChecksum.createdAt = '2026-12-20T00:00:00.000Z';
  const docChecksum = readProfileExport(JSON.stringify(badDocChecksum));
  assert.equal(docChecksum.code, 'CHECKSUM_MISMATCH');
  assert.equal(docChecksum.path, '$.checksum');

  // Version checksum mismatch with a valid document checksum.
  const staleVersionChecksum = clone(document);
  staleVersionChecksum.profile.versions[0].parameters.speed_delta_urban = 1;
  const restampedDoc = resealDoc(staleVersionChecksum);
  const versionChecksum = readProfileExport(JSON.stringify(restampedDoc));
  assert.equal(versionChecksum.code, 'PROFILE_CHECKSUM_MISMATCH');

  const catalogTooNew = resealVersionInDoc(document, 0, (content) => {
    content.catalogVersion = 2;
  });
  assert.equal(readProfileExport(JSON.stringify(catalogTooNew)).code, 'CATALOG_TOO_NEW');

  const catalogUnsupported = resealVersionInDoc(document, 0, (content) => {
    content.catalogVersion = 'catalog-next';
  });
  assert.equal(readProfileExport(JSON.stringify(catalogUnsupported)).code, 'CATALOG_UNSUPPORTED');

  const refusalsExposeNoValues = readProfileExport(JSON.stringify(badDocChecksum));
  assert.equal(refusalsExposeNoValues.versions, undefined);
  assert.equal(refusalsExposeNoValues.reservedKeys, undefined);
  assert.equal(refusalsExposeNoValues.activeVersionId, undefined);
  assert.equal(refusalsExposeNoValues.document, undefined);
});

test('reader validates catalog keys, units, ranges, reserved keys, history, aggregates and telemetry', async () => {
  const { document } = await buildSourceDocumentFixture();

  const unknownParameter = resealVersionInDoc(document, 0, (content) => {
    content.parameters.not_a_parameter = 1;
  });
  assert.equal(readProfileExport(JSON.stringify(unknownParameter)).code, 'UNKNOWN_PARAMETER');

  const unitMismatch = resealVersionInDoc(document, 0, (content) => {
    content.evidenceByParameter.speed_delta_urban.unit = 'km/h';
  });
  assert.equal(readProfileExport(JSON.stringify(unitMismatch)).code, 'UNIT_MISMATCH');

  const outOfRange = resealVersionInDoc(document, 2, (content) => {
    content.parameters.following_min_gap = 999;
  });
  assert.equal(readProfileExport(JSON.stringify(outOfRange)).code, 'VALUE_OUT_OF_RANGE');

  const reservedSet = clone(document);
  reservedSet.profile.reservedKeys[RESERVED_PARAMETER_KEYS[0]] = 5;
  assert.equal(readProfileExport(JSON.stringify(resealDoc(reservedSet))).code, 'RESERVED_KEY_SET');

  const reservedMissing = clone(document);
  delete reservedMissing.profile.reservedKeys[RESERVED_PARAMETER_KEYS[0]];
  assert.equal(readProfileExport(JSON.stringify(resealDoc(reservedMissing))).code, 'RESERVED_KEY_MISSING');

  const reservedInvalid = clone(document);
  reservedInvalid.profile.reservedKeys.speed_delta_urban = null;
  assert.equal(readProfileExport(JSON.stringify(resealDoc(reservedInvalid))).code, 'RESERVED_KEY_INVALID');

  const reservedInV1 = resealVersionInDoc(document, 0, (content) => {
    content.parameters[RESERVED_PARAMETER_KEYS[0]] = 1;
  });
  assert.equal(readProfileExport(JSON.stringify(reservedInV1)).code, 'RESERVED_KEY_IN_V1');

  const historyGap = clone(document);
  historyGap.profile.versions.splice(1, 1);
  assert.equal(readProfileExport(JSON.stringify(resealDoc(historyGap))).code, 'HISTORY_INCOMPLETE');

  const historyTooDeep = resealVersionInDoc(document, 2, (content) => {
    content.depth = 200;
  });
  assert.equal(readProfileExport(JSON.stringify(historyTooDeep)).code, 'HISTORY_TOO_DEEP');

  const aggregateCounts = clone(document);
  aggregateCounts.aggregates.counts.versions = 99;
  const countsResult = readProfileExport(JSON.stringify(resealDoc(aggregateCounts)));
  assert.equal(countsResult.code, 'AGGREGATE_MISMATCH');
  assert.equal(countsResult.path, '$.aggregates.counts.versions');

  const aggregateIndicator = clone(document);
  aggregateIndicator.aggregates.indicators[0].sampleSize = 99;
  assert.equal(readProfileExport(JSON.stringify(resealDoc(aggregateIndicator))).code, 'AGGREGATE_MISMATCH');

  const rawInconsistency = clone(document);
  rawInconsistency.telemetry.rawEventCount = 1;
  assert.equal(readProfileExport(JSON.stringify(resealDoc(rawInconsistency))).code, 'INVALID_PROFILE');

  const valid = readProfileExport(JSON.stringify(document), {
    engineVersion: ENGINE,
    expectedProfileId: PROFILE_ID,
    playerId: PLAYER,
  });
  assert.equal(valid.ok, true, valid.message);
  assert.equal(valid.versions.length, 3);
  assert.equal(Object.keys(valid.reservedKeys).length, RESERVED_PARAMETER_KEYS.length);
  assert.equal(valid.activeVersionId, 'v3');
  assertFrozenDeep(valid);
});

/* -------------------------------------------------------------------------- */
/* Import: round-trip, identity refusals, atomic rollback and zero side effects */
/* -------------------------------------------------------------------------- */

test('validated import round-trips all versions without activation, deduplicates and touches only profiles', async () => {
  const { document, chain } = await buildSourceDocumentFixture();
  const text = canonicalJSON(document);
  const { repository, service } = await openRepository();

  // Seed unrelated rows and spy repository accesses.
  const progressRow = {
    recordId: 'progress:session-1',
    sessionId: SESSION,
    status: 'ACTIVE',
    body: { xp: 4321, economy: { settled: [1, 2] }, company: { cash: 99 } },
  };
  const settingsRow = {
    playerId: PLAYER,
    version: 3,
    schemaVersion: 1,
    body: { settingsVersion: 1, controlPreferences: { cameraMode: 'CHASE', muted: false } },
  };
  assert.equal((await repository.put('progress', progressRow)).status, 'COMMITTED');
  assert.equal((await repository.put('settings', settingsRow)).status, 'COMMITTED');
  const progressBefore = canonicalJSON(await repository.getAll('progress'));
  const settingsBefore = canonicalJSON(await repository.getAll('settings'));
  const touched = new Set();
  function wrapTx(tx) {
    return new Proxy(tx, {
      get(target, prop) {
        if (['get', 'getAll', 'put', 'delete', 'count'].includes(prop)) {
          return (...args) => {
            touched.add(args[0]);
            return target[prop](...args);
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  const spyRepository = {
    get(store, key) { touched.add(store); return repository.get(store, key); },
    getAll(store, options) { touched.add(store); return repository.getAll(store, options); },
    put(store, row) { touched.add(store); return repository.put(store, row); },
    remove(store, key) { touched.add(store); return repository.remove(store, key); },
    count(store) { touched.add(store); return repository.count(store); },
    runTransaction(request) {
      for (const store of request.stores ?? []) touched.add(`tx:${store}`);
      return repository.runTransaction({
        ...request,
        execute: (tx) => request.execute(wrapTx(tx)),
      });
    },
    get state() { return repository.state; },
    get role() { return repository.role; },
  };
  const spyService = createProfilePersistence({ repository: spyRepository, engineVersion: ENGINE });
  const receiver = createProfileTransfer({ store: spyService, engineVersion: ENGINE });

  const imported = await receiver.importProfile(text, {
    expectedProfileId: PROFILE_ID,
    playerId: PLAYER,
  });
  assert.equal(imported.ok, true, `${imported.code} ${imported.message}`);
  assert.equal(imported.status, 'IMPORTED');
  assert.equal(imported.importedCount, 3);
  assert.equal(imported.rowsWritten, 3);
  assert.equal(imported.existingCount, 0);
  assert.equal(imported.totalVersions, 3);
  assert.deepEqual(imported.importedIds, ['v1', 'v2', 'v3']);
  assert.equal(imported.activated, false);
  assert.equal(imported.activation, null);
  assert.equal(imported.documentActiveVersionId, 'v3');
  assert.equal(imported.activeVersionId, null);
  assert.equal(imported.versions.length, 3);
  assert.equal(Object.keys(imported.reservedKeys).length, RESERVED_PARAMETER_KEYS.length);
  assertFrozenDeep(imported);

  // Durable versions intact, activation absent/untouched.
  for (const version of chain.versions) {
    const read = await service.readVersion(version.versionId);
    assert.equal(read.ok, true, read.code);
    assertCanonicalEqual(read.version, version, `stored version ${version.versionId}`);
  }
  const activationAfterImport = await service.readActivation(PROFILE_ID);
  assert.equal(activationAfterImport.ok, true);
  assert.equal(activationAfterImport.found, false);
  const history = await service.readProfileHistory(PROFILE_ID, 'v3');
  assert.equal(history.ok, true, `${history.code} ${history.reason}`);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['v1', 'v2', 'v3']);
  const aggregateRows = await repository.getAll('segments');
  assert.equal(aggregateRows.length, 0, 'profile import never copies aggregate evidence rows');
  assert.equal(progressBefore, canonicalJSON(await repository.getAll('progress')));
  assert.equal(settingsBefore, canonicalJSON(await repository.getAll('settings')));
  assert.deepEqual([...touched].sort(), ['profiles', 'tx:profiles']);

  // Second import is idempotent: no duplicates, no activation.
  const beforeSecond = canonicalJSON(await repository.getAll('profiles'));
  const importedAgain = await receiver.importProfile(text, {
    expectedProfileId: PROFILE_ID,
    playerId: PLAYER,
  });
  assert.equal(importedAgain.ok, true);
  assert.equal(importedAgain.importedCount, 0);
  assert.equal(importedAgain.existingCount, 3);
  assert.equal(importedAgain.totalVersions, 3);
  assert.equal(importedAgain.rowsWritten, 0);
  assert.deepEqual(importedAgain.deduplicatedIds, ['v1', 'v2', 'v3']);
  assert.equal(importedAgain.activated, false);
  assert.equal(importedAgain.activation, null);
  assert.equal(beforeSecond, canonicalJSON(await repository.getAll('profiles')));
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 3);
});

test('import refuses foreign profile/player/engine and ignores document active version; zero changes', async () => {
  const { document } = await buildSourceDocumentFixture();
  const text = JSON.stringify(document);

  for (const [options, code] of [
    [{ expectedProfileId: OTHER_PROFILE_ID, playerId: PLAYER }, 'IMPORT_PROFILE_MISMATCH'],
    [{ expectedProfileId: PROFILE_ID, playerId: OTHER_PLAYER }, 'IMPORT_PLAYER_MISMATCH'],
  ]) {
    const { repository, service } = await makeImportFixture();
    const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE });
    const result = await transfer.importProfile(text, options);
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(result.versions, undefined);
    assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 0);
    assert.equal((await service.readActivation(PROFILE_ID)).found, false);
    assert.equal((await repository.getAll('profiles')).length, 0);
  }

  {
    const { repository } = await openRepository(ENGINE);
    const wrongService = createProfilePersistence({ repository, engineVersion: OTHER_ENGINE });
    const transfer = createProfileTransfer({ store: wrongService, engineVersion: OTHER_ENGINE });
    const result = await transfer.importProfile(text, {
      expectedProfileId: PROFILE_ID,
      playerId: PLAYER,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENGINE_INCOMPATIBLE');
    assert.equal((await repository.getAll('profiles')).length, 0);
  }

  // A stored activation pointer is never moved by importing a document whose
  // activeVersionId names another version.
  {
    const { repository, service } = await makeImportFixture();
    const chain = createChainStore();
    const baseOnly = await service.commitProfileActivation({
      version: chain.versions[0],
      activation: {
        sequence: 1,
        learningEpoch: 0,
        tick: 0,
        activatedAt: ACTIVATED_AT,
        playerId: PLAYER,
        sessionId: SESSION,
        origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
      },
    });
    assert.equal(baseOnly.status, 'COMMITTED');
    const activationBefore = canonicalJSON(await repository.get('profileActivations', PROFILE_ID));
    const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE });
    const imported = await transfer.importProfile(text, {
      expectedProfileId: PROFILE_ID,
      playerId: PLAYER,
    });
    assert.equal(imported.ok, true, imported.message);
    assert.equal(imported.importedCount, 2);
    assert.equal(imported.activated, false);
    assert.equal(imported.activation, null);
    assert.equal(activationBefore, canonicalJSON(await repository.get('profileActivations', PROFILE_ID)));
    const activation = await service.readActivation(PROFILE_ID);
    assert.equal(activation.activation.activeVersionId, 'v1');
    assert.equal(activation.activation.sequence, 1);
    assert.equal(activation.activation.learningEpoch, 0);
  }
});

test('import store rejection and atomic write failure roll back with zero partial rows', async () => {
  // Store rejection: same versionId with different immutable content.
  {
    const { repository, service } = await makeImportFixture();
    const original = createChainStore();
    for (const version of original.versions) {
      const imported = await service.importProfileVersions({
        profileId: PROFILE_ID,
        versions: [version],
      });
      assert.equal(imported.status, 'COMMITTED');
    }
    const conflictingChain = createChainStore({ baseUrban: 1, manualValue: 2, learningValue: 3 });
    assert.notEqual(conflictingChain.versions[0].checksum, original.versions[0].checksum);
    const conflictingDoc = buildProfileExportDocument({
      engineVersion: ENGINE,
      createdAt: CREATED_AT,
      profileId: PROFILE_ID,
      playerId: PLAYER,
      versions: conflictingChain.versions,
    });
    assert.equal(conflictingDoc.ok, true, conflictingDoc.message);
    const before = canonicalJSON(await repository.getAll('profiles'));
    const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE });
    const rejected = await transfer.importProfile(JSON.stringify(conflictingDoc.document), {
      expectedProfileId: PROFILE_ID,
      playerId: PLAYER,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'IMPORT_STORE_REJECTED');
    assert.equal(rejected.details.storeCode, 'IMMUTABLE_RECORD');
    assert.equal(rejected.activated, false);
    assert.equal(rejected.activation, null);
    assert.equal(before, canonicalJSON(await repository.getAll('profiles')));
  }
  // Write failure mid-transaction via deterministic beforeCommit crash rolls back.
  {
    const { document } = await buildSourceDocumentFixture();
    const { repository, service } = await makeImportFixture();
    const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE });
    const failed = await transfer.importProfile(JSON.stringify(document), {
      expectedProfileId: PROFILE_ID,
      playerId: PLAYER,
      writeOptions: { crashAt: 'beforeCommit' },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'IMPORT_WRITE_FAILED');
    assert.equal(failed.details.storeCode, 'CRASH_BEFORE_COMMIT');
    assert.equal(failed.details.rolledBack, true);
    assert.equal(failed.activated, false);
    assert.equal(failed.activation, null);
    assert.equal((await repository.getAll('profiles')).length, 0);
    assert.equal((await service.readActivation(PROFILE_ID)).found, false);
  }
});

/* -------------------------------------------------------------------------- */
/* Explicit activation through the real barrier / store / jobs ports          */
/* -------------------------------------------------------------------------- */

function createFleetFixture() {
  const initialPositions = {
    'taxi-1': { x: 1.25, z: -3.5, yaw: 0.1, speed: 4, heading: 0.2 },
    'taxi-2': { x: -8, z: 12.25, yaw: -0.4, speed: 0, heading: -0.4 },
    'civil-1': { x: 33.5, z: 7.75, yaw: 1.2, speed: 9.5, heading: 1.2 },
  };
  const states = new Map([
    ['taxi-1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: 'v1' }],
    ['taxi-2', { tick: 0, controlMode: 'LEARNING', appliedProfileVersion: 'v1' }],
    ['civil-1', { tick: 0, controlMode: 'MANUAL', appliedProfileVersion: 'v1' }],
  ]);
  const calls = [];
  const registry = {
    list() {
      return [...states.keys()].sort();
    },
    state(vehicleId) {
      const state = states.get(vehicleId);
      return state ? clone(state) : undefined;
    },
    updateState(vehicleId, patch) {
      const state = states.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      for (const key of Object.keys(patch)) {
        if (!['tick', 'controlMode', 'appliedProfileVersion'].includes(key)) {
          throw new Error(`unexpected fleet patch field ${key}`);
        }
      }
      calls.push({ vehicleId, patch: clone(patch) });
      const next = { ...state, ...clone(patch) };
      states.set(vehicleId, next);
      return clone(next);
    },
  };
  const positions = clone(initialPositions);
  return {
    registry,
    states,
    calls,
    positions,
    initialPositions,
    snapshot() {
      return { vehicles: clone(positions) };
    },
  };
}

function createSegmentHost() {
  let current = {
    segmentId: 'segment-0',
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: 'v1',
    state: 'OPEN',
    tick: 0,
  };
  let sequence = 0;
  const calls = { close: [], reopen: [], open: [] };
  const segments = {
    current() {
      return current ? clone(current) : null;
    },
    close(context) {
      calls.close.push(clone(context));
      current = null;
      return { ok: true, segmentId: context.segmentId, reason: context.reason, tick: context.tick };
    },
    reopen(segment, context) {
      calls.reopen.push({ segment: clone(segment), context: clone(context) });
      current = clone(segment);
      return clone(segment);
    },
    open(context) {
      calls.open.push(clone(context));
      sequence += 1;
      current = {
        segmentId: `segment-${sequence}`,
        tick: context.tick,
        profileId: context.profileId,
        learningEpoch: context.learningEpoch,
        baseVersionId: context.baseVersionId,
        state: 'OPEN',
      };
      return clone(current);
    },
  };
  return {
    segments,
    calls,
    getCurrent: () => (current ? clone(current) : null),
  };
}

function makeLearningEvidenceEntry(segment, key, opportunityId, observedTicks = 1200, overrides = {}) {
  const kind = overrides.kind ?? 'RED';
  const outcome = overrides.outcome ?? 'HELD';
  const occurrence = overrides.occurrence ?? 0;
  return {
    key,
    opportunity: {
      opportunityId,
      occurrence,
      kind,
      sessionId: segment.sessionId,
      worldEpoch: segment.worldEpoch,
      vehicleId: 'vehicle-1',
      incarnation: 0,
      segmentId: segment.segmentId,
      state: 'RESOLVED',
      learningEligible: true,
      outcome,
    },
    window: {
      opportunityId,
      occurrence,
      kind,
      sessionId: segment.sessionId,
      worldEpoch: segment.worldEpoch,
      vehicleId: 'vehicle-1',
      incarnation: 0,
      segmentId: segment.segmentId,
      segmentMode: 'LEARNING',
      learningEligible: true,
      label: 'FREE_TRAFFIC',
      class: 'ELIGIBLE',
    },
    prefix: true,
    observedTicks,
    ...(overrides.entry ?? {}),
  };
}

function buildOldEpochJobRequest(store, segmentId, order = 1) {
  const segment = {
    segmentId,
    sessionId: SESSION,
    worldEpoch: 0,
    playerId: PLAYER,
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: 'v1',
    mode: 'LEARNING',
    learningEligible: true,
    state: 'CLOSED',
    closeTick: 5,
  };
  const ledger = createEvidenceLedger();
  ledger.record(makeLearningEvidenceEntry(segment, 'speed_delta_urban', `opp:${segmentId}`));
  const evidence = ledger.getKeyEvidence('speed_delta_urban');
  const facts = [
    { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
    { speedMps: 14, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
  ];
  const candidate = estimateKey('speed_delta_urban', { evidence, facts });
  const baseVersion = store.getVersion('v1');
  const episodes = evidence.episodes
    .filter((episode) => episode.representative === true)
    .map((episode) => ({
      opportunityId: episode.opportunityId,
      occurrence: episode.occurrence ?? 0,
      observedTicks: episode.observedTicks ?? 0,
      ageTicks: 0,
    }));
  return {
    playerId: PLAYER,
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: 'v1',
    segmentId,
    sessionId: SESSION,
    worldEpoch: 0,
    mode: 'LEARNING',
    eligible: true,
    order,
    key: 'speed_delta_urban',
    baseValue: baseVersion.parameters.speed_delta_urban,
    evidence,
    episodes,
    candidate,
  };
}

async function setupActivation(options = {}) {
  const { document } = await buildSourceDocumentFixture();
  const { repository, service } = await openRepository();
  const chain = createChainStore();
  const baseCommit = await service.commitProfileActivation({
    version: chain.versions[0],
    activation: {
      sequence: 1,
      learningEpoch: 0,
      tick: 0,
      activatedAt: ACTIVATED_AT,
      playerId: PLAYER,
      sessionId: SESSION,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    },
  });
  assert.equal(baseCommit.status, 'COMMITTED');
  const importer = createProfileTransfer({ store: service, engineVersion: ENGINE });
  const imported = await importer.importProfile(JSON.stringify(document), {
    expectedProfileId: PROFILE_ID,
    playerId: PLAYER,
  });
  assert.equal(imported.ok, true, imported.message);
  assert.equal(imported.importedCount, 2);

  const barrierChain = createChainStore();
  for (let index = 0; index < chain.versions.length; index += 1) {
    assert.equal(barrierChain.versions[index].checksum, chain.versions[index].checksum);
  }
  const barrierStore = barrierChain.store;
  const fleet = createFleetFixture();
  const activation = options.refusingActivation
    ? {
      engineVersion: ENGINE,
      getPendingCommand: () => null,
      applyAt: () => { throw new Error('should not apply'); },
      publish: () => ({
        ok: false,
        status: 'REJECTED',
        accepted: false,
        code: 'STALE_VERSION',
        reason: 'STALE_VERSION',
        reasons: ['STALE_VERSION'],
      }),
    }
    : createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE_ID,
      initialTarget: { profileId: PROFILE_ID, versionId: 'v1' },
      initialTick: 0,
    });
  const worker = createLearningWorker({
    store: barrierStore,
    context: {
      playerId: PLAYER,
      profileId: PROFILE_ID,
      learningEpoch: 0,
      baseVersionId: 'v1',
      sessionId: SESSION,
      worldEpoch: 0,
    },
    autoDispatch: false,
  });
  const submitted = worker.submit(buildOldEpochJobRequest(barrierStore, 'segment-old-job-1', 1), { tick: 5 });
  assert.equal(submitted.status, 'QUEUED', `${submitted.code} ${submitted.detail}`);
  const jobs = {
    cancelGeneration(context) {
      return worker.cancelGeneration(context, { tick: context.tick });
    },
  };
  const segmentHost = createSegmentHost();
  const barrier = createProfileBarrier({
    store: barrierStore,
    activation,
    segments: segmentHost.segments,
    physical: { snapshot: () => fleet.snapshot() },
    jobs,
    engineVersion: ENGINE,
    profileId: PROFILE_ID,
    baseVersionId: 'v1',
    activeVersionId: 'v1',
    learningEpoch: 0,
  });
  const transfer = createProfileTransfer({ store: service, engineVersion: ENGINE, barrier });
  return {
    repository,
    service,
    chain,
    barrierStore,
    barrier,
    activation,
    fleet,
    worker,
    jobKey: submitted.jobKey,
    segmentHost,
    transfer,
    document,
  };
}

test('explicit activation is PENDING on TICK_NOT_REACHED, commits one common barrier activation, persists epoch and refuses late old-epoch results', async () => {
  const s = await setupActivation();
  const activationBefore = canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID));

  // Target validation failures leave the store/barrier untouched.
  const missingTarget = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'missing-version',
    tick: 9,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
  });
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.code, 'IMPORT_TARGET_NOT_FOUND');
  assert.equal(s.barrier.getState().pending, false);

  const wrongProfile = await s.transfer.activateImportedProfile({
    profileId: OTHER_PROFILE_ID,
    versionId: 'v3',
    tick: 9,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
  });
  assert.equal(wrongProfile.ok, false);
  assert.equal(wrongProfile.code, 'IMPORT_TARGET_MISMATCH');
  assert.equal(s.barrier.getState().pending, false);

  const staleSequence = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v3',
    tick: 10,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
    expectedSequence: 99,
  });
  assert.equal(staleSequence.ok, false);
  assert.equal(staleSequence.code, 'IMPORT_STALE_ACTIVATION');
  assert.equal(s.barrier.getState().pending, false);
  assert.equal(activationBefore, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));

  // First call opens the barrier for resolveAtTick 11 and writes nothing.
  const pending = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v3',
    tick: 10,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
    expectedSequence: 1,
  });
  assert.equal(pending.ok, true, pending.message);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.code, 'TICK_NOT_REACHED');
  assert.equal(pending.pending, true);
  assert.equal(pending.activated, false);
  assert.equal(pending.persisted, false);
  assert.equal(pending.resolveAtTick, 11);
  assert.equal(s.barrier.getState().pending, true);
  assert.equal(s.barrier.getState().learningEpoch, 0);
  assert.equal(s.segmentHost.calls.close.length, 0);
  assert.equal(s.worker.getJob(s.jobKey).state, 'QUEUED');
  assert.equal(activationBefore, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));

  // Calling again before the next boundary stays PENDING without a write.
  const stillPending = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v3',
    tick: 10,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
    expectedSequence: 1,
  });
  assert.equal(stillPending.ok, true);
  assert.equal(stillPending.status, 'PENDING');
  assert.equal(stillPending.code, 'TICK_NOT_REACHED');
  assert.equal(stillPending.duplicate, true);
  assert.equal(activationBefore, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));

  // Resolve at the next tick boundary.
  const committed = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v3',
    tick: 11,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
    expectedSequence: 1,
  });
  assert.equal(committed.ok, true, `${committed.code} ${committed.message}`);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.committed, true);
  assert.equal(committed.activated, true);
  assert.equal(committed.persisted, true);
  assert.equal(committed.versionId, 'v3');
  assert.equal(committed.activeVersionId, 'v3');
  assert.equal(committed.previousLearningEpoch, 0);
  assert.equal(committed.learningEpoch, 1);
  assert.equal(committed.sequence, 2);
  assert.equal(committed.tick, 11);
  assert.equal(committed.closedSegment.segmentId, 'segment-0');
  assert.equal(committed.closeReceipt.reason, 'PROFILE_CHANGE');
  assert.equal(committed.closeReceipt.tick, 11);
  assert.equal(committed.openedSegment.learningEpoch, 1);
  assert.equal(committed.openedSegment.baseVersionId, 'v3');
  assert.equal(committed.cancelledJobs, 1);
  assert.equal(committed.physicalStateUnchanged, true);
  assert.equal(committed.progressionCalls, 0);
  assert.equal(s.segmentHost.calls.close[0].reason, 'PROFILE_CHANGE');
  assert.equal(s.segmentHost.getCurrent().learningEpoch, 1);

  // Durable activation pointer + learningEpoch written atomically and reloadable.
  const durableActivation = await s.service.readActivation(PROFILE_ID);
  assert.equal(durableActivation.ok, true);
  assert.equal(durableActivation.activation.activeVersionId, 'v3');
  assert.equal(durableActivation.activation.baseVersionId, 'v3');
  assert.equal(durableActivation.activation.sequence, 2);
  assert.equal(durableActivation.activation.learningEpoch, 1);
  assert.equal(durableActivation.activation.tick, 11);
  assert.equal(durableActivation.activation.engineVersion, ENGINE);
  const reloadedService = createProfilePersistence({ repository: s.repository, engineVersion: ENGINE });
  const restored = await reloadedService.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true, `${restored.code} ${restored.reason}`);
  assert.equal(restored.activeVersionId, 'v3');
  assert.equal(restored.learningEpoch, 1);
  assert.equal(restored.sequence, 2);
  assert.deepEqual(restored.chain.map((version) => version.versionId), ['v1', 'v2', 'v3']);

  // Old-epoch job invalidation and late result refusal.
  const oldJob = s.worker.getJob(s.jobKey);
  assert.equal(oldJob.state, 'STALE');
  assert.equal(oldJob.outcome.code, LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE);
  const staleGeneration = s.barrier.checkGeneration({
    profileId: PROFILE_ID,
    learningEpoch: 0,
    baseVersionId: 'v1',
  });
  assert.equal(staleGeneration.ok, false);
  assert.equal(staleGeneration.code, 'STALE_GENERATION');
  assert.equal(staleGeneration.reasons.includes('LATE_RESULT'), true);
  const lateSubmit = s.worker.submit(buildOldEpochJobRequest(s.barrierStore, 'segment-old-job-2', 2), { tick: 12 });
  assert.equal(lateSubmit.ok, false);
  assert.equal(lateSubmit.code, 'LATE_RESULT');
  assert.equal(s.worker.stats().pending, 0);

  // One common activation published for every taxi/civilian; positions unchanged.
  const command = s.activation.getPendingCommand();
  assert.equal(command.profileId, PROFILE_ID);
  assert.equal(command.versionId, 'v3');
  assert.equal(command.activateAtTick, 12);
  for (const vehicleId of ['taxi-1', 'taxi-2', 'civil-1']) {
    assert.equal(s.fleet.states.get(vehicleId).appliedProfileVersion, 'v1');
  }
  const applied = s.activation.applyAt(12);
  assert.equal(applied.status, 'APPLIED');
  for (const vehicleId of ['taxi-1', 'taxi-2', 'civil-1']) {
    const state = s.fleet.states.get(vehicleId);
    assert.equal(state.appliedProfileVersion, 'v3');
    assert.equal(state.tick, 12);
  }
  assert.equal(s.fleet.calls.length, 3);
  for (const call of s.fleet.calls) {
    assert.deepEqual(Object.keys(call.patch).sort(), ['appliedProfileVersion', 'tick']);
    assert.equal(call.patch.tick, 12);
    assert.equal(call.patch.appliedProfileVersion, 'v3');
  }
  assert.deepEqual(s.fleet.positions, s.fleet.initialPositions);
  assert.equal(canonicalJSON(s.fleet.positions), canonicalJSON(s.fleet.initialPositions));

  // ALREADY_ACTIVE creates no second barrier and writes nothing.
  const pendingCreated = s.barrier.stats().pendingCreated;
  const afterCommitActivation = canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID));
  const already = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v3',
    tick: 12,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
  });
  assert.equal(already.ok, true, already.message);
  assert.equal(already.status, 'ALREADY_ACTIVE');
  assert.equal(already.alreadyActive, true);
  assert.equal(already.activated, false);
  assert.equal(already.persisted, false);
  assert.equal(already.barrierCreated, false);
  assert.equal(already.sequence, 2);
  assert.equal(already.learningEpoch, 1);
  assert.equal(s.barrier.stats().pendingCreated, pendingCreated);
  assert.equal(afterCommitActivation, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));

  // Stale tick for a different target is refused without touching barrier/store.
  const staleTick = await s.transfer.activateImportedProfile({
    profileId: PROFILE_ID,
    versionId: 'v2',
    tick: 5,
    playerId: PLAYER,
    sessionId: SESSION,
    activatedAt: ACTIVATED_AT,
  });
  assert.equal(staleTick.ok, false);
  assert.equal(staleTick.code, 'IMPORT_ACTIVATION_STALE_TICK');
  assert.equal(s.barrier.stats().pendingCreated, pendingCreated);
  assert.equal(afterCommitActivation, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));
});

test('barrier refusal and activation persistence failure write no activation pointer or epoch', async () => {
  // Barrier refusal (activation publish rejected) rolls back segment and writes nothing.
  {
    const s = await setupActivation({ refusingActivation: true });
    const activationBefore = canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID));
    const pending = await s.transfer.activateImportedProfile({
      profileId: PROFILE_ID,
      versionId: 'v3',
      tick: 10,
      playerId: PLAYER,
      sessionId: SESSION,
      activatedAt: ACTIVATED_AT,
    });
    assert.equal(pending.status, 'PENDING');
    const refused = await s.transfer.activateImportedProfile({
      profileId: PROFILE_ID,
      versionId: 'v3',
      tick: 11,
      playerId: PLAYER,
      sessionId: SESSION,
      activatedAt: ACTIVATED_AT,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'IMPORT_BARRIER_REJECTED');
    assert.equal(refused.activated, false);
    assert.equal(refused.activation, null);
    assert.equal(refused.persisted, false);
    assert.equal(refused.details.barrierCode, 'STALE_VERSION');
    assert.equal(refused.details.rolledBack, true);
    assert.equal(refused.details.rollbackExact, true);
    assert.equal(activationBefore, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));
    assert.equal(s.barrier.getState().learningEpoch, 0);
    assert.equal(s.barrier.getState().activeVersionId, 'v1');
    assert.equal(s.barrier.getState().pending, false);
    assert.equal(s.segmentHost.getCurrent().segmentId, 'segment-0');
    assert.equal(s.segmentHost.getCurrent().learningEpoch, 0);
    assert.equal(s.segmentHost.calls.reopen.length, 1);
    assert.equal(s.worker.getJob(s.jobKey).state, 'QUEUED');
    assert.equal(s.worker.stats().counters.cancelled, 0);
  }
  // Activation persistence failure leaves durable activation untouched.
  {
    const s = await setupActivation();
    const activationBefore = canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID));
    const pending = await s.transfer.activateImportedProfile({
      profileId: PROFILE_ID,
      versionId: 'v3',
      tick: 10,
      playerId: PLAYER,
      sessionId: SESSION,
      activatedAt: ACTIVATED_AT,
    });
    assert.equal(pending.status, 'PENDING');
    const failed = await s.transfer.activateImportedProfile({
      profileId: PROFILE_ID,
      versionId: 'v3',
      tick: 11,
      playerId: PLAYER,
      sessionId: SESSION,
      activatedAt: ACTIVATED_AT,
      writeOptions: { crashAt: 'beforeCommit' },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'IMPORT_WRITE_FAILED');
    assert.equal(failed.details.storeCode, 'CRASH_BEFORE_COMMIT');
    assert.equal(failed.details.barrierCommitted, true);
    assert.equal(failed.persisted, false);
    assert.equal(failed.activated, false);
    assert.equal(failed.activation, null);
    assert.equal(activationBefore, canonicalJSON(await s.repository.get('profileActivations', PROFILE_ID)));
    const durable = await s.service.readActivation(PROFILE_ID);
    assert.equal(durable.activation.activeVersionId, 'v1');
    assert.equal(durable.activation.sequence, 1);
    assert.equal(durable.activation.learningEpoch, 0);
  }
});

/* -------------------------------------------------------------------------- */
/* V1 -> V2 migration and exact rollback                                      */
/* -------------------------------------------------------------------------- */

test('V1->V2 migration preserves values/units/provenance, marks defaults/reserved, and rolls back exactly', async () => {
  const { document } = await buildSourceDocumentFixture();
  const v1Text = canonicalJSON(document);
  const migrated = migrateProfileDocumentV1ToV2(document, {
    v2CatalogDefaults: {
      overtake_speed_bonus: { value: 2, unit: 'm/s' },
    },
  });
  assert.equal(migrated.ok, true, `${migrated.code} ${migrated.message}`);
  assert.equal(migrated.status, 'MIGRATED');
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.catalogVersion, 1);
  const v2 = migrated.document;
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.format, PROFILE_EXPORT_FORMAT);
  assert.equal(v2.formatVersion, 1);
  assert.equal(v2.units, 'SI');
  assert.equal(v2.profile.catalogVersion, 1);
  assert.equal(v2.migratedFrom.checksum, document.checksum);
  assertCanonicalEqual(v2.migratedFrom.document, document, 'migratedFrom retains exact V1 document');
  assert.equal(v2.profile.reservedKeys.overtake_speed_bonus, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(v2.profile.reservedKeyStates, 'overtake_speed_bonus'), false);
  for (const key of Object.keys(v2.profile.reservedKeys)) {
    assert.equal(v2.profile.reservedKeys[key], null);
    assert.equal(v2.profile.reservedKeyStates[key], 'RESERVED_UNSET');
    assert.deepEqual(v2.profile.keyStates[key], { state: 'RESERVED', origin: 'UNSET' });
  }
  assert.deepEqual(v2.profile.keyStates.speed_delta_urban, { state: 'SUPPORTED', origin: 'INHERITED_V1' });
  assert.deepEqual(v2.profile.keyStates.overtake_speed_bonus, { state: 'DEFAULT_ONLY', origin: 'DEFAULT' });
  for (let index = 0; index < document.profile.versions.length; index += 1) {
    const before = document.profile.versions[index];
    const after = v2.profile.versions[index];
    assert.equal(after.schemaVersion, 2);
    assert.equal(after.catalogVersion, 1);
    assert.equal(verifyProfileVersionChecksum(after).ok, true);
    for (const key of V1_PARAMETER_KEYS) {
      assert.equal(after.parameters[key], before.parameters[key], `${key} value preserved`);
      assert.equal(after.evidenceByParameter[key].unit, before.evidenceByParameter[key].unit);
      assert.equal(after.evidenceByParameter[key].origin, before.evidenceByParameter[key].origin);
      assert.equal(after.evidenceByParameter[key].reason, before.evidenceByParameter[key].reason);
      assert.deepEqual(after.evidenceByParameter[key].evidence, before.evidenceByParameter[key].evidence);
    }
    assert.equal(after.parameters.overtake_speed_bonus, 2);
    const defaultEntry = after.evidenceByParameter.overtake_speed_bonus;
    assert.equal(defaultEntry.origin, 'DEFAULT');
    assert.equal(defaultEntry.reason, 'CATALOG_DEFAULT');
    assert.equal(defaultEntry.unit, 'm/s');
    assert.equal(defaultEntry.evidence, null);
    assert.equal(defaultEntry.defaulted, true);
    for (const field of ['confidence', 'uncertainty', 'samples', 'episodes']) {
      assert.equal(Object.prototype.hasOwnProperty.call(defaultEntry, field), false, `no fabricated ${field}`);
    }
    if (before.delta !== null) {
      assert.deepEqual(after.delta, before.delta, 'delta provenance preserved');
    }
  }
  assert.equal(v2.aggregates.counts.parameters, (V1_PARAMETER_KEYS.length + 1) * v2.profile.versions.length);
  assert.equal(v2.aggregates.counts.reservedParameters, RESERVED_PARAMETER_KEYS.length - 1);
  const addedIndicator = v2.aggregates.indicators.find((row) => row.id === 'overtake_speed_bonus');
  assert.deepEqual(addedIndicator, {
    id: 'overtake_speed_bonus',
    unit: 'm/s',
    state: 'NO_EVIDENCE',
    value: 2,
    sampleSize: 0,
    reason: 'CATALOG_DEFAULT',
  });
  const addedEvidence = v2.aggregates.evidence.find((row) => row.key === 'overtake_speed_bonus');
  assert.equal(addedEvidence.effectiveCount, 0);
  assert.equal(addedEvidence.quality, null);
  assert.equal(addedEvidence.uncertainty, null);
  assert.equal(addedEvidence.reason, 'CATALOG_DEFAULT');

  // Exact rollback to the original V1 document/checksum.
  const rolled = rollbackProfileV2ToV1(v2);
  assert.equal(rolled.ok, true, `${rolled.code} ${rolled.message}`);
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(rolled.restored, true);
  assert.equal(rolled.checksum, document.checksum);
  assert.equal(canonicalJSON(rolled.document), v1Text);
  assertCanonicalEqual(rolled.document, document, 'rollback exact V1');

  // Post-migration V2 edits are refused as non-representable.
  const edited = clone(v2);
  const editedVersion = clone(edited.profile.versions[0]);
  delete editedVersion.checksum;
  editedVersion.parameters.overtake_speed_bonus = 3;
  edited.profile.versions[0] = clone(sealProfileVersionRecord(editedVersion));
  const editedDoc = resealDoc(edited);
  const refused = rollbackProfileV2ToV1(editedDoc);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'MIGRATION_NOT_REPRESENTABLE');
  assert.equal(refused.reason, 'POST_MIGRATION_EDIT');

  const extraKey = clone(v2);
  extraKey.profile.versions[0].schemaVersion = 2;
  extraKey.profile.extra = true;
  assert.equal(rollbackProfileV2ToV1(resealDoc(extraKey)).code, 'MIGRATION_NOT_REPRESENTABLE');

  // Newer/unsupported schema/catalog is refused before interpreting values.
  const tooNewSchema = clone(v2);
  tooNewSchema.schemaVersion = 3;
  assert.equal(rollbackProfileV2ToV1(tooNewSchema).code, 'SCHEMA_TOO_NEW');
  const tooNewCatalog = clone(v2);
  tooNewCatalog.profile.catalogVersion = 99;
  assert.equal(rollbackProfileV2ToV1(tooNewCatalog).code, 'CATALOG_TOO_NEW');
  const unsupportedCatalog = clone(v2);
  unsupportedCatalog.profile.catalogVersion = 'v2-experimental';
  assert.equal(rollbackProfileV2ToV1(unsupportedCatalog).code, 'CATALOG_UNSUPPORTED');
  assert.equal(migrateProfileDocumentV1ToV2(v2).code, 'SCHEMA_TOO_NEW');

  // V1 document valid without defaults (no extra keys).
  const noDefaults = migrateProfileDocumentV1ToV2(document);
  assert.equal(noDefaults.ok, true, noDefaults.message);
  assert.equal(noDefaults.addedDefaultKeys.length, 0);
  assert.equal(Object.keys(noDefaults.document.profile.reservedKeys).length, RESERVED_PARAMETER_KEYS.length);
  assert.equal(canonicalJSON(rollbackProfileV2ToV1(noDefaults.document).document), v1Text);
});
