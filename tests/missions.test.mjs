/**
 * Deterministic tests for PBI 328: pure mission definitions/tracker, FSM,
 * objective vocabulary, authoritative tick windows, incident budget, bounded
 * idempotency registries, replay/attempt identities and verified snapshot
 * restore.
 *
 * No DOM, browser, wall clock, timers or unseeded randomness is used; all
 * facts use explicit events at fixed 120 Hz ticks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MISSION_CONTROL_MODES,
  MISSION_EVENT_STATUS,
  MISSION_EVENT_TYPES,
  MISSION_FAILURE_REASONS,
  MISSION_LIMITS,
  MISSION_OBJECTIVE_TYPES,
  MISSION_REASONS,
  MISSION_STATES,
  MISSIONS_FIXED_DT,
  MISSIONS_SCHEMA_VERSION,
  MISSIONS_TICK_HZ,
  MISSIONS_VERSION,
  OBJECTIVE_MODE_FILTERS,
  REPLAY_PROFILE_SOURCES,
  createMissionDefinition,
  createMissionTracker,
  missionInstanceId,
  missionRewardId,
  validateMissionDefinition,
  validateMissionEvent,
  validateMissionSnapshot,
} from '../src/sim/missions.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
  createFixture,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Builders                                                                   */
/* -------------------------------------------------------------------------- */

function makeObjective(overrides = {}) {
  const type = overrides.type ?? MISSION_OBJECTIVE_TYPES.DROPOFFS;
  const objective = {
    objectiveId: overrides.objectiveId ?? 'obj-1',
    type,
    target: overrides.target ?? 10,
    ...overrides,
  };
  if (!Object.prototype.hasOwnProperty.call(overrides, 'threshold')) {
    if (type === MISSION_OBJECTIVE_TYPES.FULL_STOPS) objective.threshold = 1.5;
    else delete objective.threshold;
  }
  return objective;
}

function makeReward(overrides = {}) {
  return { rewardId: 'xp-1', type: 'XP', amountMicroXp: 100000000, ...overrides };
}

function makeDefinition(overrides = {}) {
  const definition = {
    missionId: 'mission-1',
    definitionVersion: 1,
    titleKey: 'mission.one.title',
    descriptionKey: 'mission.one.description',
    objectives: [makeObjective()],
    rewards: [makeReward()],
    replay: { profileSource: 'CURRENT', snapshotId: null, scenarioId: null },
    windowTicks: 1200,
    incidentBudget: 3,
    prerequisites: [],
    ...overrides,
  };
  return definition;
}

function makeEvent(type, tick, payload = {}, overrides = {}) {
  return {
    version: 1,
    eventId: overrides.eventId ?? `evt-${type}-${tick}`,
    type,
    tick,
    sessionId: 'session-1',
    worldEpoch: 0,
    learningEpoch: 0,
    entities: [],
    payload,
    ...overrides,
  };
}

function createSender(tracker) {
  let counter = 0;
  return function send(type, tick, payload = {}, options = {}) {
    if (tick > tracker.tick) {
      const advanced = tracker.advance(tick);
      assert.equal(advanced.ok, true, `advance(${tick}) failed: ${advanced.reason}`);
    }
    const { eventId: givenId, ...eventOverrides } = options;
    const eventId = givenId ?? `evt-${type}-${tick}-${++counter}`;
    return tracker.ingestEvent(makeEvent(type, tick, payload, { ...eventOverrides, eventId }));
  };
}

function expectAccepted(result, label = 'event') {
  assert.equal(result.ok, true, `${label} refused: ${result.reason}`);
  assert.equal(result.status, MISSION_EVENT_STATUS.ACCEPTED, `${label} status`);
  assert.equal(result.accepted, true, `${label} accepted`);
  assert.equal(result.duplicate, false, `${label} duplicate`);
  assert.equal(result.reason, null, `${label} reason`);
  return result;
}

function makeTrackerWithObjective(objective, definitionOverrides = {}, trackerOptions = {}) {
  const definition = makeDefinition({
    missionId: 'mission-1',
    objectives: [objective],
    windowTicks: 100000,
    incidentBudget: 50,
    ...definitionOverrides,
  });
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [definition],
    ...trackerOptions,
  });
  const started = tracker.start({ missionId: definition.missionId });
  assert.equal(started.ok, true, `start refused: ${started.reason}`);
  return tracker;
}

function currentInstance(tracker, missionId = 'mission-1', namespace = undefined) {
  const input = namespace === undefined ? { missionId } : { missionId, namespace };
  const result = tracker.getInstance(input);
  assert.equal(result.ok, true, `getInstance refused: ${result.reason}`);
  return result.instance;
}

function objectiveProgress(tracker, index = 0, missionId = 'mission-1') {
  const instance = currentInstance(tracker, missionId);
  assert.ok(instance, 'current instance exists');
  return instance.objectives[index].progress;
}

/* -------------------------------------------------------------------------- */
/* Constants, identities and definitions                                      */
/* -------------------------------------------------------------------------- */

test('closed vocabularies, fixed limits and 120 Hz constants match Docs/MISSIONS.md', () => {
  assert.equal(MISSIONS_VERSION, '328-missions-v1');
  assert.equal(MISSIONS_SCHEMA_VERSION, 1);
  assert.equal(MISSIONS_TICK_HZ, 120);
  assert.equal(MISSIONS_FIXED_DT, 1 / 120);
  assert.equal(MISSIONS_TICK_HZ, 120);

  assert.deepEqual(Object.values(MISSION_STATES), ['ACTIVE', 'COMPLETED', 'FAILED']);
  assert.deepEqual(Object.values(MISSION_FAILURE_REASONS), [
    'EVALUATION_WINDOW_EXPIRED',
    'INCIDENT_BUDGET_EXCEEDED',
    'SCENARIO_RESET',
    'PLAYER_ABANDONED',
  ]);
  assert.deepEqual(Object.values(MISSION_OBJECTIVE_TYPES), [
    'DROPOFFS',
    'MANUAL_DROPOFFS',
    'CLEAN_DROPOFFS',
    'LEARNING_ACTIVATIONS',
    'DISTINCT_PROFILE_VERSIONS',
    'FULL_STOPS',
    'LANE_CHANGES',
    'LEADER_ACQUIRED',
  ]);
  assert.deepEqual(Object.values(REPLAY_PROFILE_SOURCES), ['CURRENT', 'SNAPSHOT']);
  assert.deepEqual(Object.values(OBJECTIVE_MODE_FILTERS), ['ANY', 'AUTO', 'MANUAL', 'LEARNING']);
  assert.deepEqual(Object.values(MISSION_CONTROL_MODES), ['AUTO', 'MANUAL', 'LEARNING', 'MIXED']);
  for (const type of [
    'PICKUP', 'DROPOFF', 'MANUAL_START', 'MANUAL_END', 'COLLISION',
    'PROFILE_ACTIVATE', 'LEADER_ACQUIRED', 'LANE_CHANGE_COMPLETED', 'FULL_STOP',
    'SIGNAL_CHANGED', 'STOP_APPROACH', 'STOP_LINE_CROSSED',
  ]) {
    assert.equal(MISSION_EVENT_TYPES[type], type);
  }

  assert.equal(MISSION_LIMITS.maxEventIdentities, 8192);
  assert.equal(MISSION_LIMITS.maxEventRegistryCodeUnits, 1048576);
  assert.equal(MISSION_LIMITS.maxRewardIdentities, 4096);
  assert.equal(MISSION_LIMITS.maxActiveInstances, 16);
  assert.equal(MISSION_LIMITS.maxRetainedInstances, 64);
  assert.equal(MISSION_LIMITS.maxAttemptsPerMission, 8);
  assert.equal(MISSION_LIMITS.maxRecentEventIdsPerInstance, 16);

  assert.equal(
    missionInstanceId('campaign', 'campaign-1-first-taxi', 1),
    missionInstanceId('campaign', 'campaign-1-first-taxi', 1),
  );
  assert.notEqual(
    missionInstanceId('campaign', 'campaign-1-first-taxi', 1),
    missionInstanceId('campaign', 'campaign-1-first-taxi', 2),
  );
  assert.notEqual(
    missionInstanceId('campaign', 'campaign-1-first-taxi', 1),
    missionInstanceId('campaign:comfort', 'campaign-1-first-taxi', 1),
  );
  // Length-prefixed identity parts avoid delimiter collisions.
  assert.notEqual(
    missionInstanceId('a:b', 'c', 1),
    missionInstanceId('a', 'b:c', 1),
  );
  assert.throws(() => missionInstanceId('', 'm', 1), TypeError);
  assert.throws(() => missionInstanceId('ns', 'm', 0), RangeError);
  assert.throws(() => missionInstanceId('ns', 'm', 9), RangeError);

  const rewardId = missionRewardId('campaign', 'campaign-5-passenger', 2, 'xp');
  assert.equal(rewardId, missionRewardId('campaign', 'campaign-5-passenger', 2, 'xp'));
  assert.notEqual(rewardId, missionRewardId('campaign', 'campaign-5-passenger', 3, 'xp'));
  assert.notEqual(rewardId, missionRewardId('campaign:comfort', 'campaign-5-passenger', 2, 'xp'));
  assert.throws(() => missionRewardId('ns', 'm', 0, 'xp'), RangeError);
  assert.throws(() => missionRewardId('ns', 'm', 1, ''), TypeError);
});

test('mission definition validation normalizes versioned closed schema and rejects malformed input', () => {
  const raw = makeDefinition({
    version: 2,
    definitionVersion: undefined,
    objectives: [
      makeObjective({
        objectiveId: 'drop',
        type: MISSION_OBJECTIVE_TYPES.DROPOFFS,
        target: 2,
        mode: 'MANUAL',
        learningEligible: true,
        zones: ['downtown'],
      }),
      makeObjective({
        objectiveId: 'stop',
        type: MISSION_OBJECTIVE_TYPES.FULL_STOPS,
        target: 2,
        threshold: 1.5,
      }),
    ],
    replay: { profileSource: 'SNAPSHOT', snapshotId: 'snap-1', scenarioId: 'follow-1' },
    prerequisites: ['campaign-0'],
  });
  delete raw.definitionVersion;
  const result = validateMissionDefinition(raw);
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  const def = result.definition;
  assert.equal(def.definitionVersion, 2);
  assert.equal(def.titleKey, 'mission.one.title');
  assert.equal(def.descriptionKey, 'mission.one.description');
  assert.deepEqual(def.objectives[0], {
    objectiveId: 'drop',
    type: 'DROPOFFS',
    target: 2,
    threshold: null,
    mode: 'MANUAL',
    learningEligible: true,
    zones: ['downtown'],
  });
  assert.deepEqual(def.objectives[1], {
    objectiveId: 'stop',
    type: 'FULL_STOPS',
    target: 2,
    threshold: 1.5,
    mode: 'ANY',
    learningEligible: null,
    zones: [],
  });
  assert.deepEqual(def.replay, {
    profileSource: 'SNAPSHOT',
    snapshotId: 'snap-1',
    scenarioId: 'follow-1',
  });
  assert.equal(def.windowTicks, 1200);
  assert.equal(def.incidentBudget, 3);
  assert.deepEqual(def.prerequisites, ['campaign-0']);
  assert.deepEqual(def.rewards, [makeReward()]);
  assert.equal(Object.isFrozen(def), true);
  assert.equal(Object.isFrozen(def.objectives), true);
  assert.equal(Object.isFrozen(def.objectives[0].zones), true);
  assert.equal(Object.isFrozen(def.replay), true);
  assert.equal(Object.isFrozen(def.rewards[0]), true);

  const viaCreate = createMissionDefinition(raw);
  assertCanonicalEqual(viaCreate, def);
  // Normalized definitions are valid inputs again and keep the same catalog digest.
  const normalizedTracker = createMissionTracker({ definitions: [viaCreate] });
  const rawTracker = createMissionTracker({ definitions: [raw] });
  assert.equal(normalizedTracker.catalogDigest, rawTracker.catalogDigest);
  assertCanonicalEqual(normalizedTracker.getDefinition('mission-1'), def);
  assert.throws(
    () => createMissionDefinition({ ...raw, windowTicks: 0 }),
    (error) => error.name === 'MissionValidationError' && error.reason === MISSION_REASONS.INVALID_WINDOW,
  );

  const expectInvalid = (label, mutate, reason) => {
    const candidate = canonicalClone(makeDefinition());
    mutate(candidate);
    const checked = validateMissionDefinition(candidate);
    assert.equal(checked.ok, false, `${label} should be invalid`);
    assert.equal(checked.reason, reason, `${label} reason`);
    return checked;
  };
  expectInvalid('non plain', (d) => { d.extra = 1; }, MISSION_REASONS.UNKNOWN_FIELD);
  expectInvalid('missing missionId', (d) => { delete d.missionId; }, MISSION_REASONS.MISSING_FIELD);
  expectInvalid('invalid missionId', (d) => { d.missionId = ' '; }, MISSION_REASONS.INVALID_MISSION_ID);
  expectInvalid('missing definitionVersion', (d) => { delete d.definitionVersion; }, MISSION_REASONS.MISSING_FIELD);
  expectInvalid('version mismatch alias', (d) => { d.version = 2; }, MISSION_REASONS.INVALID_DEFINITION_VERSION);
  expectInvalid('bad definitionVersion', (d) => { d.definitionVersion = 0; }, MISSION_REASONS.INVALID_DEFINITION_VERSION);
  expectInvalid('bad titleKey', (d) => { d.titleKey = ''; }, MISSION_REASONS.INVALID_TITLE_KEY);
  expectInvalid('empty objectives', (d) => { d.objectives = []; }, MISSION_REASONS.INVALID_OBJECTIVES);
  expectInvalid('objective limit', (d) => {
    d.objectives = Array.from({ length: MISSION_LIMITS.maxObjectivesPerMission + 1 }, (_, i) => makeObjective({ objectiveId: `o${i}` }));
  }, MISSION_REASONS.OBJECTIVE_LIMIT);
  expectInvalid('unknown objective field', (d) => { d.objectives[0].score = 99; }, MISSION_REASONS.UNKNOWN_FIELD);
  expectInvalid('unknown objective type', (d) => { d.objectives[0].type = 'SCORE'; }, MISSION_REASONS.INVALID_OBJECTIVE_TYPE);
  expectInvalid('bad target', (d) => { d.objectives[0].target = 0; }, MISSION_REASONS.INVALID_TARGET);
  expectInvalid('missing stop threshold', (d) => {
    d.objectives = [makeObjective({ type: 'FULL_STOPS', threshold: undefined })];
  }, MISSION_REASONS.INVALID_THRESHOLD);
  expectInvalid('threshold on dropoff', (d) => { d.objectives[0].threshold = 1; }, MISSION_REASONS.INVALID_THRESHOLD);
  expectInvalid('mode on non-dropoff', (d) => {
    d.objectives = [makeObjective({ type: 'LANE_CHANGES', mode: 'MANUAL' })];
  }, MISSION_REASONS.INVALID_MODE);
  expectInvalid('manual dropoff incompatible mode', (d) => {
    d.objectives = [makeObjective({ type: 'MANUAL_DROPOFFS', mode: 'AUTO' })];
  }, MISSION_REASONS.INVALID_MODE);
  expectInvalid('learningEligible wrong type', (d) => { d.objectives[0].learningEligible = 'yes'; }, MISSION_REASONS.INVALID_LEARNING_ELIGIBLE);
  expectInvalid('duplicate objective id', (d) => { d.objectives.push(makeObjective({ objectiveId: 'obj-1' })); }, MISSION_REASONS.DUPLICATE_OBJECTIVE_ID);
  expectInvalid('duplicate zone', (d) => { d.objectives[0].zones = ['a', 'a']; }, MISSION_REASONS.DUPLICATE_ZONE);
  expectInvalid('zone limit', (d) => {
    d.objectives[0].zones = Array.from({ length: MISSION_LIMITS.maxZonesPerObjective + 1 }, (_, i) => `z${i}`);
  }, MISSION_REASONS.ZONE_LIMIT);
  expectInvalid('reward missing id', (d) => { d.rewards = [{ type: 'XP' }]; }, MISSION_REASONS.INVALID_REWARD_ID);
  expectInvalid('duplicate reward id', (d) => { d.rewards.push(makeReward()); }, MISSION_REASONS.DUPLICATE_REWARD_ID);
  expectInvalid('reward limit', (d) => {
    d.rewards = Array.from({ length: MISSION_LIMITS.maxRewardsPerMission + 1 }, (_, i) => makeReward({ rewardId: `r${i}` }));
  }, MISSION_REASONS.REWARD_LIMIT);
  expectInvalid('bad replay source', (d) => { d.replay.profileSource = 'OTHER'; }, MISSION_REASONS.INVALID_PROFILE_SOURCE);
  expectInvalid('replay unknown field', (d) => { d.replay.extra = 1; }, MISSION_REASONS.UNKNOWN_FIELD);
  expectInvalid('snapshot source missing id', (d) => {
    d.replay = { profileSource: 'SNAPSHOT', snapshotId: null, scenarioId: 's' };
  }, MISSION_REASONS.INVALID_SNAPSHOT_ID);
  expectInvalid('snapshot source missing scenario', (d) => {
    d.replay = { profileSource: 'SNAPSHOT', snapshotId: 'snap', scenarioId: null };
  }, MISSION_REASONS.INVALID_SCENARIO_ID);
  expectInvalid('zero window', (d) => { d.windowTicks = 0; }, MISSION_REASONS.INVALID_WINDOW);
  expectInvalid('negative budget', (d) => { d.incidentBudget = -1; }, MISSION_REASONS.INVALID_INCIDENT_BUDGET);
  expectInvalid('self prerequisite', (d) => { d.prerequisites = ['mission-1']; }, MISSION_REASONS.SELF_PREREQUISITE);
  expectInvalid('duplicate prerequisite', (d) => { d.prerequisites = ['a', 'a']; }, MISSION_REASONS.DUPLICATE_PREREQUISITE);
  expectInvalid('prerequisite limit', (d) => {
    d.prerequisites = Array.from({ length: MISSION_LIMITS.maxPrerequisitesPerMission + 1 }, (_, i) => `p${i}`);
  }, MISSION_REASONS.PREREQUISITE_LIMIT);
});

test('tracker options are closed, definitions are frozen and duplicate mission ids are refused', () => {
  assert.throws(() => createMissionTracker(), (error) => error.name === 'MissionValidationError');
  assert.throws(
    () => createMissionTracker({ definitions: [], extra: 1 }),
    (error) => error.reason === MISSION_REASONS.INVALID_OPTIONS,
  );
  assert.throws(
    () => createMissionTracker({ definitions: [makeDefinition(), makeDefinition()] }),
    (error) => error.reason === MISSION_REASONS.DUPLICATE_MISSION_ID,
  );
  assert.throws(
    () => createMissionTracker({ definitions: [], namespace: ' ' }),
    (error) => error.reason === MISSION_REASONS.INVALID_NAMESPACE,
  );
  assert.throws(
    () => createMissionTracker({ definitions: [], tick: -1 }),
    (error) => error.reason === MISSION_REASONS.INVALID_TICK,
  );
  const tracker = createMissionTracker({
    namespace: 'campaign',
    tick: 12,
    definitions: [makeDefinition()],
  });
  assert.equal(tracker.tick, 12);
  assert.equal(tracker.namespace, 'campaign');
  assert.equal(Object.isFrozen(tracker), true);
  assert.equal(Object.isFrozen(tracker.listDefinitions()), true);
  assert.equal(Object.isFrozen(tracker.getDefinition('mission-1')), true);
  assert.equal(tracker.getDefinition('missing'), null);
  assert.equal(tracker.getDefinition(null), null);
  assert.equal(tracker.catalogDigest.length, 16);
});

/* -------------------------------------------------------------------------- */
/* Event validation                                                           */
/* -------------------------------------------------------------------------- */

test('mission event validation is closed and fingerprints canonical payloads', () => {
  const valid = validateMissionEvent(makeEvent('DROPOFF', 5, {
    vehicleId: 'taxi-1',
    rideId: 'ride-1',
    zoneId: 'downtown',
    controlMode: 'MANUAL',
    learningEligible: true,
    extra: { b: 2, a: [1, true, null] },
  }, { entities: ['taxi:1', 'ride:1'] }));
  assert.equal(valid.ok, true);
  assert.equal(valid.reason, null);
  const event = valid.event;
  assert.equal(Object.isFrozen(event), true);
  assert.equal(Object.isFrozen(event.payload), true);
  assert.deepEqual(event.entities, ['ride:1', 'taxi:1']);
  assert.equal(event.fingerprint.length, 16);

  // Payload key order and entity order are canonicalized into the fingerprint.
  const reordered = validateMissionEvent(makeEvent('DROPOFF', 5, {
    extra: { a: [1, true, null], b: 2 },
    learningEligible: true,
    controlMode: 'MANUAL',
    zoneId: 'downtown',
    rideId: 'ride-1',
    vehicleId: 'taxi-1',
  }, { eventId: 'other-id', entities: ['ride:1', 'taxi:1'] }));
  assert.equal(reordered.ok, true);
  assert.equal(reordered.event.fingerprint, event.fingerprint);

  const changed = validateMissionEvent(makeEvent('DROPOFF', 5, {
    vehicleId: 'taxi-1',
    rideId: 'ride-2',
  }));
  assert.notEqual(changed.event.fingerprint, event.fingerprint);

  const expectRefusal = (label, raw, reason) => {
    const result = validateMissionEvent(raw);
    assert.equal(result.ok, false, `${label} should be refused`);
    assert.equal(result.reason, reason, `${label} reason`);
  };
  expectRefusal('non plain', null, MISSION_REASONS.NON_PLAIN_OBJECT);
  expectRefusal('array', [], MISSION_REASONS.NON_PLAIN_OBJECT);
  const withAccessor = makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' });
  Object.defineProperty(withAccessor, 'version', { get: () => 1, enumerable: true });
  expectRefusal('accessor', withAccessor, MISSION_REASONS.ACCESSOR_FIELD);
  const withUnknown = makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' });
  withUnknown.extra = true;
  expectRefusal('unknown envelope field', withUnknown, MISSION_REASONS.UNKNOWN_FIELD);
  const missing = makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' });
  delete missing.sessionId;
  expectRefusal('missing envelope field', missing, MISSION_REASONS.MISSING_FIELD);
  expectRefusal('wrong version', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, { version: 2 }), MISSION_REASONS.INVALID_VERSION);
  expectRefusal('bad eventId', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, { eventId: '' }), MISSION_REASONS.INVALID_EVENT_ID);
  expectRefusal('bad type text', makeEvent('bad', 0, { vehicleId: 'v' }), MISSION_REASONS.INVALID_EVENT_TYPE);
  expectRefusal('unknown type', makeEvent('UNKNOWN_EVENT', 0, {}), MISSION_REASONS.UNKNOWN_EVENT_TYPE);
  expectRefusal('negative tick', makeEvent('LANE_CHANGE_COMPLETED', -1, { vehicleId: 'v' }), MISSION_REASONS.INVALID_TICK);
  expectRefusal('bad session', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, { sessionId: '' }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('bad epoch', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, { worldEpoch: -1 }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('duplicate entities', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, { entities: ['a', 'a'] }), MISSION_REASONS.DUPLICATE_ENTITY);
  expectRefusal('too many entities', makeEvent('LANE_CHANGE_COMPLETED', 0, { vehicleId: 'v' }, {
    entities: Array.from({ length: MISSION_LIMITS.maxEntitiesPerEvent + 1 }, (_, i) => `e${i}`),
  }), MISSION_REASONS.INVALID_ENTITIES);
  expectRefusal('payload missing vehicle', makeEvent('DROPOFF', 0, { rideId: 'r' }), MISSION_REASONS.MISSING_FIELD);
  expectRefusal('payload bad ride id', makeEvent('DROPOFF', 0, { vehicleId: 'v', rideId: null }), MISSION_REASONS.INVALID_ID);
  expectRefusal('bad mode', makeEvent('PICKUP', 0, { vehicleId: 'v', rideId: 'r', controlMode: 'SPORT' }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('mode alias conflict', makeEvent('PICKUP', 0, { vehicleId: 'v', rideId: 'r', mode: 'AUTO', controlMode: 'MANUAL' }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('learningEligible wrong type', makeEvent('PICKUP', 0, { vehicleId: 'v', rideId: 'r', learningEligible: 1 }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('profile activate missing version', makeEvent('PROFILE_ACTIVATE', 0, {}), MISSION_REASONS.MISSING_FIELD);
  expectRefusal('profile activate conflicting versions', makeEvent('PROFILE_ACTIVATE', 0, { profileVersionId: 'a', versionId: 'b' }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('full stop missing duration', makeEvent('FULL_STOP', 0, { vehicleId: 'v' }), MISSION_REASONS.MISSING_FIELD);
  expectRefusal('full stop bad duration', makeEvent('FULL_STOP', 0, { vehicleId: 'v', durationS: -0.5 }), MISSION_REASONS.INVALID_FIELD);
  expectRefusal('payload non-finite', makeEvent('FULL_STOP', 0, { vehicleId: 'v', durationS: 1 }, { payload: { vehicleId: 'v', durationS: Number.NaN } }), MISSION_REASONS.INVALID_PAYLOAD);
  expectRefusal('payload unknown nested key', makeEvent('FULL_STOP', 0, { vehicleId: 'v', durationS: 1, extra: { 'bad-key': 1 } }), MISSION_REASONS.INVALID_PAYLOAD);
  expectRefusal('payload string too long', makeEvent('SIGNAL_CHANGED', 0, { note: 'x'.repeat(MISSION_LIMITS.maxPayloadStringLength + 1) }), MISSION_REASONS.PAYLOAD_LIMIT_EXCEEDED);
  const activateByAlias = validateMissionEvent(makeEvent('PROFILE_ACTIVATE', 0, { versionId: 'v1' }));
  assert.equal(activateByAlias.ok, true);
});

/* -------------------------------------------------------------------------- */
/* Lifecycle, window, failure reasons and attempts                            */
/* -------------------------------------------------------------------------- */

test('start/replay lifecycle uses stable instance identities and automatic completion', () => {
  const tracker = createMissionTracker({
    namespace: 'campaign',
    definitions: [makeDefinition({
      missionId: 'mission-drop',
      windowTicks: 20,
      incidentBudget: 1,
      replay: { profileSource: 'CURRENT', snapshotId: null, scenarioId: null },
      objectives: [makeObjective({ target: 1 })],
    })],
  });
  const send = createSender(tracker);
  assert.equal(tracker.tick, 0);
  const started = tracker.start({ missionId: 'mission-drop' });
  assert.equal(started.ok, true);
  assert.equal(started.replayPolicy.profileSource, 'CURRENT');
  const inst = started.instance;
  assert.equal(inst.instanceId, missionInstanceId('campaign', 'mission-drop', 1));
  assert.equal(inst.namespace, 'campaign');
  assert.equal(inst.missionId, 'mission-drop');
  assert.equal(inst.definitionVersion, 1);
  assert.equal(inst.attempt, 1);
  assert.equal(inst.state, MISSION_STATES.ACTIVE);
  assert.equal(inst.startedTick, 0);
  assert.equal(inst.deadlineTick, 20);
  assert.equal(inst.closedTick, null);
  assert.equal(inst.failureReason, null);
  assert.equal(inst.incidents, 0);
  assert.equal(inst.objectives[0].progress, 0);
  assert.equal(inst.objectives[0].completed, false);
  assert.equal(inst.replay.profileSource, 'CURRENT');
  assert.equal(Object.isFrozen(inst), true);
  assert.equal(Object.isFrozen(inst.objectives), true);
  assert.equal(Object.isFrozen(inst.objectives[0]), true);

  assert.equal(tracker.start({ missionId: 'mission-drop' }).reason, MISSION_REASONS.INSTANCE_ALREADY_ACTIVE);
  assert.equal(tracker.replay({ missionId: 'mission-drop' }).reason, MISSION_REASONS.INSTANCE_ALREADY_ACTIVE);
  assert.equal(tracker.replay({ missionId: 'unknown' }).reason, MISSION_REASONS.MISSION_NOT_FOUND);
  assert.equal(tracker.start({ missionId: 'mission-drop', tick: 5 }).reason, MISSION_REASONS.TICK_MISMATCH);
  assert.equal(tracker.start({ missionId: 'mission-drop', extra: 1 }).reason, MISSION_REASONS.UNKNOWN_FIELD);

  // Terminal events complete automatically only via validated event predicates.
  const completed = send('DROPOFF', 0, { vehicleId: 'taxi-1', rideId: 'ride-1' });
  expectAccepted(completed, 'dropoff');
  assert.deepEqual(completed.appliedTo, [inst.instanceId]);
  assert.equal(completed.completed.length, 1);
  assert.equal(completed.completed[0].reason, null);
  const afterComplete = currentInstance(tracker, 'mission-drop');
  assert.equal(afterComplete.state, MISSION_STATES.COMPLETED);
  assert.equal(afterComplete.closedTick, 0);
  assert.equal(afterComplete.failureReason, null);
  assert.equal(afterComplete.objectives[0].progress, 1);
  assert.equal(afterComplete.objectives[0].completed, true);

  // Terminal instances do not accept further progress.
  const extra = send('DROPOFF', 1, { vehicleId: 'taxi-2', rideId: 'ride-2' });
  expectAccepted(extra, 'late dropoff');
  assert.deepEqual(extra.appliedTo, []);
  assert.equal(currentInstance(tracker, 'mission-drop').objectives[0].progress, 1);

  // Replay creates the next attempt with zeroed progress and reports policy.
  const replayDefs = createMissionTracker({
    namespace: 'campaign',
    definitions: [makeDefinition({
      missionId: 'mission-replay',
      definitionVersion: 2,
      windowTicks: 50,
      replay: { profileSource: 'SNAPSHOT', snapshotId: 'snap-2', scenarioId: 'scenario-2' },
      objectives: [makeObjective({ objectiveId: 'distinct', type: 'DISTINCT_PROFILE_VERSIONS', target: 2 })],
    })],
  });
  const sendReplay = createSender(replayDefs);
  assert.equal(replayDefs.replay({ missionId: 'mission-replay' }).reason, MISSION_REASONS.INSTANCE_NOT_FOUND);
  const first = replayDefs.start({ missionId: 'mission-replay' });
  assert.equal(first.instance.attempt, 1);
  expectAccepted(sendReplay('PROFILE_ACTIVATE', 0, { profileVersionId: 'pv1' }));
  expectAccepted(sendReplay('PROFILE_ACTIVATE', 1, { profileVersionId: 'pv2' }));
  assert.equal(currentInstance(replayDefs, 'mission-replay').state, MISSION_STATES.COMPLETED);
  const replayed = replayDefs.replay({ missionId: 'mission-replay' });
  assert.equal(replayed.ok, true);
  assert.deepEqual(replayed.replayPolicy, {
    profileSource: 'SNAPSHOT',
    snapshotId: 'snap-2',
    scenarioId: 'scenario-2',
  });
  assert.equal(replayed.instance.instanceId, missionInstanceId('campaign', 'mission-replay', 2));
  assert.equal(replayed.instance.attempt, 2);
  assert.equal(replayed.instance.state, MISSION_STATES.ACTIVE);
  assert.equal(replayed.instance.objectives[0].progress, 0);
  assert.equal(replayed.instance.objectives[0].completed, false);
  assert.equal(replayed.instance.startedTick, 1);
  assert.equal(replayed.instance.deadlineTick, 51);
  assert.equal(replayed.instance.replay.snapshotId, 'snap-2');
  const list = replayDefs.listInstances({ missionId: 'mission-replay' });
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((entry) => entry.attempt), [1, 2]);
  assert.deepEqual(list.map((entry) => entry.state), ['COMPLETED', 'ACTIVE']);
  assert.equal(list[0].instanceId, missionInstanceId('campaign', 'mission-replay', 1));

  // `start` after a terminal instance also creates the next attempt.
  const abandoned = replayDefs.abandon({ missionId: 'mission-replay' });
  assert.equal(abandoned.ok, true);
  const restarted = replayDefs.start({ missionId: 'mission-replay' });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.instance.attempt, 3);
});

test('authoritative advance expires windows once and late events cannot complete', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-window',
      windowTicks: 10,
      objectives: [makeObjective({ target: 1 })],
    })],
  });
  const send = createSender(tracker);
  assert.equal(tracker.advance(-1).reason, MISSION_REASONS.INVALID_TICK);
  assert.equal(tracker.advance(1.5).reason, MISSION_REASONS.INVALID_TICK);
  assert.equal(tracker.start({ missionId: 'mission-window' }).ok, true);
  assert.equal(tracker.advance(10).ok, true);
  assert.equal(currentInstance(tracker, 'mission-window').state, MISSION_STATES.ACTIVE);
  assert.equal(tracker.advance(9).reason, MISSION_REASONS.STALE_TICK);
  expectAccepted(send('DROPOFF', 10, { vehicleId: 'taxi-1', rideId: 'ride-edge' }));
  assert.equal(currentInstance(tracker, 'mission-window').state, MISSION_STATES.COMPLETED);
  assert.equal(currentInstance(tracker, 'mission-window').closedTick, 10);

  const lateTracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({ missionId: 'mission-late', windowTicks: 10 })],
  });
  lateTracker.start({ missionId: 'mission-late' });
  const expired = lateTracker.advance(11);
  assert.equal(expired.ok, true);
  assert.deepEqual(expired.expired, [missionInstanceId('test', 'mission-late', 1)]);
  const lateInstance = currentInstance(lateTracker, 'mission-late');
  assert.equal(lateInstance.state, MISSION_STATES.FAILED);
  assert.equal(lateInstance.failureReason, MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED);
  assert.equal(lateInstance.closedTick, 11);
  const lateEvent = lateTracker.ingestEvent(makeEvent('DROPOFF', 11, {
    vehicleId: 'taxi-1',
    rideId: 'ride-late',
  }, { eventId: 'late-event' }));
  assert.equal(lateEvent.ok, true);
  assert.equal(lateEvent.accepted, true);
  assert.deepEqual(lateEvent.appliedTo, []);
  const stillFailed = currentInstance(lateTracker, 'mission-late');
  assert.equal(stillFailed.state, MISSION_STATES.FAILED);
  assert.equal(stillFailed.objectives[0].progress, 0);

  // Jumping past the deadline closes at deterministic deadline+1.
  const jumpTracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({ missionId: 'mission-jump', windowTicks: 10 })],
  });
  jumpTracker.start({ missionId: 'mission-jump' });
  assert.equal(jumpTracker.advance(500).ok, true);
  assert.equal(currentInstance(jumpTracker, 'mission-jump').closedTick, 11);
  assert.equal(currentInstance(jumpTracker, 'mission-jump').failureReason, MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED);
});

test('incident budget counts real collisions once and fails without reward', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-incidents',
      windowTicks: 100,
      incidentBudget: 2,
      objectives: [makeObjective({ target: 5 })],
    })],
  });
  const send = createSender(tracker);
  tracker.start({ missionId: 'mission-incidents' });
  expectAccepted(send('COLLISION', 1, { vehicleId: 'taxi-1' }, { eventId: 'c1' }));
  assert.equal(currentInstance(tracker, 'mission-incidents').incidents, 1);
  assert.equal(currentInstance(tracker, 'mission-incidents').state, MISSION_STATES.ACTIVE);
  const duplicate = send('COLLISION', 1, { vehicleId: 'taxi-1' }, { eventId: 'c1' });
  assert.equal(duplicate.status, MISSION_EVENT_STATUS.DUPLICATE);
  assert.equal(duplicate.reason, MISSION_REASONS.DUPLICATE);
  assert.equal(currentInstance(tracker, 'mission-incidents').incidents, 1);
  expectAccepted(send('COLLISION', 2, { vehicleId: 'taxi-2' }, { eventId: 'c2' }));
  assert.equal(currentInstance(tracker, 'mission-incidents').incidents, 2);
  assert.equal(currentInstance(tracker, 'mission-incidents').state, MISSION_STATES.ACTIVE);
  const exceed = send('COLLISION', 3, { vehicleId: 'taxi-1' }, { eventId: 'c3' });
  assert.equal(exceed.failed.length, 1);
  assert.equal(exceed.failed[0].reason, MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED);
  const failed = currentInstance(tracker, 'mission-incidents');
  assert.equal(failed.state, MISSION_STATES.FAILED);
  assert.equal(failed.failureReason, MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(failed.closedTick, 3);
  assert.equal(failed.incidents, 3);
  expectAccepted(send('DROPOFF', 4, { vehicleId: 'taxi-1', rideId: 'ride-1' }));
  assert.equal(currentInstance(tracker, 'mission-incidents').objectives[0].progress, 0);

  const zeroBudget = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-zero',
      incidentBudget: 0,
      objectives: [makeObjective({ target: 1 })],
    })],
  });
  zeroBudget.start({ missionId: 'mission-zero' });
  expectAccepted(zeroBudget.ingestEvent(makeEvent('COLLISION', 0, { vehicleId: 'taxi-1' }, { eventId: 'zero-c1' })));
  const zeroFailed = currentInstance(zeroBudget, 'mission-zero');
  assert.equal(zeroFailed.state, MISSION_STATES.FAILED);
  assert.equal(zeroFailed.failureReason, MISSION_FAILURE_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(zeroFailed.closedTick, 0);
});

test('attempts are capped at 8 and PLAYER_ABANDONED/SCENARIO_RESET close active instances', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({ missionId: 'mission-attempts' })],
  });
  tracker.start({ missionId: 'mission-attempts' });
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const current = currentInstance(tracker, 'mission-attempts');
    assert.equal(current.attempt, attempt);
    assert.equal(current.state, MISSION_STATES.ACTIVE);
    const abandoned = tracker.abandon({ missionId: 'mission-attempts' });
    assert.equal(abandoned.ok, true);
    assert.equal(abandoned.instance.state, MISSION_STATES.FAILED);
    assert.equal(abandoned.instance.failureReason, MISSION_FAILURE_REASONS.PLAYER_ABANDONED);
    if (attempt < 8) {
      const replayed = tracker.replay({ missionId: 'mission-attempts' });
      assert.equal(replayed.ok, true, `replay attempt ${attempt + 1}: ${replayed.reason}`);
    }
  }
  assert.equal(tracker.replay({ missionId: 'mission-attempts' }).reason, MISSION_REASONS.ATTEMPT_LIMIT);
  assert.equal(tracker.start({ missionId: 'mission-attempts' }).reason, MISSION_REASONS.ATTEMPT_LIMIT);
  assert.equal(tracker.abandon({ missionId: 'mission-attempts' }).reason, MISSION_REASONS.INSTANCE_TERMINAL);
  assert.equal(tracker.abandon({ missionId: 'missing' }).reason, MISSION_REASONS.INSTANCE_NOT_FOUND);
  assert.equal(tracker.listInstances({ missionId: 'mission-attempts' }).length, 8);

  const resetTracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({ missionId: 'mission-reset', windowTicks: 100 })],
  });
  const send = createSender(resetTracker);
  resetTracker.start({ missionId: 'mission-reset' });
  expectAccepted(send('DROPOFF', 1, { vehicleId: 'taxi-1', rideId: 'ride-a' }, { eventId: 'before-reset' }));
  assert.equal(currentInstance(resetTracker, 'mission-reset').state, MISSION_STATES.ACTIVE);
  const granted = resetTracker.grantReward({
    namespace: 'test',
    missionId: 'mission-reset',
    definitionVersion: 1,
    rewardId: 'xp-1',
  });
  assert.equal(granted.granted, true);
  const resetResult = resetTracker.reset();
  assert.equal(resetResult.ok, true);
  assert.equal(resetResult.closedInstances.length, 1);
  const afterReset = currentInstance(resetTracker, 'mission-reset');
  assert.equal(afterReset.state, MISSION_STATES.FAILED);
  assert.equal(afterReset.failureReason, MISSION_FAILURE_REASONS.SCENARIO_RESET);
  assert.equal(afterReset.closedTick, 1);
  const snapshotAfterReset = resetTracker.snapshot();
  const secondReset = resetTracker.reset();
  assert.equal(secondReset.ok, true);
  assert.deepEqual(secondReset.closedInstances, []);
  assertCanonicalEqual(resetTracker.snapshot(), snapshotAfterReset);
  assert.equal(resetTracker.isRewardGranted({
    namespace: 'test',
    missionId: 'mission-reset',
    definitionVersion: 1,
    rewardId: 'xp-1',
  }), true);
  const replayReward = resetTracker.grantReward({
    namespace: 'test',
    missionId: 'mission-reset',
    definitionVersion: 1,
    rewardId: 'xp-1',
  });
  assert.equal(replayReward.granted, false);
  assert.equal(replayReward.duplicate, true);
  assert.equal(replayReward.status, MISSION_EVENT_STATUS.DUPLICATE);
  // Event registry also preserved across reset: re-delivery is DUPLICATE.
  const duplicateAfterReset = resetTracker.ingestEvent(makeEvent('DROPOFF', 1, {
    vehicleId: 'taxi-1',
    rideId: 'ride-a',
  }, { eventId: 'before-reset' }));
  assert.equal(duplicateAfterReset.status, MISSION_EVENT_STATUS.DUPLICATE);
  // Reset with filters only closes matching active instances.
  resetTracker.advance(5);
  resetTracker.replay({ missionId: 'mission-reset' });
  assert.equal(resetTracker.reset({ namespace: 'other' }).closedInstances.length, 0);
  assert.equal(currentInstance(resetTracker, 'mission-reset').state, MISSION_STATES.ACTIVE);
  assert.equal(resetTracker.reset({ missionId: 'mission-reset' }).closedInstances.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Idempotency registries                                                     */
/* -------------------------------------------------------------------------- */

test('event identities are idempotent: DUPLICATE changes nothing and conflicts are refused', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-events',
      windowTicks: 100,
      objectives: [makeObjective({ target: 3 })],
    })],
  });
  const send = createSender(tracker);
  tracker.start({ missionId: 'mission-events' });

  // Invalid event does not consume its eventId or advance state.
  const invalid = tracker.ingestEvent(makeEvent('DROPOFF', 0, { vehicleId: 'taxi-1' }, { eventId: 'reusable' }));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, MISSION_REASONS.MISSING_FIELD);
  assert.equal(tracker.stats().eventRegistryEntries, 0);
  const accepted = tracker.ingestEvent(makeEvent('DROPOFF', 0, {
    vehicleId: 'taxi-1',
    rideId: 'ride-1',
  }, { eventId: 'reusable' }));
  expectAccepted(accepted, 'fixed event');
  assert.equal(objectiveProgress(tracker, 0, 'mission-events'), 1);

  // Same eventId + same canonical payload => DUPLICATE without progress change.
  const duplicate = tracker.ingestEvent(makeEvent('DROPOFF', 0, {
    rideId: 'ride-1',
    vehicleId: 'taxi-1',
  }, { eventId: 'reusable', sessionId: 'session-1' }));
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, MISSION_EVENT_STATUS.DUPLICATE);
  assert.equal(duplicate.reason, MISSION_REASONS.DUPLICATE);
  assert.deepEqual(duplicate.appliedTo, []);
  assert.equal(objectiveProgress(tracker, 0, 'mission-events'), 1);
  assert.equal(tracker.stats().eventRegistryEntries, 1);
  assert.equal(tracker.stats().counters.eventsDuplicate, 1);

  // Same eventId with a different payload/tick/type is a conflict.
  const conflicts = [
    makeEvent('DROPOFF', 0, { vehicleId: 'taxi-1', rideId: 'ride-2' }, { eventId: 'reusable' }),
    makeEvent('COLLISION', 0, { vehicleId: 'taxi-1' }, { eventId: 'reusable' }),
    makeEvent('DROPOFF', 0, { vehicleId: 'taxi-1', rideId: 'ride-1' }, { eventId: 'reusable', sessionId: 'session-2' }),
  ];
  for (const conflictEvent of conflicts) {
    const result = tracker.ingestEvent(conflictEvent);
    assert.equal(result.ok, false);
    assert.equal(result.reason, MISSION_REASONS.EVENT_ID_CONFLICT);
    assert.equal(result.status, MISSION_EVENT_STATUS.EVENT_ID_CONFLICT);
    assert.equal(result.accepted, false);
  }
  assert.equal(objectiveProgress(tracker, 0, 'mission-events'), 1);
  assert.equal(tracker.stats().eventRegistryEntries, 1);
  assert.equal(tracker.stats().counters.eventsConflicted, 3);
  // Tick is part of the fingerprint too; a different tick after clock advance conflicts.
  tracker.advance(1);
  const conflictTick = tracker.ingestEvent(makeEvent('DROPOFF', 1, {
    vehicleId: 'taxi-1',
    rideId: 'ride-1',
  }, { eventId: 'reusable' }));
  assert.equal(conflictTick.reason, MISSION_REASONS.EVENT_ID_CONFLICT);
  assert.equal(tracker.stats().counters.eventsConflicted, 4);

  // Future and out-of-order events are refused before registering identities.
  const future = tracker.ingestEvent(makeEvent('DROPOFF', 5, {
    vehicleId: 'taxi-1',
    rideId: 'ride-3',
  }, { eventId: 'future-id' }));
  assert.equal(future.reason, MISSION_REASONS.FUTURE_TICK);
  assert.equal(tracker.stats().eventRegistryEntries, 1);
  tracker.advance(5);
  // The previously future-refused id can be re-used at a valid tick.
  const retried = tracker.ingestEvent(makeEvent('DROPOFF', 5, {
    vehicleId: 'taxi-1',
    rideId: 'ride-3',
  }, { eventId: 'future-id' }));
  expectAccepted(retried, 'retried future id');
  assert.equal(objectiveProgress(tracker, 0, 'mission-events'), 2);
  assert.equal(tracker.stats().eventRegistryEntries, 2);
  const outOfOrder = tracker.ingestEvent(makeEvent('DROPOFF', 0, {
    vehicleId: 'taxi-1',
    rideId: 'ride-4',
  }, { eventId: 'old-id' }));
  assert.equal(outOfOrder.reason, MISSION_REASONS.OUT_OF_ORDER);
  assert.equal(tracker.stats().eventRegistryEntries, 2);
  const sender = send('DROPOFF', 6, { vehicleId: 'taxi-1', rideId: 'ride-5' });
  expectAccepted(sender);
  assert.equal(objectiveProgress(tracker, 0, 'mission-events'), 3);
  assert.equal(currentInstance(tracker, 'mission-events').state, MISSION_STATES.COMPLETED);
});

test('event identity registry is bounded to 8192 identities and 1,048,576 UTF-16 code units', () => {
  const tracker = createMissionTracker({ definitions: [] });
  for (let index = 0; index < MISSION_LIMITS.maxEventIdentities; index += 1) {
    const result = tracker.ingestEvent(makeEvent('SIGNAL_CHANGED', 0, {}, { eventId: `e${index}` }));
    assert.equal(result.status, MISSION_EVENT_STATUS.ACCEPTED, `event ${index}`);
  }
  let stats = tracker.stats();
  assert.equal(stats.eventRegistryEntries, 8192);
  assert.equal(stats.counters.eventRegistryEvictions, 0);
  const newestBefore = tracker.ingestEvent(makeEvent('SIGNAL_CHANGED', 0, {}, { eventId: 'e0' }));
  assert.equal(newestBefore.status, MISSION_EVENT_STATUS.DUPLICATE);
  const evicting = tracker.ingestEvent(makeEvent('SIGNAL_CHANGED', 0, {}, { eventId: 'e8192' }));
  assert.equal(evicting.status, MISSION_EVENT_STATUS.ACCEPTED);
  stats = tracker.stats();
  assert.equal(stats.eventRegistryEntries, 8192);
  assert.equal(stats.counters.eventRegistryEvictions, 1);
  // The oldest identity was evicted and may be delivered again.
  const afterEviction = tracker.ingestEvent(makeEvent('SIGNAL_CHANGED', 0, {}, { eventId: 'e0' }));
  assert.equal(afterEviction.status, MISSION_EVENT_STATUS.ACCEPTED);
  assert.equal(tracker.stats().counters.eventRegistryEvictions, 2);

  const codeUnitTracker = createMissionTracker({ definitions: [] });
  const prefix = 'x'.repeat(240);
  const total = 4200;
  for (let index = 0; index < total; index += 1) {
    const eventId = `${prefix}${String(index).padStart(4, '0')}`;
    const result = codeUnitTracker.ingestEvent(makeEvent('SIGNAL_CHANGED', 0, {}, { eventId }));
    assert.equal(result.status, MISSION_EVENT_STATUS.ACCEPTED);
  }
  const codeStats = codeUnitTracker.stats();
  assert.ok(codeStats.eventRegistryEntries < MISSION_LIMITS.maxEventIdentities);
  assert.ok(codeStats.eventRegistryCodeUnits <= MISSION_LIMITS.maxEventRegistryCodeUnits);
  assert.ok(codeStats.counters.eventRegistryEvictions > 0);
  const eventIdLength = prefix.length + 4;
  const eventTypeLength = 'SIGNAL_CHANGED'.length;
  assert.equal(
    codeStats.eventRegistryCodeUnits,
    codeStats.eventRegistryEntries * (eventIdLength + 16 + eventTypeLength),
  );
});

test('reward registry is idempotent, identity-keyed and bounded to 4096 identities', () => {
  const tracker = createMissionTracker({ definitions: [] });
  const first = tracker.grantReward({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 1,
    rewardId: 'xp',
  });
  assert.equal(first.ok, true);
  assert.equal(first.granted, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.status, 'GRANTED');
  assert.equal(first.reason, null);
  assert.equal(first.rewardIdentity, missionRewardId('campaign', 'campaign-1-first-taxi', 1, 'xp'));
  assert.equal(first.grantedTick, 0);
  assert.equal(tracker.isRewardGranted(first.rewardIdentity), true);
  assert.equal(tracker.isRewardGranted({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 1,
    rewardId: 'xp',
  }), true);

  const duplicate = tracker.grantReward(first.rewardIdentity);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.granted, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.alreadyGranted, true);
  assert.equal(duplicate.status, MISSION_EVENT_STATUS.DUPLICATE);
  assert.equal(duplicate.rewardIdentity, first.rewardIdentity);
  assert.equal(tracker.stats().counters.rewardsGranted, 1);
  assert.equal(tracker.stats().counters.rewardsDuplicate, 1);

  // New definition version has its own reward identity and pays once.
  const v2 = tracker.grantReward({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 2,
    rewardId: 'xp',
  });
  assert.equal(v2.granted, true);
  assert.notEqual(v2.rewardIdentity, first.rewardIdentity);
  tracker.advance(7);
  const futureTick = tracker.grantReward({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 3,
    rewardId: 'xp',
    tick: 0,
  });
  assert.equal(futureTick.reason, MISSION_REASONS.TICK_MISMATCH);
  assert.equal(tracker.grantReward({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 1,
    rewardId: 'xp',
    tick: 7,
  }).duplicate, true);
  assert.equal(tracker.isRewardGranted('mr1:1:1:a'), false);
  assert.equal(tracker.grantReward('mr1:1:1:a').reason, MISSION_REASONS.INVALID_REWARD_IDENTITY);
  assert.equal(tracker.grantReward({ rewardIdentity: 'not-a-reward' }).reason, MISSION_REASONS.INVALID_REWARD_IDENTITY);
  assert.equal(tracker.grantReward({
    namespace: 'campaign',
    missionId: 'campaign-1-first-taxi',
    definitionVersion: 3,
    rewardId: 'xp',
    rewardIdentity: first.rewardIdentity,
  }).reason, MISSION_REASONS.DEFINITION_VERSION_MISMATCH);

  const fullTracker = createMissionTracker({ definitions: [] });
  for (let index = 0; index < MISSION_LIMITS.maxRewardIdentities; index += 1) {
    const granted = fullTracker.grantReward({
      namespace: 'ns',
      missionId: 'm',
      definitionVersion: 1,
      rewardId: `r${index}`,
    });
    assert.equal(granted.granted, true, `reward ${index}`);
  }
  assert.equal(fullTracker.stats().rewardRegistryEntries, 4096);
  const overflow = fullTracker.grantReward({
    namespace: 'ns',
    missionId: 'm',
    definitionVersion: 1,
    rewardId: 'overflow',
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, MISSION_REASONS.REWARD_REGISTRY_FULL);
  assert.equal(overflow.granted, false);
  assert.equal(fullTracker.stats().rewardRegistryEntries, 4096);
  assert.equal(fullTracker.grantReward('mr1:1:2:ns:1:m:2:r0').duplicate, true);
});

/* -------------------------------------------------------------------------- */
/* Objective vocabulary                                                       */
/* -------------------------------------------------------------------------- */

test('DROPOFFS objective filters by declared mode and learning eligibility from real events', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-dropoff-modes',
      windowTicks: 1000,
      objectives: [
        makeObjective({ objectiveId: 'any', type: 'DROPOFFS', target: 10 }),
        makeObjective({ objectiveId: 'auto', type: 'DROPOFFS', target: 10, mode: 'AUTO' }),
        makeObjective({ objectiveId: 'manual', type: 'DROPOFFS', target: 10, mode: 'MANUAL' }),
        makeObjective({
          objectiveId: 'learning',
          type: 'DROPOFFS',
          target: 10,
          mode: 'LEARNING',
          learningEligible: true,
        }),
        makeObjective({ objectiveId: 'zones', type: 'DROPOFFS', target: 10, zones: ['downtown'] }),
      ],
    })],
  });
  tracker.start({ missionId: 'mission-dropoff-modes' });
  const send = createSender(tracker);

  // AUTO ride derived from the absence of a manual interval.
  expectAccepted(send('PICKUP', 1, { vehicleId: 'taxi-1', rideId: 'r-auto' }));
  expectAccepted(send('DROPOFF', 2, {
    vehicleId: 'taxi-1',
    rideId: 'r-auto',
    zoneId: 'downtown',
    learningEligible: false,
    score: 999999,
  }));
  let objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [1, 1, 0, 0, 1]);

  // MANUAL_START before pickup yields a real MANUAL dropoff.
  expectAccepted(send('MANUAL_START', 3, { vehicleId: 'taxi-1', rideId: 'r-manual' }));
  expectAccepted(send('PICKUP', 4, { vehicleId: 'taxi-1', rideId: 'r-manual' }));
  expectAccepted(send('DROPOFF', 5, { vehicleId: 'taxi-1', rideId: 'r-manual', zoneId: 'suburb' }));
  objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [2, 1, 1, 0, 1]);

  // Starting MANUAL inside the ride marks the interval MIXED, not MANUAL/AUTO.
  expectAccepted(send('MANUAL_END', 6, { vehicleId: 'taxi-1', rideId: 'r-manual' }));
  expectAccepted(send('PICKUP', 7, { vehicleId: 'taxi-1', rideId: 'r-mixed' }));
  expectAccepted(send('MANUAL_START', 8, { vehicleId: 'taxi-1', rideId: 'r-mixed' }));
  expectAccepted(send('DROPOFF', 9, { vehicleId: 'taxi-1', rideId: 'r-mixed', zoneId: 'downtown' }));
  objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [3, 1, 1, 0, 2]);

  // Explicit LEARNING mode requires matching learningEligible for that filter.
  expectAccepted(send('MANUAL_END', 10, { vehicleId: 'taxi-1', rideId: 'r-mixed' }));
  expectAccepted(send('PICKUP', 11, { vehicleId: 'taxi-1', rideId: 'r-learn', mode: 'LEARNING' }));
  expectAccepted(send('DROPOFF', 12, {
    vehicleId: 'taxi-1',
    rideId: 'r-learn',
    mode: 'LEARNING',
    learningEligible: false,
  }));
  objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.equal(objectives[0].progress, 4);
  assert.equal(objectives[2].progress, 1);
  assert.equal(objectives[3].progress, 0);
  expectAccepted(send('PICKUP', 13, { vehicleId: 'taxi-1', rideId: 'r-learn-2', controlMode: 'LEARNING' }));
  expectAccepted(send('DROPOFF', 14, {
    vehicleId: 'taxi-1',
    rideId: 'r-learn-2',
    controlMode: 'LEARNING',
    learningEligible: true,
  }));
  objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.equal(objectives[0].progress, 5);
  assert.equal(objectives[3].progress, 1);
  // AUTO explicit DROPOFF with manual active? No, explicit mode wins unless the interval changed.
  expectAccepted(send('PICKUP', 15, { vehicleId: 'taxi-2', rideId: 'r-explicit-auto' }));
  expectAccepted(send('MANUAL_START', 16, { vehicleId: 'taxi-2' }));
  expectAccepted(send('PICKUP', 17, { vehicleId: 'taxi-2', rideId: 'r-explicit-manual' }));
  expectAccepted(send('DROPOFF', 18, { vehicleId: 'taxi-2', rideId: 'r-explicit-manual', mode: 'MANUAL' }));
  objectives = currentInstance(tracker, 'mission-dropoff-modes').objectives;
  assert.equal(objectives[0].progress, 6);
  assert.equal(objectives[2].progress, 2);
});

test('MANUAL_DROPOFFS requires a real MANUAL_START interval and CLEAN_DROPOFFS tracks per-vehicle collisions', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-manual-clean',
      windowTicks: 1000,
      incidentBudget: 50,
      objectives: [
        makeObjective({ objectiveId: 'manual', type: 'MANUAL_DROPOFFS', target: 10 }),
        makeObjective({ objectiveId: 'clean', type: 'CLEAN_DROPOFFS', target: 10 }),
        makeObjective({ objectiveId: 'clean-manual', type: 'CLEAN_DROPOFFS', target: 10, mode: 'MANUAL' }),
      ],
    })],
  });
  tracker.start({ missionId: 'mission-manual-clean' });
  const send = createSender(tracker);

  expectAccepted(send('MANUAL_START', 1, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('PICKUP', 2, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('DROPOFF', 3, { vehicleId: 'taxi-1', rideId: 'r1' }));
  let objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [1, 1, 1]);

  // Collision involving taxi-1 dirties its next dropoff only.
  expectAccepted(send('COLLISION', 4, { vehicleId: 'taxi-1' }));
  expectAccepted(send('PICKUP', 5, { vehicleId: 'taxi-1', rideId: 'r2' }));
  expectAccepted(send('DROPOFF', 6, { vehicleId: 'taxi-1', rideId: 'r2' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [2, 1, 1]);

  // After that dropoff the boundary resets; next dropoff is clean.
  expectAccepted(send('PICKUP', 7, { vehicleId: 'taxi-1', rideId: 'r3' }));
  expectAccepted(send('DROPOFF', 8, { vehicleId: 'taxi-1', rideId: 'r3' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [3, 2, 2]);

  // Collision on taxi-2 does not dirty taxi-1.
  expectAccepted(send('DROPOFF', 9, { vehicleId: 'taxi-3', rideId: 'r-other' }));
  expectAccepted(send('COLLISION', 10, { vehicleId: 'taxi-2' }));
  expectAccepted(send('PICKUP', 11, { vehicleId: 'taxi-1', rideId: 'r4' }));
  expectAccepted(send('DROPOFF', 12, { vehicleId: 'taxi-1', rideId: 'r4' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [4, 4, 3]);
  expectAccepted(send('DROPOFF', 13, { vehicleId: 'taxi-2', rideId: 'r-t2' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [4, 4, 3]);

  // Switching to MANUAL inside a ride produces MIXED: no MANUAL_DROPOFFS.
  expectAccepted(send('MANUAL_END', 14, { vehicleId: 'taxi-1' }));
  expectAccepted(send('PICKUP', 15, { vehicleId: 'taxi-4', rideId: 'r5' }));
  expectAccepted(send('MANUAL_START', 16, { vehicleId: 'taxi-4', rideId: 'r5' }));
  expectAccepted(send('DROPOFF', 17, { vehicleId: 'taxi-4', rideId: 'r5' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [4, 5, 3]);

  // Explicit MODE without a real MANUAL_START event is not a MANUAL_DROPOFF.
  expectAccepted(send('PICKUP', 18, { vehicleId: 'taxi-5', rideId: 'r6', mode: 'MANUAL' }));
  expectAccepted(send('DROPOFF', 19, { vehicleId: 'taxi-5', rideId: 'r6', mode: 'MANUAL' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [4, 6, 4]);

  // MANUAL_START before pickup without a rideId still covers the ride interval.
  expectAccepted(send('MANUAL_START', 20, { vehicleId: 'taxi-6' }));
  expectAccepted(send('PICKUP', 21, { vehicleId: 'taxi-6', rideId: 'r7' }));
  expectAccepted(send('DROPOFF', 22, { vehicleId: 'taxi-6', rideId: 'r7', zoneId: 'z1' }));
  objectives = currentInstance(tracker, 'mission-manual-clean').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [5, 7, 5]);
});

test('FULL_STOPS, LANE_CHANGES, LEADER_ACQUIRED, LEARNING_ACTIVATIONS and DISTINCT_PROFILE_VERSIONS use real event values', () => {
  const tracker = createMissionTracker({
    namespace: 'test',
    definitions: [makeDefinition({
      missionId: 'mission-all-objectives',
      windowTicks: 1000,
      objectives: [
        makeObjective({ objectiveId: 'stops', type: 'FULL_STOPS', target: 10, threshold: 1.5, zones: ['stop-z'] }),
        makeObjective({ objectiveId: 'lanes', type: 'LANE_CHANGES', target: 10 }),
        makeObjective({ objectiveId: 'leaders', type: 'LEADER_ACQUIRED', target: 10 }),
        makeObjective({ objectiveId: 'activations', type: 'LEARNING_ACTIVATIONS', target: 10 }),
        makeObjective({ objectiveId: 'distinct', type: 'DISTINCT_PROFILE_VERSIONS', target: 10 }),
        makeObjective({ objectiveId: 'distinct-zone', type: 'DISTINCT_PROFILE_VERSIONS', target: 2, zones: ['zone-a'] }),
      ],
    })],
  });
  tracker.start({ missionId: 'mission-all-objectives' });
  const send = createSender(tracker);

  expectAccepted(send('FULL_STOP', 1, { vehicleId: 'taxi-1', durationS: 1.5, zoneId: 'stop-z' }));
  expectAccepted(send('FULL_STOP', 2, { vehicleId: 'taxi-1', durationS: 1.51, zoneId: 'stop-z' }));
  expectAccepted(send('FULL_STOP', 3, { vehicleId: 'taxi-1', durationS: 5, zoneId: 'other-zone' }));
  expectAccepted(send('FULL_STOP', 4, { vehicleId: 'taxi-1', durationS: 2.4, zoneId: 'stop-z' }));
  expectAccepted(send('LANE_CHANGE_COMPLETED', 5, { vehicleId: 'taxi-1' }));
  expectAccepted(send('LANE_CHANGE_COMPLETED', 6, { vehicleId: 'taxi-1' }));
  expectAccepted(send('LEADER_ACQUIRED', 7, { vehicleId: 'taxi-1', leaderId: 'taxi-9' }));
  expectAccepted(send('PROFILE_ACTIVATE', 8, { profileVersionId: 'v1', zoneId: 'zone-a' }));
  expectAccepted(send('PROFILE_ACTIVATE', 9, { versionId: 'v1', zoneId: 'zone-a' }));
  expectAccepted(send('PROFILE_ACTIVATE', 10, { profileVersionId: 'v2', zoneId: ['zone-a'].includes('zone-a') ? 'zone-a' : 'zone-b' }));
  expectAccepted(send('PROFILE_ACTIVATE', 11, { profileVersionId: 'v3', zoneId: 'zone-b' }));

  const objectives = currentInstance(tracker, 'mission-all-objectives').objectives;
  assert.deepEqual(objectives.map((objective) => objective.progress), [2, 2, 1, 4, 3, 2]);
  assert.equal(objectives[0].completed, false);
});

/* -------------------------------------------------------------------------- */
/* Bounds: active, retained, attempts, recent event ids                       */
/* -------------------------------------------------------------------------- */

test('tracker bounds active instances to 16, retained instances to 64 and preserves per-mission attempt limits', () => {
  const definitions = [makeDefinition({ missionId: 'mission-bounds', windowTicks: 100 })];
  const tracker = createMissionTracker({ definitions });
  for (let index = 0; index < MISSION_LIMITS.maxActiveInstances; index += 1) {
    const started = tracker.start({ namespace: `ns-${index}`, missionId: 'mission-bounds' });
    assert.equal(started.ok, true, `active start ${index}: ${started.reason}`);
  }
  const overflow = tracker.start({ namespace: 'ns-overflow', missionId: 'mission-bounds' });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, MISSION_REASONS.ACTIVE_INSTANCE_LIMIT);
  assert.equal(tracker.stats().activeInstances, 16);
  tracker.reset();
  assert.equal(tracker.stats().activeInstances, 0);

  // 9 namespaces x 8 attempts = 72 instances; retained stays 64 and attempt
  // counters survive eviction so a mission cannot restart beyond attempt 8.
  const retainedTracker = createMissionTracker({ definitions });
  for (let ns = 0; ns < 9; ns += 1) {
    const namespace = `ret-${ns}`;
    for (let attempt = 1; attempt <= MISSION_LIMITS.maxAttemptsPerMission; attempt += 1) {
      let result;
      if (attempt === 1) {
        result = retainedTracker.start({ namespace, missionId: 'mission-bounds' });
      } else {
        result = retainedTracker.replay({ namespace, missionId: 'mission-bounds' });
      }
      assert.equal(result.ok, true, `ns ${ns} attempt ${attempt}: ${result.reason}`);
      const abandoned = retainedTracker.abandon({ namespace, missionId: 'mission-bounds' });
      assert.equal(abandoned.ok, true);
    }
    const exhausted = retainedTracker.replay({ namespace, missionId: 'mission-bounds' });
    assert.equal(exhausted.reason, MISSION_REASONS.ATTEMPT_LIMIT);
  }
  const stats = retainedTracker.stats();
  assert.equal(stats.retainedInstances, 64);
  assert.equal(stats.counters.instanceEvictions, 8);
  assert.equal(stats.attemptCounters, 9);
  // ns-0 instances were evicted, but its attempt counter still blocks restart.
  assert.equal(retainedTracker.start({ namespace: 'ret-0', missionId: 'mission-bounds' }).reason, MISSION_REASONS.ATTEMPT_LIMIT);
  assert.equal(retainedTracker.listInstances({ namespace: 'ret-0' }).length, 0);
  assert.equal(retainedTracker.listInstances({ namespace: 'ret-8' }).length, 8);
});

test('each active instance retains at most 16 recent event IDs', () => {
  const tracker = makeTrackerWithObjective(makeObjective({ target: 1000 }));
  const send = createSender(tracker);
  for (let index = 0; index < 20; index += 1) {
    expectAccepted(send('SIGNAL_CHANGED', index, {}, { eventId: `sig-${index}` }));
  }
  const instance = currentInstance(tracker);
  assert.equal(instance.recentEventIds.length, 16);
  assert.deepEqual(instance.recentEventIds, Array.from({ length: 16 }, (_, i) => `sig-${i + 4}`));
  assert.equal(Object.isFrozen(instance.recentEventIds), true);
});

/* -------------------------------------------------------------------------- */
/* Snapshot and verified restore                                              */
/* -------------------------------------------------------------------------- */

function buildSnapshotScenario() {
  const definitions = [
    makeDefinition({
      missionId: 'mission-a',
      definitionVersion: 3,
      windowTicks: 1000,
      incidentBudget: 5,
      replay: { profileSource: 'SNAPSHOT', snapshotId: 'snap-a', scenarioId: 'scenario-a' },
      prerequisites: ['mission-b'],
      objectives: [
        makeObjective({ objectiveId: 'any-drop', type: 'DROPOFFS', target: 5 }),
        makeObjective({ objectiveId: 'manual-drop', type: 'MANUAL_DROPOFFS', target: 5 }),
        makeObjective({ objectiveId: 'clean-drop', type: 'CLEAN_DROPOFFS', target: 5 }),
        makeObjective({ objectiveId: 'activations', type: 'LEARNING_ACTIVATIONS', target: 5 }),
        makeObjective({ objectiveId: 'distinct', type: 'DISTINCT_PROFILE_VERSIONS', target: 5 }),
        makeObjective({ objectiveId: 'stops', type: 'FULL_STOPS', target: 5, threshold: 1.5 }),
        makeObjective({ objectiveId: 'lanes', type: 'LANE_CHANGES', target: 5 }),
        makeObjective({ objectiveId: 'leaders', type: 'LEADER_ACQUIRED', target: 5 }),
      ],
    }),
    makeDefinition({
      missionId: 'mission-b',
      definitionVersion: 1,
      windowTicks: 1000,
      incidentBudget: 2,
      objectives: [makeObjective({ objectiveId: 'b-drop', type: 'DROPOFFS', target: 3 })],
    }),
  ];
  const tracker = createMissionTracker({ namespace: 'campaign', definitions });
  tracker.start({ missionId: 'mission-a' });
  const send = createSender(tracker);
  expectAccepted(send('MANUAL_START', 1, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('PICKUP', 2, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('DROPOFF', 3, { vehicleId: 'taxi-1', rideId: 'r1', zoneId: 'z1' }));
  expectAccepted(send('COLLISION', 4, { vehicleId: 'taxi-1' }));
  expectAccepted(send('PICKUP', 5, { vehicleId: 'taxi-1', rideId: 'r2' }));
  expectAccepted(send('PROFILE_ACTIVATE', 6, { profileVersionId: 'pv-1' }));
  expectAccepted(send('PROFILE_ACTIVATE', 7, { versionId: 'pv-2' }));
  expectAccepted(send('FULL_STOP', 8, { vehicleId: 'taxi-1', durationS: 2 }));
  expectAccepted(send('LANE_CHANGE_COMPLETED', 9, { vehicleId: 'taxi-1' }));
  expectAccepted(send('LEADER_ACQUIRED', 10, { vehicleId: 'taxi-1' }));
  expectAccepted(send('COLLISION', 11, { vehicleId: 'taxi-2' }));
  // Start a second mission attempt 1 and abandon it, then replay attempt 2.
  tracker.start({ missionId: 'mission-b' });
  expectAccepted(send('DROPOFF', 12, { vehicleId: 'taxi-9', rideId: 'rb-1' }));
  tracker.abandon({ missionId: 'mission-b' });
  tracker.advance(13);
  tracker.replay({ missionId: 'mission-b' });
  // Reward registry entry plus mid-ride state for continuation checks.
  tracker.grantReward({
    namespace: 'campaign',
    missionId: 'mission-a',
    definitionVersion: 3,
    rewardId: 'xp-1',
    tick: 13,
  });
  tracker.advance(20);
  return { tracker, definitions };
}

test('snapshot/restore round-trips canonically, preserves registries and continues deterministically', () => {
  const { tracker, definitions } = buildSnapshotScenario();
  const snapshot = tracker.snapshot();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(snapshot.version, MISSIONS_VERSION);
  assert.equal(snapshot.schemaVersion, MISSIONS_SCHEMA_VERSION);
  assert.equal(snapshot.kind, 'mission-tracker-snapshot');
  assert.equal(snapshot.tickHz, 120);
  assert.equal(snapshot.tick, 20);
  assert.equal(snapshot.catalogDigest, tracker.catalogDigest);
  assert.equal(snapshot.instances.length, 3);

  const validated = validateMissionSnapshot(snapshot, { definitions });
  assert.equal(validated.ok, true);
  assertCanonicalEqual(validated.snapshot, snapshot);

  const fresh = createMissionTracker({ namespace: 'campaign', definitions });
  const restored = fresh.restore(snapshot);
  assert.equal(restored.ok, true, `restore failed: ${restored.reason}`);
  assert.equal(restored.restored, true);
  assert.equal(restored.tick, 20);
  assert.equal(restored.instances, 3);
  assert.equal(restored.eventIdentities, snapshot.eventRegistry.length);
  assert.equal(restored.rewardIdentities, 1);
  assertCanonicalEqual(fresh.snapshot(), snapshot);

  // Duplicate event and reward registries survive restore.
  const earlier = snapshot.eventRegistry[0];
  assert.ok(earlier);
  const priorInstance = currentInstance(fresh, 'mission-a');
  assert.equal(priorInstance.attempt, 1);
  const progressBeforeDuplicate = priorInstance.objectives.map((objective) => objective.progress);
  const duplicate = fresh.ingestEvent(makeEvent(earlier.type, earlier.tick, {
    vehicleId: 'taxi-1',
    rideId: 'r1',
  }, { eventId: earlier.eventId }));
  // Reconstructed payload matches the original MANUAL_START event.
  assert.equal(duplicate.status, MISSION_EVENT_STATUS.DUPLICATE);
  assert.equal(duplicate.reason, MISSION_REASONS.DUPLICATE);
  assert.deepEqual(currentInstance(fresh, 'mission-a').objectives.map((objective) => objective.progress), progressBeforeDuplicate);
  const duplicateReward = fresh.grantReward({
    namespace: 'campaign',
    missionId: 'mission-a',
    definitionVersion: 3,
    rewardId: 'xp-1',
  });
  assert.equal(duplicateReward.duplicate, true);
  assert.equal(duplicateReward.granted, false);
  // Apply the same duplicate deliveries to the original so counters match.
  const originalDuplicateEvent = tracker.ingestEvent(makeEvent(earlier.type, earlier.tick, {
    vehicleId: 'taxi-1',
    rideId: 'r1',
  }, { eventId: earlier.eventId }));
  assert.equal(originalDuplicateEvent.status, MISSION_EVENT_STATUS.DUPLICATE);
  assert.equal(tracker.grantReward({
    namespace: 'campaign',
    missionId: 'mission-a',
    definitionVersion: 3,
    rewardId: 'xp-1',
  }).duplicate, true);
  assertCanonicalEqual(fresh.snapshot(), tracker.snapshot());

  // Continue both trackers from the same facts and compare canonical state.
  const advanceBoth = (target, fn) => {
    tracker.advance(target);
    fresh.advance(target);
    fn(tracker, createSender(tracker));
    fn(fresh, createSender(fresh));
  };
  advanceBoth(21, (tr, send) => {
    expectAccepted(send('DROPOFF', 21, { vehicleId: 'taxi-1', rideId: 'r2' }, { eventId: 'continue-1' }));
  });
  const original = tracker.snapshot();
  const restoredState = fresh.snapshot();
  // Duplicate deliveries did not alter fresh state, so snapshots match.
  assertCanonicalEqual(restoredState, original);
  tracker.advance(3000);
  fresh.advance(3000);
  assertCanonicalEqual(fresh.snapshot(), tracker.snapshot());

  // Snapshot from a tracker with a reset and registries preserved still round-trips.
  const resetTracker = createMissionTracker({ namespace: 'campaign', definitions });
  resetTracker.restore(snapshot);
  resetTracker.advance(25);
  resetTracker.reset();
  const resetSnap = resetTracker.snapshot();
  const restoredReset = createMissionTracker({ namespace: 'campaign', definitions });
  assert.equal(restoredReset.restore(resetSnap).ok, true);
  assertCanonicalEqual(restoredReset.snapshot(), resetSnap);
});

test('snapshot/restore preserves mid-ride manual state and collision dirtiness', () => {
  const definitions = [makeDefinition({
    missionId: 'mission-mid',
    windowTicks: 500,
    incidentBudget: 5,
    objectives: [
      makeObjective({ objectiveId: 'manual', type: 'MANUAL_DROPOFFS', target: 5 }),
      makeObjective({ objectiveId: 'clean', type: 'CLEAN_DROPOFFS', target: 5 }),
    ],
  })];
  const tracker = createMissionTracker({ namespace: 'campaign', definitions });
  tracker.start({ missionId: 'mission-mid' });
  const send = createSender(tracker);
  expectAccepted(send('MANUAL_START', 1, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('PICKUP', 2, { vehicleId: 'taxi-1', rideId: 'r1' }));
  expectAccepted(send('COLLISION', 3, { vehicleId: 'taxi-1' }));
  const snapshot = tracker.snapshot();

  const restored = createMissionTracker({ namespace: 'campaign', definitions });
  assert.equal(restored.restore(snapshot).ok, true);
  const restoredSend = createSender(restored);
  expectAccepted(restoredSend('DROPOFF', 4, { vehicleId: 'taxi-1', rideId: 'r1' }));
  const instance = currentInstance(restored, 'mission-mid');
  // Manual interval restored => MANUAL_DROPOFFS counts; collision dirtiness restored => CLEAN does not.
  assert.equal(instance.objectives[0].progress, 1);
  assert.equal(instance.objectives[1].progress, 0);
});

test('verified restore rejects forged, skipped, stale and mismatched snapshots atomically', () => {
  const { tracker, definitions } = buildSnapshotScenario();
  const valid = tracker.snapshot();
  const clone = () => canonicalClone(valid);

  const expectRejected = (label, forged, expectedReasons, mutateTracker = null) => {
    const errors = Array.isArray(expectedReasons) ? expectedReasons : [expectedReasons];
    const fresh = createMissionTracker({ namespace: 'campaign', definitions });
    assert.equal(fresh.restore(valid).ok, true);
    const before = fresh.snapshot();
    if (mutateTracker) mutateTracker(fresh);
    const stateBefore = fresh.snapshot();
    const result = fresh.restore(forged);
    assert.equal(result.ok, false, `${label} should be rejected`);
    assert.equal(result.restored, false, `${label} restored flag`);
    assert.ok(errors.includes(result.reason), `${label} reason ${result.reason} not in ${errors.join(',')}`);
    assertCanonicalEqual(fresh.snapshot(), stateBefore, `${label} must not mutate tracker`);
    if (mutateTracker) {
      // Only sanity: before snapshot was taken after mutation.
      assert.ok(before);
    }
    const pure = validateMissionSnapshot(forged, { definitions });
    assert.equal(pure.ok, false, `${label} pure validator rejects`);
    assert.ok(errors.includes(pure.reason), `${label} pure reason ${pure.reason}`);
  };

  // Identity forgery.
  {
    const forged = clone();
    forged.instances[0].instanceId = `${forged.instances[0].instanceId.slice(0, -1)}0`;
    expectRejected('forged instanceId', forged, MISSION_REASONS.IDENTITY_MISMATCH);
  }
  // Forged namespace mismatch with identity.
  {
    const forged = clone();
    forged.instances[0].namespace = 'other-ns';
    expectRejected('forged namespace', forged, MISSION_REASONS.IDENTITY_MISMATCH);
  }
  // Definition version mismatch.
  {
    const forged = clone();
    forged.instances[0].definitionVersion = 2;
    expectRejected('forged definition version', forged, MISSION_REASONS.DEFINITION_VERSION_MISMATCH);
  }
  // Catalog digest mismatch.
  {
    const forged = clone();
    forged.catalogDigest = '0'.repeat(16);
    expectRejected('catalog digest mismatch', forged, MISSION_REASONS.CATALOG_MISMATCH);
  }
  // Skipped attempt visible between retained attempts.
  {
    const forged = clone();
    const missionBInstances = forged.instances.filter((entry) => entry.missionId === 'mission-b');
    assert.equal(missionBInstances.length, 2);
    const latest = missionBInstances[1];
    latest.attempt = 4;
    latest.instanceId = missionInstanceId(latest.namespace, latest.missionId, 4);
    const counter = forged.attemptCounters.find((entry) => entry.missionId === 'mission-b');
    counter.attempts = 4;
    expectRejected('skipped attempt', forged, MISSION_REASONS.SKIPPED_ATTEMPT);
  }
  // Attempt counter mismatch.
  {
    const forged = clone();
    const counter = forged.attemptCounters.find((entry) => entry.missionId === 'mission-b');
    counter.attempts = 1;
    expectRejected('attempt counter mismatch', forged, MISSION_REASONS.SKIPPED_ATTEMPT);
  }
  // Attempt beyond 8 (missionInstanceId refuses 9 as well).
  assert.throws(() => missionInstanceId('campaign', 'mission-a', 9), RangeError);
  {
    const forged = clone();
    const latest = forged.instances.find((entry) => entry.missionId === 'mission-a');
    latest.attempt = 9;
    expectRejected('attempt over limit', forged, MISSION_REASONS.ATTEMPT_LIMIT);
  }
  // Old snapshot tick relative to recorded instance/event ticks.
  {
    const forged = clone();
    forged.tick = 5;
    expectRejected('snapshot tick older than state', forged, [MISSION_REASONS.STALE_TICK, MISSION_REASONS.INVALID_SNAPSHOT]);
  }
  // Restoring an old snapshot into a tracker already advanced beyond it.
  {
    const oldSnapshot = tracker.snapshot();
    const fresh = createMissionTracker({ namespace: 'campaign', definitions });
    fresh.advance(30);
    const result = fresh.restore(oldSnapshot);
    assert.equal(result.ok, false);
    assert.equal(result.reason, MISSION_REASONS.STALE_TICK);
    assert.equal(fresh.tick, 30);
    assert.equal(fresh.stats().retainedInstances, 0);
  }
  // Active instance whose deadline already passed at snapshot tick.
  {
    const forged = clone();
    forged.instances[0].startedTick = 0;
    forged.instances[0].deadlineTick = 1000;
    forged.tick = 1001;
    expectRejected('expired active instance', forged, [MISSION_REASONS.STALE_TICK, MISSION_REASONS.INVALID_SNAPSHOT]);
  }
  // Objective progress/completion forgery.
  {
    const forged = clone();
    const objective = forged.instances[0].objectives[0];
    objective.progress = objective.target + 1;
    expectRejected('objective progress over target', forged, MISSION_REASONS.OBJECTIVE_MISMATCH);
  }
  {
    const forged = clone();
    const objective = forged.instances[0].objectives[0];
    objective.completed = !objective.completed;
    expectRejected('objective completion mismatch', forged, MISSION_REASONS.OBJECTIVE_MISMATCH);
  }
  {
    const forged = clone();
    forged.instances[0].objectives[0].target = 99;
    expectRejected('objective target mismatch', forged, MISSION_REASONS.OBJECTIVE_MISMATCH);
  }
  // Distinct profile versions progress must match its recorded list.
  {
    const forged = clone();
    const distinct = forged.instances[0].objectives.find((objective) => objective.type === 'DISTINCT_PROFILE_VERSIONS');
    distinct.versionIds.pop();
    expectRejected('distinct version list mismatch', forged, MISSION_REASONS.OBJECTIVE_MISMATCH);
  }
  // Failure/state consistency.
  {
    const forged = clone();
    const missionA = forged.instances.find((entry) => entry.missionId === 'mission-a');
    missionA.state = MISSION_STATES.COMPLETED;
    missionA.closedTick = 10;
    expectRejected('incomplete completed state', forged, [MISSION_REASONS.OBJECTIVE_MISMATCH, MISSION_REASONS.INVALID_SNAPSHOT]);
  }
  {
    const forged = clone();
    const missionA = forged.instances.find((entry) => entry.missionId === 'mission-a');
    missionA.state = MISSION_STATES.FAILED;
    missionA.failureReason = MISSION_FAILURE_REASONS.EVALUATION_WINDOW_EXPIRED;
    missionA.closedTick = 1001;
    expectRejected('expired failure tick mismatch', forged, [MISSION_REASONS.INVALID_SNAPSHOT, MISSION_REASONS.STALE_TICK]);
  }
  // Reward identity forgery and stale reward tick.
  {
    const forged = clone();
    forged.rewardRegistry[0].rewardId = 'other';
    expectRejected('reward identity forgery', forged, MISSION_REASONS.IDENTITY_MISMATCH);
  }
  {
    const forged = clone();
    forged.rewardRegistry[0].grantedTick = 999;
    expectRejected('reward tick beyond snapshot', forged, [MISSION_REASONS.INVALID_SNAPSHOT, MISSION_REASONS.STALE_TICK]);
  }
  // Event registry forgery: invalid fingerprint and duplicate identity.
  {
    const forged = clone();
    forged.eventRegistry[0].fingerprint = 'xyz';
    expectRejected('event fingerprint forgery', forged, MISSION_REASONS.INVALID_SNAPSHOT);
  }
  {
    const forged = clone();
    forged.eventRegistry[1].eventId = forged.eventRegistry[0].eventId;
    expectRejected('duplicate event identity', forged, MISSION_REASONS.IDENTITY_MISMATCH);
  }
  {
    const forged = clone();
    forged.eventRegistry[0].tick = 15;
    expectRejected('out-of-order event registry ticks', forged, [MISSION_REASONS.STALE_TICK, MISSION_REASONS.INVALID_SNAPSHOT]);
  }
  // Malformed snapshots.
  {
    const forged = clone();
    forged.extra = true;
    expectRejected('unknown snapshot field', forged, MISSION_REASONS.INVALID_SNAPSHOT);
  }
  expectRejected('non-plain snapshot', [], MISSION_REASONS.INVALID_SNAPSHOT);
  expectRejected('missing snapshot field', (() => { const f = clone(); delete f.counters; return f; })(), MISSION_REASONS.INVALID_SNAPSHOT);
  expectRejected('wrong version', (() => { const f = clone(); f.version = 'other'; return f; })(), MISSION_REASONS.INVALID_SNAPSHOT);
  expectRejected('wrong tick hz', (() => { const f = clone(); f.tickHz = 60; return f; })(), MISSION_REASONS.INVALID_SNAPSHOT);
  expectRejected('invalid counters', (() => { const f = clone(); f.counters.eventsAccepted = -1; return f; })(), MISSION_REASONS.INVALID_SNAPSHOT);
  expectRejected('active instance limit', (() => {
    const f = clone();
    // Adding >16 watched active entries without identities is rejected structurally.
    while (f.instances.length < 65) {
      f.instances.push(canonicalClone(f.instances[0]));
    }
    return f;
  })(), MISSION_REASONS.RETAINED_INSTANCE_LIMIT);

  // Different catalog with a new definition version rejects the old snapshot.
  const newerDefinitions = [
    {
      ...definitions[0],
      definitionVersion: 4,
      objectives: canonicalClone(definitions[0].objectives),
    },
    canonicalClone(definitions[1]),
  ];
  const newer = createMissionTracker({ namespace: 'campaign', definitions: newerDefinitions });
  const catalogResult = newer.restore(valid);
  assert.equal(catalogResult.ok, false);
  assert.equal(catalogResult.reason, MISSION_REASONS.CATALOG_MISMATCH);
  assert.equal(newer.stats().retainedInstances, 0);
  assert.equal(newer.stats().eventRegistryEntries, 0);

  // Pure validator option validation.
  assert.equal(validateMissionSnapshot(valid, {}).reason, MISSION_REASONS.INVALID_OPTIONS);
  assert.equal(validateMissionSnapshot(valid, { definitions, tick: -1 }).reason, MISSION_REASONS.INVALID_OPTIONS);
  assert.equal(validateMissionSnapshot(valid, { definitions, tick: 30 }).reason, MISSION_REASONS.STALE_TICK);
});

/* -------------------------------------------------------------------------- */
/* Determinism and source purity                                              */
/* -------------------------------------------------------------------------- */

test('identical event streams produce byte-identical tracker snapshots across fixtures', () => {
  const runScenario = () => {
    const fixture = createFixture({ seed: 'missions-328', data: { events: [] } });
    const definitions = [makeDefinition({
      missionId: 'mission-det',
      windowTicks: 600,
      incidentBudget: 4,
      objectives: [
        makeObjective({ objectiveId: 'drop', type: 'DROPOFFS', target: 4 }),
        makeObjective({ objectiveId: 'manual', type: 'MANUAL_DROPOFFS', target: 2 }),
        makeObjective({ objectiveId: 'clean', type: 'CLEAN_DROPOFFS', target: 4 }),
        makeObjective({ objectiveId: 'distinct', type: 'DISTINCT_PROFILE_VERSIONS', target: 3 }),
      ],
    })];
    const tracker = createMissionTracker({ namespace: 'det', definitions });
    tracker.start({ missionId: 'mission-det' });
    let counter = 0;
    const ingest = (type, tick, payload) => {
      tracker.advance(tick);
      const result = tracker.ingestEvent(makeEvent(type, tick, payload, { eventId: `det-${++counter}` }));
      assert.equal(result.ok, true, `det event failed: ${result.reason}`);
    };
    fixture.advance(120, ({ tick, rng }) => {
      if (tick === 0) ingest('MANUAL_START', 0, { vehicleId: 'taxi-1', rideId: 'rd-1' });
      if (tick === 2) ingest('PICKUP', 2, { vehicleId: 'taxi-1', rideId: 'rd-1' });
      if (tick === 12) ingest('DROPOFF', 12, { vehicleId: 'taxi-1', rideId: 'rd-1' });
      if (tick === 20 && rng.bool(0.5)) ingest('PROFILE_ACTIVATE', 20, { profileVersionId: 'pv-1' });
      if (tick === 30) ingest('COLLISION', 30, { vehicleId: 'taxi-1' });
      if (tick === 40) ingest('PICKUP', 40, { vehicleId: 'taxi-1', rideId: 'rd-2' });
      if (tick === 50) ingest('DROPOFF', 50, { vehicleId: 'taxi-1', rideId: 'rd-2' });
      if (tick === 60) ingest('PROFILE_ACTIVATE', 60, { versionId: 'pv-2' });
      if (tick === 70) ingest('FULL_STOP', 70, { vehicleId: 'taxi-1', durationS: 1.6 });
    });
    tracker.grantReward({
      namespace: 'det',
      missionId: 'mission-det',
      definitionVersion: 1,
      rewardId: 'xp-1',
    });
    return tracker.snapshot();
  };
  const first = runScenario();
  const second = runScenario();
  assertCanonicalEqual(first, second);
  assert.equal(canonicalJSON(first), canonicalJSON(second));
});

test('mission tracker source is pure: no DOM, renderer, wall clock, timers or unseeded randomness', async () => {
  const source = await readFile(new URL('../src/sim/missions.js', import.meta.url), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bDate\b/,
    /\bperformance\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\brequestAnimationFrame\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /Math\.random/,
    /\bTHREE\b/,
    /\blocalStorage\b/,
  ]) {
    assert.equal(pattern.test(code), false, `source must not contain ${pattern}`);
  }
  const importPaths = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths, ['./events.js']);
  // No HUD/renderer/score input shape is part of the public reason vocabulary.
  assert.equal('SCORE' in MISSION_OBJECTIVE_TYPES, false);
  assert.equal('HUD' in MISSION_OBJECTIVE_TYPES, false);
});
