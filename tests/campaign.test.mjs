/**
 * Deterministic tests for PBI 332: 8-stage campaign catalog, specialised gate
 * integration, idempotent rewards, verified snapshots/journal, and the separate
 * 5-step tutorial. No DOM, wall clock, timers or unseeded randomness; all facts
 * use explicit 120 Hz ticks and real evaluator/store fixtures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMPAIGN_ALL_DEFINITIONS,
  CAMPAIGN_CATALOG,
  CAMPAIGN_COMFORT_DEFINITION,
  CAMPAIGN_COMFORT_MISSION_ID,
  CAMPAIGN_COMFORT_NAMESPACE,
  CAMPAIGN_DEFINITIONS,
  CAMPAIGN_EVALUATOR_SCHEMAS,
  CAMPAIGN_GATE_KINDS,
  CAMPAIGN_INSPECTION_TARGETS,
  CAMPAIGN_JOURNAL_LIMIT,
  CAMPAIGN_MISSION_IDS,
  CAMPAIGN_NAMESPACE,
  CAMPAIGN_REASONS,
  CAMPAIGN_STAGE_COUNT,
  CAMPAIGN_STAGES,
  LEARNING_DEMONSTRATION_SCHEMA,
  LEARNING_DEMONSTRATION_STATES,
  createCampaign,
  createCampaignCatalog,
  evaluateLearningDemonstration,
  learningDemonstrationGate,
} from '../src/sim/campaign.js';
import {
  TUTORIAL_COMPLETED_BY,
  TUTORIAL_ID,
  TUTORIAL_LIMITS,
  TUTORIAL_NAMESPACE,
  TUTORIAL_REASONS,
  TUTORIAL_STATES,
  TUTORIAL_STEPS,
  TUTORIAL_STEP_STATUSES,
  createTutorial,
  tutorialInstanceId,
  validateTutorialSnapshot,
} from '../src/sim/tutorial.js';
import * as tutorialModule from '../src/sim/tutorial.js';
import {
  MISSION_STATES,
  missionRewardId,
  validateMissionDefinition,
} from '../src/sim/missions.js';
import {
  MISSION_REWARD_TYPES,
  XP_MICRO_PER_XP,
  createMissionRewards,
  createPlayerProgress,
} from '../src/sim/progress.js';
import { V1_PARAMETER_KEYS, getParameter } from '../src/sim/parameters.js';
import {
  createProfileStore,
  validateProfileDelta,
} from '../src/sim/profiles.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import { OUTCOME_BY_KIND } from '../src/sim/opportunities.js';
import {
  COMFORT_OBJECTIVE_STATES,
  evaluateComfortObjective,
} from '../src/sim/missions/comfort-objective.js';
import {
  FOLLOW_AUTHORED_SCENARIOS,
  FOLLOW_OBJECTIVE_STATES,
  evaluateFollowObjective,
} from '../src/sim/missions/follow-objective.js';
import {
  SIGNALS_OBJECTIVE_STATES,
  evaluateSignalsObjective,
} from '../src/sim/missions/signals-objective.js';
import {
  CITY_OBJECTIVE_SCHEMA,
  evaluateCityObjective,
} from '../src/sim/missions/city-objective.js';
import {
  HABIT_MISSION_ID,
  evaluateHabitObjective,
} from '../src/sim/missions/habit-objective.js';
import {
  FLEET_OBJECTIVE_SCHEMA,
  createFleetChallengeBriefing,
  evaluateFleetChallenge,
} from '../src/sim/missions/fleet-challenge-objective.js';
import {
  EVALUATOR_SIDE_EFFECTS,
} from '../src/sim/missions/common.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Shared builders                                                            */
/* -------------------------------------------------------------------------- */

const ENGINE_VERSION = 'engine:332-test';
const PROFILE_ID = 'profile:academy:332';
const HABIT_KEY = 'following_time_headway';

function assertFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  for (const key of Object.keys(value)) assertFrozen(value[key], seen);
}

function buildEvent(type, tick, payload, eventId, overrides = {}) {
  return {
    version: 1,
    eventId,
    type,
    tick,
    sessionId: 'session:332',
    worldEpoch: 0,
    learningEpoch: 0,
    entities: [],
    payload,
    ...overrides,
  };
}

function advanceTo(campaign, tick) {
  const result = campaign.advance(tick);
  assert.equal(result.ok, true, `advance(${tick}) refused: ${result.reason}`);
  return result;
}

function sendEvent(campaign, tick, type, payload, eventId) {
  advanceTo(campaign, tick);
  const result = campaign.ingestEvent(buildEvent(type, tick, payload, eventId));
  assert.equal(result.ok, true, `event ${type} refused: ${result.reason}`);
  return result;
}

function makeClock(tick = 0) {
  return { tick };
}

function stepClock(campaign, ref, delta = 10) {
  ref.tick += delta;
  advanceTo(campaign, ref.tick);
  return ref.tick;
}

function startStage(campaign, index) {
  const result = campaign.start({ missionId: CAMPAIGN_MISSION_IDS[index] });
  assert.equal(result.ok, true, `start stage ${index + 1} refused: ${result.reason}`);
  return result;
}

function completeStage1(campaign, ref, options = {}) {
  const taxiId = options.taxiId ?? 'taxi:332:1';
  const rideId = options.rideId ?? 'ride:332:s1';
  const prefix = options.prefix ?? 's1';
  const start = campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0] });
  assert.equal(start.ok, true, `stage1 start refused: ${start.reason}`);
  const selectTick = stepClock(campaign, ref, 10);
  const selected = campaign.observeTaxiSelection({ vehicleId: taxiId, driverKind: 'TAXI', tick: selectTick });
  assert.equal(selected.ok, true, `taxi selection refused: ${selected.reason}`);
  sendEvent(campaign, stepClock(campaign, ref), 'MANUAL_START', { vehicleId: taxiId, rideId }, `${prefix}:manual:${rideId}`);
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: taxiId, rideId }, `${prefix}:pickup:${rideId}`);
  const drop = sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: taxiId, rideId }, `${prefix}:drop:${rideId}`);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED', 'stage 1 must complete on real facts');
  return { start, drop, selectTick };
}

function validProofInput(overrides = {}) {
  return {
    segment: {
      segmentId: 'segment:learning:1',
      controlMode: 'LEARNING',
      learningEligible: true,
      state: 'CLOSED',
      closeReason: 'NORMAL',
      startedTick: 100,
      closedTick: 200,
      profileId: 'profile:332',
      baseVersionId: 'pv-1',
      ...(overrides.segment ?? {}),
    },
    delta: {
      status: 'JUSTIFIED',
      profileId: 'profile:332',
      baseVersionId: 'pv-1',
      versionId: 'pv-2',
      changes: [{
        key: 'following_time_headway',
        unit: 's',
        oldValue: 1.8,
        newValue: 2.1,
        evidenceCount: 4,
      }],
      ...(overrides.delta ?? {}),
    },
    publication: {
      status: 'PUBLISHED',
      versionId: 'pv-2',
      publishedTick: 260,
      ...(overrides.publication ?? {}),
    },
    activation: {
      status: 'APPLIED',
      versionId: 'pv-2',
      appliedTick: 300,
      vehiclesUpdated: 64,
      ...(overrides.activation ?? {}),
    },
  };
}

function completeStage2(campaign, ref, options = {}) {
  const prefix = options.prefix ?? 's2';
  const versionId = options.versionId ?? 'pv-2';
  const start = campaign.start({ missionId: CAMPAIGN_MISSION_IDS[1] });
  assert.equal(start.ok, true, `stage2 start refused: ${start.reason}`);
  const startedTick = start.instance.startedTick;
  const closedTick = stepClock(campaign, ref);
  const publishedTick = stepClock(campaign, ref);
  const appliedTick = stepClock(campaign, ref);
  const proof = evaluateLearningDemonstration(validProofInput({
    segment: {
      startedTick,
      closedTick,
      baseVersionId: 'pv-1',
      profileId: 'profile:332',
    },
    delta: {
      profileId: 'profile:332',
      baseVersionId: 'pv-1',
      versionId,
      changes: [{
        key: 'following_time_headway',
        unit: 's',
        oldValue: 1.8,
        newValue: 2.1,
        evidenceCount: 4,
      }],
    },
    publication: { status: 'PUBLISHED', versionId, publishedTick },
    activation: { status: 'APPLIED', versionId, appliedTick, vehiclesUpdated: 64 },
  }));
  assert.equal(proof.ok, true, `proof refused: ${proof.reason}`);
  assert.equal(proof.gate, 'PROGRESS');
  const submitTick = stepClock(campaign, ref);
  const submit = campaign.submitEvaluation({ missionId: CAMPAIGN_MISSION_IDS[1], result: proof, tick: submitTick });
  assert.equal(submit.ok, true, `stage2 evaluation refused: ${submit.reason}`);
  return { start, proof, submit };
}

function finishStage2Activation(campaign, ref, versionId = 'pv-2', prefix = 's2') {
  const result = sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: versionId }, `${prefix}:activate:${versionId}`);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ACCEPTED');
  assert.equal(result.settlements.length, 1, 'matching activation event must settle stage 2');
}

function makeProfile(profileId, overrides = {}, versionId = `${profileId}-v1`) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId,
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function followInput(overridesA = {}, overridesB = {}) {
  const observations = FOLLOW_AUTHORED_SCENARIOS.map((scenario) => ({ scenarioId: scenario.scenarioId }));
  return {
    profiles: [
      { profileId: 'profile:a', profile: makeProfile('profile:a', overridesA), observations },
      { profileId: 'profile:b', profile: makeProfile('profile:b', overridesB), observations },
    ],
  };
}

function followSeparatedResult() {
  return evaluateFollowObjective(followInput({}, { following_time_headway: 2.4 }));
}

function followIdenticalResult() {
  return evaluateFollowObjective(followInput());
}

function comfortSegment(overrides = {}) {
  const samples = overrides.samples ?? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((speedMps, index) => ({
    tick: index * 120,
    speedMps,
  }));
  return {
    segmentId: overrides.segmentId ?? 'segment:comfort:1',
    rideId: overrides.rideId ?? 'ride:comfort:1',
    ridePhase: overrides.ridePhase ?? 'TO_DROPOFF',
    controlMode: overrides.controlMode ?? 'AUTO',
    learningEligible: overrides.learningEligible ?? false,
    startTick: overrides.startTick ?? 0,
    endTick: overrides.endTick ?? samples[samples.length - 1].tick,
    samples,
  };
}

function comfortPassedResult(overrides = {}) {
  return evaluateComfortObjective({ segments: [comfortSegment(overrides)] });
}

function comfortFailedResult() {
  const speeds = [0, 3, 6, 9, 12, 15, 18, 21, 24];
  return evaluateComfortObjective({
    segments: [comfortSegment({
      samples: speeds.map((speedMps, index) => ({ tick: index * 120, speedMps })),
    })],
  });
}

const OUTCOME_CLASSIFICATION = {
  HELD: { success: true, violation: false },
  CROSSED: { success: false, violation: true },
  RELEASED: { success: true, violation: false },
  STOPPED: { success: true, violation: false },
  CROSSED_WITHOUT_STOP: { success: false, violation: true },
  ROLLED_STOP: { success: false, violation: true },
  BLOCKED_GREEN: { success: true, violation: false },
  MISSED_GREEN: { success: false, violation: false },
  TRAFFIC_STOP: { success: false, violation: false },
};

const SIGNALS_BASE = Object.freeze({
  sessionId: 'session:332',
  worldEpoch: 2,
  vehicleId: 'vehicle:332',
  incarnation: 1,
  segmentId: 'segment:332',
});

function makeOpportunity(overrides = {}) {
  const kind = overrides.kind ?? 'STOP';
  const outcome = overrides.outcome ?? 'STOPPED';
  const classification = OUTCOME_CLASSIFICATION[outcome];
  return {
    version: 1,
    opportunityId: overrides.opportunityId ?? 'opp:stop:1',
    occurrence: 0,
    kind,
    ...SIGNALS_BASE,
    learningEligible: true,
    segments: [{ segmentId: SIGNALS_BASE.segmentId }],
    state: 'RESOLVED',
    outcome,
    outcomeClass: classification.success ? 'SUCCESS' : 'FAILURE',
    outcomeSuccess: classification.success,
    outcomeViolation: classification.violation,
    outcomeTick: 240,
    truncationReason: null,
    truncatedTick: null,
    openTick: 0,
    firstSeenTick: 0,
    lastSeenTick: 240,
    observationCount: 1,
    identityCodeUnits: 64,
    segmentOverflowCount: 0,
  };
}

function makeWindow(opportunity, overrides = {}) {
  return {
    version: 1,
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    ...SIGNALS_BASE,
    segmentMode: 'LEARNING',
    learningEligible: true,
    label: 'FREE_TRAFFIC',
    class: 'ELIGIBLE',
    cause: overrides.cause ?? 'NO_CONSTRAINT',
    precedence: 1,
    observability: { observable: true, reason: 'CONTROLLED_FIXTURE' },
    firstSeenTick: 0,
    lastSeenTick: 240,
    observationCount: 1,
    reactionWindowOpened: true,
    reactionOpenedTick: null,
    reactionSample: null,
    preferenceUsable: false,
    reclassifications: 0,
    reactionRefusalCount: 0,
    lastReactionRefusal: null,
    identityCodeUnits: 64,
  };
}

function signalsPassedResult() {
  const oppA = makeOpportunity({ opportunityId: 'opp:stop:332:1', outcome: 'STOPPED' });
  const oppB = makeOpportunity({ opportunityId: 'opp:stop:332:2', outcome: 'STOPPED' });
  const episodeA = { opportunity: oppA, window: makeWindow(oppA), stopCause: 'STOP_LINE' };
  const episodeB = { opportunity: oppB, window: makeWindow(oppB), stopCause: 'STOP_LINE' };
  return evaluateSignalsObjective({
    episodes: [episodeA, episodeB],
    fullStops: [
      { eventId: 'full-stop:332:1', type: 'FULL_STOP', tick: 300, opportunityId: 'opp:stop:332:1', stopLineId: 'stop-line:1', durationS: 1.6 },
      { eventId: 'full-stop:332:2', type: 'FULL_STOP', tick: 500, opportunityId: 'opp:stop:332:2', stopLineId: 'stop-line:1', durationS: 2.4 },
    ],
  });
}

function mutable(value) {
  return JSON.parse(JSON.stringify(value));
}

function newProfileStore() {
  return createProfileStore({
    engineVersion: ENGINE_VERSION,
    validateDelta: (delta, context) => validateProfileDelta(delta, context),
  });
}

function createBase(store, profileId = PROFILE_ID, versionId = 'v0') {
  const result = store.createBase({ profileId, versionId });
  assert.equal(result.ok, true, `createBase failed: ${result.reason}`);
  return result.version;
}

function deriveLearned(store, parent, key, newValue, segmentId, options = {}) {
  const definition = getParameter(key);
  const delta = {
    profileId: parent.profileId,
    baseVersionId: parent.versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    engineVersion: ENGINE_VERSION,
    units: 'SI',
    validator: { contract: 'profile-delta-numeric-v1', version: 1 },
    segmentId,
    interventionId: options.interventionId ?? null,
    reason: options.reason ?? 'habit demonstration',
    origin: 'LEARNED',
    operation: 'LEARNED',
    sourceCategory: 'LEARNING',
    changes: [{
      key,
      unit: definition.unit,
      oldValue: parent.parameters[key],
      newValue,
      origin: 'LEARNED',
      reason: options.reason ?? 'habit demonstration',
      evidence: options.evidence ?? { source: 'test:332', key, segmentId },
      segmentId,
    }],
  };
  const result = store.derive(delta);
  assert.equal(result.ok, true, `derive failed: ${result.reason}`);
  return result.version;
}

function habitHistory(values, store) {
  let current = createBase(store, PROFILE_ID, 'v0');
  for (let index = 0; index < values.length; index += 1) {
    current = deriveLearned(store, current, HABIT_KEY, values[index], `habit-seg:332:${index + 1}`);
  }
  return store.getHistory(PROFILE_ID);
}

function createWorld() {
  const store = newProfileStore();
  const base = createBase(store, PROFILE_ID, 'v0');
  const registry = createFleetRegistry({
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session:332',
    scenarioId: 'scenario:332',
    namespace: 'ns:332',
    worldEpoch: 3,
    seed: 332,
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: PROFILE_ID, versionId: base.versionId },
  });
  const vehicles = registry.list().map((vehicle) => {
    const state = registry.state(vehicle.vehicleId);
    return {
      vehicleId: vehicle.vehicleId,
      driverKind: vehicle.driverKind,
      classId: vehicle.classId,
      controlMode: state.controlMode,
      appliedProfileVersion: state.appliedProfileVersion,
    };
  });
  const taxis = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI');
  const civilians = vehicles.filter((vehicle) => vehicle.driverKind === 'CIVILIAN');
  const context = { sessionId: 'session:332', worldEpoch: 3, learningEpoch: 1 };
  return { store, base, registry, vehicles, taxis, civilians, context };
}

function buildCityInput(world, overrides = {}) {
  const context = world.context;
  const visibleVehicleIds = overrides.visibleVehicleIds ?? [
    world.taxis[0].vehicleId,
    world.taxis[1].vehicleId,
    world.civilians[0].vehicleId,
  ];
  const rides = overrides.rides ?? world.taxis.slice(0, 8).map((taxi, index) => ({
    rideId: `ride:332:city:${index + 1}`,
    taxiId: taxi.vehicleId,
    state: 'COMPLETED',
    reason: null,
    totalCostSeconds: 100 + index * 10,
    ...context,
    tick: 1200 + index,
  }));
  const vehicles = overrides.vehicles ?? world.vehicles;
  const profileVersionId = overrides.profileVersionId ?? world.base.versionId;
  const versions = overrides.versions ?? [{
    profileId: PROFILE_ID,
    versionId: world.base.versionId,
    parameters: mutable(world.base.parameters),
  }];
  const taxisCount = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI').length;
  const civiliansCount = vehicles.filter((vehicle) => vehicle.driverKind === 'CIVILIAN').length;
  return {
    context,
    profile: {
      profileId: PROFILE_ID,
      versionId: profileVersionId,
      parameters: mutable(overrides.profileParameters ?? world.base.parameters),
    },
    versions,
    fleet: {
      taxis: overrides.taxisCount ?? taxisCount,
      civilians: overrides.civiliansCount ?? civiliansCount,
      vehicles: mutable(vehicles),
    },
    observation: { windowTicks: overrides.windowTicks ?? 43200, visibleVehicleIds: [...visibleVehicleIds] },
    activation: overrides.activation ?? {
      profileId: PROFILE_ID,
      versionId: profileVersionId,
      appliedTick: 1000,
      vehiclesUpdated: vehicles.length,
      ...context,
    },
    rides: mutable(rides),
  };
}

function fleetComfortInput(rideIds, startTick) {
  const smooth = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  return {
    segments: rideIds.map((rideId, index) => {
      const base = startTick + 100 + index * 1400;
      const samples = smooth.map((speedMps, sampleIndex) => ({
        tick: base + sampleIndex * 120,
        speedMps,
      }));
      return {
        segmentId: `segment:${rideId}`,
        rideId,
        ridePhase: 'TO_DROPOFF',
        controlMode: 'AUTO',
        learningEligible: false,
        startTick: base,
        endTick: samples[samples.length - 1].tick,
        samples,
      };
    }),
  };
}

function fleetRequests(world, count, startTick) {
  return Array.from({ length: count }, (_, index) => ({
    requestId: `request:332:fleet:${index + 1}`,
    rideId: `ride:332:fleet:${index + 1}`,
    taxiId: world.taxis[index % world.taxis.length].vehicleId,
    status: 'SERVED',
    spawnTick: startTick + 100 + index * 10,
    responseTicks: 500,
    late: false,
    totalCostSeconds: 100 + index * 25,
  }));
}

function buildFleetResult(world, definition, startTick, options = {}) {
  const context = world.context;
  const briefing = createFleetChallengeBriefing({
    context,
    difficulty: 'NORMAL',
    startTick,
    profile: { profileId: PROFILE_ID, versionId: world.base.versionId },
    definition,
  });
  assert.equal(briefing.ok, true, `fleet briefing failed: ${briefing.reason} ${briefing.field}`);
  const requests = fleetRequests(world, 3, startTick);
  const rideIds = requests.map((row) => row.rideId);
  const cityInput = buildCityInput(world, {
    rides: rideIds.map((rideId, index) => ({
      rideId,
      taxiId: world.taxis[index].vehicleId,
      state: 'COMPLETED',
      reason: null,
      totalCostSeconds: 120 + index * 20,
      ...context,
      tick: startTick + 1200 + index,
    })),
    visibleVehicleIds: [world.taxis[0].vehicleId],
  });
  const city = evaluateCityObjective(cityInput);
  assert.equal(city.ok, true, `fleet city fidelity fixture failed: ${city.reason}`);
  const input = {
    briefing,
    context,
    attempt: options.attempt ?? 1,
    endedAtTick: startTick + 4200,
    fleet: { taxis: world.taxis.map((taxi) => taxi.vehicleId) },
    requests,
    comfort: fleetComfortInput(rideIds, startTick),
    incidents: options.incidents ?? [],
    city,
  };
  const result = evaluateFleetChallenge(input);
  assert.equal(result.ok, true, `fleet result fixture failed: ${result.reason} ${result.field}`);
  return result;
}

function completeStages1to2(campaign, ref) {
  completeStage1(campaign, ref, { prefix: 'flow1' });
  const stage2 = completeStage2(campaign, ref, { prefix: 'flow2' });
  finishStage2Activation(campaign, ref, 'pv-2', 'flow2');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'COMPLETED');
  return stage2;
}

/* -------------------------------------------------------------------------- */
/* Catalog contract                                                            */
/* -------------------------------------------------------------------------- */

test('campaign catalog has exactly 8 stable stages plus standalone comfort mission and valid definitions', () => {
  assert.equal(CAMPAIGN_STAGE_COUNT, 8);
  assert.deepEqual([...CAMPAIGN_MISSION_IDS], [
    'campaign-1-first-taxi',
    'campaign-2-first-demonstration',
    'campaign-3-following-distance',
    'campaign-4-stops-and-signals',
    'campaign-5-passenger',
    'campaign-6-city-copies-you',
    'campaign-7-changing-a-habit',
    'campaign-8-fleet-challenge',
  ]);
  assert.equal(CAMPAIGN_CATALOG.stageCount, 8);
  assert.equal(CAMPAIGN_STAGES.length, 8);
  assert.equal(CAMPAIGN_DEFINITIONS.length, 8);
  assert.equal(CAMPAIGN_ALL_DEFINITIONS.length, 9);
  assert.equal(CAMPAIGN_COMFORT_DEFINITION.missionId, CAMPAIGN_COMFORT_MISSION_ID);
  assert.equal(CAMPAIGN_COMFORT_MISSION_ID, 'campaign-5-comfort-ride');
  assert.equal(CAMPAIGN_COMFORT_NAMESPACE, 'campaign:comfort');
  assert.equal(CAMPAIGN_CATALOG.comfort.namespace, 'campaign:comfort');
  assert.equal(CAMPAIGN_COMFORT_MISSION_ID in Object.fromEntries(CAMPAIGN_MISSION_IDS.map((id) => [id, true])), false);
  assert.equal(CAMPAIGN_CATALOG.missionIds.includes(CAMPAIGN_COMFORT_MISSION_ID), false);
  assertFrozen(CAMPAIGN_CATALOG);
  assertFrozen(CAMPAIGN_STAGES);
  assertFrozen(CAMPAIGN_DEFINITIONS);
  assertFrozen(CAMPAIGN_ALL_DEFINITIONS);

  const titleKeys = new Set();
  for (let index = 0; index < CAMPAIGN_STAGES.length; index += 1) {
    const stage = CAMPAIGN_STAGES[index];
    assert.equal(stage.stage, index + 1);
    assert.equal(stage.missionId, CAMPAIGN_MISSION_IDS[index]);
    assert.equal(stage.definition.missionId, stage.missionId);
    assert.equal(stage.definition.definitionVersion, 1);
    const validated = validateMissionDefinition(stage.definition);
    assert.equal(validated.ok, true, `stage ${stage.stage}: ${validated.reason} ${validated.field}`);
    assert.equal(titleKeys.has(stage.titleKey), false);
    titleKeys.add(stage.titleKey);
    if (index === 0) {
      assert.deepEqual(stage.definition.prerequisites, []);
    } else {
      assert.deepEqual(stage.definition.prerequisites, [CAMPAIGN_MISSION_IDS[index - 1]]);
    }
    assert.ok(stage.definition.windowTicks > 0);
    assert.ok(Number.isSafeInteger(stage.definition.incidentBudget) && stage.definition.incidentBudget >= 0);
    assert.ok(stage.definition.rewards.length > 0);
    for (const reward of stage.definition.rewards) {
      assert.equal(reward.type, MISSION_REWARD_TYPES.XP);
      assert.equal(reward.amountMicroXp > 0, true);
    }
  }
  // Stage 8 matches the real fleet briefing contract (43,200 ticks, budget 0).
  assert.equal(CAMPAIGN_STAGES[7].definition.windowTicks, 43200);
  assert.equal(CAMPAIGN_STAGES[7].definition.incidentBudget, 0);
  const briefing = createFleetChallengeBriefing({
    context: { sessionId: 'session:332', worldEpoch: 0, learningEpoch: 0 },
    difficulty: 'NORMAL',
    startTick: 0,
    profile: { profileId: 'profile:x', versionId: 'version:x' },
    definition: CAMPAIGN_STAGES[7].definition,
  });
  assert.equal(briefing.ok, true, `stage 8 definition must form a fleet briefing: ${briefing.reason}`);
  assert.equal(briefing.missionId, 'campaign-8-fleet-challenge');
  assert.equal(briefing.definitionVersion, 1);
  assert.equal(briefing.incidentBudget, 0);
  assert.equal(briefing.windowTicks, 43200);

  // Replay policies: comparison stages pin SNAPSHOT with snapshot and scenario.
  for (const index of [2, 6]) {
    const replay = CAMPAIGN_STAGES[index].definition.replay;
    assert.equal(replay.profileSource, 'SNAPSHOT', CAMPAIGN_MISSION_IDS[index]);
    assert.equal(typeof replay.snapshotId, 'string');
    assert.equal(replay.snapshotId.length > 0, true);
    assert.equal(typeof replay.scenarioId, 'string');
    assert.equal(replay.scenarioId.length > 0, true);
  }
  for (const index of [0, 1, 3, 4, 5, 7]) {
    assert.deepEqual(CAMPAIGN_STAGES[index].definition.replay, {
      profileSource: 'CURRENT', snapshotId: null, scenarioId: null,
    });
  }
  assert.deepEqual(CAMPAIGN_CATALOG.comfort.definition.replay, {
    profileSource: 'CURRENT', snapshotId: null, scenarioId: null,
  });
  assert.deepEqual(CAMPAIGN_COMFORT_DEFINITION.prerequisites, []);

  // Gate metadata ties each stage to its closed evaluator contract.
  assert.equal(CAMPAIGN_STAGES[0].gate.kind, CAMPAIGN_GATE_KINDS.MANUAL_TAXI_RIDE);
  assert.equal(CAMPAIGN_STAGES[1].gate.schema, LEARNING_DEMONSTRATION_SCHEMA);
  assert.equal(CAMPAIGN_STAGES[2].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.FOLLOW);
  assert.equal(CAMPAIGN_STAGES[3].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.SIGNALS);
  assert.equal(CAMPAIGN_STAGES[3].gate.inspectionTarget, CAMPAIGN_INSPECTION_TARGETS.LEARNED_BEHAVIOR);
  assert.equal(CAMPAIGN_STAGES[4].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.COMFORT);
  assert.equal(CAMPAIGN_STAGES[5].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.CITY);
  assert.equal(CAMPAIGN_STAGES[5].gate.inspectionTarget, CAMPAIGN_INSPECTION_TARGETS.FLEET_EFFECTS);
  assert.equal(CAMPAIGN_STAGES[6].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.HABIT);
  assert.equal(CAMPAIGN_STAGES[7].gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.FLEET);
  assert.equal(CAMPAIGN_CATALOG.comfort.gate.schema, CAMPAIGN_EVALUATOR_SCHEMAS.COMFORT);

  // Catalog determinism and definition-version identity.
  const catalogA = createCampaignCatalog();
  const catalogB = createCampaignCatalog();
  assertCanonicalEqual(catalogA, catalogB);
  assert.equal(catalogA.digest, CAMPAIGN_CATALOG.digest);
  const v2 = createCampaignCatalog({ definitionVersion: 2 });
  assert.equal(v2.definitionVersion, 2);
  assert.equal(v2.digest === CAMPAIGN_CATALOG.digest, false);
  for (const definition of v2.definitions) assert.equal(definition.definitionVersion, 2);
  assert.throws(() => createCampaignCatalog({ definitionVersion: 0 }), /INVALID_DEFINITION_VERSION|definitionVersion/);
  assert.throws(() => createCampaignCatalog({ bogus: true }), /UNKNOWN_FIELD|bogus/);

  // Rewards catalog accepts all 9 definitions unchanged.
  const rewards = createMissionRewards({ definitions: CAMPAIGN_ALL_DEFINITIONS, namespace: CAMPAIGN_NAMESPACE });
  assert.equal(rewards.definitions.length, 9);
  assert.equal(rewards.progress({ namespace: CAMPAIGN_NAMESPACE }).count, 9);
});

/* -------------------------------------------------------------------------- */
/* Stage 1, sequential gating, rewards, replay                                 */
/* -------------------------------------------------------------------------- */

test('stage 1 progresses only on a taxi selection before a real MANUAL ride and cannot be skipped', () => {
  const progress = createPlayerProgress({ playerId: 'player:332:1' });
  const campaign = createCampaign({ progress });
  const ref = makeClock();

  const model0 = campaign.readModel();
  assert.equal(model0.stages[0].state, 'AVAILABLE');
  assert.equal(model0.stages[1].state, 'LOCKED');
  assert.equal(model0.completedStages, 0);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).missingPrerequisites[0], CAMPAIGN_MISSION_IDS[0]);
  for (let stage = 1; stage < 8; stage += 1) {
    const locked = campaign.start({ missionId: CAMPAIGN_MISSION_IDS[stage] });
    assert.equal(locked.ok, false);
    assert.equal(locked.reason, CAMPAIGN_REASONS.STAGE_LOCKED);
    assert.equal(locked.stage, stage + 1);
  }
  assert.equal(campaign.start({ missionId: 'campaign-unknown' }).reason, CAMPAIGN_REASONS.MISSION_NOT_FOUND);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0], forceComplete: true }).reason, CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0], styleScore: 10 }).reason, CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0], hudText: 'done' }).reason, CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0], camera: 'chase' }).reason, CAMPAIGN_REASONS.PRESENTATION_INPUT_REJECTED);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0], slider: 5 }).reason, CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED);

  const start1 = campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0] });
  assert.equal(start1.ok, true);
  assert.equal(start1.instance.attempt, 1);
  assert.equal(start1.instance.namespace, CAMPAIGN_NAMESPACE);
  assert.equal(start1.instance.state, MISSION_STATES.ACTIVE);
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[0] }).reason, CAMPAIGN_REASONS.INSTANCE_ALREADY_ACTIVE);
  assert.equal(campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[0] }).reason, CAMPAIGN_REASONS.INSTANCE_ALREADY_ACTIVE);
  assert.equal(campaign.submitEvaluation({ missionId: CAMPAIGN_MISSION_IDS[0], result: {} }).reason, CAMPAIGN_REASONS.EVALUATOR_NOT_REQUIRED);
  assert.equal(campaign.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'CIVILIAN', tick: 5 }).reason, CAMPAIGN_REASONS.NOT_A_TAXI);

  // Real ride events without the taxi-selection fact leave the stage
  // awaiting the gate: no completion, no reward, no unlock.
  stepClock(campaign, ref);
  sendEvent(campaign, stepClock(campaign, ref), 'MANUAL_START', { vehicleId: 'taxi:1', rideId: 'ride:no-select' }, 'noselect:ms');
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: 'taxi:1', rideId: 'ride:no-select' }, 'noselect:pickup');
  const noSelectDrop = sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: 'taxi:1', rideId: 'ride:no-select' }, 'noselect:drop');
  assert.equal(noSelectDrop.settlements.length, 0);
  const pending = campaign.getStage(CAMPAIGN_MISSION_IDS[0]);
  assert.equal(pending.state, 'AWAITING_GATE');
  assert.equal(pending.completed, false);
  assert.equal(pending.gate.satisfied, false);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'LOCKED');
  assert.equal(campaign.rewardRows().length, 0);
  assert.equal(progress.readModel().xpBalance, 0);

  // A post-hoc selection after the dropoff cannot satisfy the gate.
  const postTick = stepClock(campaign, ref);
  const postSelection = campaign.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: postTick });
  assert.equal(postSelection.ok, true);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'AWAITING_GATE');
  assert.equal(campaign.rewardRows().length, 0);

  // The gate deadline expires the pending completion without reward; replay
  // starts a fresh attempt identity.
  const deadline = campaign.getStage(CAMPAIGN_MISSION_IDS[0]).deadlineTick;
  advanceTo(campaign, deadline + 1);
  const failed = campaign.getStage(CAMPAIGN_MISSION_IDS[0]);
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.failureReason, CAMPAIGN_REASONS.GATE_DEADLINE_EXPIRED);
  assert.equal(campaign.rewardRows().length, 0);
  assert.equal(progress.readModel().xpBalance, 0);
  const replay = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[0] });
  assert.equal(replay.ok, true, `replay refused: ${replay.reason}`);
  assert.equal(replay.instance.attempt, 2);
  assert.notEqual(replay.instance.instanceId, start1.instance.instanceId);
  ref.tick = deadline + 1;

  // Correct real order: taxi selected (TAXI kind), MANUAL_START, PICKUP, DROPOFF.
  const selectTick = stepClock(campaign, ref, 10);
  assert.equal(campaign.observeTaxiSelection({ vehicleId: 'taxi:2', driverKind: 'CIVILIAN', tick: selectTick }).reason, CAMPAIGN_REASONS.NOT_A_TAXI);
  assert.equal(campaign.observeTaxiSelection({ vehicleId: 'taxi:2', driverKind: 'TAXI', tick: selectTick }).ok, true);
  sendEvent(campaign, stepClock(campaign, ref), 'MANUAL_START', { vehicleId: 'taxi:2', rideId: 'ride:good' }, 'good:ms');
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: 'taxi:2', rideId: 'ride:good' }, 'good:pickup');
  const goodDrop = sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: 'taxi:2', rideId: 'ride:good' }, 'good:drop');
  assert.equal(goodDrop.settlements.length, 1);
  const settlement = goodDrop.settlements[0].settlement;
  assert.equal(settlement.status, 'SETTLED');
  assert.equal(settlement.grantedRewardIds.join(','), 'xp');
  assert.equal(settlement.xpCredits.length, 1);
  assert.equal(settlement.xpCredits[0].status, 'CREDITED');
  assert.equal(progress.readModel().xpBalance, 100 * XP_MICRO_PER_XP);
  const stage1 = campaign.getStage(CAMPAIGN_MISSION_IDS[0]);
  assert.equal(stage1.state, 'COMPLETED');
  assert.equal(stage1.completed, true);
  assert.equal(stage1.gate.satisfied, true);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).unlocked, true);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'AVAILABLE');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[2]).state, 'LOCKED');
  assert.equal(campaign.rewardRows().length, 1);
  assert.equal(campaign.journal().count, 1);
  assert.equal(campaign.journal().operations[0].op, 'SETTLE');
  assert.equal(campaign.journal().operations[0].paid, true);

  // Replaying the completed stage awards no second reward or XP.
  const replay2 = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[0] });
  assert.equal(replay2.ok, true);
  assert.equal(replay2.instance.attempt, 3);
  assert.equal(replay2.replayPolicy.profileSource, 'CURRENT');
  const replaySelectTick = stepClock(campaign, ref);
  assert.equal(campaign.observeTaxiSelection({ vehicleId: 'taxi:2', driverKind: 'TAXI', tick: replaySelectTick }).ok, true);
  sendEvent(campaign, stepClock(campaign, ref), 'MANUAL_START', { vehicleId: 'taxi:2', rideId: 'ride:replay' }, 'replay:ms');
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: 'taxi:2', rideId: 'ride:replay' }, 'replay:pickup');
  const replayDrop = sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: 'taxi:2', rideId: 'ride:replay' }, 'replay:drop');
  assert.equal(replayDrop.settlements.length, 1);
  const replaySettlement = replayDrop.settlements[0].settlement;
  assert.equal(replaySettlement.status, 'NO_REWARD');
  assert.equal(replaySettlement.reason, 'REWARD_ALREADY_GRANTED');
  assert.deepEqual(replaySettlement.grantedRewardIdentities, []);
  assert.deepEqual(replaySettlement.skippedRewardIds, ['xp']);
  assert.equal(replaySettlement.xpCredits.length, 0);
  assert.equal(progress.readModel().xpBalance, 100 * XP_MICRO_PER_XP);
  assert.equal(campaign.rewardRows().length, 1);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED');
  assert.equal(campaign.journal().count, 2);
  assert.equal(campaign.journal().operations[1].paid, false);
  const afterReplaySnap = campaign.snapshot();
  const restoredAfterReplay = createCampaign({});
  assert.equal(restoredAfterReplay.restore(afterReplaySnap).ok, true);
  assertCanonicalEqual(restoredAfterReplay.readModel(), campaign.readModel());
  assertCanonicalEqual(restoredAfterReplay.journal(), campaign.journal());

  // A new definition version has a distinct reward identity and pays normally.
  const v2 = createCampaign({ definitionVersion: 2, progress });
  const ref2 = makeClock(100000);
  advanceTo(v2, ref2.tick);
  completeStage1(v2, ref2, { prefix: 'v2s1', rideId: 'ride:v2' });
  const expectedRewardId = missionRewardId(CAMPAIGN_NAMESPACE, CAMPAIGN_MISSION_IDS[0], 2, 'xp');
  assert.equal(v2.rewardRows().length, 1);
  assert.equal(v2.rewardRows()[0].rewardIdentity, expectedRewardId);
  assert.equal(v2.getStage(CAMPAIGN_MISSION_IDS[0]).definitionVersion, 2);
  assert.equal(progress.readModel().xpBalance, 200 * XP_MICRO_PER_XP);
});

/* -------------------------------------------------------------------------- */
/* Failure, reset, abandon preserve XP/rewards/profiles                        */
/* -------------------------------------------------------------------------- */

test('failed stages, abandons and scenario resets never erase profiles, XP or granted rewards', () => {
  const progress = createPlayerProgress({ playerId: 'player:332:fail' });
  const campaign = createCampaign({ progress });
  const ref = makeClock();
  completeStage1(campaign, ref, { prefix: 'fail1' });
  const xpAfterStage1 = progress.readModel().xpBalance;
  const progressBefore = canonicalJSON(progress.readModel());
  const rewardsBefore = canonicalJSON(campaign.rewardRows());
  const unlocksBefore = canonicalJSON(campaign.unlocks());
  assert.equal(xpAfterStage1, 100 * XP_MICRO_PER_XP);

  // Abandon an active stage: failed with PLAYER_ABANDONED; no progress loss.
  assert.equal(campaign.start({ missionId: CAMPAIGN_MISSION_IDS[1] }).ok, true);
  const abandon = campaign.abandon({ missionId: CAMPAIGN_MISSION_IDS[1] });
  assert.equal(abandon.ok, true, `abandon refused: ${abandon.reason}`);
  assert.equal(abandon.failureReason, CAMPAIGN_REASONS.PLAYER_ABANDONED);
  let stage2 = campaign.getStage(CAMPAIGN_MISSION_IDS[1]);
  assert.equal(stage2.state, 'FAILED');
  assert.equal(stage2.failureReason, CAMPAIGN_REASONS.PLAYER_ABANDONED);
  assert.equal(canonicalJSON(progress.readModel()), progressBefore);
  assertCanonicalEqual(campaign.rewardRows(), JSON.parse(rewardsBefore));
  assertCanonicalEqual(campaign.unlocks(), JSON.parse(unlocksBefore));
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED');

  // Replay and exceed the real incident budget (3) on stage 2 while the
  // tracker instance is still ACTIVE (before a profile activation event).
  const replay2 = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[1] });
  assert.equal(replay2.ok, true);
  assert.equal(replay2.instance.attempt, 2);
  let budgetResult = null;
  for (let index = 1; index <= 4; index += 1) {
    budgetResult = sendEvent(campaign, stepClock(campaign, ref), 'COLLISION', { vehicleId: 'taxi:1' }, `fail2:collision:${index}`);
  }
  assert.equal(budgetResult.failed.length, 1);
  assert.equal(budgetResult.failed[0].reason, CAMPAIGN_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(budgetResult.failures.length, 1);
  assert.equal(budgetResult.failures[0].failureReason, CAMPAIGN_REASONS.INCIDENT_BUDGET_EXCEEDED);
  stage2 = campaign.getStage(CAMPAIGN_MISSION_IDS[1]);
  assert.equal(stage2.state, 'FAILED');
  assert.equal(stage2.failureReason, CAMPAIGN_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(canonicalJSON(progress.readModel()), progressBefore);
  assertCanonicalEqual(campaign.rewardRows(), JSON.parse(rewardsBefore));
  assertCanonicalEqual(campaign.unlocks(), JSON.parse(unlocksBefore));
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED');
  assert.equal(campaign.rewardProgress().counts.completed, 1);

  // Scenario reset closes the active replay attempt without touching progress.
  assert.equal(campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[1] }).ok, true);
  const reset = campaign.reset();
  assert.equal(reset.ok, true);
  assert.equal(reset.closedInstances.length, 1);
  assert.equal(reset.closedInstances[0].missionId, CAMPAIGN_MISSION_IDS[1]);
  assert.equal(reset.closedInstances[0].reason, CAMPAIGN_REASONS.SCENARIO_RESET);
  assert.equal(reset.completedStagesPreserved, 1);
  assert.equal(reset.rewardsPreserved, 1);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).failureReason, CAMPAIGN_REASONS.SCENARIO_RESET);
  assert.equal(canonicalJSON(progress.readModel()), progressBefore);
  assertCanonicalEqual(campaign.rewardRows(), JSON.parse(rewardsBefore));
  assertCanonicalEqual(campaign.unlocks(), JSON.parse(unlocksBefore));
  const journal = campaign.journal();
  assert.equal(journal.operations[journal.operations.length - 1].op, 'RESET');
  assert.equal(journal.operations[journal.operations.length - 1].closedInstances.length, 1);
  assert.equal(journal.count <= CAMPAIGN_JOURNAL_LIMIT, true);

  // Attempt cap: eight attempts per mission, no ninth attempt.
  // Attempts so far on stage 2: attempt 1 abandoned, attempt 2 budget-failed,
  // attempt 3 reset. Fail attempts 4..8 via abandon, then replay must refuse.
  for (let attempt = 4; attempt <= 8; attempt += 1) {
    const replayed = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[1] });
    assert.equal(replayed.ok, true, `attempt ${attempt} replay refused: ${replayed.reason}`);
    assert.equal(replayed.instance.attempt, attempt);
    const abandoned = campaign.abandon({ missionId: CAMPAIGN_MISSION_IDS[1] });
    assert.equal(abandoned.ok, true, `attempt ${attempt} abandon refused: ${abandoned.reason}`);
  }
  const overLimit = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[1] });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.reason, 'ATTEMPT_LIMIT');
  assert.equal(canonicalJSON(progress.readModel()), progressBefore);
  assertCanonicalEqual(campaign.rewardRows(), JSON.parse(rewardsBefore));
  const resetSnapshot = campaign.snapshot();
  const restoredReset = createCampaign({});
  const resetRestore = restoredReset.restore(resetSnapshot);
  assert.equal(resetRestore.ok, true, `reset snapshot restore refused: ${resetRestore.reason} ${resetRestore.field}`);
  assertCanonicalEqual(restoredReset.journal(), campaign.journal());
  assert.equal(restoredReset.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'COMPLETED');
  assert.equal(restoredReset.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'FAILED');
});

/* -------------------------------------------------------------------------- */
/* Learning demonstration proof and stage 2 gate                               */
/* -------------------------------------------------------------------------- */

test('learning demonstration proof validates justified data-supported deltas, publication and fleet activation', () => {
  const valid = validProofInput();
  const result = evaluateLearningDemonstration(valid);
  assertFrozen(result);
  assert.equal(result.ok, true);
  assert.equal(result.schema, LEARNING_DEMONSTRATION_SCHEMA);
  assert.equal(result.readOnly, true);
  assert.equal(result.profileWrites, 0);
  assert.equal(result.learningJobs, 0);
  assert.equal(result.xpWrites, 0);
  assert.deepEqual(result.sideEffects, EVALUATOR_SIDE_EFFECTS);
  assert.equal(result.state, LEARNING_DEMONSTRATION_STATES.ACTIVATED);
  assert.equal(result.gate, 'PROGRESS');
  assert.equal(result.changeCount, 1);
  assert.equal(result.versionId, 'pv-2');
  assert.equal(result.segmentClosedTick, 200);
  assert.equal(result.publishedTick, 260);
  assert.equal(result.appliedTick, 300);
  assert.equal(result.vehiclesUpdated, 64);
  assert.equal(result.observationLinks.length, 1);
  assert.equal(result.observationLinks[0].type, 'PROFILE_ACTIVATE');
  assert.deepEqual(learningDemonstrationGate(result), {
    gate: 'PROGRESS', reason: null, completed: true, state: 'ACTIVATED', versionId: 'pv-2',
  });

  const noChange = evaluateLearningDemonstration(validProofInput({
    delta: { status: 'NO_CHANGE', profileId: 'profile:332', baseVersionId: 'pv-1', versionId: null, changes: [] },
    publication: { status: 'UNPUBLISHED', versionId: null, publishedTick: null },
    activation: { status: 'PENDING', versionId: null, appliedTick: null, vehiclesUpdated: null },
  }));
  assert.equal(noChange.ok, true);
  assert.equal(noChange.state, 'NO_CHANGE');
  assert.equal(noChange.gate, 'NO_PROGRESS');
  assert.equal(learningDemonstrationGate(noChange).completed, false);

  const rejected = evaluateLearningDemonstration(validProofInput({
    delta: { status: 'REJECTED', profileId: 'profile:332', baseVersionId: 'pv-1', versionId: null, changes: [] },
    publication: { status: 'REJECTED', versionId: null, publishedTick: null },
    activation: { status: 'REJECTED', versionId: null, appliedTick: null, vehiclesUpdated: null },
  }));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.state, 'REJECTED');
  assert.equal(rejected.gate, 'NO_PROGRESS');

  const unpublished = evaluateLearningDemonstration(validProofInput({
    publication: { status: 'UNPUBLISHED', versionId: null, publishedTick: null },
    activation: { status: 'PENDING', versionId: null, appliedTick: null, vehiclesUpdated: null },
  }));
  assert.equal(unpublished.ok, true);
  assert.equal(unpublished.state, 'NOT_PUBLISHED');
  assert.equal(unpublished.gate, 'NO_PROGRESS');

  const unactivated = evaluateLearningDemonstration(validProofInput({
    publication: { status: 'PUBLISHED', versionId: 'pv-2', publishedTick: 260 },
    activation: { status: 'PENDING', versionId: null, appliedTick: null, vehiclesUpdated: null },
  }));
  assert.equal(unactivated.ok, true);
  assert.equal(unactivated.state, 'NOT_ACTIVATED');
  assert.equal(unactivated.gate, 'NO_PROGRESS');

  const refusals = [
    [validProofInput({ segment: { controlMode: 'MANUAL' } }), 'SEGMENT_NOT_LEARNING'],
    [validProofInput({ segment: { learningEligible: false } }), 'SEGMENT_NOT_ELIGIBLE'],
    [validProofInput({ segment: { state: 'OPEN' } }), 'SEGMENT_NOT_CLOSED'],
    [validProofInput({ delta: { changes: [] } }), 'MISSING_CHANGES'],
    [validProofInput({ delta: { changes: [{ key: 'k', oldValue: 1, newValue: 1, evidenceCount: 1 }] } }), 'UNSUPPORTED_CHANGE'],
    [validProofInput({ delta: { changes: [{ key: 'k', oldValue: 1, newValue: 2, evidenceCount: 0 }] } }), 'UNSUPPORTED_CHANGE'],
    [validProofInput({ delta: { versionId: 'pv-1' } }), 'VERSION_MISMATCH'],
    [validProofInput({ publication: { publishedTick: 100 } }), 'OUT_OF_ORDER'],
    [validProofInput({ activation: { appliedTick: 100 } }), 'OUT_OF_ORDER'],
    [validProofInput({ publication: { versionId: 'pv-other' } }), 'VERSION_MISMATCH'],
    [validProofInput({ activation: { versionId: 'pv-other' } }), 'VERSION_MISMATCH'],
    [{ ...validProofInput(), styleScore: 5 }, 'STYLE_SCORE_INPUT_REJECTED'],
    [{ ...validProofInput(), camera: {} }, 'PRESENTATION_INPUT_REJECTED'],
    [{ ...validProofInput(), unknown: true }, 'UNKNOWN_FIELD'],
  ];
  for (const [input, reason] of refusals) {
    const refused = evaluateLearningDemonstration(input);
    assert.equal(refused.ok, false, reason);
    assert.equal(refused.schema, LEARNING_DEMONSTRATION_SCHEMA);
    assert.equal(refused.gate, 'NO_PROGRESS');
    assert.equal(refused.reason, reason, `expected ${reason}, got ${refused.reason}`);
  }
  assertCanonicalEqual(evaluateLearningDemonstration(validProofInput()), result);
});

test('stage 2 requires a justified demonstration plus real observed activation and stays idempotent', () => {
  const progress = createPlayerProgress({ playerId: 'player:332:s2' });
  const campaign = createCampaign({ progress });
  const ref = makeClock();
  completeStage1(campaign, ref, { prefix: 's2flow1' });

  // Submit the valid proof while the tracker objective is still active: it is
  // recorded, but only the real PROFILE_ACTIVATE event completes and settles.
  const stage2 = completeStage2(campaign, ref, { prefix: 's2flow2' });
  assert.equal(stage2.submit.gate, 'PROGRESS');
  assert.equal(stage2.submit.settled, false);
  let stage2Row = campaign.getStage(CAMPAIGN_MISSION_IDS[1]);
  assert.equal(stage2Row.state, 'ACTIVE');
  assert.equal(stage2Row.gate.evaluationGate, 'PROGRESS');
  assert.equal(stage2Row.completed, false);
  assert.equal(campaign.rewardRows().length, 1);

  // Wrong evaluator schema and invalid/non-progress results are refused or do
  // not satisfy the gate.
  const wrongSchema = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[1],
    result: comfortPassedResult(),
    tick: ref.tick,
  });
  assert.equal(wrongSchema.ok, false);
  assert.equal(wrongSchema.reason, CAMPAIGN_REASONS.EVALUATOR_SCHEMA_MISMATCH);
  const noChangeProof = evaluateLearningDemonstration(validProofInput({
    delta: { status: 'NO_CHANGE', profileId: 'profile:332', baseVersionId: 'pv-1', versionId: null, changes: [] },
    publication: { status: 'UNPUBLISHED', versionId: null, publishedTick: null },
    activation: { status: 'PENDING', versionId: null, appliedTick: null, vehiclesUpdated: null },
  }));
  const recordedNoProgress = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[1],
    result: noChangeProof,
    tick: ref.tick,
  });
  assert.equal(recordedNoProgress.ok, true);
  assert.equal(recordedNoProgress.gate, 'NO_PROGRESS');
  assert.equal(recordedNoProgress.completedGate, false);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[1]).completed, false);

  const activation = sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', {
    profileVersionId: 'pv-2',
  }, 's2flow2:activate');
  assert.equal(activation.settlements.length, 1);
  assert.equal(activation.settlements[0].settlement.status, 'SETTLED');
  stage2Row = campaign.getStage(CAMPAIGN_MISSION_IDS[1]);
  assert.equal(stage2Row.state, 'COMPLETED');
  assert.equal(stage2Row.gate.satisfied, true);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[2]).unlocked, true);
  assert.equal(campaign.rewardRows().length, 2);
  assert.equal(progress.readModel().xpBalance, (100 + 150) * XP_MICRO_PER_XP);

  // A proof whose published version was never observed through a real
  // PROFILE_ACTIVATE event does not settle; the deadline fails the attempt.
  const c2 = createCampaign({ progress: createPlayerProgress({ playerId: 'player:332:s2b' }) });
  const ref2 = makeClock();
  completeStage1(c2, ref2, { prefix: 's2b1' });
  const start2 = startStage(c2, 1);
  const startedTick = start2.instance.startedTick;
  const closedTick = stepClock(c2, ref2);
  const publishedTick = stepClock(c2, ref2);
  const appliedTick = stepClock(c2, ref2);
  const proofWrongVersion = evaluateLearningDemonstration(validProofInput({
    segment: { startedTick, closedTick },
    publication: { versionId: 'pv-expected', publishedTick },
    activation: { versionId: 'pv-expected', appliedTick },
    delta: { versionId: 'pv-expected' },
  }));
  const submitTick = stepClock(c2, ref2);
  const submitted = c2.submitEvaluation({ missionId: CAMPAIGN_MISSION_IDS[1], result: proofWrongVersion, tick: submitTick });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.gate, 'PROGRESS');
  assert.equal(submitted.settled, false);
  sendEvent(c2, stepClock(c2, ref2), 'PROFILE_ACTIVATE', { profileVersionId: 'pv-other' }, 's2b2:activate-wrong');
  assert.equal(c2.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'AWAITING_GATE');
  assert.equal(c2.getStage(CAMPAIGN_MISSION_IDS[1]).completed, false);
  advanceTo(c2, start2.instance.deadlineTick + 1);
  const expired = c2.getStage(CAMPAIGN_MISSION_IDS[1]);
  assert.equal(expired.state, 'FAILED');
  assert.equal(expired.failureReason, CAMPAIGN_REASONS.GATE_DEADLINE_EXPIRED);
  assert.equal(c2.rewardRows().length, 1);

  // A fresh replay whose real tracker evaluation window expires while ACTIVE
  // fails with EVALUATION_WINDOW_EXPIRED and records a real failed attempt.
  const replayed = c2.replay({ missionId: CAMPAIGN_MISSION_IDS[1] });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.instance.attempt, 2);
  const expiredActive = c2.advance(replayed.instance.deadlineTick + 1);
  assert.equal(expiredActive.ok, true);
  assert.equal(expiredActive.failures.some((failure) => failure.failureReason === CAMPAIGN_REASONS.EVALUATION_WINDOW_EXPIRED), true);
  assert.equal(c2.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'FAILED');
  assert.equal(c2.getStage(CAMPAIGN_MISSION_IDS[1]).failureReason, CAMPAIGN_REASONS.EVALUATION_WINDOW_EXPIRED);
  assert.equal(c2.rewardRows().length, 1);
});

/* -------------------------------------------------------------------------- */
/* Stages 3-5 and standalone comfort                                           */
/* -------------------------------------------------------------------------- */

test('stages 3, 4 and 5 advance only with their real evaluator gate and inspection facts', () => {
  const progress = createPlayerProgress({ playerId: 'player:332:mid' });
  const campaign = createCampaign({ progress });
  const ref = makeClock();
  completeStages1to2(campaign, ref);
  assert.equal(progress.readModel().xpBalance, (100 + 150) * XP_MICRO_PER_XP);

  // Stage 3: distinct real activated versions + SEPARATED follow objective.
  const start3 = startStage(campaign, 2);
  assert.equal(start3.replayPolicy.profileSource, 'SNAPSHOT');
  assert.equal(start3.replayPolicy.snapshotId.length > 0, true);
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: 'fa-v1' }, 's3:activate-a');
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: 'fb-v1' }, 's3:activate-b');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[2]).state, 'AWAITING_GATE');

  const identical = followIdenticalResult();
  assert.equal(identical.ok, true);
  assert.equal(identical.state, FOLLOW_OBJECTIVE_STATES.IDENTICAL);
  assert.equal(identical.gate, 'NO_PROGRESS');
  const identicalSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[2],
    result: identical,
    tick: stepClock(campaign, ref),
  });
  assert.equal(identicalSubmit.ok, true);
  assert.equal(identicalSubmit.gate, 'NO_PROGRESS');
  assert.equal(identicalSubmit.settled, false);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[2]).state, 'AWAITING_GATE');

  const schemaMismatch = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[2],
    result: comfortPassedResult(),
    tick: ref.tick,
  });
  assert.equal(schemaMismatch.reason, CAMPAIGN_REASONS.EVALUATOR_SCHEMA_MISMATCH);
  assert.equal(campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[2],
    result: followSeparatedResult(),
    tick: ref.tick,
    styleScore: 99,
  }).reason, CAMPAIGN_REASONS.STYLE_SCORE_INPUT_REJECTED);

  const separated = followSeparatedResult();
  assert.equal(separated.state, FOLLOW_OBJECTIVE_STATES.SEPARATED);
  const separatedSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[2],
    result: separated,
    tick: stepClock(campaign, ref),
  });
  assert.equal(separatedSubmit.ok, true);
  assert.equal(separatedSubmit.gate, 'PROGRESS');
  assert.equal(separatedSubmit.settled, true);
  assert.equal(separatedSubmit.settlement.status, 'SETTLED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[2]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[3]).unlocked, true);
  assert.equal(progress.readModel().xpBalance, (100 + 150 + 200) * XP_MICRO_PER_XP);

  // Stage 4: two real full stops > 1.5 s (tracker) + PASSED signals objective
  // + explicit LEARNED_BEHAVIOR inspection observation.
  startStage(campaign, 3);
  sendEvent(campaign, stepClock(campaign, ref), 'FULL_STOP', { vehicleId: 'vehicle:332', durationS: 1.6 }, 's4:stop:1');
  sendEvent(campaign, stepClock(campaign, ref), 'FULL_STOP', { vehicleId: 'vehicle:332', durationS: 2.4 }, 's4:stop:2');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[3]).state, 'AWAITING_GATE');
  const signals = signalsPassedResult();
  assert.equal(signals.ok, true);
  assert.equal(signals.state, SIGNALS_OBJECTIVE_STATES.PASSED);
  const signalsSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[3],
    result: signals,
    tick: stepClock(campaign, ref),
  });
  assert.equal(signalsSubmit.ok, true);
  assert.equal(signalsSubmit.gate, 'PROGRESS');
  assert.equal(signalsSubmit.settled, false, 'inspection fact is still required');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[3]).state, 'AWAITING_GATE');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[3]).gate.inspectionSatisfied, false);
  const inspectTick = stepClock(campaign, ref);
  const inspection = campaign.observeInspection({
    target: CAMPAIGN_INSPECTION_TARGETS.LEARNED_BEHAVIOR,
    profileVersionId: 'fa-v1',
    tick: inspectTick,
  });
  assert.equal(inspection.ok, true, `inspection refused: ${inspection.reason}`);
  assert.equal(inspection.settlements.length, 1);
  assert.equal(inspection.settlements[0].settlement.status, 'SETTLED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[3]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[4]).unlocked, true);
  assert.equal(progress.readModel().xpBalance, (100 + 150 + 200 + 200) * XP_MICRO_PER_XP);

  // Stage 5: real DROPOFF + explicit comfort evaluator; a failed comfort
  // result is accepted as evidence but does not satisfy the gate.
  startStage(campaign, 4);
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: 'taxi:5', rideId: 'ride:passenger:5' }, 's5:pickup');
  sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: 'taxi:5', rideId: 'ride:passenger:5' }, 's5:drop');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[4]).state, 'AWAITING_GATE');
  const failedComfort = comfortFailedResult();
  assert.equal(failedComfort.ok, true);
  assert.equal(failedComfort.state, COMFORT_OBJECTIVE_STATES.FAILED);
  assert.equal(failedComfort.gate, 'NO_PROGRESS');
  const failedComfortSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[4],
    result: failedComfort,
    tick: stepClock(campaign, ref),
  });
  assert.equal(failedComfortSubmit.ok, true);
  assert.equal(failedComfortSubmit.gate, 'NO_PROGRESS');
  assert.equal(failedComfortSubmit.settled, false);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[4]).state, 'AWAITING_GATE');
  const passedComfort = comfortPassedResult();
  assert.equal(passedComfort.state, COMFORT_OBJECTIVE_STATES.PASSED);
  const comfortSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[4],
    result: passedComfort,
    tick: stepClock(campaign, ref),
  });
  assert.equal(comfortSubmit.ok, true);
  assert.equal(comfortSubmit.gate, 'PROGRESS');
  assert.equal(comfortSubmit.settled, true);
  assert.equal(comfortSubmit.settlement.status, 'SETTLED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[4]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[5]).unlocked, true);
  assert.equal(progress.readModel().xpBalance, (100 + 150 + 200 + 200 + 200) * XP_MICRO_PER_XP);

  // Standalone comfort mission is available in campaign:comfort and never
  // counts as a campaign stage or unlocks stage 2.
  const standalone = createCampaign({ progress: createPlayerProgress({ playerId: 'player:332:comfort' }) });
  const refC = makeClock();
  const comfortStart = standalone.start({ missionId: CAMPAIGN_COMFORT_MISSION_ID });
  assert.equal(comfortStart.ok, true, `comfort start refused: ${comfortStart.reason}`);
  assert.equal(comfortStart.instance.namespace, 'campaign:comfort');
  assert.equal(comfortStart.stage, null);
  assert.equal(standalone.getStage(CAMPAIGN_MISSION_IDS[0]).state, 'AVAILABLE');
  assert.equal(standalone.getStage(CAMPAIGN_MISSION_IDS[1]).state, 'LOCKED');
  sendEvent(standalone, stepClock(standalone, refC), 'PICKUP', { vehicleId: 'taxi:c', rideId: 'ride:c' }, 'c:pickup');
  sendEvent(standalone, stepClock(standalone, refC), 'DROPOFF', { vehicleId: 'taxi:c', rideId: 'ride:c' }, 'c:drop');
  const cSubmit = standalone.submitEvaluation({
    missionId: CAMPAIGN_COMFORT_MISSION_ID,
    result: comfortPassedResult(),
    tick: stepClock(standalone, refC),
  });
  assert.equal(cSubmit.ok, true);
  assert.equal(cSubmit.settlement.status, 'SETTLED');
  assert.equal(standalone.getStage(CAMPAIGN_COMFORT_MISSION_ID).state, 'COMPLETED');
  assert.equal(standalone.getStage(CAMPAIGN_MISSION_IDS[0]).completed, false);
  assert.equal(standalone.getStage(CAMPAIGN_MISSION_IDS[1]).unlocked, false);
  const comfortProgress = standalone.rewardProgress({ namespace: CAMPAIGN_COMFORT_NAMESPACE });
  assert.equal(comfortProgress.counts.completed, 1);
  assert.equal(comfortProgress.counts.completed, 1);
  assert.equal(standalone.rewardRows()[0].namespace, 'campaign:comfort');
  assert.equal(standalone.rewardProgress().counts.completed, 0);

  // Replaying the standalone comfort mission returns NO_REWARD as well.
  assert.equal(standalone.replay({ missionId: CAMPAIGN_COMFORT_MISSION_ID }).ok, true);
  sendEvent(standalone, stepClock(standalone, refC), 'PICKUP', { vehicleId: 'taxi:c', rideId: 'ride:c2' }, 'c2:pickup');
  sendEvent(standalone, stepClock(standalone, refC), 'DROPOFF', { vehicleId: 'taxi:c', rideId: 'ride:c2' }, 'c2:drop');
  const cReplay = standalone.submitEvaluation({
    missionId: CAMPAIGN_COMFORT_MISSION_ID,
    result: comfortPassedResult(),
    tick: stepClock(standalone, refC),
  });
  assert.equal(cReplay.ok, true);
  assert.equal(cReplay.settlement.status, 'NO_REWARD');
  assert.equal(cReplay.settlement.reason, 'REWARD_ALREADY_GRANTED');
  assert.equal(standalone.rewardRows().length, 1);
});

/* -------------------------------------------------------------------------- */
/* Stages 6-8 with real fleet/city/habit fixtures + snapshot/restore           */
/* -------------------------------------------------------------------------- */

test('stages 6, 7 and 8 complete through real city, habit and fleet evaluators and survive snapshot/restore', () => {
  const world = createWorld();
  const progress = createPlayerProgress({ playerId: 'player:332:late' });
  const campaign = createCampaign({ progress });
  const ref = makeClock();
  completeStages1to2(campaign, ref);

  // Stage 3.
  startStage(campaign, 2);
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: 'fa-v1' }, 'late:s3:a');
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: 'fb-v1' }, 'late:s3:b');
  assert.equal(campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[2],
    result: followSeparatedResult(),
    tick: stepClock(campaign, ref),
  }).settled, true);

  // Stage 4.
  startStage(campaign, 3);
  sendEvent(campaign, stepClock(campaign, ref), 'FULL_STOP', { vehicleId: 'vehicle:332', durationS: 1.6 }, 'late:s4:1');
  sendEvent(campaign, stepClock(campaign, ref), 'FULL_STOP', { vehicleId: 'vehicle:332', durationS: 2.4 }, 'late:s4:2');
  assert.equal(campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[3],
    result: signalsPassedResult(),
    tick: stepClock(campaign, ref),
  }).settled, false);
  assert.equal(campaign.observeInspection({
    target: CAMPAIGN_INSPECTION_TARGETS.LEARNED_BEHAVIOR,
    profileVersionId: 'fa-v1',
    tick: stepClock(campaign, ref),
  }).settlements.length, 1);

  // Stage 5.
  startStage(campaign, 4);
  sendEvent(campaign, stepClock(campaign, ref), 'PICKUP', { vehicleId: 'taxi:5', rideId: 'ride:5' }, 'late:s5:pickup');
  sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: 'taxi:5', rideId: 'ride:5' }, 'late:s5:drop');
  assert.equal(campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[4],
    result: comfortPassedResult(),
    tick: stepClock(campaign, ref),
  }).settled, true);

  // Stage 6: real city objective over full fleet + FLEET_EFFECTS inspection.
  startStage(campaign, 5);
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: world.base.versionId }, 'late:s6:activate');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[5]).state, 'AWAITING_GATE');
  const city = evaluateCityObjective(buildCityInput(world));
  assert.equal(city.ok, true, `city fixture refused: ${city.reason}`);
  assert.equal(city.schema, CITY_OBJECTIVE_SCHEMA);
  assert.equal(city.gate, 'PROGRESS');
  const citySubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[5],
    result: city,
    tick: stepClock(campaign, ref),
  });
  assert.equal(citySubmit.ok, true);
  assert.equal(citySubmit.gate, 'PROGRESS');
  assert.equal(citySubmit.settled, false, 'FLEET_EFFECTS inspection required');
  const cityInspect = campaign.observeInspection({
    target: CAMPAIGN_INSPECTION_TARGETS.FLEET_EFFECTS,
    profileVersionId: world.base.versionId,
    tick: stepClock(campaign, ref),
  });
  assert.equal(cityInspect.ok, true);
  assert.equal(cityInspect.settlements.length, 1);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[5]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[6]).unlocked, true);

  // Stage 7: real immutable history habit replacement + two distinct
  // activated profile versions.
  const history = habitHistory([2.0, 2.1, 2.2, 2.3], newProfileStore());
  const habit = evaluateHabitObjective({ profileId: PROFILE_ID, key: HABIT_KEY, history });
  assert.equal(habit.ok, true, `habit fixture refused: ${habit.reason}`);
  assert.equal(habit.state, 'REPLACED');
  assert.equal(habit.missionId, HABIT_MISSION_ID);
  assert.equal(habit.gate, 'PROGRESS');
  startStage(campaign, 6);
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: history[0].versionId }, 'late:s7:v0');
  sendEvent(campaign, stepClock(campaign, ref), 'PROFILE_ACTIVATE', { profileVersionId: history[history.length - 1].versionId }, 'late:s7:head');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[6]).state, 'AWAITING_GATE');
  const buildingHistory = habitHistory([2.0, 2.1], newProfileStore());
  const building = evaluateHabitObjective({ profileId: PROFILE_ID, key: HABIT_KEY, history: buildingHistory });
  assert.equal(building.ok, true);
  assert.equal(building.gate, 'NO_PROGRESS');
  const buildingSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[6],
    result: building,
    tick: stepClock(campaign, ref),
  });
  assert.equal(buildingSubmit.ok, true);
  assert.equal(buildingSubmit.gate, 'NO_PROGRESS');
  assert.equal(buildingSubmit.settled, false);
  const habitSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[6],
    result: habit,
    tick: stepClock(campaign, ref),
  });
  assert.equal(habitSubmit.ok, true);
  assert.equal(habitSubmit.gate, 'PROGRESS');
  assert.equal(habitSubmit.settled, true);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[6]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).unlocked, true);

  // Snapshot/restore round-trip before the final stage.
  const beforeFinal = campaign.snapshot();
  const restoredCampaign = createCampaign({});
  const restored = restoredCampaign.restore(beforeFinal);
  assert.equal(restored.ok, true, `restore refused: ${restored.reason} ${restored.field}`);
  assertCanonicalEqual(restoredCampaign.readModel(), campaign.readModel(), 'restored read model must equal live state');
  assertCanonicalEqual(restoredCampaign.journal(), campaign.journal());
  assertCanonicalEqual(restoredCampaign.snapshot(), beforeFinal);
  assert.equal(restoredCampaign.getStage(CAMPAIGN_MISSION_IDS[8 - 1]).unlocked, true);
  const restoredProgress = createPlayerProgress({ playerId: 'player:332:late' });
  assert.equal(restoredProgress.readModel().xpBalance, 0);

  // Tampered snapshots are refused atomically without mutating state.
  const baselineSnap = campaign.snapshot();
  const baselineModel = canonicalJSON(campaign.readModel());
  const tamperCases = [
    (s) => { s.extra = true; },
    (s) => { s.tick = s.tick - 1; },
    (s) => { s.missions[0].attempts[0].instanceId = 'mi1:forged'; },
    (s) => { s.missions[0].attempts[0].status = 'ACTIVE'; },
    (s) => { s.missions[0].attempts[0].gate.selections = [{ vehicleId: 'taxi:forged', tick: 0, extra: 1 }]; },
    (s) => { s.rewards.catalogDigest = '0'.repeat(16); },
    (s) => { s.missions[0].completed = false; },
    (s) => { s.journal[0].paid = false; },
    (s) => { s.counters.settlements += 0.5; },
  ];
  for (const tamper of tamperCases) {
    const forged = mutable(baselineSnap);
    tamper(forged);
    const refused = campaign.restore(forged);
    assert.equal(refused.ok, false, 'forged snapshot must be refused');
    assert.equal(refused.restored, false);
    assert.equal(canonicalJSON(campaign.readModel()), baselineModel, 'refused restore must not mutate state');
  }
  assertCanonicalEqual(campaign.snapshot(), baselineSnap);

  // Stage 8: real fleet challenge composite SUCCESS with matching attempt and
  // definition version; wrong attempt is refused and a collision over budget 0
  // fails the tracker attempt with no reward.
  const s8 = startStage(campaign, 7);
  assert.equal(s8.replayPolicy.profileSource, 'CURRENT');
  const stageStart = s8.instance.startedTick;
  sendEvent(campaign, stepClock(campaign, ref), 'DROPOFF', { vehicleId: world.taxis[0].vehicleId, rideId: 'ride:332:fleet:1' }, 'late:s8:drop');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).state, 'AWAITING_GATE');
  const fleetResult = buildFleetResult(world, CAMPAIGN_STAGES[7].definition, stageStart, { attempt: 1 });
  assert.equal(fleetResult.schema, FLEET_OBJECTIVE_SCHEMA);
  assert.equal(fleetResult.state, 'SUCCESS');
  assert.equal(fleetResult.gate, 'PROGRESS');
  const wrongAttemptResult = buildFleetResult(world, CAMPAIGN_STAGES[7].definition, stageStart, { attempt: 2 });
  const wrongAttempt = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[7],
    result: wrongAttemptResult,
    tick: stepClock(campaign, ref),
  });
  assert.equal(wrongAttempt.ok, false);
  assert.equal(wrongAttempt.reason, CAMPAIGN_REASONS.ATTEMPT_MISMATCH);
  const fleetSubmit = campaign.submitEvaluation({
    missionId: CAMPAIGN_MISSION_IDS[7],
    result: fleetResult,
    tick: stepClock(campaign, ref),
  });
  assert.equal(fleetSubmit.ok, true, `fleet submit refused: ${fleetSubmit.reason}`);
  assert.equal(fleetSubmit.gate, 'PROGRESS');
  assert.equal(fleetSubmit.settled, true);
  assert.equal(fleetSubmit.settlement.status, 'SETTLED');
  const finalModel = campaign.readModel();
  assert.equal(finalModel.campaignComplete, true);
  assert.equal(finalModel.completedStages, 8);
  assert.equal(finalModel.currentStage, null);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).state, 'COMPLETED');
  assert.equal(progress.readModel().xpBalance, (100 + 150 + 200 + 200 + 200 + 250 + 250 + 300) * XP_MICRO_PER_XP);
  assert.equal(campaign.rewardRows().length, 8);
  assert.equal(campaign.journal().operations.filter((op) => op.op === 'SETTLE').length, 8);
  assert.equal(campaign.journal().operations.every((op) => op.paid === true), true);

  // Stage 8 replay incident budget 0: first collision fails the replay without
  // touching already granted rewards/XP.
  const replay8 = campaign.replay({ missionId: CAMPAIGN_MISSION_IDS[7] });
  assert.equal(replay8.ok, true);
  const collision = sendEvent(campaign, stepClock(campaign, ref), 'COLLISION', { vehicleId: world.taxis[0].vehicleId }, 'late:s8:collision');
  assert.equal(collision.failures.length, 1);
  assert.equal(collision.failures[0].failureReason, CAMPAIGN_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).state, 'COMPLETED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).lastAttemptStatus, 'FAILED');
  assert.equal(campaign.getStage(CAMPAIGN_MISSION_IDS[7]).failureReason, 'INCIDENT_BUDGET_EXCEEDED');
  assert.equal(campaign.rewardRows().length, 8);
  assert.equal(progress.readModel().xpBalance, (100 + 150 + 200 + 200 + 200 + 250 + 250 + 300) * XP_MICRO_PER_XP);
  assert.equal(campaign.readModel().campaignComplete, true);
});

/* -------------------------------------------------------------------------- */
/* Tutorial                                                                    */
/* -------------------------------------------------------------------------- */

test('tutorial contract constants and no-learning API surface', () => {
  assert.equal(TUTORIAL_ID, 'tutorial-first-taxi-controls');
  assert.deepEqual([...TUTORIAL_STEPS], [
    'SELECT_TAXI', 'MODE_MANUAL', 'MODE_LEARNING', 'MODE_AUTO', 'COMPLETE_RIDE',
  ]);
  assert.equal(TUTORIAL_LIMITS.steps, 5);
  assert.equal(TUTORIAL_LIMITS.maxEvidencePerStep, 4);
  assert.equal(TUTORIAL_LIMITS.maxAttempts, 8);
  assert.equal(TUTORIAL_LIMITS.maxEvidenceOnlyProfileActivations, 16);
  assert.deepEqual(Object.values(TUTORIAL_STATES), ['ACTIVE', 'PAUSED', 'COMPLETED']);
  assert.deepEqual(Object.values(TUTORIAL_COMPLETED_BY), ['PLAY', 'SKIP']);
  assert.deepEqual(Object.values(TUTORIAL_STEP_STATUSES), ['PENDING', 'SATISFIED', 'SKIPPED']);
  assert.equal(tutorialInstanceId(TUTORIAL_NAMESPACE, TUTORIAL_ID, 1), `ti1:1:${TUTORIAL_NAMESPACE.length}:${TUTORIAL_NAMESPACE}:${TUTORIAL_ID.length}:${TUTORIAL_ID}`);
  assert.notEqual(tutorialInstanceId(TUTORIAL_NAMESPACE, TUTORIAL_ID, 1), tutorialInstanceId(TUTORIAL_NAMESPACE, TUTORIAL_ID, 2));
  assert.throws(() => tutorialInstanceId(TUTORIAL_NAMESPACE, TUTORIAL_ID, 9), /INVALID_ATTEMPT|attempt/);
  for (const forbidden of ['createLearningJob', 'createJob', 'createProfile', 'createVersion', 'writeProfile', 'applyProfile']) {
    assert.equal(forbidden in tutorialModule, false, `tutorial must not export ${forbidden}`);
  }
  const tutorial = createTutorial();
  assert.equal(tutorial.tutorialId, TUTORIAL_ID);
  assert.equal(tutorial.namespace, TUTORIAL_NAMESPACE);
  assert.equal(tutorial.state, null);
  assert.equal(tutorial.currentStep, null);
  assert.equal(tutorial.readModel().profileWrites, 0);
  assert.equal(tutorial.readModel().learningJobs, 0);
  assert.equal(tutorial.readModel().xpWrites, 0);
  assert.equal(tutorial.start().ok, true);
  const model = tutorial.readModel();
  assertFrozen(model);
  assert.equal(model.sideEffects.profileWrites, 0);
  assert.equal(model.sideEffects.learningJobs, 0);
  assert.equal(model.sideEffects.xpWrites, 0);
  assert.equal(tutorial.stats().profileWrites, 0);
  assert.equal(tutorial.stats().learningJobs, 0);
});

test('tutorial advances through all five ordered steps only on real facts and refuses LEARNING', () => {
  const tutorial = createTutorial();
  assert.equal(tutorial.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: 1 }).reason, TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
  assert.equal(tutorial.start({ tick: 0 }).ok, true);
  assert.equal(tutorial.state, 'ACTIVE');
  assert.equal(tutorial.attempt, 1);
  assert.equal(tutorial.instanceId, tutorialInstanceId(TUTORIAL_NAMESPACE, TUTORIAL_ID, 1));
  assert.equal(tutorial.currentStep, 'SELECT_TAXI');
  assert.equal(tutorial.start({ tick: 0 }).reason, TUTORIAL_REASONS.TUTORIAL_ALREADY_ACTIVE);

  // Mode/ride observations before their steps are ignored, never refusals.
  const earlyMode = tutorial.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 1 });
  assert.equal(earlyMode.ok, true);
  assert.equal(earlyMode.status, 'IGNORED');
  assert.equal(earlyMode.reason, TUTORIAL_REASONS.WRONG_STEP);
  assert.equal(earlyMode.advanced, false);
  const earlyRide = tutorial.observeRideEvent({ type: 'PICKUP', rideId: 'ride:early', vehicleId: 'taxi:1', tick: 2 });
  assert.equal(earlyRide.ok, true);
  assert.equal(earlyRide.status, 'IGNORED');
  assert.equal(earlyRide.reason, TUTORIAL_REASONS.WRONG_STEP);
  assert.equal(tutorial.currentStep, 'SELECT_TAXI');

  // Civilian selection is refused NOT_A_TAXI; eligible LEARNING is refused
  // and counted even before its step.
  const civilian = tutorial.observeTaxiSelection({ vehicleId: 'car:1', driverKind: 'CIVILIAN', tick: 3 });
  assert.equal(civilian.ok, false);
  assert.equal(civilian.reason, TUTORIAL_REASONS.NOT_A_TAXI);
  assert.equal(tutorial.readModel().selectedTaxiId, null);
  const eligibleLearning = tutorial.observeMode({ vehicleId: 'taxi:1', mode: 'LEARNING', learningEligible: true, tick: 4 });
  assert.equal(eligibleLearning.ok, false);
  assert.equal(eligibleLearning.reason, TUTORIAL_REASONS.LEARNING_ELIGIBLE_REFUSED);
  assert.equal(eligibleLearning.refusedLearning, 1);
  const nullLearning = tutorial.observeMode({ vehicleId: 'taxi:1', mode: 'LEARNING', learningEligible: null, tick: 5 });
  assert.equal(nullLearning.ok, false);
  assert.equal(nullLearning.reason, TUTORIAL_REASONS.LEARNING_ELIGIBILITY_NULL_REFUSED);
  assert.equal(nullLearning.refusedLearning, 2);
  assert.equal(tutorial.readModel().refusedLearning, 2);
  assert.equal(tutorial.currentStep, 'SELECT_TAXI');

  // Step 1: real taxi selection of kind TAXI.
  const selected = tutorial.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: 6 });
  assert.equal(selected.ok, true);
  assert.equal(selected.status, 'ACCEPTED');
  assert.equal(selected.advanced, true);
  assert.equal(selected.completedStep, 'SELECT_TAXI');
  assert.equal(selected.nextStep, 'MODE_MANUAL');
  assert.equal(tutorial.readModel().selectedTaxiId, 'taxi:1');

  // Selecting another taxi in a later step preserves satisfied steps and is
  // IGNORED with WRONG_STEP, not a refusal.
  const switchTaxi = tutorial.observeTaxiSelection({ vehicleId: 'taxi:2', driverKind: 'TAXI', tick: 7 });
  assert.equal(switchTaxi.ok, true);
  assert.equal(switchTaxi.status, 'IGNORED');
  assert.equal(switchTaxi.reason, TUTORIAL_REASONS.WRONG_STEP);
  assert.equal(switchTaxi.applied, true);
  assert.equal(switchTaxi.selectedTaxiId, 'taxi:2');
  assert.equal(tutorial.readModel().steps[0].status, 'SATISFIED');
  assert.equal(tutorial.currentStep, 'MODE_MANUAL');

  // Step 2: accepted MANUAL projection for the selected taxi; wrong taxi is
  // refused and LEARNING with learningEligible=false in the wrong step is
  // ignored.
  const wrongVehicle = tutorial.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 8 });
  assert.equal(wrongVehicle.ok, false);
  assert.equal(wrongVehicle.reason, TUTORIAL_REASONS.WRONG_VEHICLE);
  const ineligibleWrongStep = tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'LEARNING', learningEligible: false, tick: 9 });
  assert.equal(ineligibleWrongStep.ok, true);
  assert.equal(ineligibleWrongStep.status, 'IGNORED');
  assert.equal(ineligibleWrongStep.reason, TUTORIAL_REASONS.WRONG_STEP);
  const manual = tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'MANUAL', learningEligible: false, tick: 10 });
  assert.equal(manual.ok, true);
  assert.equal(manual.advanced, true);
  assert.equal(manual.nextStep, 'MODE_LEARNING');
  const learning = tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'LEARNING', learningEligible: false, tick: 11 });
  assert.equal(learning.ok, true);
  assert.equal(learning.advanced, true);
  assert.equal(learning.nextStep, 'MODE_AUTO');
  // learningEligible=true/null are refused in any step and counted.
  assert.equal(tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'LEARNING', learningEligible: true, tick: 12 }).reason, TUTORIAL_REASONS.LEARNING_ELIGIBLE_REFUSED);
  assert.equal(tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'LEARNING', learningEligible: null, tick: 13 }).reason, TUTORIAL_REASONS.LEARNING_ELIGIBILITY_NULL_REFUSED);
  assert.equal(tutorial.readModel().refusedLearning, 4);
  const auto = tutorial.observeMode({ vehicleId: 'taxi:2', mode: 'AUTO', learningEligible: false, tick: 14 });
  assert.equal(auto.ok, true);
  assert.equal(auto.advanced, true);
  assert.equal(auto.nextStep, 'COMPLETE_RIDE');
  assert.equal(tutorial.currentStep, 'COMPLETE_RIDE');

  // Observed PROFILE_ACTIVATE is evidence only and never advances progress.
  const activation = tutorial.observeProfileActivate({ profileVersionId: 'pv-tutorial', tick: 15 });
  assert.equal(activation.ok, true);
  assert.equal(activation.status, 'EVIDENCE_ONLY');
  assert.equal(activation.evidenceOnly, true);
  assert.equal(activation.advanced, false);
  assert.equal(activation.recorded, true);
  assert.equal(tutorial.currentStep, 'COMPLETE_RIDE');
  assert.equal(tutorial.readModel().evidenceOnlyProfileActivations.length, 1);
  for (let index = 0; index < 20; index += 1) {
    tutorial.observeProfileActivate({ profileVersionId: `pv-tutorial-${index}`, tick: 16 + index });
  }
  assert.equal(tutorial.readModel().evidenceOnlyProfileActivations.length, TUTORIAL_LIMITS.maxEvidenceOnlyProfileActivations);

  // Step 5: real PICKUP then DROPOFF for selected taxi and same ride.
  let tick = 40;
  const withoutBoarding = tutorial.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:1', vehicleId: 'taxi:2', tick: tick++ });
  assert.equal(withoutBoarding.ok, false);
  assert.equal(withoutBoarding.reason, TUTORIAL_REASONS.WITHOUT_BOARDING);
  const wrongTaxiPickup = tutorial.observeRideEvent({ type: 'PICKUP', rideId: 'ride:1', vehicleId: 'taxi:1', tick: tick++ });
  assert.equal(wrongTaxiPickup.ok, false);
  assert.equal(wrongTaxiPickup.reason, TUTORIAL_REASONS.WRONG_TAXI);
  const pickup = tutorial.observeRideEvent({ type: 'PICKUP', rideId: 'ride:1', vehicleId: 'taxi:2', tick: tick++ });
  assert.equal(pickup.ok, true);
  assert.equal(pickup.boarded, true);
  assert.equal(pickup.completed, false);
  assert.equal(tutorial.currentStep, 'COMPLETE_RIDE');
  const duplicatePickup = tutorial.observeRideEvent({ type: 'PICKUP', rideId: 'ride:1', vehicleId: 'taxi:2', tick: tick++ });
  assert.equal(duplicatePickup.ok, true);
  assert.equal(duplicatePickup.status, 'DUPLICATE');
  const wrongRide = tutorial.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:other', vehicleId: 'taxi:2', tick: tick++ });
  assert.equal(wrongRide.ok, false);
  assert.equal(wrongRide.reason, TUTORIAL_REASONS.RIDE_MISMATCH);
  const dropoff = tutorial.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:1', vehicleId: 'taxi:2', tick: tick++ });
  assert.equal(dropoff.ok, true);
  assert.equal(dropoff.completed, true);
  assert.equal(dropoff.completedBy, 'PLAY');
  assert.equal(tutorial.state, 'COMPLETED');
  const done = tutorial.readModel();
  assert.equal(done.completed, true);
  assert.equal(done.completedBy, 'PLAY');
  assert.equal(done.steps.every((step) => step.status === 'SATISFIED'), true);
  assert.equal(done.completedRide.rideId, 'ride:1');
  assert.equal(tutorial.stats().learningJobs, 0);
  assert.equal(tutorial.stats().profileWrites, 0);
  assert.equal(tutorial.stats().xpWrites, 0);

  // After completion observations are refused without advancing.
  assert.equal(tutorial.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: tick }).reason, TUTORIAL_REASONS.TUTORIAL_COMPLETED);
  assert.equal(tutorial.retry({ tick }).reason, TUTORIAL_REASONS.TUTORIAL_COMPLETED);
});

test('tutorial clears only the active ride on taxi switch and handles pause, stale ticks and skip', () => {
  // Selecting another taxi mid-ride clears the active ride but preserves steps.
  const t1 = createTutorial();
  t1.start({ tick: 0 });
  t1.observeTaxiSelection({ vehicleId: 'taxi:a', driverKind: 'TAXI', tick: 1 });
  t1.observeMode({ vehicleId: 'taxi:a', mode: 'MANUAL', learningEligible: false, tick: 2 });
  t1.observeMode({ vehicleId: 'taxi:a', mode: 'LEARNING', learningEligible: false, tick: 3 });
  t1.observeMode({ vehicleId: 'taxi:a', mode: 'AUTO', learningEligible: false, tick: 4 });
  assert.equal(t1.observeRideEvent({ type: 'PICKUP', rideId: 'ride:a', vehicleId: 'taxi:a', tick: 5 }).boarded, true);
  const switchResult = t1.observeTaxiSelection({ vehicleId: 'taxi:b', driverKind: 'TAXI', tick: 6 });
  assert.equal(switchResult.status, 'IGNORED');
  assert.equal(switchResult.reason, TUTORIAL_REASONS.WRONG_STEP);
  assert.equal(switchResult.clearedRideId, 'ride:a');
  assert.equal(t1.readModel().activeRide, null);
  assert.equal(t1.readModel().steps.slice(0, 4).every((step) => step.status === 'SATISFIED'), true);
  assert.equal(t1.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:a', vehicleId: 'taxi:b', tick: 7 }).reason, TUTORIAL_REASONS.WITHOUT_BOARDING);
  assert.equal(t1.observeRideEvent({ type: 'PICKUP', rideId: 'ride:b', vehicleId: 'taxi:b', tick: 8 }).boarded, true);
  assert.equal(t1.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:b', vehicleId: 'taxi:b', tick: 9 }).completedBy, 'PLAY');

  // Pause freezes observation progress; stale ticks are discarded; resume
  // continues from the retained step.
  const t2 = createTutorial();
  t2.start({ tick: 0 });
  assert.equal(t2.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: 5 }).advanced, true);
  const paused = t2.pause({ tick: 6 });
  assert.equal(paused.ok, true);
  assert.equal(paused.state, 'PAUSED');
  const whilePaused = t2.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 7 });
  assert.equal(whilePaused.ok, false);
  assert.equal(whilePaused.reason, TUTORIAL_REASONS.TUTORIAL_PAUSED);
  assert.equal(t2.currentStep, 'MODE_MANUAL');
  const stale = t2.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 5 });
  assert.equal(stale.ok, true);
  assert.equal(stale.status, 'DISCARDED');
  assert.equal(stale.reason, TUTORIAL_REASONS.STALE_TICK);
  assert.equal(stale.discarded, true);
  assert.equal(t2.resume({ tick: 8 }).state, 'ACTIVE');
  assert.equal(t2.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 8 }).advanced, true);
  assert.equal(t2.observeMode({ vehicleId: 'taxi:1', mode: 'LEARNING', learningEligible: false, tick: 7 }).status, 'DISCARDED');
  assert.equal(t2.currentStep, 'MODE_LEARNING');

  // Skip step and skip tutorial mark remaining steps SKIPPED with completedBy SKIP.
  const t3 = createTutorial();
  t3.start({ tick: 0 });
  const skipped = t3.skipStep({ tick: 1 });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skippedStep, 'SELECT_TAXI');
  assert.equal(skipped.nextStep, 'MODE_MANUAL');
  assert.equal(t3.readModel().steps[0].status, 'SKIPPED');
  const skippedAll = t3.skipTutorial({ tick: 2 });
  assert.equal(skippedAll.ok, true);
  assert.equal(skippedAll.status, 'TUTORIAL_SKIPPED');
  assert.equal(skippedAll.completed, true);
  assert.equal(skippedAll.completedBy, 'SKIP');
  const t3Model = t3.readModel();
  assert.equal(t3Model.state, 'COMPLETED');
  assert.equal(t3Model.completedBy, 'SKIP');
  assert.equal(t3Model.steps.every((step) => step.status === 'SKIPPED'), true);
  assert.equal(t3Model.currentStep, null);
  assert.equal(t3Model.steps.map((step) => step.stepId).join(','), TUTORIAL_STEPS.join(','));

  // Valid mode observation shape refuses score/presentation fields closed.
  const t4 = createTutorial();
  t4.start({ tick: 0 });
  assert.equal(t4.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 1, hudScore: 3 }).reason, 'STYLE_SCORE_INPUT_REJECTED');
  assert.equal(t4.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 1, camera: 'chase' }).reason, 'PRESENTATION_INPUT_REJECTED');
  assert.equal(t4.observeMode({ vehicleId: 'taxi:1', mode: 'MANUAL', learningEligible: false, tick: 1, extra: true }).reason, TUTORIAL_REASONS.UNKNOWN_FIELD);
});

test('tutorial retry changes attempt identity and snapshot/restore rejects forged state', () => {
  const tutorial = createTutorial();
  assert.equal(tutorial.retry({ tick: 0 }).reason, TUTORIAL_REASONS.TUTORIAL_NOT_STARTED);
  tutorial.start({ tick: 0 });
  tutorial.observeTaxiSelection({ vehicleId: 'taxi:1', driverKind: 'TAXI', tick: 1 });
  const firstId = tutorial.instanceId;
  const retried = tutorial.retry({ tick: 2 });
  assert.equal(retried.ok, true);
  assert.equal(retried.status, 'RETRIED');
  assert.equal(retried.attempt, 2);
  assert.equal(retried.previousInstanceId, firstId);
  assert.notEqual(tutorial.instanceId, firstId);
  const model2 = tutorial.readModel();
  assert.equal(model2.selectedTaxiId, null);
  assert.equal(model2.steps.every((step) => step.status === 'PENDING'), true);
  assert.equal(model2.currentStep, 'SELECT_TAXI');
  for (let attempt = 3; attempt <= TUTORIAL_LIMITS.maxAttempts; attempt += 1) {
    const next = tutorial.retry({ tick: attempt });
    assert.equal(next.ok, true, `retry ${attempt}: ${next.reason}`);
    assert.equal(next.attempt, attempt);
  }
  const overLimit = tutorial.retry({ tick: 20 });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.reason, TUTORIAL_REASONS.ATTEMPT_LIMIT);

  // Snapshot/restore round-trip at a mid-tutorial state.
  const live = createTutorial();
  live.start({ tick: 0 });
  live.observeTaxiSelection({ vehicleId: 'taxi:9', driverKind: 'TAXI', tick: 1 });
  live.observeMode({ vehicleId: 'taxi:9', mode: 'MANUAL', learningEligible: false, tick: 2 });
  live.observeMode({ vehicleId: 'taxi:9', mode: 'LEARNING', learningEligible: true, tick: 3 });
  live.observeMode({ vehicleId: 'taxi:9', mode: 'LEARNING', learningEligible: false, tick: 4 });
  live.observeProfileActivate({ profileVersionId: 'pv-evidence', tick: 5 });
  const snap = live.snapshot();
  assertFrozen(snap);
  assert.equal(snap.attemptsStarted, 1);
  const fresh = createTutorial();
  const restored = fresh.restore(snap);
  assert.equal(restored.ok, true, `restore refused: ${restored.reason}`);
  assert.equal(restored.restored, true);
  assertCanonicalEqual(fresh.readModel(), live.readModel(), 'restored tutorial read model');
  assertCanonicalEqual(fresh.snapshot(), snap);
  assert.equal(fresh.currentStep, 'MODE_AUTO');
  assert.equal(fresh.readModel().refusedLearning, 1);
  assert.equal(fresh.observeMode({ vehicleId: 'taxi:9', mode: 'AUTO', learningEligible: false, tick: 6 }).advanced, true);
  assert.equal(fresh.observeRideEvent({ type: 'PICKUP', rideId: 'ride:snap', vehicleId: 'taxi:9', tick: 7 }).boarded, true);
  assert.equal(fresh.observeRideEvent({ type: 'DROPOFF', rideId: 'ride:snap', vehicleId: 'taxi:9', tick: 8 }).completedBy, 'PLAY');

  // Forged snapshots are refused atomically.
  const baselineSnap = live.snapshot();
  const baselineModel = canonicalJSON(live.readModel());
  const tamperCases = [
    (s) => { s.extra = true; },
    (s) => { s.tick = s.tick - 1; },
    (s) => { s.instance.instanceId = 'ti1:forged'; },
    (s) => { s.instance.steps[3].status = 'SATISFIED'; },
    (s) => { s.instance.currentStepIndex = 2; },
    (s) => { s.instance.steps[0].evidenceIds = ['a', 'b', 'c', 'd', 'e']; },
    (s) => { s.instance.steps[0].evidenceIds = ['dup', 'dup']; },
    (s) => { s.instance.state = 'COMPLETED'; },
    (s) => { s.counters.starts = -1; },
    (s) => { s.instance.completedBy = 'PLAY'; },
  ];
  for (const tamper of tamperCases) {
    const forged = mutable(baselineSnap);
    tamper(forged);
    const refused = live.restore(forged);
    assert.equal(refused.ok, false, 'forged tutorial snapshot must be refused');
    assert.equal(refused.restored, false);
    assert.equal(canonicalJSON(live.readModel()), baselineModel, 'refused tutorial restore must not mutate state');
  }
  assertCanonicalEqual(live.snapshot(), baselineSnap);
  assert.equal(validateTutorialSnapshot(baselineSnap, { namespace: TUTORIAL_NAMESPACE, tutorialId: TUTORIAL_ID }).ok, true);
  assert.equal(validateTutorialSnapshot(baselineSnap, { namespace: 'other' }).ok, false);
  assert.equal(createTutorial({ namespace: 'other' }).restore(baselineSnap).ok, false);

  // Restoring a completed snapshot over a completed local state preserves it;
  // a snapshot cannot regress a completed tutorial.
  const done = createTutorial();
  done.start({ tick: 0 });
  done.skipTutorial({ tick: 1 });
  assert.equal(done.readModel().completedBy, 'SKIP');
  const beforeRegression = done.snapshot();
  const activeOnly = mutable(snap);
  const regressed = done.restore(activeOnly);
  assert.equal(regressed.ok, false);
  assertCanonicalEqual(done.snapshot(), beforeRegression);
});
