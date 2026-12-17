/**
 * Deterministic tests for PBI 338: durable driving-profile versions and their
 * activations in dedicated repository stores (`profiles` and
 * `profileActivations`). Covers the atomic version+activation transaction with
 * checksum verification and deterministic crash injection before/after commit,
 * immutability, monotonic activation sequence/epoch rules, read-time checksum
 * and chain verification with gap reporting (never filling gaps), fail-closed
 * restore of corrupt/missing-base state, non-destructive import versus the
 * explicit replace operation, bounded record validation and the single-writer
 * role. No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_SOURCE_CATEGORIES,
  PROFILE_VALUE_ORIGINS,
  createProfileStore,
  sealProfileVersionRecord,
  validateProfileDelta,
} from '../src/sim/profiles.js';
import { getParameter } from '../src/sim/parameters.js';
import {
  PersistenceError,
  TRANSACTION_STATUSES,
  createMemoryStorageAdapter,
  createPersistenceRepository,
} from '../src/core/persistence.js';
import {
  PROFILE_ACTIVATION_SCHEMA_VERSION,
  PROFILE_ACTIVATIONS_STORE,
  PROFILE_PERSISTENCE_REASONS,
  PROFILE_VERSIONS_STORE,
  buildActivationRow,
  buildProfileVersionRow,
  computeActivationChecksum,
  createProfilePersistence,
  deriveProfileSourceCategory,
  sealActivationBody,
  validateActivationRecord,
  validateProfileVersionRecord,
  verifyActivationChecksum,
} from '../src/core/profile-store.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const ENGINE = 'engine-1';
const PROFILE_ID = 'profile-1';
const OTHER_PROFILE_ID = 'profile-2';
const ACTOR = Object.freeze({
  playerId: 'player:local',
  sessionId: 'session-1',
  activatedAt: '2026-12-17T19:00:00.000Z',
});

function newProfileStore() {
  return createProfileStore({
    engineVersion: ENGINE,
    validateDelta: validateProfileDelta,
  });
}

function createBase(store, overrides = {}) {
  const result = store.createBase({
    profileId: overrides.profileId ?? PROFILE_ID,
    versionId: overrides.versionId ?? 'v1',
    reason: overrides.reason ?? 'BASE',
    ...(overrides.parameters ? { parameters: overrides.parameters } : {}),
    ...(overrides.createdTick !== undefined ? { createdTick: overrides.createdTick } : {}),
  });
  assert.equal(result.ok, true, `createBase failed: ${result.code}`);
  return result.version;
}

function deriveManual(store, parent, overrides = {}) {
  const key = overrides.changedKey ?? 'speed_delta_urban';
  const definition = getParameter(key);
  const oldValue = overrides.oldValue ?? parent.parameters[key] ?? definition.default;
  const newValue = overrides.newValue ?? oldValue + 1;
  const result = store.derive({
    baseVersionId: parent.versionId,
    profileId: parent.profileId,
    profileVersionId: overrides.profileVersionId ?? 'v2',
    validator: { contract: 'manual-tuning-test', version: 1 },
    segmentId: overrides.segmentId ?? null,
    interventionId: overrides.interventionId ?? 'intervention-1',
    reason: overrides.reason ?? 'MANUAL_TUNING',
    origin: PROFILE_VALUE_ORIGINS.MANUAL_TUNING,
    changes: [{
      key,
      unit: definition.unit,
      oldValue,
      newValue,
    }],
    ...(overrides.createdTick !== undefined ? { createdTick: overrides.createdTick } : {}),
  });
  assert.equal(result.ok, true, `deriveManual failed: ${result.code} ${JSON.stringify(result.nestedReasons ?? [])}`);
  return result.version;
}

function deriveLearning(store, parent, overrides = {}) {
  const key = overrides.changedKey ?? 'speed_delta_urban';
  const definition = getParameter(key);
  const oldValue = overrides.oldValue ?? parent.parameters[key] ?? definition.default;
  const newValue = overrides.newValue ?? oldValue + 1;
  const result = store.derive({
    baseVersionId: parent.versionId,
    profileId: parent.profileId,
    profileVersionId: overrides.profileVersionId ?? 'v3',
    validator: { contract: 'learning-candidate-v1', version: 1 },
    segmentId: overrides.segmentId ?? 'segment-learning-1',
    interventionId: null,
    reason: overrides.reason ?? 'LEARNING',
    origin: PROFILE_VALUE_ORIGINS.LEARNED,
    changes: [{
      key,
      unit: definition.unit,
      oldValue,
      newValue,
      origin: PROFILE_VALUE_ORIGINS.LEARNED,
      reason: 'LEARNING',
      evidence: { episodes: 4, quality: 0.8 },
    }],
    ...(overrides.createdTick !== undefined ? { createdTick: overrides.createdTick } : {}),
  });
  assert.equal(result.ok, true, `deriveLearning failed: ${result.code} ${JSON.stringify(result.nestedReasons ?? [])}`);
  return result.version;
}

function makeChain() {
  const store = newProfileStore();
  const base = createBase(store, { versionId: 'v1' });
  const manual = deriveManual(store, base, {
    profileVersionId: 'v2',
    interventionId: 'intervention-v2',
    newValue: 2,
  });
  const learning = deriveLearning(store, manual, {
    profileVersionId: 'v3',
    segmentId: 'segment-v3',
    newValue: 3,
  });
  return { store, base, manual, learning };
}

function activationRequest(version, overrides = {}) {
  return {
    sequence: 1,
    learningEpoch: 0,
    tick: 0,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    ...overrides,
  };
}

async function openHarness(options = {}) {
  const adapter = options.adapter ?? createMemoryStorageAdapter();
  const repository = createPersistenceRepository({ adapter });
  const opened = await repository.open();
  assert.equal(opened.ok, true, `open failed: ${opened.code}`);
  if (options.claim !== false) {
    const claimed = await repository.claim();
    assert.equal(claimed.ok, true, `claim failed: ${claimed.code}`);
  }
  const service = createProfilePersistence({
    repository,
    engineVersion: options.engineVersion ?? ENGINE,
    ...(options.limits ? { limits: options.limits } : {}),
  });
  return { adapter, repository, service };
}

async function commit(service, version, overrides = {}, options = {}) {
  return service.commitProfileActivation({
    version,
    activation: activationRequest(version, overrides),
  }, options);
}

async function snapshotRepository(repository) {
  const profiles = await repository.getAll(PROFILE_VERSIONS_STORE);
  const activations = await repository.getAll(PROFILE_ACTIVATIONS_STORE);
  return { profiles, activations };
}

/* -------------------------------------------------------------------------- */
/* Pure checksum, sealing and validation                                      */
/* -------------------------------------------------------------------------- */

test('activation checksum is deterministic, detects tampering and seals rows', () => {
  const { base } = makeChain();
  const content = {
    schemaVersion: PROFILE_ACTIVATION_SCHEMA_VERSION,
    profileId: base.profileId,
    activeVersionId: base.versionId,
    baseVersionId: base.versionId,
    sequence: 1,
    learningEpoch: 0,
    tick: 0,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: 'RESTORE',
    engineVersion: ENGINE,
  };
  const first = computeActivationChecksum(content);
  const second = computeActivationChecksum({ ...content });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{16}$/);

  const sealed = sealActivationBody(content);
  assert.equal(sealed.checksum, first);
  assert.equal(Object.isFrozen(sealed), true);
  const verified = verifyActivationChecksum(sealed);
  assert.equal(verified.ok, true);
  assert.equal(verified.valid, true);
  assert.equal(verified.expected, first);

  const tampered = { ...sealed, learningEpoch: 1 };
  const mismatch = verifyActivationChecksum(tampered);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'CHECKSUM_MISMATCH');

  const { checksum: _removed, ...withoutChecksum } = sealed;
  assert.equal(verifyActivationChecksum(withoutChecksum).reason, 'CHECKSUM_MISSING');
  assert.equal(verifyActivationChecksum({ ...sealed, checksum: 'not-hex' }).reason, 'CHECKSUM_INVALID');
  assert.equal(verifyActivationChecksum(null).reason, 'NON_PLAIN_OBJECT');

  const row = buildActivationRow(content);
  assert.equal(row.profileId, PROFILE_ID);
  assert.equal(Object.isFrozen(row), true);
  assert.equal(row.body.checksum, first);
  const checked = validateActivationRecord(row, { engineVersion: ENGINE });
  assert.equal(checked.ok, true);
  assert.equal(checked.activation.sequence, 1);
  assert.equal(checked.activation.learningEpoch, 0);
});

test('profile version validation verifies checksum, provenance, source category and engine', () => {
  const { base, manual, learning } = makeChain();
  assert.equal(deriveProfileSourceCategory(base), PROFILE_SOURCE_CATEGORIES.BASE);
  assert.equal(deriveProfileSourceCategory(manual), PROFILE_SOURCE_CATEGORIES.MANUAL_TUNING);
  assert.equal(deriveProfileSourceCategory(learning), PROFILE_SOURCE_CATEGORIES.LEARNING);

  const baseRow = buildProfileVersionRow(base);
  const checked = validateProfileVersionRecord(baseRow);
  assert.equal(checked.ok, true);
  assert.equal(checked.versionId, base.versionId);
  assert.equal(checked.sourceCategory, PROFILE_SOURCE_CATEGORIES.BASE);
  assert.equal(checked.version.checksum, base.checksum);
  assert.equal(Object.isFrozen(checked.version), true);
  assert.equal(checked.version !== base, true);
  assert.equal(validateProfileVersionRecord(baseRow, { engineVersion: 'other' }).code, 'ENGINE_MISMATCH');

  const tamperedBody = canonicalClone(base);
  tamperedBody.parameters.speed_delta_urban = 4;
  const tampered = validateProfileVersionRecord({
    versionId: base.versionId,
    profileId: base.profileId,
    body: tamperedBody,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(tampered.reason, 'CHECKSUM_MISMATCH');

  const wrongCategoryBody = canonicalClone(base);
  wrongCategoryBody.sourceCategory = PROFILE_SOURCE_CATEGORIES.LEARNING;
  const wrongCategory = validateProfileVersionRecord(buildProfileVersionRow(
    sealProfileVersionRecord(wrongCategoryBody),
  ));
  assert.equal(wrongCategory.ok, false);
  assert.equal(wrongCategory.code, PROFILE_PERSISTENCE_REASONS.SOURCE_CATEGORY_MISMATCH);

  const wrongProfile = validateProfileVersionRecord({
    versionId: base.versionId,
    profileId: OTHER_PROFILE_ID,
    body: base,
  });
  assert.equal(wrongProfile.ok, false);
  assert.equal(wrongProfile.code, 'PROFILE_MISMATCH');

  const unknownField = validateProfileVersionRecord({ ...baseRow, extra: true });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.code, 'INVALID_RECORD');
  assert.equal(unknownField.reason, 'UNKNOWN_FIELD');

  const activationRow = buildActivationRow({
    schemaVersion: 1,
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    baseVersionId: 'v1',
    sequence: 1,
    learningEpoch: 0,
    tick: 0,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: 'RESTORE',
    engineVersion: ENGINE,
  });
  assert.equal(validateActivationRecord(activationRow).ok, true);
  const tamperedActivationBody = canonicalClone(activationRow.body);
  tamperedActivationBody.sequence = 2;
  const tamperedActivation = validateActivationRecord({
    profileId: PROFILE_ID,
    body: tamperedActivationBody,
  });
  assert.equal(tamperedActivation.ok, false);
  assert.equal(tamperedActivation.code, 'ACTIVATION_CHECKSUM_MISMATCH');
  assert.equal(tamperedActivation.reason, 'CHECKSUM_MISMATCH');
});

/* -------------------------------------------------------------------------- */
/* Atomic version + activation commit                                         */
/* -------------------------------------------------------------------------- */

test('commitProfileActivation stores a new version and its activation in one transaction', async () => {
  const { service, repository } = await openHarness();
  const { base } = makeChain();
  const result = await commit(service, base);
  assert.equal(result.status, TRANSACTION_STATUSES.COMMITTED);
  assert.equal(result.ok, true);
  assert.equal(result.committed, true);
  assert.equal(result.durable, true);
  assert.equal(result.code, null);
  assert.equal(result.value.versionWritten, true);
  assert.equal(result.value.activationWritten, true);
  assert.equal(result.value.idempotent, false);
  assert.equal(result.value.activeVersionId, 'v1');
  assert.equal(result.value.sequence, 1);
  assert.equal(result.value.learningEpoch, 0);

  const rawVersion = await repository.get(PROFILE_VERSIONS_STORE, 'v1');
  assert.deepEqual(Object.keys(rawVersion).sort(), ['body', 'profileId', 'versionId']);
  assert.equal(rawVersion.versionId, 'v1');
  assert.equal(rawVersion.profileId, PROFILE_ID);
  assert.equal(rawVersion.body.checksum, base.checksum);
  const rawActivation = await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID);
  assert.deepEqual(Object.keys(rawActivation).sort(), ['body', 'profileId']);
  assert.equal(rawActivation.profileId, PROFILE_ID);
  assert.equal(rawActivation.body.checksum, result.value.activationChecksum);
  assert.equal(rawActivation.body.schemaVersion, PROFILE_ACTIVATION_SCHEMA_VERSION);
  assert.equal(rawActivation.body.activeVersionId, 'v1');
  assert.equal(rawActivation.body.baseVersionId, 'v1');
  assert.equal(rawActivation.body.engineVersion, ENGINE);
  assert.equal(rawActivation.body.playerId, ACTOR.playerId);
  assert.equal(rawActivation.body.sessionId, ACTOR.sessionId);

  const versionRead = await service.readVersion('v1');
  assert.equal(versionRead.ok, true);
  assert.equal(versionRead.status, 'FOUND');
  assert.equal(versionRead.version.checksum, base.checksum);
  const activationRead = await service.readActivation(PROFILE_ID);
  assert.equal(activationRead.ok, true);
  assert.equal(activationRead.status, 'FOUND');
  assert.equal(activationRead.activation.sequence, 1);
  assert.equal(activationRead.activation.learningEpoch, 0);

  const restored = await service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'RESTORED');
  assert.equal(restored.activeVersionId, 'v1');
  assert.equal(restored.baseVersionId, 'v1');
  assert.equal(restored.rootVersionId, 'v1');
  assert.equal(restored.sequence, 1);
  assert.equal(restored.learningEpoch, 0);
  assert.equal(restored.chain.length, 1);
  assert.equal(restored.history.complete, true);
  assert.equal(restored.preserved, true);

  const history = await service.readProfileHistory(PROFILE_ID);
  assert.equal(history.ok, true);
  assert.equal(history.complete, true);
  assert.equal(history.code, null);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['v1']);
  assert.equal(history.requestedVersionId, 'v1');
  assert.equal(history.baseVersionId, 'v1');
  assert.equal(history.headVersionId, 'v1');

  const listed = await service.listProfileVersions(PROFILE_ID);
  assert.equal(listed.ok, true);
  assert.equal(listed.complete, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.validCount, 1);
  assert.equal(listed.invalidCount, 0);
  assert.equal(listed.versions[0].versionId, 'v1');
  const activations = await service.listActivations();
  assert.equal(activations.ok, true);
  assert.equal(activations.count, 1);
  assert.equal(activations.activations[0].activeVersionId, 'v1');
});

test('commitProfileActivation refuses missing parent, foreign activation reference, bad checksum and invalid activation', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  const before = await snapshotRepository(repository);

  const missingParent = await commit(service, manual);
  assert.equal(missingParent.status, 'REJECTED');
  assert.equal(missingParent.code, PROFILE_PERSISTENCE_REASONS.REFERENCE_MISSING);
  assert.equal(missingParent.reason, 'PARENT_MISSING');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), undefined);
  assertCanonicalEqual(await snapshotRepository(repository), before);

  const baseCommit = await commit(service, base);
  assert.equal(baseCommit.status, 'COMMITTED');

  const wrongReference = await service.commitProfileActivation({
    version: manual,
    activation: activationRequest(manual, {
      profileId: PROFILE_ID,
      activeVersionId: 'v1',
      baseVersionId: 'v1',
      sequence: 2,
      learningEpoch: 1,
      tick: 2,
    }),
  });
  assert.equal(wrongReference.status, 'REJECTED');
  assert.equal(wrongReference.code, 'REFERENCE_MISSING');
  assert.equal(wrongReference.reason, 'ACTIVATION_REFERENCE_MISMATCH');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.sequence, 1);

  const wrongProfile = await service.commitProfileActivation({
    version: manual,
    activation: activationRequest(manual, {
      profileId: OTHER_PROFILE_ID,
      sequence: 2,
      learningEpoch: 1,
      tick: 2,
    }),
  });
  assert.equal(wrongProfile.status, 'REJECTED');
  assert.equal(wrongProfile.code, 'PROFILE_MISMATCH');

  const tampered = canonicalClone(manual);
  tampered.parameters.speed_delta_urban = 7;
  const badChecksum = await commit(service, tampered, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(badChecksum.status, 'REJECTED');
  assert.equal(badChecksum.code, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);

  const badSequence = await commit(service, manual, { sequence: 0, learningEpoch: 1, tick: 2 });
  assert.equal(badSequence.status, 'REJECTED');
  assert.equal(badSequence.code, 'INVALID_ACTIVATION');
  assert.equal(badSequence.reason, 'INVALID_SEQUENCE');

  const badActivationField = await service.commitProfileActivation({
    version: manual,
    activation: { ...activationRequest(manual, { sequence: 2, learningEpoch: 1, tick: 2 }), extra: 1 },
  });
  assert.equal(badActivationField.status, 'REJECTED');
  assert.equal(badActivationField.code, 'INVALID_REQUEST');
  assert.equal(badActivationField.reason, 'UNKNOWN_FIELD');

  const wrongEngine = await service.commitProfileActivation({
    version: manual,
    activation: activationRequest(manual, {
      sequence: 2,
      learningEpoch: 1,
      tick: 2,
      engineVersion: 'engine-2',
    }),
  });
  assert.equal(wrongEngine.status, 'REJECTED');
  assert.equal(wrongEngine.code, 'ENGINE_MISMATCH');

  const badCrashPoint = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 }, { crashAt: 'midCommit' });
  assert.equal(badCrashPoint.status, 'REJECTED');
  assert.equal(badCrashPoint.code, 'INVALID_TRANSACTION');
  assert.equal(badCrashPoint.reason, 'INVALID_CRASH_POINT');

  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.activeVersionId, 'v1');
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 1);
});

test('full chain commit preserves provenance, derives source categories and supports explicit restore activation', async () => {
  const { service, repository } = await openHarness();
  const { base, manual, learning } = makeChain();

  const first = await commit(service, base);
  assert.equal(first.status, 'COMMITTED');
  const second = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(second.status, 'COMMITTED');
  const third = await commit(service, learning, { sequence: 3, learningEpoch: 2, tick: 4 });
  assert.equal(third.status, 'COMMITTED');
  assert.equal(third.value.versionWritten, true);
  assert.equal(third.value.activationWritten, true);

  const restored = await service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.activeVersionId, 'v3');
  assert.equal(restored.baseVersionId, 'v3');
  assert.equal(restored.rootVersionId, 'v1');
  assert.equal(restored.sequence, 3);
  assert.equal(restored.learningEpoch, 2);
  assert.equal(restored.tick, 4);
  assert.deepEqual(restored.chain.map((version) => version.versionId), ['v1', 'v2', 'v3']);
  assert.deepEqual(
    restored.chain.map((version) => version.sourceCategory),
    ['BASE', 'MANUAL_TUNING', 'LEARNING'],
  );

  const [v1, v2, v3] = restored.chain;
  assert.equal(v1.provenance.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(v1.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(v2.provenance.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(v2.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.MANUAL_TUNING);
  assert.equal(v2.evidenceByParameter.following_min_gap.origin, PROFILE_VALUE_ORIGINS.BASE);
  assert.equal(v3.provenance.origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(v3.evidenceByParameter.speed_delta_urban.origin, PROFILE_VALUE_ORIGINS.LEARNED);
  assert.equal(v3.evidenceByParameter.speed_delta_urban.segmentId, 'segment-v3');
  assert.deepEqual(v3.evidenceByParameter.speed_delta_urban.evidence, { episodes: 4, quality: 0.8 });
  assert.equal(v3.evidenceByParameter.speed_delta_urban.evidence !== manual.evidenceByParameter.speed_delta_urban.evidence, true);
  assert.equal(v3.parameters.speed_delta_urban, 3);

  const rawActivation = await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID);
  assert.equal(rawActivation.body.activeVersionId, 'v3');
  assert.equal(rawActivation.body.sequence, 3);
  assert.equal(rawActivation.body.learningEpoch, 2);
  assert.equal(rawActivation.body.tick, 4);

  // Explicit activation of an existing stored version (restore path).
  const reactivated = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    baseVersionId: 'v2',
    sequence: 4,
    learningEpoch: 3,
    tick: 6,
    activatedAt: 1200,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
  });
  assert.equal(reactivated.status, 'COMMITTED');
  assert.equal(reactivated.value.activationWritten, true);
  assert.equal(reactivated.value.versionWritten, false);
  assert.equal(reactivated.value.activeVersionId, 'v2');
  assert.equal(reactivated.value.sequence, 4);
  assert.equal(reactivated.value.learningEpoch, 3);

  const restoredOld = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredOld.ok, true);
  assert.equal(restoredOld.activeVersionId, 'v2');
  assert.equal(restoredOld.sequence, 4);
  assert.equal(restoredOld.learningEpoch, 3);
  assert.equal(restoredOld.tick, 6);
  assert.deepEqual(restoredOld.chain.map((version) => version.versionId), ['v1', 'v2']);
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 3);

  const missingActivationTarget = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'missing-version',
    sequence: 5,
    learningEpoch: 4,
    tick: 8,
  });
  assert.equal(missingActivationTarget.status, 'REJECTED');
  assert.equal(missingActivationTarget.code, 'REFERENCE_MISSING');
  assert.equal(missingActivationTarget.reason, 'VERSION_NOT_FOUND');
  assert.equal((await service.readActivation(PROFILE_ID)).activation.sequence, 4);

  const wrongEngineActivation = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v3',
    sequence: 5,
    learningEpoch: 4,
    tick: 8,
    engineVersion: 'other-engine',
  });
  assert.equal(wrongEngineActivation.status, 'REJECTED');
  assert.equal(wrongEngineActivation.code, 'ENGINE_MISMATCH');
});

/* -------------------------------------------------------------------------- */
/* Crash injection before/after commit                                        */
/* -------------------------------------------------------------------------- */

test('crash beforeCommit leaves neither profile nor activation and preserves existing state', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();

  const freshBefore = await commit(service, base, {}, { crashAt: 'beforeCommit' });
  assert.equal(freshBefore.status, TRANSACTION_STATUSES.REJECTED);
  assert.equal(freshBefore.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(freshBefore.ok, false);
  assert.equal(freshBefore.committed, false);
  assert.equal(freshBefore.durable, false);
  assert.equal(freshBefore.rolledBack, true);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), undefined);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), undefined);

  const committed = await commit(service, base);
  assert.equal(committed.status, 'COMMITTED');
  const beforeSnapshot = await snapshotRepository(repository);

  const upgradeBefore = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 }, { crashAt: 'beforeCommit' });
  assert.equal(upgradeBefore.status, 'REJECTED');
  assert.equal(upgradeBefore.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(upgradeBefore.rolledBack, true);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assertCanonicalEqual(await snapshotRepository(repository), beforeSnapshot);
  const activation = await service.readActivation(PROFILE_ID);
  assert.equal(activation.activation.activeVersionId, 'v1');
  assert.equal(activation.activation.sequence, 1);
  assert.equal(activation.activation.learningEpoch, 0);
  const restored = await service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.activeVersionId, 'v1');
});

test('crash afterCommit leaves both profile and activation durable', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();

  const freshAfter = await commit(service, base, {}, { crashAt: 'afterCommit' });
  assert.equal(freshAfter.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.equal(freshAfter.code, 'CRASHED_AFTER_COMMIT');
  assert.equal(freshAfter.committed, true);
  assert.equal(freshAfter.durable, true);
  assert.equal(freshAfter.rolledBack, false);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'v1')).body.checksum, base.checksum);
  assert.equal((await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID)).body.activeVersionId, 'v1');
  const restoredFresh = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredFresh.ok, true);
  assert.equal(restoredFresh.activeVersionId, 'v1');

  const upgradeAfter = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 }, { crashAt: 'afterCommit' });
  assert.equal(upgradeAfter.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.equal(upgradeAfter.committed, true);
  assert.equal(upgradeAfter.durable, true);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'v2')).body.checksum, manual.checksum);
  const activation = await service.readActivation(PROFILE_ID);
  assert.equal(activation.activation.activeVersionId, 'v2');
  assert.equal(activation.activation.sequence, 2);
  assert.equal(activation.activation.learningEpoch, 1);
  const restored = await service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.activeVersionId, 'v2');
  assert.deepEqual(restored.chain.map((version) => version.versionId), ['v1', 'v2']);
});

test('activateVersion crash injection rolls back before commit and keeps the new pointer after commit', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');
  const beforeState = await snapshotRepository(repository);

  const pointerBefore = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 2,
    tick: 4,
  }, { crashAt: 'beforeCommit' });
  assert.equal(pointerBefore.status, 'REJECTED');
  assert.equal(pointerBefore.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(pointerBefore.rolledBack, true);
  assertCanonicalEqual(await snapshotRepository(repository), beforeState);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.activeVersionId, 'v2');

  const pointerAfter = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 2,
    tick: 4,
  }, { crashAt: 'afterCommit' });
  assert.equal(pointerAfter.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.equal(pointerAfter.committed, true);
  assert.equal(pointerAfter.durable, true);
  const activation = await service.readActivation(PROFILE_ID);
  assert.equal(activation.activation.activeVersionId, 'v1');
  assert.equal(activation.activation.sequence, 3);
  assert.equal(activation.activation.learningEpoch, 2);
  const restored = await service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.activeVersionId, 'v1');
  assert.deepEqual(restored.chain.map((version) => version.versionId), ['v1']);
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 2);
});

/* -------------------------------------------------------------------------- */
/* Immutability, idempotency, duplicate activations and stale epochs          */
/* -------------------------------------------------------------------------- */

test('stored versions are immutable and repeating the exact transaction is idempotent', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  const first = await commit(service, base);
  assert.equal(first.status, 'COMMITTED');
  const snapshotAfterFirst = await snapshotRepository(repository);

  const replay = await commit(service, base);
  assert.equal(replay.status, 'COMMITTED');
  assert.equal(replay.ok, true);
  assert.equal(replay.value.idempotent, true);
  assert.equal(replay.value.deduplicated, true);
  assert.equal(replay.value.alreadyDurable, true);
  assert.equal(replay.value.versionWritten, false);
  assert.equal(replay.value.activationWritten, false);
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterFirst);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.sequence, 1);

  const replayActivation = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 1,
    learningEpoch: 0,
    tick: 0,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
  });
  assert.equal(replayActivation.status, 'COMMITTED');
  assert.equal(replayActivation.value.idempotent, true);
  assert.equal(replayActivation.value.activationWritten, false);
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterFirst);

  // A different version body with an existing versionId is refused.
  const otherStore = newProfileStore();
  const conflictingBase = createBase(otherStore, {
    versionId: 'v1',
    parameters: { speed_delta_urban: 1, following_min_gap: 3 },
  });
  assert.notEqual(conflictingBase.checksum, base.checksum);
  const conflict = await commit(service, conflictingBase, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(conflict.status, 'REJECTED');
  assert.equal(conflict.code, 'IMMUTABLE_RECORD');
  assert.equal(conflict.reason, 'CONTENT_MISMATCH');
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterFirst);

  // Same versionId under another profile is a collision, not an overwrite.
  const foreignStore = newProfileStore();
  const foreignBase = createBase(foreignStore, {
    profileId: OTHER_PROFILE_ID,
    versionId: 'v1',
  });
  const collision = await commit(service, foreignBase, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(collision.status, 'REJECTED');
  assert.equal(collision.code, 'IMMUTABLE_RECORD');
  assert.equal(collision.reason, 'VERSION_ID_COLLISION');
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterFirst);

  // A second base root for a profile is also refused.
  const secondBase = createBase(newProfileStore(), { profileId: PROFILE_ID, versionId: 'v1b' });
  const secondRoot = await commit(service, secondBase, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(secondRoot.status, 'REJECTED');
  assert.equal(secondRoot.code, 'PROFILE_EXISTS');
  assert.equal(secondRoot.reason, 'BASE_ALREADY_EXISTS');
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterFirst);

  const next = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(next.status, 'COMMITTED');
});

test('duplicate activations and stale sequence, epoch or tick are refused without writes', async () => {
  const { service, repository } = await openHarness();
  const { base, manual, learning } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');

  const sameSequenceOtherVersion = await commit(service, manual, {
    sequence: 1,
    learningEpoch: 1,
    tick: 2,
  });
  assert.equal(sameSequenceOtherVersion.status, 'REJECTED');
  assert.equal(sameSequenceOtherVersion.code, 'STALE_REVISION');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.activeVersionId, 'v1');

  const committedV2 = await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 });
  assert.equal(committedV2.status, 'COMMITTED');
  const snapshotAfterV2 = await snapshotRepository(repository);

  const duplicateSameActive = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    sequence: 3,
    learningEpoch: 2,
    tick: 4,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
  });
  assert.equal(duplicateSameActive.status, 'REJECTED');
  assert.equal(duplicateSameActive.code, 'DUPLICATE_ACTIVATION');
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterV2);

  const lowerSequence = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 1,
    learningEpoch: 2,
    tick: 4,
  });
  assert.equal(lowerSequence.status, 'REJECTED');
  assert.equal(lowerSequence.code, 'STALE_REVISION');

  const sameSequenceOther = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 2,
    learningEpoch: 2,
    tick: 4,
  });
  assert.equal(sameSequenceOther.status, 'REJECTED');
  assert.equal(sameSequenceOther.code, 'STALE_REVISION');

  const staleEpochEqual = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 1,
    tick: 4,
  });
  assert.equal(staleEpochEqual.status, 'REJECTED');
  assert.equal(staleEpochEqual.code, 'STALE_EPOCH');

  const staleEpochLower = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 0,
    tick: 4,
  });
  assert.equal(staleEpochLower.status, 'REJECTED');
  assert.equal(staleEpochLower.code, 'STALE_EPOCH');

  const staleTick = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 2,
    tick: 1,
  });
  assert.equal(staleTick.status, 'REJECTED');
  assert.equal(staleTick.code, 'STALE_TICK');

  // A refused upgrade must not leave the newly derived version behind.
  const staleEpochUpgrade = await commit(service, learning, {
    sequence: 3,
    learningEpoch: 1,
    tick: 4,
  });
  assert.equal(staleEpochUpgrade.status, 'REJECTED');
  assert.equal(staleEpochUpgrade.code, 'STALE_EPOCH');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v3'), undefined);
  assertCanonicalEqual(await snapshotRepository(repository), snapshotAfterV2);

  const acceptedRestore = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 3,
    learningEpoch: 2,
    tick: 4,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
  });
  assert.equal(acceptedRestore.status, 'COMMITTED');
  assert.equal(acceptedRestore.value.activeVersionId, 'v1');
  assert.equal(acceptedRestore.value.sequence, 3);
  assert.equal(acceptedRestore.value.learningEpoch, 2);

  const duplicateAfterRestore = await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'v1',
    sequence: 4,
    learningEpoch: 3,
    tick: 5,
  });
  assert.equal(duplicateAfterRestore.status, 'REJECTED');
  assert.equal(duplicateAfterRestore.code, 'DUPLICATE_ACTIVATION');
  const activation = await service.readActivation(PROFILE_ID);
  assert.equal(activation.activation.activeVersionId, 'v1');
  assert.equal(activation.activation.sequence, 3);
  assert.equal(activation.activation.learningEpoch, 2);
});

/* -------------------------------------------------------------------------- */
/* Read-time checksum/chain verification and fail-closed restore              */
/* -------------------------------------------------------------------------- */

test('corrupt profile, activation or missing-base state is refused on restore while history is preserved', async () => {
  const { service, repository } = await openHarness();
  const { base, manual, learning } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');
  assert.equal((await commit(service, learning, { sequence: 3, learningEpoch: 2, tick: 4 })).status, 'COMMITTED');

  // Tamper with a stored middle version directly in the repository (checksum becomes stale).
  const storedV2 = await repository.get(PROFILE_VERSIONS_STORE, 'v2');
  const tamperedV2Body = canonicalClone(storedV2.body);
  tamperedV2Body.parameters.speed_delta_urban = 10;
  const putTampered = await repository.put(PROFILE_VERSIONS_STORE, {
    versionId: 'v2',
    profileId: PROFILE_ID,
    body: tamperedV2Body,
  });
  assert.equal(putTampered.status, TRANSACTION_STATUSES.COMMITTED);

  const beforeReads = await snapshotRepository(repository);
  const badVersion = await service.readVersion('v2');
  assert.equal(badVersion.ok, false);
  assert.equal(badVersion.status, 'REJECTED');
  assert.equal(badVersion.code, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(badVersion.reason, 'CHECKSUM_MISMATCH');

  const history = await service.readProfileHistory(PROFILE_ID, 'v3');
  assert.equal(history.ok, false);
  assert.equal(history.complete, false);
  assert.equal(history.code, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(history.invalid.length, 1);
  assert.equal(history.invalid[0].versionId, 'v2');
  assert.deepEqual(history.gaps.map((gap) => gap.missingVersionId), ['v2']);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['v3']);

  const restoredCorruptProfile = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredCorruptProfile.ok, false);
  assert.equal(restoredCorruptProfile.status, 'REJECTED');
  assert.equal(restoredCorruptProfile.code, 'PROFILE_CHECKSUM_MISMATCH');
  assert.equal(restoredCorruptProfile.preserved, true);
  assertCanonicalEqual(await snapshotRepository(repository), beforeReads);

  const listed = await service.listProfileVersions(PROFILE_ID);
  assert.equal(listed.ok, false);
  assert.equal(listed.status, 'CORRUPT');
  assert.equal(listed.count, 3);
  assert.equal(listed.validCount, 2);
  assert.equal(listed.invalidCount, 1);
  assert.equal(listed.invalid[0].versionId, 'v2');
  assert.equal(listed.invalid[0].code, 'PROFILE_CHECKSUM_MISMATCH');

  // Repair v2 to test activation corruption separately.
  await repository.put(PROFILE_VERSIONS_STORE, storedV2);
  const storedActivation = await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID);
  const tamperedActivationBody = canonicalClone(storedActivation.body);
  tamperedActivationBody.learningEpoch = 99;
  await repository.put(PROFILE_ACTIVATIONS_STORE, {
    profileId: PROFILE_ID,
    body: tamperedActivationBody,
  });
  const beforeActivationRead = await snapshotRepository(repository);
  const badActivation = await service.readActivation(PROFILE_ID);
  assert.equal(badActivation.ok, false);
  assert.equal(badActivation.code, 'ACTIVATION_CHECKSUM_MISMATCH');
  assert.equal(badActivation.reason, 'CHECKSUM_MISMATCH');
  const restoredCorruptActivation = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredCorruptActivation.ok, false);
  assert.equal(restoredCorruptActivation.code, 'ACTIVATION_CHECKSUM_MISMATCH');
  assert.equal(restoredCorruptActivation.preserved, true);
  assertCanonicalEqual(await snapshotRepository(repository), beforeActivationRead);
  const activationList = await service.listActivations();
  assert.equal(activationList.ok, false);
  assert.equal(activationList.status, 'CORRUPT');
  assert.equal(activationList.invalidCount, 1);

  // A validly sealed activation pointing at a missing version is also refused.
  const missingTargetActivation = sealActivationBody({
    schemaVersion: PROFILE_ACTIVATION_SCHEMA_VERSION,
    profileId: PROFILE_ID,
    activeVersionId: 'missing-version',
    baseVersionId: 'v3',
    sequence: 4,
    learningEpoch: 3,
    tick: 6,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: 'RESTORE',
    engineVersion: ENGINE,
  });
  await repository.put(PROFILE_ACTIVATIONS_STORE, {
    profileId: PROFILE_ID,
    body: missingTargetActivation,
  });
  const beforeMissingTarget = await snapshotRepository(repository);
  const restoredMissingTarget = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredMissingTarget.ok, false);
  assert.equal(restoredMissingTarget.code, 'REFERENCE_MISSING');
  assert.equal(restoredMissingTarget.reason, 'ACTIVE_VERSION_MISSING');
  assertCanonicalEqual(await snapshotRepository(repository), beforeMissingTarget);
});

test('profile chain gaps and missing base are reported without filling them', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');

  const removedBase = await repository.remove(PROFILE_VERSIONS_STORE, 'v1');
  assert.equal(removedBase.status, TRANSACTION_STATUSES.COMMITTED);
  const beforeReads = await snapshotRepository(repository);

  const historyByTip = await service.readProfileHistory(PROFILE_ID, 'v2');
  assert.equal(historyByTip.ok, false);
  assert.equal(historyByTip.complete, false);
  assert.equal(historyByTip.code, 'MISSING_PARENT_VERSION');
  assert.equal(historyByTip.reason, 'MISSING_PARENT_VERSION');
  assert.deepEqual(historyByTip.chain.map((version) => version.versionId), ['v2']);
  assert.deepEqual(historyByTip.gaps, [{
    fromVersionId: 'v2',
    missingVersionId: 'v1',
    code: 'MISSING_PARENT_VERSION',
  }]);
  assert.deepEqual(historyByTip.missingVersionIds, ['v1']);
  assert.equal(historyByTip.requestedVersionId, 'v2');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), undefined);
  assertCanonicalEqual(await snapshotRepository(repository), beforeReads);

  const historyFromActive = await service.readProfileHistory(PROFILE_ID);
  assert.equal(historyFromActive.ok, false);
  assert.equal(historyFromActive.requestedVersionId, 'v2');
  assert.equal(historyFromActive.code, 'MISSING_PARENT_VERSION');
  assert.deepEqual(historyFromActive.missingVersionIds, ['v1']);
  assertCanonicalEqual(await snapshotRepository(repository), beforeReads);

  const missingTarget = await service.readProfileHistory(PROFILE_ID, 'does-not-exist');
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.code, 'VERSION_NOT_FOUND');
  assert.deepEqual(missingTarget.chain, []);

  const restoredIncomplete = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredIncomplete.ok, false);
  assert.equal(restoredIncomplete.status, 'REJECTED');
  assert.equal(restoredIncomplete.code, 'HISTORY_INCOMPLETE');
  assert.equal(restoredIncomplete.reason, 'MISSING_PARENT_VERSION');
  assert.equal(restoredIncomplete.details.gapCode, 'MISSING_PARENT_VERSION');
  assert.deepEqual(restoredIncomplete.details.missingVersionIds, ['v1']);
  assert.equal(restoredIncomplete.preserved, true);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), undefined);
  assertCanonicalEqual(await snapshotRepository(repository), beforeReads);

  // Missing base on the stored activation itself is refused on restore.
  const baseMissingActivation = sealActivationBody({
    schemaVersion: PROFILE_ACTIVATION_SCHEMA_VERSION,
    profileId: PROFILE_ID,
    activeVersionId: 'v2',
    baseVersionId: 'missing-base',
    sequence: 3,
    learningEpoch: 2,
    tick: 4,
    activatedAt: ACTOR.activatedAt,
    playerId: ACTOR.playerId,
    sessionId: ACTOR.sessionId,
    origin: 'RESTORE',
    engineVersion: ENGINE,
  });
  await repository.put(PROFILE_ACTIVATIONS_STORE, {
    profileId: PROFILE_ID,
    body: baseMissingActivation,
  });
  // Re-add the base so the active chain is complete; the activation base is still foreign.
  await repository.put(PROFILE_VERSIONS_STORE, storedBaseRow(base));
  const beforeBaseRefusal = await snapshotRepository(repository);
  const restoredMissingBase = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredMissingBase.ok, false);
  assert.equal(restoredMissingBase.code, 'REFERENCE_MISSING');
  assert.equal(restoredMissingBase.reason, 'BASE_VERSION_MISSING');
  assert.equal(restoredMissingBase.preserved, true);
  assertCanonicalEqual(await snapshotRepository(repository), beforeBaseRefusal);
});

function storedBaseRow(version) {
  return { versionId: version.versionId, profileId: version.profileId, body: version };
}

/* -------------------------------------------------------------------------- */
/* Non-destructive import versus explicit replace                             */
/* -------------------------------------------------------------------------- */

test('importProfileVersions appends to existing history without activating or deleting it', async () => {
  const { service, repository } = await openHarness();
  const { store, base, manual, learning } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');
  const beforeImport = await snapshotRepository(repository);
  const activationBefore = canonicalClone(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID));

  const imported = await service.importProfileVersions({
    profileId: PROFILE_ID,
    versions: [base, manual, learning],
  });
  assert.equal(imported.status, 'COMMITTED');
  assert.equal(imported.ok, true);
  assert.equal(imported.value.activated, false);
  assert.equal(imported.value.activation, null);
  assert.equal(imported.value.imported, 1);
  assert.equal(imported.value.existing, 2);
  assert.equal(imported.value.total, 3);
  assert.equal(imported.value.rowsWritten, 1);
  assert.deepEqual(imported.value.importedIds, ['v3']);
  assert.deepEqual(imported.value.deduplicatedIds, ['v1', 'v2']);
  assertCanonicalEqual(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), activationBefore);
  assertCanonicalEqual(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), beforeImport.profiles[0]);
  assertCanonicalEqual(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), beforeImport.profiles[1]);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'v3')).body.checksum, learning.checksum);

  const history = await service.readProfileHistory(PROFILE_ID, 'v3');
  assert.equal(history.ok, true);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['v1', 'v2', 'v3']);
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 3);

  // Importing a subset never deletes the newer imported version.
  const subset = await service.importProfileVersions({ profileId: PROFILE_ID, versions: [base] });
  assert.equal(subset.status, 'COMMITTED');
  assert.equal(subset.value.imported, 0);
  assert.equal(subset.value.existing, 1);
  assert.equal((await service.listProfileVersions(PROFILE_ID)).count, 3);
  assertCanonicalEqual(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), activationBefore);

  // A conflicting immutable row rolls back the whole import (including earlier new rows).
  const v4 = deriveManual(store, learning, {
    profileVersionId: 'v4',
    interventionId: 'intervention-v4',
    newValue: 4,
  });
  const conflictingV2Body = canonicalClone(manual);
  conflictingV2Body.parameters.speed_delta_urban = 9;
  const conflictingV2 = sealProfileVersionRecord(conflictingV2Body);
  const beforeConflict = await snapshotRepository(repository);
  const conflict = await service.importProfileVersions({
    profileId: PROFILE_ID,
    versions: [v4, conflictingV2],
  });
  assert.equal(conflict.status, 'REJECTED');
  assert.equal(conflict.code, 'IMMUTABLE_RECORD');
  assert.equal(conflict.reason, 'CONTENT_MISMATCH');
  assertCanonicalEqual(await snapshotRepository(repository), beforeConflict);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v4'), undefined);

  const finalImport = await service.importProfileVersions({ profileId: PROFILE_ID, versions: [v4] });
  assert.equal(finalImport.status, 'COMMITTED');
  assert.equal(finalImport.value.imported, 1);
  assertCanonicalEqual(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), activationBefore);
});

test('importProfileVersions refuses missing parent, foreign rows, duplicate ids and bad ordering', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');
  const before = await snapshotRepository(repository);

  const otherStore = newProfileStore();
  const orphanBase = createBase(otherStore, { profileId: OTHER_PROFILE_ID, versionId: 'o1' });
  const orphanChild = deriveManual(otherStore, orphanBase, {
    profileVersionId: 'o2',
    interventionId: 'intervention-o2',
  });

  const missingParent = await service.importProfileVersions({
    profileId: OTHER_PROFILE_ID,
    versions: [orphanChild],
  });
  assert.equal(missingParent.status, 'REJECTED');
  assert.equal(missingParent.code, 'REFERENCE_MISSING');
  assert.equal(missingParent.reason, 'PARENT_MISSING');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'o2'), undefined);

  const foreign = await service.importProfileVersions({
    profileId: PROFILE_ID,
    versions: [orphanBase],
  });
  assert.equal(foreign.status, 'REJECTED');
  assert.equal(foreign.code, 'REFERENCE_MISSING');
  assert.equal(foreign.reason, 'FOREIGN_PROFILE_VERSION');

  const duplicateIds = await service.importProfileVersions({
    profileId: PROFILE_ID,
    versions: [base, base],
  });
  assert.equal(duplicateIds.status, 'REJECTED');
  assert.equal(duplicateIds.code, 'INVALID_RECORD');
  assert.equal(duplicateIds.reason, 'DUPLICATE_VERSION_ID');

  const badOrder = await service.importProfileVersions({
    profileId: OTHER_PROFILE_ID,
    versions: [orphanChild, orphanBase],
  });
  assert.equal(badOrder.status, 'REJECTED');
  assert.equal(badOrder.code, 'REFERENCE_MISSING');
  assert.equal(badOrder.reason, 'PARENT_ORDER');

  const multipleRoots = await service.importProfileVersions({
    profileId: OTHER_PROFILE_ID,
    versions: [orphanBase, createBase(newProfileStore(), { profileId: OTHER_PROFILE_ID, versionId: 'o1b' })],
  });
  assert.equal(multipleRoots.status, 'REJECTED');
  assert.equal(multipleRoots.code, 'PROFILE_EXISTS');
  assert.equal(multipleRoots.reason, 'MULTIPLE_BASE_ROOTS');

  assertCanonicalEqual(await snapshotRepository(repository), before);
});

test('import crash injection beforeCommit writes nothing and afterCommit writes all versions without activation', async () => {
  const { service, repository } = await openHarness();
  const profileId = 'profile-import-crash';
  const store = newProfileStore();
  const base = createBase(store, { profileId, versionId: 'i1' });
  const child = deriveManual(store, base, { profileVersionId: 'i2', interventionId: 'int-i2' });

  const before = await service.importProfileVersions({
    profileId,
    versions: [base, child],
  }, { crashAt: 'beforeCommit' });
  assert.equal(before.status, 'REJECTED');
  assert.equal(before.code, 'CRASH_BEFORE_COMMIT');
  assert.equal(before.rolledBack, true);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'i1'), undefined);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'i2'), undefined);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, profileId), undefined);

  const after = await service.importProfileVersions({
    profileId,
    versions: [base, child],
  }, { crashAt: 'afterCommit' });
  assert.equal(after.status, TRANSACTION_STATUSES.CRASHED_AFTER_COMMIT);
  assert.equal(after.committed, true);
  assert.equal(after.durable, true);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'i1')).body.checksum, base.checksum);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'i2')).body.checksum, child.checksum);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, profileId), undefined);
  const history = await service.readProfileHistory(profileId, 'i2');
  assert.equal(history.ok, true);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['i1', 'i2']);
});

test('replaceProfileHistory is the explicit destructive operation and touches only the target profile', async () => {
  const { service, repository } = await openHarness();
  const { base, manual } = makeChain();
  assert.equal((await commit(service, base)).status, 'COMMITTED');
  assert.equal((await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');

  const otherStore = newProfileStore();
  const otherBase = createBase(otherStore, { profileId: OTHER_PROFILE_ID, versionId: 'b1' });
  assert.equal((await commit(service, otherBase)).status, 'COMMITTED');
  const otherBefore = canonicalClone({
    rows: await repository.getAll(PROFILE_VERSIONS_STORE, {
      index: 'byProfile',
      key: OTHER_PROFILE_ID,
    }),
    activation: await repository.get(PROFILE_ACTIVATIONS_STORE, OTHER_PROFILE_ID),
  });

  const replacementStore = newProfileStore();
  const newBase = createBase(replacementStore, { profileId: PROFILE_ID, versionId: 'n1' });
  const newChild = deriveManual(replacementStore, newBase, {
    profileVersionId: 'n2',
    interventionId: 'intervention-n2',
    newValue: 5,
  });

  const incomplete = await service.replaceProfileHistory({
    profileId: PROFILE_ID,
    versions: [newChild],
  });
  assert.equal(incomplete.status, 'REJECTED');
  assert.equal(incomplete.code, 'REFERENCE_MISSING');
  assert.equal(incomplete.reason, 'BASE_VERSION_MISSING');
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'v1')).body.checksum, base.checksum);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'n1'), undefined);
  assert.equal((await service.readActivation(PROFILE_ID)).activation.activeVersionId, 'v2');

  const replaced = await service.replaceProfileHistory({
    profileId: PROFILE_ID,
    versions: [newBase, newChild],
  });
  assert.equal(replaced.status, 'COMMITTED');
  assert.equal(replaced.value.replaced, true);
  assert.equal(replaced.value.removed, 2);
  assert.equal(replaced.value.imported, 2);
  assert.equal(replaced.value.total, 2);
  assert.equal(replaced.value.activationCleared, true);
  assert.equal(replaced.value.activated, false);
  assert.equal(replaced.value.activation, null);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), undefined);
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v2'), undefined);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), undefined);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'n1')).body.checksum, newBase.checksum);
  assert.equal((await repository.get(PROFILE_VERSIONS_STORE, 'n2')).body.checksum, newChild.checksum);

  const history = await service.readProfileHistory(PROFILE_ID, 'n2');
  assert.equal(history.ok, true);
  assert.deepEqual(history.chain.map((version) => version.versionId), ['n1', 'n2']);
  const restoredNoActivation = await service.restoreProfile(PROFILE_ID);
  assert.equal(restoredNoActivation.ok, false);
  assert.equal(restoredNoActivation.code, 'ACTIVATION_MISSING');

  const otherAfter = canonicalClone({
    rows: await repository.getAll(PROFILE_VERSIONS_STORE, {
      index: 'byProfile',
      key: OTHER_PROFILE_ID,
    }),
    activation: await repository.get(PROFILE_ACTIVATIONS_STORE, OTHER_PROFILE_ID),
  });
  assertCanonicalEqual(otherAfter, otherBefore);
  assert.equal((await service.restoreProfile(OTHER_PROFILE_ID)).ok, true);

  // After explicit activation, a failed replace keeps the active state intact.
  assert.equal((await service.activateVersion({
    profileId: PROFILE_ID,
    activeVersionId: 'n2',
    sequence: 1,
    learningEpoch: 0,
    tick: 0,
    origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
  })).status, 'COMMITTED');
  const beforeFailedReplace = await snapshotRepository(repository);
  const failedReplace = await service.replaceProfileHistory({
    profileId: PROFILE_ID,
    versions: [newChild],
  });
  assert.equal(failedReplace.status, 'REJECTED');
  assert.equal(failedReplace.code, 'REFERENCE_MISSING');
  assertCanonicalEqual(await snapshotRepository(repository), beforeFailedReplace);
});

/* -------------------------------------------------------------------------- */
/* Bounded validation, limits and writer role                                 */
/* -------------------------------------------------------------------------- */

test('oversized profile records are refused before any write and history limits are enforced', async () => {
  const { service, repository } = await openHarness();
  const { base } = makeChain();
  const hugeBody = canonicalClone(base);
  hugeBody.evidenceByParameter.speed_delta_urban.evidence = { blob: 'x'.repeat(270000) };
  const hugeVersion = sealProfileVersionRecord(hugeBody);
  const oversized = await commit(service, hugeVersion);
  assert.equal(oversized.status, 'REJECTED');
  assert.equal(oversized.code, 'BODY_TOO_LARGE');
  assert.equal(await repository.get(PROFILE_VERSIONS_STORE, 'v1'), undefined);
  assert.equal(await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID), undefined);
  const directValidation = validateProfileVersionRecord(buildProfileVersionRow(hugeVersion));
  assert.equal(directValidation.ok, false);
  assert.equal(directValidation.code, 'BODY_TOO_LARGE');

  const limited = await openHarness({
    limits: { maxVersionsPerProfile: 2, maxVersionsTotal: 3 },
  });
  const chain = makeChain();
  assert.equal((await commit(limited.service, chain.base)).status, 'COMMITTED');
  assert.equal((await commit(limited.service, chain.manual, { sequence: 2, learningEpoch: 1, tick: 2 })).status, 'COMMITTED');
  const overProfileLimit = await commit(limited.service, chain.learning, { sequence: 3, learningEpoch: 2, tick: 4 });
  assert.equal(overProfileLimit.status, 'REJECTED');
  assert.equal(overProfileLimit.code, 'HISTORY_LIMIT');
  assert.equal(await limited.repository.get(PROFILE_VERSIONS_STORE, 'v3'), undefined);
  assert.equal((await limited.service.readActivation(PROFILE_ID)).activation.activeVersionId, 'v2');

  const secondProfile = createBase(newProfileStore(), { profileId: OTHER_PROFILE_ID, versionId: 'p2-v1' });
  assert.equal((await commit(limited.service, secondProfile)).status, 'COMMITTED');
  const thirdProfile = createBase(newProfileStore(), { profileId: 'profile-3', versionId: 'p3-v1' });
  const overTotalLimit = await commit(limited.service, thirdProfile);
  assert.equal(overTotalLimit.status, 'REJECTED');
  assert.equal(overTotalLimit.code, 'VERSION_LIMIT');
  assert.equal(await limited.repository.get(PROFILE_VERSIONS_STORE, 'p3-v1'), undefined);

  assert.throws(
    () => createProfilePersistence({}),
    (error) => error instanceof TypeError,
  );
  assert.throws(
    () => createProfilePersistence({
      repository: limited.repository,
      unknownOption: true,
    }),
    (error) => error instanceof TypeError,
  );
});

test('read-only second tab can read profiles but writes are refused with WRITER_REQUIRED', async () => {
  const adapter = createMemoryStorageAdapter();
  const writer = await openHarness({ adapter });
  const { base } = makeChain();
  assert.equal((await commit(writer.service, base)).status, 'COMMITTED');

  const reader = await openHarness({ adapter, claim: false });
  const denied = await reader.repository.claim();
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'WRITER_HELD_BY_OTHER_TAB');
  assert.equal(reader.repository.role, 'READ_ONLY');
  const versionRead = await reader.service.readVersion('v1');
  assert.equal(versionRead.ok, true);
  assert.equal(versionRead.version.versionId, 'v1');
  const restored = await reader.service.restoreProfile(PROFILE_ID);
  assert.equal(restored.ok, true);
  assert.equal(restored.activeVersionId, 'v1');

  const otherStore = newProfileStore();
  const otherBase = createBase(otherStore, { profileId: OTHER_PROFILE_ID, versionId: 'r1' });
  const refused = await commit(reader.service, otherBase);
  assert.equal(refused.status, 'REJECTED');
  assert.equal(refused.code, 'WRITER_REQUIRED');
  assert.equal(refused.committed, false);
  assert.equal(await writer.repository.get(PROFILE_VERSIONS_STORE, 'r1'), undefined);
  assert.equal(await writer.repository.get(PROFILE_ACTIVATIONS_STORE, OTHER_PROFILE_ID), undefined);
});

/* -------------------------------------------------------------------------- */
/* Deterministic replay                                                       */
/* -------------------------------------------------------------------------- */

test('identical operations on fresh memory adapters produce byte-identical stored rows', async () => {
  async function runScenario() {
    const { service, repository } = await openHarness();
    const { base, manual, learning } = makeChain();
    const results = [];
    results.push(await commit(service, base));
    results.push(await commit(service, manual, { sequence: 2, learningEpoch: 1, tick: 2 }));
    results.push(await commit(service, learning, { sequence: 3, learningEpoch: 2, tick: 4 }));
    results.push(await service.activateVersion({
      profileId: PROFILE_ID,
      activeVersionId: 'v1',
      sequence: 4,
      learningEpoch: 3,
      tick: 6,
      origin: PROFILE_ACTIVATION_ORIGINS.RESTORE,
    }));
    results.push(await service.restoreProfile(PROFILE_ID));
    results.push(await service.readProfileHistory(PROFILE_ID));
    const rows = await repository.getAll(PROFILE_VERSIONS_STORE, {
      index: 'byProfile',
      key: PROFILE_ID,
    });
    const activation = await repository.get(PROFILE_ACTIVATIONS_STORE, PROFILE_ID);
    return {
      statuses: results.map((entry) => entry.status),
      codes: results.map((entry) => entry.code ?? null),
      activeVersionIds: results.map((entry) => entry.activeVersionId ?? null),
      rows,
      activation,
    };
  }
  const first = await runScenario();
  const second = await runScenario();
  assert.equal(canonicalJSON(first), canonicalJSON(second));
  assertCanonicalEqual(first.rows, second.rows);
  assertCanonicalEqual(first.activation, second.activation);
  assert.deepEqual(first.statuses, ['COMMITTED', 'COMMITTED', 'COMMITTED', 'COMMITTED', 'RESTORED', 'LISTED']);
});

test('record validation errors expose closed persistence codes and PersistenceError instances', () => {
  const error = new PersistenceError('REFERENCE_MISSING', 'missing', { reason: 'PARENT_MISSING' });
  assert.equal(error instanceof Error, true);
  assert.equal(error.code, 'REFERENCE_MISSING');
  assert.equal(error.details.reason, 'PARENT_MISSING');
  assert.equal(PROFILE_ACTIVATION_SCHEMA_VERSION, 1);
  assert.equal(PROFILE_VERSIONS_STORE, 'profiles');
  assert.equal(PROFILE_ACTIVATIONS_STORE, 'profileActivations');
  assert.equal(typeof buildProfileVersionRow, 'function');
});
