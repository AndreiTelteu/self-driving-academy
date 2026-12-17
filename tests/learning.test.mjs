/**
 * Deterministic tests for PBI 297: serial bounded learning job queue/worker,
 * epoch ledger recomposition, closed pipeline statuses, live closed-segment
 * adapter through evidence/estimators/profiles, stale generation refusal,
 * pause/resume/reset cleanup, bounded history/cost counters, persistent
 * explanations and transient candidate-validated-not-published notifications.
 *
 * No DOM, renderer, wall clock, timers or unseeded randomness are used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  PROFILE_ACTIVATION_ORIGINS,
  PROFILE_COMMAND_STATUSES,
  PROFILE_REASONS,
  createActivationController,
  createProfileStore,
  validateProfileDelta,
  verifyProfileVersionChecksum,
} from '../src/sim/profiles.js';
import {
  EVIDENCE_STATES,
  createEvidenceLedger,
} from '../src/sim/evidence.js';
import {
  estimateKey,
  validateEstimatorCandidate,
} from '../src/sim/estimators.js';
import {
  RESERVED_PARAMETER_KEYS,
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import {
  EXPLANATION_CONFIDENCE_STATES,
  EXPLANATION_NO_CHANGE_REASONS,
  EXPLANATION_STATUSES,
  JOB_STATES,
  LEARNING_FIXED_DT,
  LEARNING_LIMITS,
  LEARNING_REASONS,
  LEARNING_SCHEMA_VERSION,
  LEARNING_TICK_HZ,
  LEARNING_UNITS,
  LEARNING_VERSION,
  LIVE_KEY_PRIORITY,
  NOTIFICATION_LABELS,
  NOTIFICATION_STATES,
  NOTIFICATION_SYMBOLS,
  PIPELINE_STATUSES,
  buildMissingEvidenceItems,
  createLearningExplanation,
  createLearningWorker,
  createLiveLearningLoop,
  createNotificationEvent,
  createNotificationFeed,
  deriveGenerationKey,
  deriveJobKey,
  deriveNotificationEventId,
  runLearningWorkerTask,
  validateLearningJobRequest,
  validateNotificationEvent,
} from '../src/sim/learning.js';
import {
  assertCanonicalEqual,
  assertClose,
  canonicalJSON,
  canonicalClone,
} from './helpers/index.mjs';

const ENGINE = 'engine-1';
const PROFILE = 'profile-1';
const PLAYER = 'player-1';
const SESSION = 'session:1';
const BASE_VERSION = 'v1';
const TICK = 10;

function assertFrozenDeep(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
  }
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

async function flushMicrotasks(count = 16) {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

function makeContext(overrides = {}) {
  return {
    playerId: PLAYER,
    profileId: PROFILE,
    learningEpoch: 0,
    baseVersionId: BASE_VERSION,
    sessionId: SESSION,
    worldEpoch: 0,
    ...overrides,
  };
}

function makeSegment(segmentId, overrides = {}) {
  return {
    segmentId,
    sessionId: SESSION,
    worldEpoch: 0,
    playerId: PLAYER,
    profileId: PROFILE,
    learningEpoch: 0,
    baseVersionId: BASE_VERSION,
    mode: 'LEARNING',
    learningEligible: true,
    state: 'CLOSED',
    closeTick: TICK,
    ...overrides,
  };
}

function makeEvidenceEntry(segment, key, opportunityId, observedTicks = 1200, overrides = {}) {
  const opportunityKind = overrides.kind ?? 'RED';
  const outcome = overrides.outcome ?? 'HELD';
  const occurrence = overrides.occurrence ?? 0;
  const sessionId = overrides.sessionId ?? segment.sessionId;
  const worldEpoch = overrides.worldEpoch ?? segment.worldEpoch;
  const opportunity = {
    opportunityId,
    occurrence,
    kind: opportunityKind,
    sessionId,
    worldEpoch,
    vehicleId: 'vehicle-1',
    incarnation: 0,
    segmentId: segment.segmentId,
    state: 'RESOLVED',
    learningEligible: true,
    outcome,
    ...(overrides.opportunity ?? {}),
  };
  const window = {
    opportunityId,
    occurrence,
    kind: opportunityKind,
    sessionId,
    worldEpoch,
    vehicleId: 'vehicle-1',
    incarnation: 0,
    segmentId: segment.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: true,
    label: 'FREE_TRAFFIC',
    class: 'ELIGIBLE',
    ...(overrides.window ?? {}),
  };
  return {
    key,
    opportunity,
    window,
    prefix: true,
    observedTicks,
    ...(overrides.entry ?? {}),
  };
}

function makeStore() {
  const store = createProfileStore({
    engineVersion: ENGINE,
    validateDelta: validateProfileDelta,
  });
  const created = store.createBase({
    profileId: PROFILE,
    versionId: BASE_VERSION,
    reason: 'BASE',
  });
  assert.equal(created.ok, true);
  return store;
}

function createMockFleet(initialVersion = BASE_VERSION) {
  const states = new Map([
    ['taxi-1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: initialVersion }],
    ['taxi-2', { tick: 0, controlMode: 'LEARNING', appliedProfileVersion: initialVersion }],
    ['civil-1', { tick: 0, controlMode: 'MANUAL', appliedProfileVersion: initialVersion }],
  ]);
  const calls = [];
  const registry = {
    list() {
      return [...states.keys()].sort();
    },
    state(vehicleId) {
      const state = states.get(vehicleId);
      return state ? { ...state } : undefined;
    },
    updateState(vehicleId, patch) {
      const state = states.get(vehicleId);
      if (!state) throw new Error('missing vehicle');
      calls.push({ vehicleId, patch: { ...patch } });
      const next = { ...state, ...patch };
      states.set(vehicleId, next);
      return { ...next };
    },
  };
  return {
    states,
    registry,
    calls,
    state: (vehicleId) => states.get(vehicleId),
  };
}

function createLoopFixture(options = {}) {
  const store = options.store ?? makeStore();
  const ledger = options.ledger ?? createEvidenceLedger();
  const fleet = options.fleet ?? createMockFleet(options.activeVersionId ?? BASE_VERSION);
  const activation = options.activation === undefined
    ? createActivationController({
      engineVersion: ENGINE,
      registry: fleet.registry,
      profileId: PROFILE,
      initialTarget: { profileId: PROFILE, versionId: options.activeVersionId ?? BASE_VERSION },
      initialTick: 0,
    })
    : options.activation;
  const loop = createLiveLearningLoop({
    store,
    ledger,
    activation,
    context: makeContext({ baseVersionId: options.baseVersionId ?? BASE_VERSION, ...(options.contextOverrides ?? {}) }),
    tick: options.tick ?? TICK,
    ...(options.loopOptions ?? {}),
  });
  return { store, ledger, fleet, activation, loop };
}

function speedReads(segment, options = {}) {
  const key = options.key ?? 'speed_delta_urban';
  const roadKind = options.roadKind ?? (key === 'speed_delta_residential' ? 'RESIDENTIAL' : 'URBAN');
  const postedLimitMps = options.postedLimitMps ?? 10;
  const speeds = options.speeds ?? [14, 14];
  const observations = options.observedTicks ?? speeds.map(() => 600);
  const entryObservedTicks = options.entryObservedTicks ?? 1200;
  const entries = options.entries ?? [
    makeEvidenceEntry(segment, key, `opp:${segment.segmentId}`, entryObservedTicks),
  ];
  const facts = options.facts ?? speeds.map((speedMps, index) => ({
    speedMps,
    postedLimitMps,
    roadKind,
    observedTicks: observations[index] ?? 600,
  }));
  return {
    ...(options.key !== undefined ? { key: options.key } : {}),
    evidenceEntries: entries,
    factsByKey: {
      [key]: facts,
    },
  };
}

function buildWorkerRequest(store, ledger, segment, key, facts, overrides = {}) {
  const entry = makeEvidenceEntry(segment, key, `opp:${segment.segmentId}`);
  ledger.record(entry);
  const evidence = ledger.getKeyEvidence(key);
  const candidate = estimateKey(key, { evidence, facts });
  const baseVersion = store.getVersion(segment.baseVersionId);
  const episodes = evidence.episodes
    .filter((episode) => episode.representative === true)
    .map((episode) => ({
      opportunityId: episode.opportunityId,
      occurrence: episode.occurrence ?? 0,
      observedTicks: episode.observedTicks ?? 0,
      ageTicks: 0,
    }));
  return {
    playerId: segment.playerId,
    profileId: segment.profileId,
    learningEpoch: segment.learningEpoch,
    baseVersionId: segment.baseVersionId,
    segmentId: segment.segmentId,
    sessionId: segment.sessionId,
    worldEpoch: segment.worldEpoch,
    mode: segment.mode,
    eligible: segment.learningEligible === true,
    order: 1,
    key,
    baseValue: baseVersion.parameters[key],
    evidence,
    episodes,
    candidate,
    ...overrides,
  };
}

function speedFacts(value = 4) {
  return [
    { speedMps: 10 + value, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
    { speedMps: 10 + value, postedLimitMps: 10, roadKind: 'URBAN', observedTicks: 600 },
  ];
}

/* -------------------------------------------------------------------------- */
/* Constants, vocabularies, registry and purity                               */
/* -------------------------------------------------------------------------- */

test('constants, closed vocabularies and limits match the learning contract', async () => {
  assert.equal(LEARNING_VERSION, '297-learning-v1');
  assert.equal(LEARNING_SCHEMA_VERSION, 1);
  assert.equal(LEARNING_UNITS, 'SI');
  assert.equal(LEARNING_TICK_HZ, 120);
  assert.equal(LEARNING_FIXED_DT, 1 / 120);
  assert.equal(LEARNING_LIMITS.maxPending, 8);
  assert.equal(LEARNING_LIMITS.maxQueueBytes, 16 * 1024 * 1024);
  assert.equal(LEARNING_LIMITS.maxProposalsPerEpoch, 256);
  assert.equal(LEARNING_LIMITS.maxPayloadEpisodes, 4096);
  assert.equal(LEARNING_LIMITS.maxPayloadBytes, 1024 * 1024);
  assert.equal(LEARNING_LIMITS.notificationMaxVisible, 3);
  assert.equal(LEARNING_LIMITS.notificationMaxDedupKeys, 48);
  assert.equal(LEARNING_LIMITS.notificationMaxEventIds, 48);
  assert.equal(LEARNING_LIMITS.notificationDedupWindowTicks, 3600);
  assert.equal(LEARNING_LIMITS.notificationExpireTicks, 1800);
  assert.equal(LEARNING_LIMITS.notificationStaleExpireTicks, 480);
  assert.equal(Object.isFrozen(LEARNING_LIMITS), true);

  assert.deepEqual(Object.keys(PIPELINE_STATUSES), [
    'COMPOSED', 'RECOMPOSED', 'NO_CHANGE', 'INSUFFICIENT_EVIDENCE', 'DEDUPLICATED',
    'SKIPPED_MANUAL', 'SKIPPED_INELIGIBLE', 'SKIPPED_INCOMPLETE', 'STALE_JOB', 'FAILED',
  ]);
  assert.deepEqual(Object.keys(JOB_STATES), [
    'QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED', 'STALE', 'FAILED',
  ]);
  assert.deepEqual(Object.keys(NOTIFICATION_STATES), [
    'ANALYZING', 'RESULT', 'NO_CHANGE', 'INSUFFICIENT_EVIDENCE', 'ERROR',
    'REJECTED', 'CANCELLED', 'INVALIDATED', 'STALE', 'PUBLISHED',
  ]);
  assert.deepEqual(Object.keys(EXPLANATION_STATUSES), [
    'CHANGED', 'NO_CHANGE', 'INSUFFICIENT_EVIDENCE', 'REJECTED', 'ERROR',
  ]);
  assert.deepEqual(Object.keys(EXPLANATION_NO_CHANGE_REASONS), [
    'NO_NEW_EVIDENCE', 'WEAK_EVIDENCE', 'BELOW_THRESHOLD', 'UNCHANGED_ESTIMATE',
  ]);
  assert.equal(NOTIFICATION_LABELS.RESULT, 'candidate validat, nu publicat');
  assert.equal(NOTIFICATION_LABELS.RESULT.includes('candidate validat, nu publicat'), true);
  assert.equal(Object.keys(NOTIFICATION_SYMBOLS).length, 10);
  assert.equal(Object.keys(NOTIFICATION_LABELS).length, 10);
  for (const [name, value] of Object.entries(LEARNING_REASONS)) assert.equal(value, name);
  for (const required of [
    'MANUAL_SEGMENT_NOT_LEARNABLE', 'AUTO_SEGMENT_NOT_LEARNABLE', 'SEGMENT_INELIGIBLE',
    'IDENTITY_INVALID', 'EPOCH_INVALID', 'PARAMETER_UNKNOWN', 'PARAMETER_NOT_LEARNING_TARGET',
    'INVALID_EVIDENCE', 'INVALID_EPISODES', 'INVALID_CANDIDATE', 'PAYLOAD_TOO_LARGE',
    'QUEUE_FULL', 'QUEUE_BYTES', 'BACKPRESSURE', 'PROPOSAL_LIMIT', 'ORDER_CONFLICT',
    'SEGMENT_DUPLICATE', 'BASE_VALUE_MISMATCH', 'COMPOSITION_REJECTED', 'STALE_JOB',
    'STALE_EPOCH', 'STALE_PROFILE', 'STALE_BASE', 'STALE_GENERATION', 'LATE_RESULT',
    'CANCELLED_BY_PROFILE_CHANGE', 'SESSION_RESET', 'PAUSED', 'PUBLISHED_REQUIRES_PUBLICATION',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(LEARNING_REASONS, required), true, required);
  }
  assert.equal(LIVE_KEY_PRIORITY.length, V1_PARAMETER_KEYS.length);
  assert.deepEqual([...LIVE_KEY_PRIORITY].sort(), [...V1_PARAMETER_KEYS].sort());
  assert.equal(LIVE_KEY_PRIORITY.indexOf('stop_full_probability') < LIVE_KEY_PRIORITY.indexOf('speed_delta_urban'), true);
  assert.equal(LIVE_KEY_PRIORITY.indexOf('speed_delta_urban') < LIVE_KEY_PRIORITY.indexOf('speed_delta_residential'), true);
  assert.equal(Object.isFrozen(LIVE_KEY_PRIORITY), true);

  const source = await readFile(new URL('../src/sim/learning.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bDate\b|performance\.|Math\.random|setTimeout|setInterval|requestAnimationFrame/.test(code), false);
  assert.equal(/window\.|document\.|localStorage|indexedDB|navigator\./.test(code), false);
  assert.equal(/from\s+['"]\.\.\/(core|render|ui|world|fx)\//.test(source), false);
  assert.equal(/three\.min\.js/.test(source), false);
});

/* -------------------------------------------------------------------------- */
/* Notification model, feed and explanation contract                          */
/* -------------------------------------------------------------------------- */

function notificationBase(overrides = {}) {
  return {
    state: 'RESULT',
    sessionId: SESSION,
    worldEpoch: 0,
    segmentId: 'segment-1',
    jobKey: deriveJobKey({ segmentId: 'segment-1', order: 1 }),
    generationKey: deriveGenerationKey({ profileId: PROFILE, learningEpoch: 0, baseVersionId: BASE_VERSION }),
    profileId: PROFILE,
    learningEpoch: 0,
    mode: 'LEARNING',
    key: 'speed_delta_urban',
    order: 1,
    tick: TICK,
    ...overrides,
  };
}

function makeEventInput(overrides = {}) {
  const { sequence = 1, ...rest } = overrides;
  const base = notificationBase(rest);
  return {
    eventId: deriveNotificationEventId({
      generationKey: base.generationKey,
      jobKey: base.jobKey,
      state: base.state,
      tick: base.tick,
      sequence,
    }),
    ...base,
    ...rest,
  };
}

test('notification events enforce the candidate-validated-not-published and real-publication rules', () => {
  const resultInput = makeEventInput({
    state: 'RESULT',
    candidateVersionId: 'p296-profile-1-d1',
  });
  const result = createNotificationEvent(resultInput);
  assert.equal(result.ok, true);
  assert.equal(result.event.state, NOTIFICATION_STATES.RESULT);
  assert.equal(result.event.text, 'candidate validat, nu publicat');
  assert.equal(result.event.text.includes('candidate validat, nu publicat'), true);
  assert.equal(result.event.published, false);
  assert.equal(result.event.versionId, null);
  assert.equal(result.event.candidateVersionId, 'p296-profile-1-d1');
  assert.equal(result.event.publication, null);
  assertFrozenDeep(result);
  assert.equal(validateNotificationEvent(result.event).ok, true);

  const resultTextForced = createNotificationEvent(makeEventInput({
    state: 'RESULT',
    text: 'profile published',
  }));
  assert.equal(resultTextForced.ok, true);
  assert.equal(resultTextForced.event.text, 'candidate validat, nu publicat');
  assert.equal(resultTextForced.event.published, false);

  const publishedWithoutPayload = createNotificationEvent(makeEventInput({
    state: 'PUBLISHED',
    published: true,
    versionId: 'p296-profile-1-d1',
  }));
  assert.equal(publishedWithoutPayload.ok, false);
  assert.equal(publishedWithoutPayload.reason, LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION);

  const publishedPayloadMismatch = createNotificationEvent(makeEventInput({
    state: 'PUBLISHED',
    published: true,
    versionId: 'p296-profile-1-d1',
    publication: { published: true, versionId: 'other-version' },
  }));
  assert.equal(publishedPayloadMismatch.ok, false);
  assert.equal(publishedPayloadMismatch.reason, LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION);

  const published = createNotificationEvent(makeEventInput({
    state: 'PUBLISHED',
    published: true,
    versionId: 'p296-profile-1-d1',
    publication: {
      published: true,
      versionId: 'p296-profile-1-d1',
      applied: true,
      appliedAtTick: 11,
      commandId: 'act:1',
    },
  }));
  assert.equal(published.ok, true);
  assert.equal(published.event.published, true);
  assert.equal(published.event.versionId, 'p296-profile-1-d1');
  assert.equal(published.event.text.includes('publicat'), true);
  assert.equal(published.event.publication.published, true);
  assert.equal(published.event.publication.versionId, 'p296-profile-1-d1');
  assert.equal(validateNotificationEvent(published.event).ok, true);

  const nonPublishedWithPublishedFlag = createNotificationEvent(makeEventInput({
    state: 'ERROR',
    published: true,
    code: 'WORKER_ERROR',
    detail: 'boom',
  }));
  assert.equal(nonPublishedWithPublishedFlag.ok, false);
  assert.equal(nonPublishedWithPublishedFlag.reason, LEARNING_REASONS.PUBLISHED_REQUIRES_PUBLICATION);

  const insufficientNoItems = createNotificationEvent(makeEventInput({
    state: 'INSUFFICIENT_EVIDENCE',
  }));
  assert.equal(insufficientNoItems.ok, false);
  assert.equal(insufficientNoItems.reason, LEARNING_REASONS.MISSING_CONTEXT);

  const tooManyItems = createNotificationEvent(makeEventInput({
    state: 'INSUFFICIENT_EVIDENCE',
    missingItems: V1_PARAMETER_KEYS.slice(0, 5).map((key) => ({
      key, label: 'NO_QUALIFYING_EVIDENCE', state: 'UNOBSERVED', episodeCount: 0,
    })),
  }));
  assert.equal(tooManyItems.ok, false);
  assert.equal(tooManyItems.reason, LEARNING_REASONS.INVALID_NOTIFICATION);

  const duplicateItems = createNotificationEvent(makeEventInput({
    state: 'INSUFFICIENT_EVIDENCE',
    missingItems: [
      { key: 'speed_delta_urban', label: 'NO_QUALIFYING_EVIDENCE', state: 'UNOBSERVED', episodeCount: 0 },
      { key: 'speed_delta_urban', label: 'NO_QUALIFYING_EVIDENCE', state: 'UNOBSERVED', episodeCount: 0 },
    ],
  }));
  assert.equal(duplicateItems.ok, false);

  for (const invalid of [
    makeEventInput({ state: 'UNKNOWN' }),
    makeEventInput({ tick: -1 }),
    makeEventInput({ tick: 1.5 }),
    makeEventInput({ sessionId: '' }),
    makeEventInput({ sessionId: 'x'.repeat(300) }),
    { ...makeEventInput(), jobKey: 'job:wrong:1' },
    { ...makeEventInput(), missingFields: true },
  ]) {
    assert.equal(createNotificationEvent(invalid).ok, false);
  }
});

test('missing evidence items are bounded to four, ordered by key and keep real zero episodes', () => {
  const items = buildMissingEvidenceItems([
    { key: 'speed_delta_urban', state: EVIDENCE_STATES.NO_EVIDENCE, reason: 'NO_QUALIFYING_EVIDENCE', distinctEpisodes: 0 },
    { key: 'desired_acceleration', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 1 },
    { key: 'acceleration_jerk', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 2 },
    { key: 'comfort_deceleration', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 0 },
  ]);
  assert.equal(items.length, 4);
  const keys = items.map((item) => item.key);
  assert.deepEqual(keys, [...keys].sort());
  const urban = items.find((item) => item.key === 'speed_delta_urban');
  assert.equal(urban.state, 'UNOBSERVED');
  assert.equal(urban.episodeCount, 0);
  assert.equal(urban.label, 'NO_QUALIFYING_EVIDENCE');
  const acceleration = items.find((item) => item.key === 'acceleration_jerk');
  assert.equal(acceleration.state, 'WEAK');
  assert.equal(acceleration.episodeCount, 2);
  assertFrozenDeep(items);
  const capped = buildMissingEvidenceItems([
    { key: 'speed_delta_urban', state: EVIDENCE_STATES.NO_EVIDENCE, reason: 'NO_QUALIFYING_EVIDENCE', distinctEpisodes: 0 },
    { key: 'desired_acceleration', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 1 },
    { key: 'acceleration_jerk', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 2 },
    { key: 'comfort_deceleration', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 0 },
    { key: 'speed_delta_residential', state: EVIDENCE_STATES.INSUFFICIENT, reason: 'INSUFFICIENT_EFFECTIVE_EPISODES', distinctEpisodes: 1 },
  ]);
  assert.equal(capped.length, 4);
  const cappedKeys = capped.map((item) => item.key);
  assert.deepEqual(cappedKeys, [...cappedKeys].sort());
  assert.equal(cappedKeys.includes('speed_delta_residential'), true);
  assert.equal(cappedKeys.includes('speed_delta_urban'), false);
});

function explanationBase(overrides = {}) {
  return {
    sessionId: SESSION,
    worldEpoch: 0,
    tick: TICK,
    segmentId: 'segment-1',
    jobKey: deriveJobKey({ segmentId: 'segment-1', order: 1 }),
    generationKey: deriveGenerationKey({ profileId: PROFILE, learningEpoch: 0, baseVersionId: BASE_VERSION }),
    profileId: PROFILE,
    learningEpoch: 0,
    mode: 'LEARNING',
    order: 1,
    ...overrides,
  };
}

function explanationChange(overrides = {}) {
  return {
    key: 'speed_delta_urban',
    unit: 'm/s',
    previousValue: 0,
    nextValue: 2,
    evidenceCount: 1,
    contexts: ['FREE_TRAFFIC_URBAN'],
    quality: 1,
    uncertainty: 'MODERATE',
    confidence: 'OBSERVED',
    confidenceLevel: 'HIGH',
    sourceSegments: ['segment-1'],
    reason: 'LEARNING',
    ...overrides,
  };
}

test('learning explanations enforce closed statuses, changed/no-change rules and deterministic signatures', () => {
  const changed = createLearningExplanation(explanationBase({
    status: EXPLANATION_STATUSES.CHANGED,
    pipelineStatus: PIPELINE_STATUSES.COMPOSED,
    versionId: 'p296-profile-1-d1',
    changes: [
      explanationChange({ key: 'speed_delta_residential', previousValue: 0, nextValue: -1 }),
      explanationChange({ key: 'speed_delta_urban', previousValue: 0, nextValue: 2 }),
    ],
  }));
  assert.equal(changed.ok, true);
  assert.equal(changed.status, EXPLANATION_STATUSES.CHANGED);
  assert.equal(changed.versionId, 'p296-profile-1-d1');
  assert.equal(changed.versionId, 'p296-profile-1-d1');
  assert.deepEqual(changed.changes.map((change) => change.key), ['speed_delta_residential', 'speed_delta_urban']);
  assert.equal(changed.changes[0].delta, -1);
  assert.equal(changed.changes[1].delta, 2);
  assert.equal(changed.published, false);
  assert.equal(typeof changed.summary, 'string');
  assert.match(changed.signature, /^[0-9a-f]{16}$/);
  assertFrozenDeep(changed);
  const changedAgain = createLearningExplanation(explanationBase({
    status: EXPLANATION_STATUSES.CHANGED,
    pipelineStatus: PIPELINE_STATUSES.COMPOSED,
    versionId: 'p296-profile-1-d1',
    changes: [
      explanationChange({ key: 'speed_delta_urban', previousValue: 0, nextValue: 2 }),
      explanationChange({ key: 'speed_delta_residential', previousValue: 0, nextValue: -1 }),
    ],
  }));
  assert.equal(changedAgain.signature, changed.signature);

  const rejected = (input) => createLearningExplanation(explanationBase(input));
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    changes: [explanationChange()],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    versionId: 'v2',
    changes: [explanationChange({ contexts: [] })],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    versionId: 'v2',
    changes: [explanationChange({ confidence: 'UNOBSERVED' })],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    versionId: 'v2',
    changes: [explanationChange({ confidence: 'WEAK', quality: 0, uncertainty: 'LOW' })],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    versionId: 'v2',
    changes: [explanationChange({ confidence: 'ZERO', nextValue: 1 })],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.CHANGED,
    versionId: 'v2',
    changes: [explanationChange({ key: 'speed_delta_arterial' })],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.NO_CHANGE,
    noChangeReason: 'WEAK_EVIDENCE',
    missingContexts: [],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.NO_CHANGE,
    noChangeReason: 'UNCHANGED_ESTIMATE',
    missingContexts: [],
  }).ok, true);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.NO_CHANGE,
    noChangeReason: 'NO_NEW_EVIDENCE',
    missingContexts: ['speed_delta_urban:NO_QUALIFYING_EVIDENCE'],
  }).ok, true);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE,
    reason: 'INSUFFICIENT_EVIDENCE',
    missingContexts: [],
  }).ok, false);
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE,
    reason: 'INSUFFICIENT_EVIDENCE',
    missingContexts: ['speed_delta_urban:INSUFFICIENT_EVIDENCE'],
  }).ok, true);
  for (const forbidden of ['PUBLISHED', 'SUCCESS', 'LEARNED']) {
    assert.equal(rejected({
      status: EXPLANATION_STATUSES.REJECTED,
      reason: forbidden,
    }).ok, false);
  }
  assert.equal(rejected({
    status: EXPLANATION_STATUSES.ERROR,
    reason: 'STALE_EPOCH',
    detail: 'old epoch',
    stale: true,
  }).ok, true);
});

test('notification feed bounds visible rows, deduplicates kinds and event ids and expires with the injected clock', () => {
  const feed = createNotificationFeed();
  assert.equal(feed.stats().maxVisible, 3);
  const events = [];
  for (let index = 1; index <= 4; index += 1) {
    const event = createNotificationEvent(makeEventInput({
      state: 'NO_CHANGE',
      segmentId: `segment-${index}`,
      jobKey: deriveJobKey({ segmentId: `segment-${index}`, order: index }),
      order: index,
      tick: 100,
      sequence: index,
    })).event;
    events.push(event);
  }
  for (const event of events) {
    const pushed = feed.push(event, 100);
    assert.equal(pushed.ok, true);
    assert.equal(pushed.accepted, true);
  }
  assert.equal(feed.list().length, 3);
  assert.deepEqual(feed.list().map((event) => event.segmentId), ['segment-2', 'segment-3', 'segment-4']);
  assert.equal(feed.stats().counters.droppedOldest, 1);
  assert.equal(feed.stats().writes, 4);

  const beforeWrites = feed.stats().writes;
  const duplicateEventId = feed.push(events[3], 100);
  assert.equal(duplicateEventId.duplicate, true);
  assert.equal(duplicateEventId.accepted, false);
  assert.equal(feed.stats().writes, beforeWrites);
  assert.equal(feed.list().length, 3);

  // Same segment + job key + state inside the 30 s (3600 tick) dedup window.
  const dedupEvent = createNotificationEvent(makeEventInput({
    state: 'NO_CHANGE',
    segmentId: 'segment-4',
    jobKey: deriveJobKey({ segmentId: 'segment-4', order: 4 }),
    order: 4,
    tick: 101,
    sequence: 99,
  })).event;
  const deduped = feed.push(dedupEvent, 101);
  assert.equal(deduped.ok, true);
  assert.equal(deduped.accepted, false);
  assert.equal(deduped.deduplicated, true);
  assert.equal(feed.stats().writes, beforeWrites);

  // A new kind for the same segment/job is accepted until visible cap drops oldest.
  const published = createNotificationEvent(makeEventInput({
    state: 'PUBLISHED',
    segmentId: 'segment-4',
    jobKey: deriveJobKey({ segmentId: 'segment-4', order: 4 }),
    order: 4,
    tick: 102,
    sequence: 100,
    published: true,
    versionId: 'p296-profile-1-d1',
    publication: { published: true, versionId: 'p296-profile-1-d1', applied: true },
  })).event;
  const pushedPublished = feed.push(published, 102);
  assert.equal(pushedPublished.accepted, true);
  assert.equal(feed.list().length, 3);
  assert.equal(feed.list().some((event) => event.state === 'PUBLISHED' && event.published === true), true);

  // Normal rows expire after 15 s = 1800 ticks; STALE rows after 4 s = 480 ticks.
  const stale = createNotificationEvent(makeEventInput({
    state: 'STALE',
    segmentId: 'segment-stale',
    jobKey: deriveJobKey({ segmentId: 'segment-stale', order: 7 }),
    order: 7,
    tick: 200,
    sequence: 200,
    code: 'LATE_RESULT',
  })).event;
  assert.equal(feed.push(stale, 200).accepted, true);
  assert.equal(feed.list(679).some((event) => event.state === 'STALE'), true);
  assert.equal(feed.list(680).some((event) => event.state === 'STALE'), false);
  assert.equal(feed.list(1902).length, 0);

  assert.throws(() => feed.push(events[0], 50), /tick regressed/);
  const rejected = feed.push({ invalid: true }, 2000);
  assert.equal(rejected.ok, false);
  assert.equal(feed.stats().writes, 6);
  assert.equal(feed.stats().counters.rejected >= 1, true);

  // Dedup window also expires: same kind after 3600 ticks is accepted again.
  const feedWindow = createNotificationFeed({
    dedupWindowTicks: 3600,
    expireTicks: 10000,
    staleExpireTicks: 10000,
  });
  const first = createNotificationEvent(makeEventInput({ state: 'NO_CHANGE', tick: 100, sequence: 1 })).event;
  assert.equal(feedWindow.push(first, 100).accepted, true);
  const second = createNotificationEvent(makeEventInput({ state: 'NO_CHANGE', tick: 101, sequence: 2 })).event;
  assert.equal(feedWindow.push(second, 101).deduplicated, true);
  const third = createNotificationEvent(makeEventInput({
    state: 'NO_CHANGE', tick: 100 + 3600, sequence: 3,
  })).event;
  assert.equal(feedWindow.push(third, 100 + 3600).accepted, true);
  assert.equal(feedWindow.stats().counters.deduplicated, 1);

  const over = feedWindow.push(first, 100 + 3600);
  assert.equal(over.duplicate, true);
  assert.equal(typeof feedWindow.stats().dedupKeys, 'number');
  assert.equal(feedWindow.stats().dedupKeys <= 48, true);
  assert.equal(feedWindow.stats().eventIds <= 48, true);

  const cleared = feedWindow.clear();
  assert.equal(cleared.cleared, true);
  assert.equal(feedWindow.list().length, 0);
  assert.equal(feed.isDisposed(), false);
});

/* -------------------------------------------------------------------------- */
/* Job request validation and pure worker slice                               */
/* -------------------------------------------------------------------------- */

test('job admission rejects closed invalid reasons before queue/governor', () => {
  const store = makeStore();
  const ledger = createEvidenceLedger();
  const segment = makeSegment('segment-1');
  const valid = buildWorkerRequest(store, ledger, segment, 'speed_delta_urban', speedFacts(4));
  const accepted = validateLearningJobRequest(valid);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.payloadBytes > 0, true);
  assert.equal(accepted.episodeCount, 1);
  assert.equal(accepted.jobKey, 'job:segment-1:1');
  assert.equal(accepted.generationKey, 'gen:profile-1:0:v1');
  assertFrozenDeep(accepted);
  assertFrozenDeep(accepted.request);

  const cases = [
    [{ mode: 'MANUAL' }, LEARNING_REASONS.MANUAL_SEGMENT_NOT_LEARNABLE],
    [{ mode: 'AUTO' }, LEARNING_REASONS.AUTO_SEGMENT_NOT_LEARNABLE],
    [{ eligible: false }, LEARNING_REASONS.SEGMENT_INELIGIBLE],
    [{ mode: 'OTHER' }, LEARNING_REASONS.MODE_INVALID],
    [{ playerId: '' }, LEARNING_REASONS.IDENTITY_INVALID],
    [{ learningEpoch: -1 }, LEARNING_REASONS.EPOCH_INVALID],
    [{ worldEpoch: 1.5 }, LEARNING_REASONS.EPOCH_INVALID],
    [{ key: 'nope' }, LEARNING_REASONS.PARAMETER_UNKNOWN],
    [{ key: RESERVED_PARAMETER_KEYS[0] }, LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET],
    [{ baseValue: Number.NaN }, LEARNING_REASONS.VALUE_NOT_FINITE],
    [{ baseValue: 999 }, LEARNING_REASONS.VALUE_OUT_OF_RANGE],
    [{ evidence: null }, LEARNING_REASONS.INVALID_EVIDENCE],
    [{ evidence: { ...valid.evidence, key: 'speed_delta_residential' } }, LEARNING_REASONS.INVALID_EVIDENCE],
    [{ evidence: { ...valid.evidence, state: 'BOGUS' } }, LEARNING_REASONS.INVALID_EVIDENCE],
    [{ episodes: 'bad' }, LEARNING_REASONS.INVALID_EPISODES],
    [{ episodes: [{ opportunityId: '', occurrence: 0 }] }, LEARNING_REASONS.INVALID_EPISODES],
    [{ candidate: { ...valid.candidate, unit: 'km/h' } }, LEARNING_REASONS.INVALID_CANDIDATE],
    [{ candidate: { ...valid.candidate, key: 'speed_delta_residential' } }, LEARNING_REASONS.CANDIDATE_KEY_MISMATCH],
    [{ extraField: true }, LEARNING_REASONS.INVALID_REQUEST],
  ];
  for (const [patch, reason] of cases) {
    const result = validateLearningJobRequest({ ...valid, ...patch });
    assert.equal(result.ok, false, reason);
    assert.equal(result.code, reason);
    assert.equal(result.reason, reason);
  }
  const tooManyEpisodes = validateLearningJobRequest(valid, {
    limits: { maxPayloadEpisodes: 1, maxPayloadBytes: 1024 * 1024 },
  });
  const withTwoEpisodes = copy(valid);
  withTwoEpisodes.episodes.push(copy(valid.episodes[0]));
  assert.equal(validateLearningJobRequest(withTwoEpisodes, {
    limits: { maxPayloadEpisodes: 1, maxPayloadBytes: 1024 * 1024 },
  }).code, LEARNING_REASONS.PAYLOAD_TOO_LARGE);
  assert.equal(tooManyEpisodes.ok, true);
  const payloadLimited = validateLearningJobRequest(valid, {
    limits: { maxPayloadEpisodes: 4096, maxPayloadBytes: 16 },
  });
  assert.equal(payloadLimited.ok, false);
  assert.equal(payloadLimited.code, LEARNING_REASONS.PAYLOAD_TOO_LARGE);
  assert.equal(payloadLimited.payloadBytes >= 0, true);

  const slice = runLearningWorkerTask(valid, { tick: TICK });
  assert.equal(slice.ok, true);
  assert.equal(slice.status, 'PROPOSAL');
  assert.equal(slice.proposal.published, false);
  assert.equal(slice.proposal.mutatesProfile, false);
  assert.equal(slice.proposal.mutatesStore, false);
  assert.equal(slice.proposal.applicable, true);
  assert.equal(slice.proposal.estimate, 4);
  assert.equal(slice.cost.blendCalls, 1);
  assertFrozenDeep(slice);
  const rejectedSlice = runLearningWorkerTask({ ...valid, mode: 'MANUAL' }, { tick: TICK });
  assert.equal(rejectedSlice.ok, false);
  assert.equal(rejectedSlice.code, LEARNING_REASONS.MANUAL_SEGMENT_NOT_LEARNABLE);
});

/* -------------------------------------------------------------------------- */
/* Serial queue: ticket, coalescing, governor, backpressure, ordering          */
/* -------------------------------------------------------------------------- */

test('queue dispatch coalesces into a microtask, sorts by order and hands one job at a time to the governor', async () => {
  const store = makeStore();
  const ledger = createEvidenceLedger();
  const context = makeContext();
  const governorCalls = [];
  let activeTasks = 0;
  let maxActive = 0;
  const governor = {
    run(task) {
      activeTasks += 1;
      maxActive = Math.max(maxActive, activeTasks);
      governorCalls.push({ jobKey: task.jobKey, order: task.order, key: task.key });
      try {
        return task.run();
      } finally {
        activeTasks -= 1;
      }
    },
    cancel() {},
  };
  const worker = createLearningWorker({
    store,
    governor,
    context,
    autoDispatch: true,
  });
  const ledgers = [createEvidenceLedger(), ledger];
  const requestFor = (segmentId, order, ledgerForJob) => buildWorkerRequest(
    store,
    ledgerForJob,
    makeSegment(segmentId),
    'speed_delta_urban',
    speedFacts(4),
    { order },
  );
  const requestOrder2 = requestFor('segment-2', 2, createEvidenceLedger());
  const requestOrder1 = requestFor('segment-1', 1, createEvidenceLedger());
  const submit2 = worker.submit(requestOrder2, { tick: TICK });
  const submit1 = worker.submit(requestOrder1, { tick: TICK });
  assert.equal(submit2.status, 'QUEUED');
  assert.equal(submit1.status, 'QUEUED');
  assert.equal(typeof submit2.ticket, 'number');
  assert.equal(submit2.ticket < submit1.ticket, true);
  assert.equal(submit2.state, JOB_STATES.QUEUED);
  assert.equal(worker.stats().pending, 2);
  assert.equal(governorCalls.length, 0);
  assert.equal(worker.step({ tick: 0 }).processed >= 0, true);

  await flushMicrotasks(8);
  assert.equal(governorCalls.length, 2);
  assert.deepEqual(governorCalls.map((call) => call.order), [1, 2]);
  assert.equal(maxActive, 1);
  const outcomes = worker.listOutcomes();
  assert.equal(outcomes.length, 2);
  assert.deepEqual(outcomes.map((outcome) => outcome.order), [1, 2]);
  assert.equal(outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(outcomes[1].status, PIPELINE_STATUSES.RECOMPOSED);
  assert.equal(outcomes[1].generationKey, 'gen:profile-1:0:v1');
  assert.equal(worker.stats().pending, 0);
  assert.equal(worker.stats().running, 0);
  assert.equal(worker.stats().counters.workerSlices, 2);
  assert.equal(store.listVersions(PROFILE).length, 3);
  const second = store.listVersions(PROFILE)[2];
  assert.equal(second.parentVersionId, store.listVersions(PROFILE)[1].versionId);
  assert.equal(verifyProfileVersionChecksum(second).ok, true);
  assertFrozenDeep(outcomes);

  // Explicit step consumes exactly one job and drain consumes the rest.
  const worker2 = createLearningWorker({ store, context, autoDispatch: false });
  const freshStore = makeStore();
  const freshLedgerA = createEvidenceLedger();
  const freshLedgerB = createEvidenceLedger();
  const w2 = createLearningWorker({ store: freshStore, context, autoDispatch: false });
  assert.equal(w2.submit(buildWorkerRequest(freshStore, freshLedgerA, makeSegment('s-a'), 'speed_delta_urban', speedFacts(4), { order: 1 }), { tick: TICK }).status, 'QUEUED');
  assert.equal(w2.submit(buildWorkerRequest(freshStore, freshLedgerB, makeSegment('s-b'), 'speed_delta_urban', speedFacts(4), { order: 2 }), { tick: TICK }).status, 'QUEUED');
  const stepOne = w2.step({ tick: 11 });
  assert.equal(stepOne.processed, 1);
  assert.equal(stepOne.jobKey, 'job:s-a:1');
  assert.equal(w2.stats().pending, 1);
  const drained = w2.drain({ tick: 12 });
  assert.equal(drained.processed, 1);
  assert.equal(drained.outcomes[0].order, 2);
  assert.equal(w2.stats().pending, 0);
  assert.equal(worker2.stats().pending, 0);
});

test('queue enforces finite pending, byte and proposal limits and rejects order/segment/base conflicts without wedging', () => {
  const context = makeContext();
  const store = makeStore();
  const makeRequest = (segmentId, order, overrides = {}) => {
    const ledger = createEvidenceLedger();
    return buildWorkerRequest(store, ledger, makeSegment(segmentId), 'speed_delta_urban', speedFacts(4), { order, ...overrides });
  };

  const fullWorker = createLearningWorker({ store, context, autoDispatch: false, maxPending: 2 });
  assert.equal(fullWorker.submit(makeRequest('segment-1', 1), { tick: TICK }).status, 'QUEUED');
  assert.equal(fullWorker.submit(makeRequest('segment-2', 2), { tick: TICK }).status, 'QUEUED');
  const full = fullWorker.submit(makeRequest('segment-3', 3), { tick: TICK });
  assert.equal(full.status, 'BACKPRESSURE');
  assert.equal(full.backpressure, true);
  assert.equal(full.code, LEARNING_REASONS.QUEUE_FULL);
  assert.equal(fullWorker.stats().counters.queueFull, 1);
  assert.equal(fullWorker.stats().counters.backpressure, 1);
  assert.equal(fullWorker.stats().pending, 2);
  assert.equal(fullWorker.drain({ tick: 11 }).processed, 2);

  const byteStore = makeStore();
  const byteWorker = createLearningWorker({
    store: byteStore,
    context,
    autoDispatch: false,
    maxQueueBytes: 100,
  });
  const byteRequest = buildWorkerRequest(byteStore, createEvidenceLedger(), makeSegment('segment-b'), 'speed_delta_urban', speedFacts(4));
  const byteResult = byteWorker.submit(byteRequest, { tick: TICK });
  assert.equal(byteResult.status, 'BACKPRESSURE');
  assert.equal(byteResult.code, LEARNING_REASONS.QUEUE_BYTES);
  assert.equal(byteWorker.stats().pending, 0);
  assert.equal(byteWorker.stats().counters.queueBytes, 1);
  assert.equal(byteWorker.submit(byteRequest, { tick: TICK }).code, LEARNING_REASONS.QUEUE_BYTES);

  const proposalStore = makeStore();
  const proposalWorker = createLearningWorker({
    store: proposalStore,
    context,
    autoDispatch: false,
    maxProposalsPerEpoch: 1,
  });
  assert.equal(proposalWorker.submit(buildWorkerRequest(
    proposalStore, createEvidenceLedger(), makeSegment('segment-p1'), 'speed_delta_urban', speedFacts(4), { order: 1 },
  ), { tick: TICK }).status, 'QUEUED');
  const limitResult = proposalWorker.submit(buildWorkerRequest(
    proposalStore, createEvidenceLedger(), makeSegment('segment-p2'), 'speed_delta_urban', speedFacts(4), { order: 2 },
  ), { tick: TICK });
  assert.equal(limitResult.status, 'BACKPRESSURE');
  assert.equal(limitResult.code, LEARNING_REASONS.PROPOSAL_LIMIT);
  assert.equal(proposalWorker.stats().counters.proposalLimit, 1);
  assert.equal(proposalWorker.drain({ tick: 11 }).processed, 1);

  const conflictStore = makeStore();
  const worker = createLearningWorker({ store: conflictStore, context, autoDispatch: false });
  const reqOrder1 = buildWorkerRequest(conflictStore, createEvidenceLedger(), makeSegment('segment-a'), 'speed_delta_urban', speedFacts(4), { order: 1 });
  const reqOrderConflict = buildWorkerRequest(conflictStore, createEvidenceLedger(), makeSegment('segment-b'), 'speed_delta_urban', speedFacts(4), { order: 1 });
  const reqBaseConflict = buildWorkerRequest(conflictStore, createEvidenceLedger(), makeSegment('segment-c'), 'speed_delta_urban', speedFacts(4), { order: 2, baseValue: 1 });
  assert.equal(worker.submit(reqOrder1, { tick: TICK }).status, 'QUEUED');
  const orderConflict = worker.submit(reqOrderConflict, { tick: TICK });
  assert.equal(orderConflict.status, 'REJECTED');
  assert.equal(orderConflict.code, LEARNING_REASONS.ORDER_CONFLICT);
  assert.equal(worker.stats().counters.orderConflicts, 1);
  const baseConflict = worker.submit(reqBaseConflict, { tick: TICK });
  assert.equal(baseConflict.status, 'REJECTED');
  assert.equal(baseConflict.code, LEARNING_REASONS.BASE_VALUE_MISMATCH);
  assert.equal(worker.stats().counters.baseValueMismatches >= 1, true);
  const duplicateSegment = worker.submit(reqOrder1, { tick: TICK });
  assert.equal(duplicateSegment.status, 'REJECTED');
  assert.equal(duplicateSegment.code, LEARNING_REASONS.SEGMENT_DUPLICATE);
  assert.equal(worker.stats().pending, 1);
  assert.equal(worker.drain({ tick: 11 }).processed, 1);
  const after = buildWorkerRequest(conflictStore, createEvidenceLedger(), makeSegment('segment-d'), 'speed_delta_urban', speedFacts(4), { order: 2 });
  assert.equal(worker.submit(after, { tick: 12 }).status, 'QUEUED');
  assert.equal(worker.drain({ tick: 12 }).processed, 1);
  const redelivered = worker.submit(reqOrder1, { tick: 13 });
  assert.equal(redelivered.status, 'REJECTED');
  assert.equal(redelivered.code, LEARNING_REASONS.SEGMENT_DUPLICATE);
  assert.equal(redelivered.existingVersionId !== undefined, true);
});

test('queue cancellation and worker errors release the order and keep the queue functional; history is bounded', () => {
  const context = makeContext();
  const store = makeStore();
  let governorThrew = false;
  const brokenGovernor = {
    run(task) {
      if (!governorThrew && task.order === 1) {
        governorThrew = true;
        throw new Error('governor broke');
      }
      return task.run();
    },
    cancel() {},
  };
  const worker = createLearningWorker({ store, context, governor: brokenGovernor, autoDispatch: false });
  const req1 = buildWorkerRequest(store, createEvidenceLedger(), makeSegment('segment-fail'), 'speed_delta_urban', speedFacts(4), { order: 1 });
  assert.equal(worker.submit(req1, { tick: TICK }).status, 'QUEUED');
  const failed = worker.drain({ tick: 11 });
  assert.equal(failed.processed, 1);
  assert.equal(failed.outcomes[0].status, PIPELINE_STATUSES.FAILED);
  assert.equal(failed.outcomes[0].code, LEARNING_REASONS.WORKER_ERROR);
  assert.equal(worker.getJob('job:segment-fail:1').state, JOB_STATES.FAILED);
  assert.equal(worker.stats().counters.workerErrors >= 1, true);
  // Order 1 was released by the terminal error and can be reused.
  const reqRetry = buildWorkerRequest(store, createEvidenceLedger(), makeSegment('segment-retry'), 'speed_delta_urban', speedFacts(4), { order: 1 });
  assert.equal(worker.submit(reqRetry, { tick: 12 }).status, 'QUEUED');
  const retried = worker.drain({ tick: 12 });
  assert.equal(retried.processed, 1);
  assert.equal(retried.outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(worker.stats().pending, 0);

  // Bounded outcome/explanation history and bounded terminal job records.
  const boundedStore = makeStore();
  const boundedWorker = createLearningWorker({
    store: boundedStore,
    context,
    autoDispatch: false,
    maxHistory: 2,
    maxExplanations: 2,
  });
  for (let index = 1; index <= 4; index += 1) {
    const req = buildWorkerRequest(
      boundedStore,
      createEvidenceLedger(),
      makeSegment(`bounded-${index}`),
      'speed_delta_urban',
      speedFacts(4),
      { order: index },
    );
    assert.equal(boundedWorker.submit(req, { tick: TICK + index }).status, 'QUEUED');
    assert.equal(boundedWorker.drain({ tick: TICK + index }).processed, 1);
  }
  assert.equal(boundedWorker.listOutcomes().length, 2);
  assert.equal(boundedWorker.listExplanations().length, 2);
  assert.equal(boundedWorker.stats().counters.outcomesDropped >= 2, true);
  assert.equal(boundedWorker.stats().counters.explanationsDropped >= 2, true);
  assert.equal(boundedWorker.listJobs().length <= 2, true);
  assert.equal(boundedWorker.stats().notifications.visible <= 3, true);
});

test('worker governor cancellation on generation invalidation is terminal and dispose never disposes the shared governor', () => {
  const context = makeContext();
  const store = makeStore();
  const cancelCalls = [];
  let governorDisposed = false;
  let worker = null;
  let reentrantCancelled = false;
  const governor = {
    run(task) {
      if (!reentrantCancelled && task.order === 1) {
        reentrantCancelled = true;
        const result = worker.cancelGeneration({
          profileId: PROFILE,
          learningEpoch: 0,
          baseVersionId: BASE_VERSION,
          reason: LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE,
        }, { tick: TICK });
        assert.equal(result.ok, true);
        assert.equal(result.cancelled, 1);
      }
      return task.run();
    },
    cancel(jobKey, reason) {
      cancelCalls.push({ jobKey, reason });
    },
    dispose() {
      governorDisposed = true;
    },
  };
  worker = createLearningWorker({ store, context, governor, autoDispatch: false });
  assert.equal(worker.submit(buildWorkerRequest(
    store, createEvidenceLedger(), makeSegment('segment-active'), 'speed_delta_urban', speedFacts(4), { order: 1 },
  ), { tick: TICK }).status, 'QUEUED');
  const drained = worker.drain({ tick: TICK });
  assert.equal(drained.processed, 1);
  assert.equal(drained.outcomes[0].status, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(drained.outcomes[0].code, LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(drained.outcomes[0].versionCreated, false);
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].jobKey, 'job:segment-active:1');
  assert.equal(store.listVersions(PROFILE).length, 1);
  const disposed = worker.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(governorDisposed, false);
  assert.equal(worker.dispose().alreadyDisposed, true);
  assert.equal(worker.submit(buildWorkerRequest(
    store, createEvidenceLedger(), makeSegment('segment-after'), 'speed_delta_urban', speedFacts(4), { order: 2 },
  ), { tick: TICK }).code, LEARNING_REASONS.DISPOSED);
  assert.equal(worker.step({ tick: TICK }).status, 'DISPOSED');
});

/* -------------------------------------------------------------------------- */
/* Live loop: composition, notifications and publication                      */
/* -------------------------------------------------------------------------- */

test('live loop composes one version, keeps RESULT unpublished until real activation, and deduplicates redelivery', () => {
  const fixture = createLoopFixture();
  const { loop, store, fleet, activation } = fixture;
  const segment = makeSegment('segment-1');
  const reads = speedReads(segment);
  const submitted = loop.submitClosedSegment(segment, reads, { tick: TICK });
  assert.equal(submitted.status, 'QUEUED');
  assert.equal(submitted.jobCreated, true);
  assert.equal(submitted.jobKey, 'job:segment-1:1');
  assert.equal(submitted.pipelineStatus, null);
  assert.equal(submitted.state, JOB_STATES.QUEUED);
  assert.equal(loop.getJob(submitted.jobKey).state, JOB_STATES.QUEUED);

  const drained = loop.drain({ tick: TICK });
  assert.equal(drained.processed, 1);
  const outcome = drained.outcomes[0];
  assert.equal(outcome.status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(outcome.versionCreated, true);
  assert.equal(outcome.versionId, 'p296-profile-1-d1');
  assert.equal(outcome.versionId, 'p296-profile-1-d1');
  assert.equal(outcome.published, false);
  assert.equal(outcome.publication.commandCreated, true);
  assert.equal(outcome.publication.deferred, false);
  assert.equal(outcome.publication.activateAtTick, TICK + 1);
  assert.equal(outcome.publication.published, false);
  assert.equal(outcome.jobState, JOB_STATES.COMPLETED);
  assertFrozenDeep(outcome);

  const versions = store.listVersions(PROFILE);
  assert.equal(versions.length, 2);
  const learned = versions[1];
  assert.equal(learned.versionId, outcome.versionId);
  assert.equal(learned.parentVersionId, BASE_VERSION);
  assert.equal(learned.provenance.origin, 'LEARNED');
  assertClose(learned.parameters.speed_delta_urban, 0.6, 1e-9);
  assert.equal(verifyProfileVersionChecksum(learned).ok, true);
  assert.equal(store.getInterventionVersion(PROFILE, 'segment-1').versionId, learned.versionId);

  const explanation = loop.getLastExplanation();
  assert.equal(explanation.ok, true);
  assert.equal(explanation.status, EXPLANATION_STATUSES.CHANGED);
  assert.equal(explanation.versionId, learned.versionId);
  assert.equal(explanation.pipelineStatus, PIPELINE_STATUSES.COMPOSED);
  assert.equal(explanation.changes.length, 1);
  const row = explanation.changes[0];
  assert.equal(row.key, 'speed_delta_urban');
  assert.equal(row.previousValue, 0);
  assertClose(row.nextValue, 0.6, 1e-9);
  assertClose(row.delta, 0.6, 1e-9);
  assert.equal(row.evidenceCount, 1);
  assert.deepEqual(row.contexts, ['FREE_TRAFFIC_URBAN']);
  assert.equal(row.confidence, 'OBSERVED');
  assert.equal(row.sourceSegments.includes('segment-1'), true);
  assert.equal(typeof explanation.signature, 'string');

  const notifications = loop.listNotifications();
  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications.map((event) => event.state), ['ANALYZING', 'RESULT']);
  const resultEvent = notifications[1];
  assert.equal(resultEvent.text, 'candidate validat, nu publicat');
  assert.equal(resultEvent.published, false);
  assert.equal(resultEvent.versionId, null);
  assert.equal(resultEvent.candidateVersionId, learned.versionId);
  assert.equal(resultEvent.publication, null);
  assert.equal(notifications.some((event) => event.state === 'PUBLISHED'), false);

  assert.equal(fleet.state('taxi-1').appliedProfileVersion, BASE_VERSION);
  assert.equal(loop.getActiveVersionId(), BASE_VERSION);
  assert.equal(loop.getContext().baseVersionId, BASE_VERSION);

  const advanced = loop.advanceTick({ tick: TICK + 1 });
  assert.equal(advanced.applied, true);
  assert.equal(advanced.published, true);
  assert.equal(advanced.publication.published, true);
  assert.equal(advanced.publication.versionId, learned.versionId);
  assert.equal(advanced.publication.applied, true);
  assert.equal(advanced.publication.source, 'activation');
  assert.equal(advanced.publication.versionId, advanced.publicationVersionId);
  assert.equal(advanced.activeVersionId, learned.versionId);
  assert.equal(advanced.context.baseVersionId, learned.versionId);
  assert.equal(advanced.context.learningEpoch, 0);
  for (const vehicleId of ['taxi-1', 'taxi-2', 'civil-1']) {
    assert.equal(fleet.state(vehicleId).appliedProfileVersion, learned.versionId);
    assert.equal(fleet.state(vehicleId).tick, TICK + 1);
  }
  assert.equal(fleet.state('taxi-2').controlMode, 'LEARNING');
  assert.equal(fleet.state('civil-1').controlMode, 'MANUAL');

  const afterActivation = loop.listNotifications();
  assert.equal(afterActivation.length, 3);
  const publishedEvent = afterActivation[2];
  assert.equal(publishedEvent.state, NOTIFICATION_STATES.PUBLISHED);
  assert.equal(publishedEvent.published, true);
  assert.equal(publishedEvent.versionId, learned.versionId);
  assert.equal(publishedEvent.publication.published, true);
  assert.equal(publishedEvent.publication.versionId, learned.versionId);
  assert.equal(validateNotificationEvent(publishedEvent).ok, true);

  const secondAdvance = loop.advanceTick({ tick: TICK + 2 });
  assert.equal(secondAdvance.applied, false);
  assert.equal(secondAdvance.published, false);
  assert.equal(loop.listNotifications().filter((event) => event.state === 'PUBLISHED').length, 1);
  assert.equal(activation.listCommands().length, 1);

  // Redelivery of the same closed segment returns the existing version only.
  const beforeCommands = activation.listCommands().length;
  const beforeVersions = store.listVersions(PROFILE).length;
  const beforeNotifications = loop.worker.stats().notifications.writes;
  const redelivered = loop.submitClosedSegment(segment, reads, { tick: TICK + 2 });
  assert.equal(redelivered.status, PIPELINE_STATUSES.DEDUPLICATED);
  assert.equal(redelivered.duplicate, true);
  assert.equal(redelivered.replay, true);
  assert.equal(redelivered.versionId, learned.versionId);
  assert.equal(redelivered.existingVersionId, learned.versionId);
  assert.equal(redelivered.jobCreated, false);
  assert.equal(redelivered.versionCreated, false);
  assert.equal(redelivered.published, false);
  assert.equal(store.listVersions(PROFILE).length, beforeVersions);
  assert.equal(activation.listCommands().length, beforeCommands);
  assert.equal(loop.worker.stats().notifications.writes, beforeNotifications);

  // A fresh segment still carrying the old base after activation is stale.
  const oldBaseSegment = makeSegment('segment-old-base', { baseVersionId: BASE_VERSION });
  const oldBaseResult = loop.submitClosedSegment(oldBaseSegment, speedReads(oldBaseSegment), { tick: TICK + 2 });
  assert.equal(oldBaseResult.status, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(oldBaseResult.code, LEARNING_REASONS.STALE_BASE);
  assert.equal(oldBaseResult.jobCreated, false);
  assert.equal(oldBaseResult.versionCreated, false);
  assert.equal(oldBaseResult.published, false);
  assert.equal(oldBaseResult.explanation.status, EXPLANATION_STATUSES.ERROR);
  assert.equal(oldBaseResult.explanation.pipelineStatus, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(oldBaseResult.explanation.reason, LEARNING_REASONS.STALE_BASE);
  assert.equal(oldBaseResult.notification.state, NOTIFICATION_STATES.INVALIDATED);
  assert.equal(oldBaseResult.notification.code, LEARNING_REASONS.STALE_BASE);
  assert.equal(oldBaseResult.notification.published, false);
  assert.equal(store.listVersions(PROFILE).length, beforeVersions);
  assert.equal(activation.listCommands().length, beforeCommands);
});

test('live loop skips MANUAL/AUTO/ineligible/open segments with no job, version or activation', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation, ledger } = fixture;
  const reads = speedReads(makeSegment('unused'));
  const cases = [
    [makeSegment('manual-seg', { mode: 'MANUAL' }), PIPELINE_STATUSES.SKIPPED_MANUAL, LEARNING_REASONS.MANUAL_SEGMENT_NOT_LEARNABLE],
    [makeSegment('auto-seg', { mode: 'AUTO' }), PIPELINE_STATUSES.SKIPPED_MANUAL, LEARNING_REASONS.AUTO_SEGMENT_NOT_LEARNABLE],
    [makeSegment('ineligible-seg', { learningEligible: false }), PIPELINE_STATUSES.SKIPPED_INELIGIBLE, LEARNING_REASONS.SEGMENT_INELIGIBLE],
    [makeSegment('open-seg', { state: 'OPEN' }), PIPELINE_STATUSES.SKIPPED_INCOMPLETE, LEARNING_REASONS.SEGMENT_NOT_CLOSED],
    [makeSegment('incomplete-seg', { state: 'INCOMPLETE' }), PIPELINE_STATUSES.SKIPPED_INCOMPLETE, LEARNING_REASONS.SEGMENT_INCOMPLETE],
  ];
  const initialLedgerAttempts = ledger.stats().counters.attemptsTotal;
  for (const [segment, status, code] of cases) {
    const result = loop.submitClosedSegment(segment, reads, { tick: TICK });
    assert.equal(result.status, status, segment.segmentId);
    assert.equal(result.code, code);
    assert.equal(result.jobCreated, false);
    assert.equal(result.versionCreated, false);
    assert.equal(result.versionId, null);
    assert.equal(result.published, false);
  }
  assert.equal(loop.worker.stats().pending, 0);
  assert.equal(loop.worker.stats().counters.submitted, 0);
  assert.equal(loop.worker.stats().outcomes, 0);
  assert.equal(store.listVersions(PROFILE).length, 1);
  assert.equal(activation.listCommands().length, 0);
  assert.equal(ledger.stats().counters.attemptsTotal, initialLedgerAttempts);
  assert.equal(loop.listNotifications().length, 0);
  assert.equal(loop.stats().liveCounters.skippedManual, 2);
  assert.equal(loop.stats().liveCounters.skippedIneligible, 1);
  assert.equal(loop.stats().liveCounters.skippedIncomplete, 2);
});

test('live key selection prioritizes STOP facts, then urban speed, then residential speed', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  const segment = makeSegment('segment-priority');
  // STOP facts plus speed facts: the STOP key wins deterministically.
  const stopEntries = [0, 1, 2].map((index) => makeEvidenceEntry(
    segment,
    'stop_full_probability',
    `opp:stop:${index}`,
    60,
    { kind: 'STOP', outcome: 'STOPPED' },
  ));
  const facts = [0, 1, 2].map((index) => ({
    kind: 'STOP',
    opportunityId: `opp:stop-fact-${index}`,
    occurrence: 0,
    state: 'RESOLVED',
    outcome: 'STOPPED',
    learningEligible: true,
    stopCause: 'STOP_LINE',
    observedTicks: 60,
  }));
  const reads = {
    evidenceEntries: [
      ...stopEntries,
      ...speedReads(segment, { key: 'speed_delta_urban' }).evidenceEntries,
      ...speedReads(segment, { key: 'speed_delta_residential' }).evidenceEntries,
    ],
    factsByKey: {
      speed_delta_urban: speedFacts(4),
      speed_delta_residential: speedReads(segment, { key: 'speed_delta_residential' }).factsByKey.speed_delta_residential,
      stop_full_probability: facts,
    },
  };
  const queued = loop.submitClosedSegment(segment, reads, { tick: TICK });
  assert.equal(queued.status, 'QUEUED');
  const jobs = loop.listJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].key, 'stop_full_probability');
  loop.drain({ tick: TICK });

  // Only urban + residential: urban wins. With explicit key residential is respected.
  const segment2 = makeSegment('segment-urban');
  const urban = speedReads(segment2, { key: 'speed_delta_urban' });
  const residential = speedReads(segment2, { key: 'speed_delta_residential' });
  const queued2 = loop.submitClosedSegment(segment2, {
    evidenceEntries: [...urban.evidenceEntries, ...residential.evidenceEntries],
    factsByKey: {
      speed_delta_urban: urban.factsByKey.speed_delta_urban,
      speed_delta_residential: residential.factsByKey.speed_delta_residential,
    },
  }, { tick: TICK });
  assert.equal(queued2.status, 'QUEUED');
  assert.equal(loop.getJob(queued2.jobKey).key, 'speed_delta_urban');
  loop.drain({ tick: TICK });

  // Explicit key: not specified in the request must be honored when valid.
  const segment3 = makeSegment('segment-explicit');
  const explicitReads = speedReads(segment3, { key: 'speed_delta_residential', speeds: [9, 9] });
  const queued3 = loop.submitClosedSegment(segment3, { ...explicitReads, key: 'speed_delta_residential' }, { tick: TICK });
  assert.equal(queued3.status, 'QUEUED');
  assert.equal(loop.getJob(queued3.jobKey).key, 'speed_delta_residential');
  loop.drain({ tick: TICK });
  assert.equal(activation.listCommands().length <= 3, true);
  assert.equal(store.listVersions(PROFILE).length >= 2, true);
});

test('live loop produces NO_CHANGE and INSUFFICIENT_EVIDENCE without inventing versions or publications', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  // No-change: observed speed delta is zero, exactly matching the base value.
  const noChangeSegment = makeSegment('segment-nochange');
  const noChangeReads = speedReads(noChangeSegment, { speeds: [10, 10] });
  const submittedNoChange = loop.submitClosedSegment(noChangeSegment, noChangeReads, { tick: TICK });
  assert.equal(submittedNoChange.status, 'QUEUED');
  const noChangeDrain = loop.drain({ tick: TICK });
  const noChangeOutcome = noChangeDrain.outcomes[0];
  assert.equal(noChangeOutcome.status, PIPELINE_STATUSES.NO_CHANGE);
  assert.equal(noChangeOutcome.jobCreated, true);
  assert.equal(noChangeOutcome.versionCreated, false);
  assert.equal(noChangeOutcome.versionId, null);
  assert.equal(noChangeOutcome.jobState, JOB_STATES.COMPLETED);
  assert.equal(noChangeOutcome.noChangeReason, EXPLANATION_NO_CHANGE_REASONS.UNCHANGED_ESTIMATE);
  assert.equal(store.listVersions(PROFILE).length, 1);
  assert.equal(activation.listCommands().length, 0);
  const noChangeExplanation = noChangeOutcome.explanation;
  assert.equal(noChangeExplanation.ok, true);
  assert.equal(noChangeExplanation.status, EXPLANATION_STATUSES.NO_CHANGE);
  assert.equal(noChangeExplanation.versionId, null);
  assert.equal(noChangeExplanation.changes.length, 0);
  assert.equal(noChangeExplanation.noChangeReason, 'UNCHANGED_ESTIMATE');
  const noChangeNotification = noChangeOutcome.notification;
  assert.equal(noChangeNotification.state, NOTIFICATION_STATES.NO_CHANGE);
  assert.equal(noChangeNotification.published, false);
  assert.equal(noChangeNotification.versionId, null);

  // Insufficient evidence: empty materialized reads still produce one job but no version.
  // Use a fresh ledger fixture so the missing evidence is really UNOBSERVED with zero episodes.
  const insufficientFixture = createLoopFixture();
  const insufficientLoop = insufficientFixture.loop;
  const insufficientSegment = makeSegment('segment-insufficient');
  const submittedInsufficient = insufficientLoop.submitClosedSegment(insufficientSegment, {
    evidenceEntries: [],
    factsByKey: {},
  }, { tick: TICK });
  assert.equal(submittedInsufficient.status, 'QUEUED');
  const insufficientDrain = insufficientLoop.drain({ tick: TICK });
  const insufficientOutcome = insufficientDrain.outcomes[0];
  assert.equal(insufficientOutcome.status, PIPELINE_STATUSES.INSUFFICIENT_EVIDENCE);
  assert.equal(insufficientOutcome.jobCreated, true);
  assert.equal(insufficientOutcome.versionCreated, false);
  assert.equal(insufficientOutcome.versionId, null);
  assert.equal(insufficientFixture.store.listVersions(PROFILE).length, 1);
  assert.equal(insufficientFixture.activation.listCommands().length, 0);
  const insufficientExplanation = insufficientOutcome.explanation;
  assert.equal(insufficientExplanation.ok, true);
  assert.equal(insufficientExplanation.status, EXPLANATION_STATUSES.INSUFFICIENT_EVIDENCE);
  assert.equal(insufficientExplanation.versionId, null);
  assert.equal(insufficientExplanation.missingContexts.length >= 1, true);
  assert.equal(insufficientExplanation.changes.length, 0);
  const insufficientNotification = insufficientOutcome.notification;
  assert.equal(insufficientNotification.state, NOTIFICATION_STATES.INSUFFICIENT_EVIDENCE);
  assert.equal(insufficientNotification.published, false);
  assert.equal(insufficientNotification.missingItems.length >= 1, true);
  assert.equal(insufficientNotification.missingItems.length <= 4, true);
  assert.equal(insufficientNotification.missingItems[0].key, 'speed_delta_urban');
  assert.equal(insufficientNotification.missingItems[0].state, 'UNOBSERVED');
  assert.equal(insufficientNotification.missingItems[0].episodeCount, 0);

  // Reads missing and invalid key are explained before queue admission without jobs.
  const missingReads = insufficientLoop.submitClosedSegment(makeSegment('segment-noreads'), null, { tick: TICK });
  assert.equal(missingReads.status, PIPELINE_STATUSES.FAILED);
  assert.equal(missingReads.code, LEARNING_REASONS.SEGMENT_READS_MISSING);
  assert.equal(missingReads.jobCreated, false);
  assert.equal(missingReads.explanation.status, EXPLANATION_STATUSES.ERROR);
  assert.equal(missingReads.notification.state, NOTIFICATION_STATES.ERROR);
  assert.equal(missingReads.notification.published, false);

  const badKey = insufficientLoop.submitClosedSegment(makeSegment('segment-badkey'), {
    key: 'speed_delta_arterial',
    evidenceEntries: [],
    factsByKey: {},
  }, { tick: TICK });
  assert.equal(badKey.status, PIPELINE_STATUSES.FAILED);
  assert.equal(badKey.code, LEARNING_REASONS.PARAMETER_NOT_LEARNING_TARGET);
  assert.equal(badKey.jobCreated, false);
  assert.equal(badKey.explanation.status, EXPLANATION_STATUSES.REJECTED);
  assert.equal(badKey.notification.state, NOTIFICATION_STATES.REJECTED);

  const advanced = loop.advanceTick({ tick: TICK + 1 });
  assert.equal(advanced.applied, false);
  assert.equal(advanced.published, false);
  assert.equal(loop.listNotifications().some((event) => event.state === NOTIFICATION_STATES.PUBLISHED), false);
});

test('late lower-order same-generation proposal is folded into the serial epoch ledger and recomposed', () => {
  const fixture = createLoopFixture();
  const { loop, store, ledger, activation } = fixture;
  const segmentA = makeSegment('segment-a'); // order 2 arrives first, observed value 4
  const segmentB = makeSegment('segment-b'); // order 1 arrives late, observed value 10
  // Pre-record both episodes so both jobs see the identical evidence read model
  // (two effective episodes => equal learning weight) and only numeric estimates differ.
  ledger.record(makeEvidenceEntry(segmentA, 'speed_delta_urban', 'opp:late-a', 1200));
  ledger.record(makeEvidenceEntry(segmentB, 'speed_delta_urban', 'opp:late-b', 1200));
  const readsA = { evidenceEntries: [], factsByKey: { speed_delta_urban: speedFacts(4) } };
  const readsB = { evidenceEntries: [], factsByKey: { speed_delta_urban: speedFacts(10) } };

  const firstSubmit = loop.submitClosedSegment(segmentA, { ...readsA, order: 2 }, { tick: TICK });
  assert.equal(firstSubmit.status, 'QUEUED');
  const firstDrain = loop.drain({ tick: TICK });
  const firstOutcome = firstDrain.outcomes[0];
  assert.equal(firstOutcome.status, PIPELINE_STATUSES.COMPOSED);
  const firstVersion = store.getVersion(firstOutcome.versionId);
  const firstValue = firstVersion.parameters.speed_delta_urban;
  assert.equal(firstValue > 0, true);
  assert.equal(firstVersion.parentVersionId, BASE_VERSION);

  const lateSubmit = loop.submitClosedSegment(segmentB, { ...readsB, order: 1 }, { tick: TICK });
  assert.equal(lateSubmit.status, 'QUEUED');
  const lateDrain = loop.drain({ tick: TICK });
  const lateOutcome = lateDrain.outcomes[0];
  assert.equal(lateOutcome.status, PIPELINE_STATUSES.RECOMPOSED);
  assert.equal(lateOutcome.order, 1);
  assert.equal(lateOutcome.versionCreated, true);
  assert.equal(lateOutcome.versionId !== firstOutcome.versionId, true);
  const recomposed = store.getVersion(lateOutcome.versionId);
  assert.equal(recomposed.parentVersionId, firstOutcome.versionId);
  assert.equal(recomposed.sourceSegmentIds.includes('segment-a'), true);
  assert.equal(recomposed.sourceSegmentIds.includes('segment-b'), true);
  const finalValue = recomposed.parameters.speed_delta_urban;
  // Serial recomposition in intervention order: order 1 (estimate 10) then order 2
  // (estimate 4) with equal effective weight 2/6 = 1/3.
  const expectedOrder1First = round4(0 + (1 / 3) * (10 - 0));
  const expectedFinal = round4(expectedOrder1First + (1 / 3) * (4 - expectedOrder1First));
  const wrongOrder = round4(0 + (1 / 3) * (4 - 0));
  const expectedWrong = round4(wrongOrder + (1 / 3) * (10 - wrongOrder));
  assertClose(expectedOrder1First, expectedWrong === expectedFinal ? expectedOrder1First : expectedOrder1First, 1e-9);
  assert.equal(Math.abs(expectedFinal - expectedWrong) > 0.1, true);
  assertClose(finalValue, expectedFinal, 0.0002);
  assert.equal(lateOutcome.versionSummary.parentVersionId, firstOutcome.versionId);
  assert.equal(lateOutcome.explanation.status, EXPLANATION_STATUSES.CHANGED);
  assert.equal(lateOutcome.explanation.pipelineStatus, PIPELINE_STATUSES.RECOMPOSED);
  assert.equal(lateOutcome.explanation.versionId, lateOutcome.versionId);
  assert.equal(lateOutcome.published, false);
  // A pending activation for the first version defers the recomposed head.
  assert.equal(lateOutcome.publication.deferred, true);
  assert.equal(lateOutcome.publication.commandCreated, false);
  const pending = loop.getPendingPublication();
  assert.equal(pending.versionId, lateOutcome.versionId);
  const applied = loop.advanceTick({ tick: TICK + 1 });
  assert.equal(applied.applied, true);
  assert.equal(applied.publication.versionId, firstOutcome.versionId);
  assert.equal(loop.getPendingPublication(), null);
  const pendingCommand = activation.getPendingCommand();
  assert.equal(pendingCommand.versionId, lateOutcome.versionId);
  assert.equal(pendingCommand.activateAtTick, TICK + 2);
  const next = loop.advanceTick({ tick: TICK + 2 });
  assert.equal(next.applied, true);
  assert.equal(next.publication.versionId, lateOutcome.versionId);
  assert.equal(next.activeVersionId, lateOutcome.versionId);
  assert.equal(loop.getContext().baseVersionId, lateOutcome.versionId);
  assert.equal(activation.listCommands().length, 2);
  assert.equal(loop.listNotifications().some((event) => event.state === NOTIFICATION_STATES.PUBLISHED && event.versionId === lateOutcome.versionId), true);
});

function round4(value) {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

/* -------------------------------------------------------------------------- */
/* Stale epoch/profile/base results cannot publish and are explained          */
/* -------------------------------------------------------------------------- */

test('stale profile, epoch and base segments are refused before queue admission and explained', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  const staleCases = [
    [makeSegment('segment-stale-profile', { profileId: 'profile-2' }), LEARNING_REASONS.STALE_PROFILE],
    [makeSegment('segment-stale-epoch', { learningEpoch: 1 }), LEARNING_REASONS.STALE_EPOCH],
    [makeSegment('segment-stale-base', { baseVersionId: 'v2' }), LEARNING_REASONS.STALE_BASE],
    [makeSegment('segment-stale-session', { sessionId: 'session:2' }), LEARNING_REASONS.STALE_SESSION],
    [makeSegment('segment-stale-world', { worldEpoch: 1 }), LEARNING_REASONS.STALE_WORLD],
  ];
  for (const [segment, code] of staleCases) {
    const result = loop.submitClosedSegment(segment, { evidenceEntries: [], factsByKey: {} }, { tick: TICK });
    assert.equal(result.status, PIPELINE_STATUSES.STALE_JOB, code);
    assert.equal(result.code, code);
    assert.equal(result.stale, true);
    assert.equal(result.jobCreated, false);
    assert.equal(result.versionCreated, false);
    assert.equal(result.versionId, null);
    assert.equal(result.published, false);
    assert.equal(loop.stats().pending, 0);
    const explanation = loop.getLastExplanation();
    assert.equal(explanation.ok, true);
    assert.equal(explanation.status, EXPLANATION_STATUSES.ERROR);
    assert.equal(explanation.pipelineStatus, PIPELINE_STATUSES.STALE_JOB);
    assert.equal(explanation.reason, code);
    assert.equal(explanation.versionId, null);
    assert.equal(explanation.stale, true);
    const event = result.notification;
    assert.equal(event.state, NOTIFICATION_STATES.INVALIDATED);
    assert.equal(event.code, code);
    assert.equal(event.published, false);
    assert.equal(event.versionId, null);
  }
  assert.equal(store.listVersions(PROFILE).length, 1);
  assert.equal(activation.listCommands().length, 0);
  assert.equal(loop.worker.stats().outcomes, staleCases.length);
  assert.equal(loop.worker.stats().outcomes <= LEARNING_LIMITS.maxHistory, true);
  assert.equal(loop.listNotifications().some((event) => event.state === NOTIFICATION_STATES.PUBLISHED), false);
});

test('a queued old-generation job is cancelled on profile change, explained, and a new epoch job can proceed', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  const staleSegment = makeSegment('segment-old-epoch');
  const oldReads = speedReads(staleSegment);
  assert.equal(loop.pause({ tick: TICK }).paused, true);
  const queued = loop.submitClosedSegment(staleSegment, oldReads, { tick: TICK });
  assert.equal(queued.status, 'QUEUED');
  assert.equal(loop.stats().pending, 1);

  const changed = loop.handleProfileChange({
    learningEpoch: 1,
    baseVersionId: BASE_VERSION,
  }, { tick: TICK, reason: LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE });
  assert.equal(changed.ok, true);
  assert.equal(changed.status, 'UPDATED');
  assert.equal(changed.cancelled, 1);
  assert.equal(changed.context.learningEpoch, 1);
  assert.equal(changed.context.baseVersionId, BASE_VERSION);
  assert.equal(loop.stats().pending, 0);
  assert.equal(loop.stats().running, 0);
  assert.equal(store.listVersions(PROFILE).length, 1);
  const cancelledOutcome = loop.getLastOutcome();
  assert.equal(cancelledOutcome.status, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(cancelledOutcome.code, LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(cancelledOutcome.versionCreated, false);
  assert.equal(cancelledOutcome.versionId, null);
  assert.equal(cancelledOutcome.stale, true);
  const cancelledExplanation = loop.getLastExplanation();
  assert.equal(cancelledExplanation.status, EXPLANATION_STATUSES.ERROR);
  assert.equal(cancelledExplanation.reason, LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(cancelledExplanation.versionId, null);
  const cancelledEvent = loop.listNotifications().find((event) => event.code === LEARNING_REASONS.CANCELLED_BY_PROFILE_CHANGE);
  assert.equal(cancelledEvent.state, NOTIFICATION_STATES.INVALIDATED);
  assert.equal(cancelledEvent.published, false);
  assert.equal(activation.listCommands().length, 0);

  // Resume/drain cannot find the cancelled job as an orphan.
  loop.resume({ tick: TICK });
  const drainedResume = loop.drain({ tick: TICK });
  assert.equal(drainedResume.processed, 0);
  assert.equal(loop.stats().running, 0);
  assert.equal(loop.stats().pending, 0);

  // Re-delivering the old epoch segment after the change is stale, not a job.
  const staleRedelivery = loop.submitClosedSegment(staleSegment, oldReads, { tick: TICK });
  assert.equal(staleRedelivery.status, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(staleRedelivery.code, LEARNING_REASONS.STALE_EPOCH);
  assert.equal(staleRedelivery.jobCreated, false);

  // A fresh segment for the new epoch composes and publishes normally.
  const newSegment = makeSegment('segment-new-epoch', { learningEpoch: 1 });
  const newReads = speedReads(newSegment);
  const newQueued = loop.submitClosedSegment(newSegment, newReads, { tick: TICK });
  assert.equal(newQueued.status, 'QUEUED');
  const newDrain = loop.drain({ tick: TICK });
  assert.equal(newDrain.processed, 1);
  assert.equal(newDrain.outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(newDrain.outcomes[0].learningEpoch, 1);
  assert.equal(newDrain.outcomes[0].versionCreated, true);
  assert.equal(store.listVersions(PROFILE).length, 2);
  assert.equal(newDrain.outcomes[0].published, false);
  const applied = loop.advanceTick({ tick: TICK + 1 });
  assert.equal(applied.applied, true);
  assert.equal(applied.publication.versionId, newDrain.outcomes[0].versionId);
  assert.equal(applied.context.learningEpoch, 1);
  assert.equal(loop.listNotifications().some((event) => event.state === NOTIFICATION_STATES.PUBLISHED && event.versionId === newDrain.outcomes[0].versionId), true);
});

/* -------------------------------------------------------------------------- */
/* Pause/resume, session reset, duplicate pending segment                     */
/* -------------------------------------------------------------------------- */

test('pause suspends dispatch and resume continues queued jobs with no orphan RUNNING state', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  const paused = loop.pause({ tick: TICK });
  assert.equal(paused.ok, true);
  assert.equal(paused.paused, true);
  const segment = makeSegment('segment-paused');
  const submitted = loop.submitClosedSegment(segment, speedReads(segment), { tick: TICK });
  assert.equal(submitted.status, 'QUEUED');
  const blockedDrain = loop.drain({ tick: TICK });
  assert.equal(blockedDrain.processed, 0);
  assert.equal(blockedDrain.status, 'PAUSED');
  assert.equal(loop.stats().pending, 1);
  assert.equal(loop.stats().running, 0);
  assert.equal(loop.stats().paused, true);
  assert.equal(loop.getJob(submitted.jobKey).state, JOB_STATES.QUEUED);
  assert.equal(store.listVersions(PROFILE).length, 1);
  assert.equal(activation.listCommands().length, 0);

  const resumed = loop.resume({ tick: TICK });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.paused, false);
  const drained = loop.drain({ tick: TICK });
  assert.equal(drained.processed, 1);
  assert.equal(drained.outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(loop.stats().pending, 0);
  assert.equal(loop.stats().running, 0);
  assert.equal(loop.getJob(submitted.jobKey).state, JOB_STATES.COMPLETED);
  assert.equal(store.listVersions(PROFILE).length, 2);
  assert.equal(loop.listNotifications().some((event) => event.state === NOTIFICATION_STATES.CANCELLED), false);
});

test('session reset cancels every queued/active job, clears generations and leaves no orphan jobs', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  loop.pause({ tick: TICK });
  const segmentA = makeSegment('segment-reset-a');
  const segmentB = makeSegment('segment-reset-b');
  assert.equal(loop.submitClosedSegment(segmentA, speedReads(segmentA), { tick: TICK }).status, 'QUEUED');
  assert.equal(loop.submitClosedSegment(segmentB, speedReads(segmentB), { tick: TICK }).status, 'QUEUED');
  assert.equal(loop.stats().pending, 2);

  const reset = loop.resetSession({
    sessionId: 'session:2',
    worldEpoch: 1,
    tick: TICK + 1,
    reason: LEARNING_REASONS.SESSION_RESET,
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.status, 'RESET');
  assert.equal(reset.cancelled, 2);
  assert.equal(reset.pending, 0);
  assert.equal(reset.running, 0);
  assert.equal(reset.context.sessionId, 'session:2');
  assert.equal(reset.context.worldEpoch, 1);
  assert.equal(loop.stats().pending, 0);
  assert.equal(loop.stats().running, 0);
  assert.equal(loop.stats().generations, 0);
  assert.equal(loop.listJobs().every((job) => job.state === JOB_STATES.CANCELLED), true);
  assert.equal(loop.worker.stats().cost.queuedBytes, 0);
  assert.equal(loop.worker.stats().outcomes, 2);
  const resetOutcome = loop.listOutcomes()[0];
  assert.equal(resetOutcome.status, PIPELINE_STATUSES.FAILED);
  assert.equal(resetOutcome.code, LEARNING_REASONS.SESSION_RESET);
  assert.equal(resetOutcome.jobState, JOB_STATES.CANCELLED);
  assert.equal(resetOutcome.versionCreated, false);
  assert.equal(resetOutcome.explanation.status, EXPLANATION_STATUSES.ERROR);
  assert.equal(resetOutcome.explanation.reason, LEARNING_REASONS.SESSION_RESET);
  assert.equal(resetOutcome.notification.state, NOTIFICATION_STATES.CANCELLED);
  assert.equal(resetOutcome.notification.published, false);
  assert.equal(store.listVersions(PROFILE).length, 1);
  assert.equal(activation.listCommands().length, 0);

  loop.resume({ tick: TICK + 1 });
  assert.equal(loop.drain({ tick: TICK + 1 }).processed, 0);

  // Old-session re-delivery is stale; new-session segments work normally.
  const oldAgain = loop.submitClosedSegment(segmentA, speedReads(segmentA), { tick: TICK + 1 });
  assert.equal(oldAgain.status, PIPELINE_STATUSES.STALE_JOB);
  assert.equal(oldAgain.code, LEARNING_REASONS.STALE_SESSION);
  assert.equal(oldAgain.jobCreated, false);

  const freshSegment = makeSegment('segment-new-session', { sessionId: 'session:2', worldEpoch: 1 });
  const freshSubmit = loop.submitClosedSegment(freshSegment, speedReads(freshSegment), { tick: TICK + 1 });
  assert.equal(freshSubmit.status, 'QUEUED');
  const freshDrain = loop.drain({ tick: TICK + 1 });
  assert.equal(freshDrain.processed, 1);
  assert.equal(freshDrain.outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(loop.stats().pending, 0);
  assert.equal(loop.stats().running, 0);
});

test('duplicate pending segment is refused as SEGMENT_DUPLICATE and only one job/version is produced', () => {
  const fixture = createLoopFixture();
  const { loop, store, activation } = fixture;
  loop.pause({ tick: TICK });
  const segment = makeSegment('segment-duplicate-pending');
  const reads = speedReads(segment);
  const first = loop.submitClosedSegment(segment, reads, { tick: TICK });
  assert.equal(first.status, 'QUEUED');
  const second = loop.submitClosedSegment(segment, reads, { tick: TICK });
  assert.equal(second.status, PIPELINE_STATUSES.FAILED);
  assert.equal(second.code, LEARNING_REASONS.SEGMENT_DUPLICATE);
  assert.equal(second.duplicate, true);
  assert.equal(second.jobCreated, false);
  assert.equal(second.versionCreated, false);
  assert.equal(second.existingJobKey, first.jobKey);
  assert.equal(second.explanation.status, EXPLANATION_STATUSES.REJECTED);
  assert.equal(second.notification.state, NOTIFICATION_STATES.REJECTED);
  assert.equal(loop.stats().pending, 1);
  assert.equal(loop.listJobs().length, 1);
  loop.resume({ tick: TICK });
  const drained = loop.drain({ tick: TICK });
  assert.equal(drained.processed, 1);
  assert.equal(drained.outcomes[0].status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(store.listVersions(PROFILE).length, 2);
  assert.equal(activation.listCommands().length, 1);
  assert.equal(loop.stats().liveCounters.duplicateSegments, 1);
});

/* -------------------------------------------------------------------------- */
/* Cost counters, timings, job state and determinism                          */
/* -------------------------------------------------------------------------- */

test('cost counters, tick timings, job state getters and deterministic replay are exposed', () => {
  const runScenario = () => {
    const fixture = createLoopFixture();
    const { loop, store, fleet, activation, ledger } = fixture;
    const segment = makeSegment('segment-cost');
    const reads = speedReads(segment);
    const submitted = loop.submitClosedSegment(segment, reads, { tick: TICK });
    assert.equal(submitted.status, 'QUEUED');
    const drained = loop.drain({ tick: TICK + 2 });
    const outcome = drained.outcomes[0];
    const advanced = loop.advanceTick({ tick: TICK + 3 });
    return deepCopySnapshot({
      outcome,
      advanced,
      stats: loop.stats(),
      state: loop.getState(),
      jobs: loop.listJobs(),
      outcomes: loop.listOutcomes(),
      explanations: loop.listExplanations(),
      notifications: loop.listNotifications(),
      versions: store.listVersions(PROFILE),
      activationCommands: activation.listCommands(),
      fleet: [...fleet.states.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    });
  };
  const first = runScenario();
  const second = runScenario();
  assert.equal(canonicalJSON(first), canonicalJSON(second));

  const stats = first.stats;
  assert.equal(stats.version, LEARNING_VERSION);
  assert.equal(stats.status === undefined, true);
  assert.equal(stats.counters.submitted, 1);
  assert.equal(stats.counters.queued, 1);
  assert.equal(stats.counters.completed, 1);
  assert.equal(stats.counters.versionsCreated, 1);
  assert.equal(stats.counters.workerSlices, 1);
  assert.equal(stats.counters.outcomesRecorded, 1);
  assert.equal(stats.cost.payloadBytesQueuedTotal > 0, true);
  assert.equal(stats.cost.payloadBytesProcessed > 0, true);
  assert.equal(stats.cost.episodesProcessed, 1);
  assert.equal(stats.cost.candidateValidations >= 1, true);
  assert.equal(stats.cost.workerBlendCalls, 1);
  assert.equal(stats.cost.compositionBlendCalls >= 1, true);
  assert.equal(stats.cost.storeDeriveCalls, 1);
  assert.equal(stats.cost.versionsCreated, 1);
  assert.equal(stats.timings.samples, 1);
  assert.equal(stats.timings.queueWaitTicksLast, 2);
  assert.equal(stats.timings.governorServiceTicksLast, 0);
  assert.equal(stats.timings.endToEndTicksLast, 2);
  assert.equal(stats.timings.queueWaitTicksMax, 2);
  assert.equal(stats.timings.last.jobKey, 'job:segment-cost:1');
  assert.equal(stats.pending, 0);
  assert.equal(stats.running, 0);
  assert.equal(stats.paused, false);
  assert.equal(stats.disposed, false);
  assert.equal(stats.limits.maxPending, 8);
  assert.equal(stats.limits.maxQueueBytes, 16 * 1024 * 1024);
  assert.equal(stats.limits.maxProposalsPerEpoch, 256);
  assert.equal(stats.limits.maxPayloadEpisodes, 4096);
  assert.equal(stats.limits.maxPayloadBytes, 1024 * 1024);
  assert.equal(stats.liveCounters.jobsQueued, 1);
  assert.equal(stats.liveCounters.activationsApplied, 1);
  assert.equal(stats.liveCounters.activationCommandsCreated, 1);
  assert.equal(stats.context.baseVersionId, stats.activeVersionId);
  assert.equal(stats.ledger.retained >= 1, true);
  assert.equal(first.outcome.timings.queueWaitTicks, 2);
  assert.equal(first.outcome.timings.endToEndTicks, 2);
  assert.equal(first.outcome.cost.payloadBytes, stats.cost.payloadBytesProcessed);
  assert.equal(first.outcome.cost.episodesDecoded, 1);
  assert.equal(first.outcome.jobState, JOB_STATES.COMPLETED);
  assert.equal(first.jobs.length, 1);
  assert.equal(first.jobs[0].state, JOB_STATES.COMPLETED);
  assert.equal(first.jobs[0].outcome.status, PIPELINE_STATUSES.COMPOSED);
  assert.equal(first.state.activeVersionId, first.advanced.activeVersionId);
  assert.equal(first.state.context.baseVersionId, first.advanced.context.baseVersionId);
  assert.equal(stats.notifications.visible, 3);
  assert.equal(stats.notifications.counters.accepted, 3);
});

function deepCopySnapshot(value) {
  return canonicalClone(value);
}

/* -------------------------------------------------------------------------- */
/* Live loop disposal                                                         */
/* -------------------------------------------------------------------------- */

test('live loop dispose is idempotent and refuses further submissions and ticks', () => {
  const fixture = createLoopFixture();
  const { loop } = fixture;
  const disposed = loop.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.disposed, true);
  assert.equal(loop.isDisposed(), true);
  const second = loop.dispose();
  assert.equal(second.alreadyDisposed, true);
  const segment = makeSegment('segment-after-dispose');
  const submitted = loop.submitClosedSegment(segment, speedReads(segment), { tick: TICK });
  assert.equal(submitted.status, PIPELINE_STATUSES.FAILED);
  assert.equal(submitted.code, LEARNING_REASONS.DISPOSED);
  assert.equal(submitted.jobCreated, false);
  const advanced = loop.advanceTick({ tick: TICK + 1 });
  assert.equal(advanced.ok, false);
  assert.equal(advanced.status, 'DISPOSED');
});
